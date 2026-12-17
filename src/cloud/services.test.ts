import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import http from 'http';
import type { AddressInfo } from 'net';

import { CloudClient } from '../CloudClient';
import { CloudApiError } from './http';
import { ModerationSocket, ModerationStream } from './moderationStream';

type Recorded = {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  json?: unknown;
  form?: FormData;
};

type Answer = { status: number; body: unknown; headers?: Record<string, string>; raw?: Buffer };

/** A stub of the cloud: records each request, parsing JSON and multipart bodies, and answers. */
function startCloud(answer: (req: Recorded) => Answer) {
  const requests: Recorded[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', async () => {
      const raw = Buffer.concat(chunks);
      const type = req.headers['content-type'] ?? '';
      const recorded: Recorded = { method: req.method!, path: req.url!, headers: req.headers };
      if (type.startsWith('application/json')) recorded.json = JSON.parse(raw.toString());
      if (type.startsWith('multipart/form-data')) {
        recorded.form = await new Response(raw, { headers: { 'content-type': type } }).formData();
      }
      requests.push(recorded);
      const out = answer(recorded);
      if (out.raw) {
        res.writeHead(out.status, { 'Content-Type': 'audio/wav' });
        res.end(out.raw);
        return;
      }
      res.writeHead(out.status, { 'Content-Type': 'application/json', ...(out.headers ?? {}) });
      res.end(JSON.stringify(out.body));
    });
  });
  return new Promise<{ client: CloudClient; url: string; requests: Recorded[]; close: () => void }>(
    (resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const { port } = server.address() as AddressInfo;
        const url = `http://127.0.0.1:${port}`;
        resolve({
          client: new CloudClient({ apiKey: 'key', apiSecret: 'secret', baseUrl: url }),
          url,
          requests,
          close: () => server.close(),
        });
      });
    },
  );
}

const moderationBody = {
  id: 'mod-1',
  kind: 'moderation-audio',
  status: 'completed',
  charged_microcredits: '4000',
  result: {
    policy: 'text_safety',
    policy_version: 'content-screen-v2',
    evaluated_categories: ['sexual_content', 'violence'],
    decision: 'pass',
    evidence: { model: 'Shieldstral', yes_probability: 0.01, calibrated: false, score_type: 'p' },
    transcript: 'hello',
    language: 'en',
    usage: { audio_samples: 16000, sample_rate: 16000 },
  },
};

describe('CloudClient speech sessions', () => {
  it('creates and extends STT and TTS sessions', async () => {
    const cloud = await startCloud((req) => {
      switch (req.path) {
        case '/v1/stt/session':
        case '/v1/tts/session':
          return {
            status: 200,
            body: {
              session_id: 's1',
              token: 'key1',
              server_url: 'https://speech.example',
              ...(req.path === '/v1/stt/session'
                ? { stream_url: 'wss://speech.example/v1/stream' }
                : {}),
              expires_at: '2030-01-01T00:00:00Z',
            },
          };
        case '/v1/stt/session/extend':
          return { status: 200, body: { token: 'key2', new_expires_at: '2030-01-01T01:00:00Z' } };
        default:
          return {
            status: 200,
            body: { token: 'key3', max_characters: 3000, new_expires_at: '2030-01-01T02:00:00Z' },
          };
      }
    });
    try {
      const stt = await cloud.client.stt.createSession({
        duration: '30m',
        language: 'en',
        webrtcSessionId: 'w1',
      });
      assert.deepEqual(stt, {
        sessionId: 's1',
        token: 'key1',
        serverUrl: 'https://speech.example',
        streamUrl: 'wss://speech.example/v1/stream',
        expiresAt: new Date('2030-01-01T00:00:00Z'),
      });
      assert.equal(cloud.requests[0].headers.authorization, 'Bearer key:secret');
      assert.deepEqual(cloud.requests[0].json, {
        duration_minutes: 30,
        language: 'en',
        webrtc_session_id: 'w1',
      });

      assert.deepEqual(await cloud.client.stt.extend('s1', 600), {
        token: 'key2',
        expiresAt: new Date('2030-01-01T01:00:00Z'),
      });
      assert.deepEqual(cloud.requests[1].json, { session_id: 's1', additional_minutes: 10 });

      // A cloud without stream_url: the address is built from server_url.
      const tts = await cloud.client.tts.createSession({ maxCharacters: 1000, voice: 'af_heart' });
      assert.equal(tts.streamUrl, 'https://speech.example/v1/stream');
      assert.deepEqual(cloud.requests[2].json, { max_characters: 1000, voice: 'af_heart' });

      assert.deepEqual(await cloud.client.tts.extend('s1', 2000), {
        token: 'key3',
        maxCharacters: 3000,
        expiresAt: new Date('2030-01-01T02:00:00Z'),
      });
      assert.deepEqual(cloud.requests[3].json, { session_id: 's1', additional_characters: 2000 });
    } finally {
      cloud.close();
    }
  });
});

