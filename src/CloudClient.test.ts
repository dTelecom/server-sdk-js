import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import http from 'http';
import type { AddressInfo } from 'net';

import { CloudApiError, CloudClient, durationToMinutes } from './CloudClient';

type Recorded = { path: string; authorization?: string; body: unknown };

/** A stub of the cloud that records requests and answers from a script. */
function startCloud(
  answer: (
    path: string,
    body: Record<string, unknown>,
  ) => { status: number; body: unknown; headers?: Record<string, string> },
) {
  const requests: Recorded[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : undefined;
      requests.push({ path: req.url!, authorization: req.headers.authorization, body });
      const out = answer(req.url!, body);
      res.writeHead(out.status, { 'Content-Type': 'application/json', ...(out.headers ?? {}) });
      res.end(JSON.stringify(out.body));
    });
  });
  return new Promise<{ url: string; requests: Recorded[]; close: () => void }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({ url: `http://127.0.0.1:${port}`, requests, close: () => server.close() });
    });
  });
}

describe('durationToMinutes', () => {
  it('rounds seconds up to minutes and parses units', () => {
    assert.equal(durationToMinutes(undefined, 6 * 3600), 360);
    assert.equal(durationToMinutes(90, 0), 2);
    assert.equal(durationToMinutes('90s', 0), 2);
    assert.equal(durationToMinutes('30m', 0), 30);
    assert.equal(durationToMinutes('12h', 0), 720);
    assert.equal(durationToMinutes('1 day', 0), 1440);
    assert.equal(durationToMinutes('2 hours', 0), 120);
  });

  it('rejects nonsense and more than a day', () => {
    assert.throws(() => durationToMinutes('soon', 0), /invalid duration/);
    assert.throws(() => durationToMinutes(0, 0), /invalid duration/);
    assert.throws(() => durationToMinutes('25h', 0), /24 hour/);
  });
});

