// Resolve the installed package in the isolated consumer, never the source tree.
const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const cases = require('./wire.json');
const consumer = createRequire(path.join(process.cwd(), 'package.json'));
const models = '@dtelecom/server-sdk-js/proto/livekit_models';
assert.ok(consumer.resolve(models).startsWith(path.join(process.cwd(), 'node_modules') + path.sep));
const { Room, ParticipantInfo } = consumer(models);
for (const name of ['room', 'participant', 'local']) {
  const { hex, ...expected } = cases[name];
  const codec = name === 'room' ? Room : ParticipantInfo;
  const message = codec.decode(Buffer.from(hex, 'hex'));
  for (const [field, value] of Object.entries(expected)) {
    assert.equal(message[field], value, name + '.' + field);
  }
  assert.equal(Buffer.from(codec.encode(message).finish()).toString('hex'), hex);
}
console.log('Installed server SDK passed all dTelecom wire vectors');