describe('CloudClient file jobs', () => {
  it('uploads a transcription and maps the result to camelCase', async () => {
    const job = {
      id: 'job 1',
      status: 'completed',
      duration_seconds: 2.5,
      result: {
        text: 'hi there',
        language: 'en',
        segments: [{ start: 0, end: 1, speaker: 'SPEAKER_00', text: 'hi there' }],
        media: { sample_count: 40000, sample_rate: 16000, channels: 1, duration_seconds: 2.5 },
        speaker_segments: [{ start: 0, end: 1, speaker: 'SPEAKER_00' }],
        timing_type: 'segment',
      },
    };
    const cloud = await startCloud((req) => ({
      status: req.method === 'POST' ? 202 : 200,
      body: req.method === 'POST' ? { id: 'job 1', status: 'queued' } : job,
    }));
    try {
      const created = await cloud.client.transcriptions.create({
        file: Buffer.from('RIFF....'),
        idempotencyKey: 'upload:1',
        filename: 'call.wav',
        language: 'en',
        diarize: false,
      });
      assert.deepEqual(created, { id: 'job 1', status: 'queued' });
      const upload = cloud.requests[0];
      assert.equal(upload.path, '/v1/transcriptions/jobs');
      assert.equal(upload.headers['idempotency-key'], 'upload:1');
      const file = upload.form!.get('file') as File;
      assert.equal(file.name, 'call.wav');
      assert.equal(await file.text(), 'RIFF....');
      assert.equal(upload.form!.get('language'), 'en');
      assert.equal(upload.form!.get('diarize'), 'false');

      const got = await cloud.client.transcriptions.get('job 1');
      assert.equal(cloud.requests[1].path, '/v1/transcriptions/jobs/job%201');
      assert.equal(got.durationSeconds, 2.5);
      assert.deepEqual(got.result!.media, {
        sampleCount: 40000,
        sampleRate: 16000,
        channels: 1,
        durationSeconds: 2.5,
      });
      assert.deepEqual(got.result!.speakerSegments, [{ start: 0, end: 1, speaker: 'SPEAKER_00' }]);
      assert.equal(got.result!.timingType, 'segment');

      await cloud.client.transcriptions.delete('job 1');
      assert.equal(cloud.requests[2].method, 'DELETE');
    } finally {
      cloud.close();
    }
  });

  it('creates, reads and downloads a WAV', async () => {
    const cloud = await startCloud((req) => {
      if (req.path.endsWith('/audio')) return { status: 200, body: null, raw: Buffer.from('WAVE') };
      return {
        status: req.method === 'POST' ? 202 : 200,
        body: {
          id: 'wav1',
          status: 'completed',
          characters: 5,
          result: {
            characters: 5,
            sample_rate: 48000,
            channels: 1,
            encoding: 'pcm_s16le',
            samples: 48000,
            bytes: 96044,
            sha256: 'abc',
            watermark: false,
          },
        },
      };
    });
    try {
      await cloud.client.wav.create({
        text: 'Hello',
        idempotencyKey: 'wav-1',
        voice: 'af_heart',
        inputFormat: 'ssml',
        watermark: false,
      });
      assert.deepEqual(cloud.requests[0].json, {
        text: 'Hello',
        voice: 'af_heart',
        input_format: 'ssml',
        watermark: false,
      });
      assert.equal(cloud.requests[0].headers['idempotency-key'], 'wav-1');

      const job = await cloud.client.wav.get('wav1');
      assert.equal(job.result!.sampleRate, 48000);

      const audio = await cloud.client.wav.download('wav1');
      assert.equal(Buffer.from(await audio.arrayBuffer()).toString(), 'WAVE');
      assert.equal(cloud.requests[2].path, '/v1/tts/jobs/wav1/audio');
    } finally {
      cloud.close();
    }
  });
});