describe('CloudClient', () => {
  it('requires credentials and a base URL', () => {
    delete process.env.DTELECOM_API_KEY;
    delete process.env.DTELECOM_API_SECRET;
    delete process.env.DTELECOM_CLOUD_URL;
    assert.throws(() => new CloudClient({}), /apiKey and apiSecret/);
    assert.throws(() => new CloudClient({ apiKey: 'k', apiSecret: 's' }), /baseUrl/);
    process.env.DTELECOM_API_KEY = 'k';
    process.env.DTELECOM_API_SECRET = 's';
    process.env.DTELECOM_CLOUD_URL = 'https://cloud.example/';
    assert.doesNotThrow(() => new CloudClient());
    delete process.env.DTELECOM_API_KEY;
    delete process.env.DTELECOM_API_SECRET;
    delete process.env.DTELECOM_CLOUD_URL;
  });

  it('reads a session and lists a room with charges', async () => {
    const stt = {
      session_id: 'stt-1',
      service: 'stt',
      status: 'completed',
      room_name: 'call',
      identity: 'alice',
      webrtc_session_id: 'sess-1',
      created_at: '2030-01-01T00:00:05Z',
      started_at: '2030-01-01T00:00:06Z',
      ended_at: '2030-01-01T00:01:06Z',
      charged_microcredits: '4000',
      charged_usd: '0.004',
      final: true,
      covered_by_addon: false,
    };
    const cloud = await startCloud((path) => {
      if (path === '/v1/sessions/stt-1') return { status: 200, body: stt };
      if (path.startsWith('/v1/sessions?')) {
        return {
          status: 200,
          body: { sessions: [stt], total_microcredits: '4000', total_usd: '0.004' },
        };
      }
      if (path === '/v1/sessions/none')
        return { status: 404, body: { error: 'session_not_found' } };
      return { status: 404, body: { error: 'not_found' } };
    });
    try {
      const client = new CloudClient({ apiKey: 'k', apiSecret: 's', baseUrl: cloud.url });
      const expected = {
        sessionId: 'stt-1',
        service: 'stt',
        status: 'completed',
        roomName: 'call',
        identity: 'alice',
        webrtcSessionId: 'sess-1',
        createdAt: new Date('2030-01-01T00:00:05Z'),
        startedAt: new Date('2030-01-01T00:00:06Z'),
        endedAt: new Date('2030-01-01T00:01:06Z'),
        chargedMicrocredits: '4000',
        chargedUsd: '0.004',
        final: true,
        coveredByAddon: false,
      };
      assert.deepEqual(await client.getSession('stt-1'), expected);
      const list = await client.listSessions('my call', {
        since: new Date('2030-01-01T00:00:00Z'),
        limit: 10,
      });
      assert.deepEqual(list, {
        sessions: [expected],
        totalMicrocredits: '4000',
        totalUsd: '0.004',
      });
      assert.equal(
        cloud.requests[1].path,
        '/v1/sessions?room=my+call&since=2030-01-01T00%3A00%3A00.000Z&limit=10',
      );
      await assert.rejects(client.getSession('none'), {
        status: 404,
        code: 'session_not_found',
      });
    } finally {
      cloud.close();
    }
  });

  it('creates, extends and mints admin tokens with the hosted API shapes', async () => {
    const cloud = await startCloud((path) => {
      if (path === '/v1/webrtc/token') {
        return {
          status: 200,
          body: {
            session_id: 'sess-1',
            token: 'tok',
            ws_url: 'wss://node.example',
            fallback_urls: ['wss://node.example', 'wss://second.example'],
            region: 'Frankfurt',
            expires_at: '2030-01-01T00:00:00Z',
          },
        };
      }
      if (path === '/v1/webrtc/token/extend') {
        return {
          status: 200,
          body: {
            token: 'tok2',
            ws_url: 'wss://node.example',
            region: 'Frankfurt',
            new_expires_at: '2030-01-02T00:00:00Z',
          },
        };
      }
      if (path === '/v1/webrtc/admin-token') {
        return {
          status: 200,
          body: { token: 'admin', api_urls: null, expires_at: '2030-01-01T00:10:00Z' },
        };
      }
      return { status: 404, body: { error: 'not_found' } };
    });
    try {
      const client = new CloudClient({
        apiKey: 'key',
        apiSecret: 'secret',
        baseUrl: `${cloud.url}/`,
      });

      const token = await client.createToken({
        room: 'room1',
        identity: 'alice',
        name: 'Alice',
        metadata: '{"role":"host"}',
        ttl: '12h',
        clientIp: '203.0.113.5',
        webhookUrls: ['https://app.example/webhook'],
        grants: { canPublish: false, roomAdmin: true },
      });
      assert.deepEqual(token, {
        token: 'tok',
        wsUrl: 'wss://node.example',
        fallbackUrls: ['wss://node.example', 'wss://second.example'],
        sessionId: 'sess-1',
        region: 'Frankfurt',
        expiresAt: new Date('2030-01-01T00:00:00Z'),
      });
      assert.equal(cloud.requests[0].authorization, 'Bearer key:secret');
      assert.deepEqual(cloud.requests[0].body, {
        room_name: 'room1',
        identity: 'alice',
        duration_minutes: 720,
        name: 'Alice',
        metadata: '{"role":"host"}',
        client_ip: '203.0.113.5',
        webhook_urls: ['https://app.example/webhook'],
        grants: { can_publish: false, room_admin: true },
      });

      const minimal = await client.createToken({ room: 'room1', identity: 'bob' });
      assert.equal(minimal.sessionId, 'sess-1');
      assert.deepEqual(cloud.requests[1].body, {
        room_name: 'room1',
        identity: 'bob',
        duration_minutes: 360,
      });

      const extended = await client.extendToken('sess-1', '15m');
      assert.deepEqual(extended, {
        token: 'tok2',
        wsUrl: 'wss://node.example',
        fallbackUrls: ['wss://node.example'],
        region: 'Frankfurt',
        expiresAt: new Date('2030-01-02T00:00:00Z'),
      });
      assert.deepEqual(cloud.requests[2].body, { session_id: 'sess-1', additional_minutes: 15 });

      const admin = await client.adminToken('room1');
      assert.deepEqual(admin, {
        token: 'admin',
        apiUrls: [],
        expiresAt: new Date('2030-01-01T00:10:00Z'),
      });
      assert.deepEqual(cloud.requests[3].body, { room_name: 'room1' });
    } finally {
      cloud.close();
    }
  });

  it('maps errors to CloudApiError with the code and Retry-After', async () => {
    const cloud = await startCloud((_path, body) => {
      if (body.identity === 'poor') return { status: 402, body: { error: 'insufficient_balance' } };
      if (body.identity === 'wait') {
        return {
          status: 503,
          body: { error: 'nodes_unavailable' },
          headers: { 'Retry-After': '30' },
        };
      }
      return { status: 500, body: 'boom' };
    });
    try {
      const client = new CloudClient({ apiKey: 'key', apiSecret: 'secret', baseUrl: cloud.url });

      await assert.rejects(client.createToken({ room: 'r', identity: 'poor' }), {
        name: 'CloudApiError',
        status: 402,
        code: 'insufficient_balance',
        retryAfter: undefined,
      });
      await assert.rejects(client.createToken({ room: 'r', identity: 'wait' }), {
        status: 503,
        code: 'nodes_unavailable',
        retryAfter: 30,
      });
      const err = await client.createToken({ room: 'r', identity: 'x' }).catch((e) => e);
      assert.ok(err instanceof CloudApiError);
      assert.equal(err.code, 'http_500');
    } finally {
      cloud.close();
    }
  });
});
