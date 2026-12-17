import assert from 'node:assert/strict';
import { after, before, describe, it, mock } from 'node:test';
import crypto from 'crypto';
import bs58 from 'bs58';
import { createSigner } from 'fast-jwt';

import * as contract from './contract/contract';
import { WebhookReceiver } from './WebhookReceiver';
import { WebhookEvent } from './proto/livekit_webhook';

// A node keypair: the webhook is signed with the private key, iss is the base58 public key.
const nodeKeys = crypto.generateKeyPairSync('ed25519');
const nodePublicRaw = (
  nodeKeys.publicKey.export({ type: 'spki', format: 'der' }) as Buffer
).subarray(12);
const nodeKey = bs58.encode(nodePublicRaw);
const strangerKeys = crypto.generateKeyPairSync('ed25519');
const strangerKey = bs58.encode(
  (strangerKeys.publicKey.export({ type: 'spki', format: 'der' }) as Buffer).subarray(12),
);

function sign(
  keys: crypto.KeyPairKeyObjectResult,
  iss: string,
  body: string,
  sha?: string,
  times: { nbf?: number; exp?: number } = {},
): string {
  const signer = createSigner({
    algorithm: 'EdDSA',
    key: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
    iss,
  });
  return signer({
    sha256: sha ?? crypto.createHash('sha256').update(body).digest('base64'),
    ...times,
  });
}

describe('WebhookReceiver', () => {
  before(() => {
    mock.method(contract, 'getAllNode', async () => [{ domain: 'node.example', key: nodeKey }]);
    mock.method(contract, 'getNodeByAddress', async () => {
      throw new Error('not found');
    });
  });
  after(() => mock.restoreAll());

  const body =
    '{"event":"participant_joined","id":"EV_1","room":{"sid":"RM_1","name":"mytestroom","key":"room-key"},"participant":{"identity":"alice","rttMs":15}}';
  const receiver = new WebhookReceiver();

  it('verifies a node signature and decodes the event', async () => {
    const event = await receiver.receive(body, sign(nodeKeys, nodeKey, body));
    assert.equal(event.event, 'participant_joined');
    assert.equal(event.room?.name, 'mytestroom');
    assert.equal(event.room?.key, 'room-key');
    assert.equal(event.participant?.identity, 'alice');
    assert.equal(event.participant?.rttMs, 15);
  });

  it('allows a minute of clock difference with the node', async () => {
    const now = Math.floor(Date.now() / 1000);
    // A node clock slightly ahead: nbf a moment in the future.
    const ahead = await receiver.receive(
      body,
      sign(nodeKeys, nodeKey, body, undefined, { nbf: now + 2 }),
    );
    assert.equal(ahead.event, 'participant_joined');
    const justExpired = await receiver.receive(
      body,
      sign(nodeKeys, nodeKey, body, undefined, { exp: now - 5 }),
    );
    assert.equal(justExpired.event, 'participant_joined');
    await assert.rejects(
      receiver.receive(body, sign(nodeKeys, nodeKey, body, undefined, { exp: now - 120 })),
    );
  });

  it('rechecks expiration on a previously verified webhook without iat', async (t) => {
    const now = Math.floor(Date.now() / 1000);
    const signer = createSigner({
      algorithm: 'EdDSA',
      key: nodeKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
      iss: nodeKey,
      noTimestamp: true,
    });
    const token = signer({
      exp: now + 30,
      sha256: crypto.createHash('sha256').update(body).digest('base64'),
    });
    assert.ok(
      !Object.prototype.hasOwnProperty.call(
        JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()),
        'iat',
      ),
    );
    assert.equal((await receiver.receive(body, token)).id, 'EV_1');
    t.mock.method(Date, 'now', () => (now + 91) * 1000);
    await assert.rejects(receiver.receive(body, token), { code: 'FAST_JWT_EXPIRED' });
  });

  it('accepts a Bearer prefix', async () => {
    const event = await receiver.receive(body, `Bearer ${sign(nodeKeys, nodeKey, body)}`);
    assert.equal(event.room?.name, 'mytestroom');
  });

  it('rejects a key that is not a registered node', async () => {
    await assert.rejects(
      receiver.receive(body, sign(strangerKeys, strangerKey, body)),
      /webhook signed by unknown node/,
    );
  });

  it('rejects a forged signature', async () => {
    await assert.rejects(receiver.receive(body, sign(strangerKeys, nodeKey, body)));
  });

  it('rejects a body that does not match the sha256 claim', async () => {
    await assert.rejects(
      receiver.receive(body, sign(nodeKeys, nodeKey, body, 'wrong')),
      /sha256 checksum of body does not match/,
    );
  });

  it('rejects a missing header and malformed tokens', async () => {
    await assert.rejects(receiver.receive(body), /authorization header is empty/);
    await assert.rejects(receiver.receive(body, 'invalid.token'), /invalid JWT format/);
  });

  it('skips verification on request', async () => {
    const event = await receiver.receive(body, undefined, true);
    assert.equal(event.room?.name, 'mytestroom');
  });

  it('leaves empty room fields undefined', async () => {
    const event = await receiver.receive(
      '{"event":"room_finished","room":{"sid":"RM_1","name":""}}',
      undefined,
      true,
    );
    assert.equal(event.room?.name, undefined);
    assert.equal(event.room?.key, undefined);
  });
});

describe('WebhookEvent JSON', () => {
  it('ignores extra fields and fills missing ones', () => {
    const event = WebhookEvent.fromJSON({
      event: 'room_started',
      room: { sid: 'RM_1' },
      extra: 'x',
    });
    assert.equal(event.room?.sid, 'RM_1');
    assert.equal(event.room?.name, '');
  });
});