describe('CloudClient requests', () => {
  it('translates, including a request still running', async () => {
    const cloud = await startCloud((req) =>
      req.method === 'POST'
        ? {
            status: 202,
            body: { id: 't1', kind: 'translation', status: 'running', charged_microcredits: '0' },
            headers: { 'Retry-After': '1' },
          }
        : {
            status: 200,
            body: {
              id: 't1',
              kind: 'translation',
              status: 'completed',
              charged_microcredits: '25',
              result: {
                translated_text: 'Hola',
                source: 'auto',
                target: 'es',
                detected_language: { language: 'en', confidence: 0.9 },
                usage: { characters: 5, output_tokens: 3 },
              },
            },
          },
    );
    try {
      const running = await cloud.client.translate({
        q: 'Hello',
        target: 'es',
        idempotencyKey: 't-1',
      });
      assert.equal(running.status, 'running');
      assert.deepEqual(cloud.requests[0].json, { q: 'Hello', target: 'es' });
      assert.equal(cloud.requests[0].headers['idempotency-key'], 't-1');

      const done = await cloud.client.getTranslation('t1');
      assert.deepEqual(done.result, {
        translatedText: 'Hola',
        source: 'auto',
        target: 'es',
        detectedLanguage: { language: 'en', confidence: 0.9 },
        usage: { characters: 5, outputTokens: 3 },
      });
      assert.equal(done.chargedMicrocredits, '25');
    } finally {
      cloud.close();
    }
  });

  it('sends vision and moderation media as multipart with the room link', async () => {
    const cloud = await startCloud((req) => {
      if (req.path === '/v1/vision/snapshot') {
        return {
          status: 200,
          body: {
            id: 'v1',
            kind: 'vision',
            status: 'completed',
            charged_microcredits: '1000',
            result: {
              request_id: 'v1',
              answer: 'A cat',
              model: 'm',
              generated_tokens: 3,
              prompt_tokens: 10,
              finish_reason: 'stop',
              output_token_limit_reached: false,
              usage: { completed_snapshots: 1 },
            },
          },
        };
      }
      return { status: 200, body: moderationBody };
    });
    try {
      const vision = await cloud.client.vision.snapshot({
        image: Buffer.from([1, 2, 3]),
        idempotencyKey: 'v-1',
        question: 'What is it?',
        source: 'screen',
        webrtcSessionId: 'w1',
      });
      assert.equal(vision.result!.answer, 'A cat');
      assert.equal(vision.result!.outputTokenLimitReached, false);
      const form = cloud.requests[0].form!;
      assert.equal((form.get('image') as File).size, 3);
      assert.equal(form.get('question'), 'What is it?');
      assert.equal(form.get('source'), 'screen');
      assert.equal(form.get('session_id'), 'w1');

      const audio = await cloud.client.moderation.audio({
        audio: new Blob([new Uint8Array(4)]),
        idempotencyKey: 'm-1',
        language: 'en',
      });
      assert.equal(audio.result!.evidence.yesProbability, 0.01);
      assert.deepEqual(audio.result!.usage, { audioSamples: 16000, sampleRate: 16000 });
      assert.equal(cloud.requests[1].path, '/v1/moderation/audio');
      assert.equal(cloud.requests[1].form!.get('language'), 'en');
      assert.equal(cloud.requests[1].form!.has('session_id'), false);

      await cloud.client.moderation.videoFrame({
        image: Buffer.from([9]),
        idempotencyKey: 'm-2',
        webrtcSessionId: 'w1',
      });
      assert.equal(cloud.requests[2].path, '/v1/moderation/video-frame');
      assert.equal(cloud.requests[2].form!.get('session_id'), 'w1');
      assert.equal((cloud.requests[2].form!.get('image') as File).size, 1);
    } finally {
      cloud.close();
    }
  });

  it('checks idempotency keys before sending anything', async () => {
    const cloud = await startCloud(() => ({ status: 200, body: {} }));
    try {
      await assert.rejects(
        cloud.client.translate({ q: 'x', target: 'es', idempotencyKey: 'has space' }),
        /idempotencyKey/,
      );
      await assert.rejects(
        cloud.client.transcriptions.create({ file: Buffer.from('a'), idempotencyKey: '' }),
        /idempotencyKey/,
      );
      // File jobs take any printable ASCII; requests do not take a colon.
      await assert.rejects(
        cloud.client.moderation.videoFrame({ image: Buffer.from('a'), idempotencyKey: 'a:b' }),
        /idempotencyKey/,
      );
      assert.equal(cloud.requests.length, 0);
    } finally {
      cloud.close();
    }
  });

  it('keeps the backend detail of a rejected input', async () => {
    const detail = {
      code: 'UNSUPPORTED_TAG',
      message: 'Unsupported element: emphasis',
      position: 13,
    };
    const cloud = await startCloud(() => ({
      status: 422,
      body: { error: 'backend_rejected', detail },
    }));
    try {
      await assert.rejects(
        cloud.client.wav.create({
          text: '<speak>Hello <emphasis>world</emphasis></speak>',
          inputFormat: 'ssml',
          idempotencyKey: 'k',
        }),
        { status: 422, code: 'backend_rejected', detail },
      );
      await assert.rejects(cloud.client.vision.get('v1'), { detail });
    } finally {
      cloud.close();
    }
  });

  it('maps errors with the code, Retry-After and the id', async () => {
    const cloud = await startCloud((req) =>
      req.path === '/v1/transcriptions/jobs'
        ? { status: 402, body: { error: 'insufficient_balance', id: 'job-9' } }
        : {
            status: 429,
            body: { error: 'inference_capacity' },
            headers: { 'Retry-After': '1' },
          },
    );
    try {
      const err = await cloud.client.transcriptions
        .create({ file: Buffer.from('a'), idempotencyKey: 'k' })
        .catch((e) => e);
      assert.ok(err instanceof CloudApiError);
      assert.equal(err.status, 402);
      assert.equal(err.code, 'insufficient_balance');
      assert.equal(err.id, 'job-9');
      await assert.rejects(cloud.client.vision.get('v1'), {
        status: 429,
        code: 'inference_capacity',
        retryAfter: 1,
      });
    } finally {
      cloud.close();
    }
  });
});

/** A socket that plays the server side of dtelecom.moderation.v1 from a script. */
class FakeSocket implements ModerationSocket {
  sent: (string | ArrayBuffer)[] = [];

  closed = false;

  private listeners: Record<string, ((event: unknown) => void)[]> = {};

  constructor(private readonly onSend: (socket: FakeSocket, data: string | ArrayBuffer) => void) {
    setTimeout(() => this.emit('open', {}), 0);
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    (this.listeners[type] ??= []).push(listener);
  }

  send(data: string | ArrayBuffer): void {
    this.sent.push(data);
    this.onSend(this, data);
  }

  close(): void {
    this.closed = true;
  }

  reply(value: unknown): void {
    setTimeout(() => this.emit('message', { data: JSON.stringify(value) }), 0);
  }

  emit(type: string, event: unknown): void {
    (this.listeners[type] ?? []).forEach((listener) => listener(event));
  }
}

describe('Moderation stream', () => {
  it('gets a ticket with the WebSocket URL and limits', async () => {
    const cloud = await startCloud(() => ({
      status: 200,
      body: {
        token: 'ticket',
        websocket_path: '/v1/moderation/stream',
        expires_at: '2030-01-01T00:10:00Z',
        protocol: 'dtelecom.moderation.v1',
        max_inflight: 1,
        audio_format: 'pcm_s16le',
        sample_rate: 16000,
        channels: 1,
        max_audio_seconds: 30,
      },
    }));
    try {
      const ticket = await cloud.client.moderation.streamTicket();
      assert.deepEqual(ticket, {
        token: 'ticket',
        websocketUrl: `${cloud.url.replace('http:', 'ws:')}/v1/moderation/stream`,
        expiresAt: new Date('2030-01-01T00:10:00Z'),
        protocol: 'dtelecom.moderation.v1',
        maxInflight: 1,
        audioFormat: 'pcm_s16le',
        sampleRate: 16000,
        channels: 1,
        maxAudioSeconds: 30,
      });
      assert.equal(cloud.requests[0].method, 'POST');
      assert.equal(cloud.requests[0].path, '/v1/moderation/streams');
    } finally {
      cloud.close();
    }
  });

  const ticket = {
    token: 'ticket',
    websocketUrl: 'wss://cloud.example/v1/moderation/stream',
    expiresAt: new Date(),
    protocol: 'dtelecom.moderation.v1',
    maxInflight: 1,
    audioFormat: 'pcm_s16le',
    sampleRate: 16000,
    channels: 1,
    maxAudioSeconds: 30,
  };

  it('authenticates, then sends one item at a time and maps results and errors', async () => {
    let metadata: { id: string } | undefined;
    const socket = new FakeSocket((self, data) => {
      if (typeof data !== 'string') {
        assert.ok(metadata);
        self.reply(
          metadata.id === 'bad'
            ? { type: 'error', id: 'bad', http_status: 402, error: 'insufficient_balance' }
            : { type: 'result', id: metadata.id, request: moderationBody },
        );
        return;
      }
      const value = JSON.parse(data);
      if (value.type === 'auth') {
        assert.equal(value.token, 'ticket');
        self.reply({ type: 'ready', protocol: 'dtelecom.moderation.v1', max_inflight: 1 });
      } else {
        metadata = value;
      }
    });
    const stream = await ModerationStream.connect(ticket, (url) => {
      assert.equal(url, ticket.websocketUrl);
      return socket;
    });

    const first = stream.sendAudio('a-1', Buffer.alloc(32000));
    await assert.rejects(stream.sendAudio('a-2', Buffer.alloc(2)), /previous/);
    const result = await first;
    assert.equal(result.result!.transcript, 'hello');
    assert.deepEqual(metadata, { id: 'a-1', kind: 'audio', language: 'en' });

    await assert.rejects(stream.sendVideoFrame('bad', Buffer.from([1])), {
      name: 'CloudApiError',
      status: 402,
      code: 'insufficient_balance',
      id: 'bad',
    });
    await assert.rejects(stream.sendAudio('odd', Buffer.alloc(3)), /invalid moderation media/);

    stream.close();
    assert.equal(socket.closed, true);
    await assert.rejects(stream.sendAudio('late', Buffer.alloc(2)), /closed/);
  });

  it('rejects a connection the server refuses', async () => {
    const socket = new FakeSocket((self, data) => {
      if (typeof data === 'string' && JSON.parse(data).type === 'auth') {
        self.reply({ type: 'error', error: 'invalid_token' });
      }
    });
    await assert.rejects(
      ModerationStream.connect(ticket, () => socket),
      /invalid_token/,
    );
    assert.equal(socket.closed, true);
  });
});
