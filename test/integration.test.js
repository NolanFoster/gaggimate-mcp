import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { after, before, test } from 'node:test';
import { WebSocketServer } from 'ws';
import { GaggimateClient, MAX_RESPONSE_BYTES } from '../src/client.js';
import { parseRecentShotIndex } from '../src/shot-index.js';
import { parseTimeout, validateDeviceUrl } from '../src/security.js';
import { profileInputSchema } from '../src/profile-schema.js';
import { formatMachineStatus, formatModeChangeResult, formatProfile } from '../src/formatters.js';

let server;
let wsServer;
let client;
let port;
let wsMode = 'normal';
let oversizedChunksSent = 0;
let oversizedStreamClosedEarly = false;
const httpRequests = [];
let mockMachine = {
  m: 0,
  sys: { s: 'ready', m: '', c: 0 },
  p: 'Default',
  puid: 'profile-1',
  ct: 93.1,
  tt: 93,
  pr: 0.2,
  fl: 1.4,
  db: false,
  gact: 0,
  process: null,
  warn: [],
};
let recordedWsMessages = [];
let suppressPostChangeTelemetry = false;
let flipModeAfterConfirm = null;
let flipModeOnProfileSelect = null;

function resetMockMachine() {
  suppressPostChangeTelemetry = false;
  flipModeAfterConfirm = null;
  flipModeOnProfileSelect = null;
  mockMachine = {
    m: 0,
    sys: { s: 'ready', m: '', c: 0 },
    p: 'Default',
    puid: 'profile-1',
    ct: 93.1,
    tt: 93,
    pr: 0.2,
    fl: 1.4,
    db: false,
    gact: 0,
    process: null,
    warn: [],
  };
  recordedWsMessages = [];
}

function putCString(buffer, offset, length, value) {
  buffer.write(value, offset, length, 'utf8');
}

function shotIndexFixture() {
  const headerBytes = 32;
  const entryBytes = 128;
  const buffer = Buffer.alloc(headerBytes + entryBytes * 3);
  buffer.writeUInt32LE(0x58444953, 0);
  buffer.writeUInt16LE(2, 4);
  buffer.writeUInt16LE(entryBytes, 6);
  buffer.writeUInt32LE(3, 8);
  buffer.writeUInt32LE(4, 12);

  const entries = [
    { id: 1, timestamp: 1_700_000_001, name: 'Older', flags: 1 },
    { id: 2, timestamp: 1_700_000_003, name: 'Deleted', flags: 2 },
    { id: 3, timestamp: 1_700_000_002, name: 'Ethiopia Guji', flags: 5 },
  ];
  entries.forEach((entry, index) => {
    const offset = headerBytes + index * entryBytes;
    buffer.writeUInt32LE(entry.id, offset);
    buffer.writeUInt32LE(entry.timestamp, offset + 4);
    buffer.writeUInt32LE(30_250, offset + 8);
    buffer.writeUInt16LE(364, offset + 12);
    buffer.writeUInt8(4, offset + 14);
    buffer.writeUInt8(entry.flags, offset + 15);
    putCString(buffer, offset + 16, 32, 'profile-1');
    putCString(buffer, offset + 48, 48, entry.name);
    buffer.writeUInt16LE(925, offset + 96);
    buffer.writeUInt16LE(91, offset + 98);
    buffer.writeUInt16LE(315, offset + 100);
  });
  return buffer;
}

function shotLogFixture(id = 3) {
  const headerSize = 512;
  const sampleSize = 28;
  const sampleCount = 4;
  const buf = Buffer.alloc(headerSize + sampleCount * sampleSize);
  buf.writeUInt32LE(0x544f4853, 0);
  buf.writeUInt8(8, 4);
  buf.writeUInt8(sampleSize, 5);
  buf.writeUInt16LE(headerSize, 6);
  buf.writeUInt16LE(250, 8);
  buf.writeUInt32LE(0x1fff, 12);
  buf.writeUInt32LE(sampleCount, 16);
  buf.writeUInt32LE(30_250, 20);
  buf.writeUInt32LE(1_700_000_002, 24);
  putCString(buf, 28, 32, 'profile-1');
  putCString(buf, 60, 48, 'Ethiopia Guji');
  buf.writeUInt16LE(364, 108);
  buf.writeUInt16LE(0, 110);
  buf.writeUInt8(0, 112);
  buf.writeUInt8(9, 113);
  putCString(buf, 114, 25, 'Brew');
  buf.writeUInt8(1, 110 + 12 * 29);
  buf.writeUInt8(9, 110 + 12 * 29 + 1);
  for (let i = 0; i < sampleCount; i += 1) {
    let off = headerSize + i * sampleSize;
    buf.writeUInt32LE(i * 10_000, off); off += 4;
    buf.writeUInt16LE(930, off); off += 2;
    buf.writeUInt16LE(925, off); off += 2;
    buf.writeUInt16LE(90, off); off += 2;
    buf.writeUInt16LE(i === 2 ? 91 : 85, off); off += 2;
    buf.writeInt16LE(210, off); off += 2;
    buf.writeInt16LE(200, off); off += 2;
    buf.writeInt16LE(200, off); off += 2;
    buf.writeInt16LE(i >= 1 ? 180 : 0, off); off += 2;
    buf.writeUInt16LE(i >= 1 ? 120 * i : 0, off); off += 2;
    buf.writeUInt16LE(i >= 1 ? 120 * i : 0, off); off += 2;
    buf.writeUInt16LE(300, off); off += 2;
    buf.writeUInt16LE(0x0104, off);
  }
  return buf;
}

const storedNotes = new Map([
  ['3', { id: '3', rating: 4, beanType: 'Ethiopia Guji', doseIn: '18.0', unknownField: 'ignored' }],
]);

before(async () => {
  server = http.createServer((request, response) => {
    httpRequests.push({ method: request.method, url: request.url });
    if (request.url?.startsWith('/api/history/recent.bin') || request.url === '/api/history/index.bin') {
      response.writeHead(200, { 'content-type': 'application/octet-stream' });
      response.end(shotIndexFixture());
      return;
    }
    if (request.url === '/api/scales/info') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ connected: true, name: 'Bookoo', battery: 82, rssi: -55, savedName: 'Bookoo' }));
      return;
    }
    if (request.url === '/api/history/000003.slog') {
      response.writeHead(200, { 'content-type': 'application/octet-stream' });
      response.end(shotLogFixture(3));
      return;
    }
    if (request.url === '/oversized-content-length') {
      response.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': String(MAX_RESPONSE_BYTES + 1024),
      });
      response.end(Buffer.alloc(MAX_RESPONSE_BYTES + 1024));
      return;
    }
    if (request.url === '/oversized-stream') {
      oversizedChunksSent = 0;
      oversizedStreamClosedEarly = false;
      response.writeHead(200, { 'content-type': 'application/octet-stream' });
      const chunk = Buffer.alloc(16 * 1024);
      const timer = setInterval(() => {
        if (response.destroyed || response.writableEnded) {
          clearInterval(timer);
          return;
        }
        oversizedChunksSent += 1;
        response.write(chunk);
        if (oversizedChunksSent >= 64) {
          clearInterval(timer);
          response.end();
        }
      }, 5);
      response.on('close', () => {
        clearInterval(timer);
        if (oversizedChunksSent < 64) oversizedStreamClosedEarly = true;
      });
      return;
    }
    if (request.url === '/redirect') {
      response.writeHead(302, { location: '/api/history/recent.bin' });
      response.end();
      return;
    }
    response.writeHead(404).end();
  });
  wsServer = new WebSocketServer({ noServer: true, maxPayload: MAX_RESPONSE_BYTES });
  server.on('upgrade', (request, socket, head) => {
    if (request.url !== '/ws') return socket.destroy();
    wsServer.handleUpgrade(request, socket, head, ws => wsServer.emit('connection', ws, request));
  });
  wsServer.on('connection', socket => {
    if (wsMode === 'silent') return;

    if (wsMode === 'fast-telemetry') {
      socket.send(JSON.stringify({ tp: 'evt:status', sys: { s: 'ready', m: '', c: 0 }, p: 'Default' }));
      let tick = 0;
      const interval = setInterval(() => {
        if (socket.readyState !== socket.OPEN) {
          clearInterval(interval);
          return;
        }
        tick += 1;
        socket.send(JSON.stringify({ tp: 'evt:status', ct: 93 + tick * 0.1, tt: 93, pr: 9.0, fl: 2.1 }));
      }, 50);
      socket.once('close', () => clearInterval(interval));
      return;
    }

    socket.send(JSON.stringify({
      tp: 'evt:status',
      sys: mockMachine.sys,
      p: mockMachine.p,
      puid: mockMachine.puid,
      m: mockMachine.m,
      db: mockMachine.db,
      gact: mockMachine.gact,
      warn: mockMachine.warn,
    }));
    const initialTelemetryTimer = setTimeout(() => {
      if (socket.readyState === socket.OPEN) {
        socket.send(JSON.stringify({
          tp: 'evt:status',
          ct: mockMachine.ct,
          tt: mockMachine.tt,
          pr: mockMachine.pr,
          fl: mockMachine.fl,
          process: mockMachine.process,
        }));
      }
    }, 15);
    socket.once('close', () => clearTimeout(initialTelemetryTimer));
    socket.on('message', raw => {
      const message = JSON.parse(raw.toString());
      recordedWsMessages.push(message);
      if (message.tp === 'req:change-mode') {
        clearTimeout(initialTelemetryTimer);
        const nextMode = mockMachine.db && (message.mode === 2 || message.mode === 3) ? 1 : message.mode;
        mockMachine.m = nextMode;
        const nextTt = nextMode === 0 ? 0 : (nextMode === 2 ? 140 : (nextMode === 3 ? 88 : 93));
        mockMachine.tt = nextTt;
        socket.send(JSON.stringify({
          tp: 'evt:status',
          sys: mockMachine.sys,
          p: mockMachine.p,
          puid: mockMachine.puid,
          m: mockMachine.m,
          db: mockMachine.db,
          warn: mockMachine.warn,
        }));
        if (flipModeAfterConfirm !== null) {
          const overrideMode = flipModeAfterConfirm;
          setTimeout(() => {
            if (socket.readyState === socket.OPEN) {
              socket.send(JSON.stringify({ tp: 'evt:status', m: overrideMode }));
            }
          }, 10);
          setTimeout(() => {
            if (socket.readyState === socket.OPEN) {
              socket.send(JSON.stringify({ tp: 'evt:status', ct: 93.0, tt: 93, pr: 0, fl: 0 }));
            }
          }, 25);
        } else if (!suppressPostChangeTelemetry) {
          setTimeout(() => {
            if (socket.readyState === socket.OPEN) {
              socket.send(JSON.stringify({
                tp: 'evt:status',
                ct: mockMachine.ct,
                tt: nextTt,
                pr: 0,
                fl: 0,
              }));
            }
          }, 20);
        }
        return;
      }
      if (message.tp === 'req:profiles:list') {
        socket.send(JSON.stringify({ tp: 'res:profiles:list', rid: message.rid, profiles: [
          { id: 'profile-1', label: 'Default', utility: false },
          { id: 'descale', label: '[Utility] Descale', utility: true },
        ] }));
      }
      if (message.tp === 'req:profiles:load') {
        if (message.id === 'missing') {
          socket.send(JSON.stringify({ tp: 'res:profiles:load', rid: message.rid, error: 'Profile not found' }));
          return;
        }
        if (message.id === 'descale') {
          socket.send(JSON.stringify({ tp: 'res:profiles:load', rid: message.rid, profile: {
            id: 'descale', label: '[Utility] Descale', type: 'standard', temperature: 90, utility: true, phases: [],
          } }));
          return;
        }
        if (message.id === 'long-label') {
          socket.send(JSON.stringify({ tp: 'res:profiles:load', rid: message.rid, profile: {
            id: 'long-label',
            label: 'A'.repeat(64),
            type: 'standard',
            description: 'Max-length label',
            temperature: 93,
            dose: 0,
            utility: false,
            favorite: false,
            selected: false,
            phases: [{
              name: 'Extract',
              phase: 'brew',
              valve: 1,
              duration: 30,
              pump: { target: 'pressure', pressure: 9, flow: 0 },
            }],
          } }));
          return;
        }
        if (message.id === 'light-roast') {
          socket.send(JSON.stringify({ tp: 'res:profiles:load', rid: message.rid, profile: {
            id: 'light-roast',
            label: 'Light Roast',
            type: 'standard',
            description: 'High temp light roast',
            temperature: 95,
            utility: false,
            phases: [{
              name: 'Extract',
              phase: 'brew',
              valve: 1,
              duration: 30,
              pump: { target: 'pressure', pressure: 8, flow: 0 },
            }],
          } }));
          return;
        }
        socket.send(JSON.stringify({ tp: 'res:profiles:load', rid: message.rid, profile: {
          id: message.id,
          label: 'Default',
          type: 'standard',
          description: 'Base profile',
          temperature: 93,
          dose: 0,
          utility: false,
          favorite: true,
          selected: true,
          phases: [{
            name: 'Extract',
            phase: 'brew',
            valve: 1,
            duration: 30,
            temperature: 0,
            transition: { type: 'ease-out', target: 'volumetric', duration: 5, adaptive: true },
            pump: { target: 'pressure', pressure: 9, flow: 0 },
          }],
        } }));
      }
      if (message.tp === 'req:profiles:save') {
        const saved = { ...message.profile, id: message.profile.id || 'generated-1' };
        socket.send(JSON.stringify({ tp: 'res:profiles:save', rid: message.rid, profile: saved }));
      }
      if (message.tp === 'req:profiles:select') {
        if (message.id === 'missing') {
          socket.send(JSON.stringify({ tp: 'res:profiles:select', rid: message.rid, error: 'Profile not found' }));
          return;
        }
        mockMachine.puid = message.id;
        mockMachine.p = message.id === 'light-roast' ? 'Light Roast' : 'Default';
        if (message.id === 'light-roast') mockMachine.tt = 95;
        if (flipModeOnProfileSelect !== null) mockMachine.m = flipModeOnProfileSelect;
        socket.send(JSON.stringify({ tp: 'res:profiles:select', rid: message.rid }));
      }
      if (message.tp === 'req:profiles:favorite') {
        socket.send(JSON.stringify({ tp: 'res:profiles:favorite', rid: message.rid }));
      }
      if (message.tp === 'req:profiles:unfavorite') {
        socket.send(JSON.stringify({ tp: 'res:profiles:unfavorite', rid: message.rid }));
      }
      if (message.tp === 'req:profiles:reorder') {
        socket.send(JSON.stringify({ tp: 'res:profiles:reorder', rid: message.rid }));
      }
      if (message.tp === 'req:profiles:delete') {
        socket.send(JSON.stringify({ tp: 'res:profiles:delete', rid: message.rid }));
      }
      if (message.tp === 'req:history:notes:get') {
        socket.send(JSON.stringify({
          tp: 'res:history:notes:get',
          rid: message.rid,
          notes: storedNotes.get(String(message.id)) ?? null,
        }));
      }
      if (message.tp === 'req:history:notes:save') {
        storedNotes.set(String(message.id), message.notes);
        socket.send(JSON.stringify({ tp: 'res:history:notes:save', rid: message.rid, msg: 'Ok' }));
      }
      if (message.tp === 'req:ota-settings') {
        socket.send(JSON.stringify({
          tp: 'res:ota-settings',
          displayVersion: 'v1.8.0',
          controllerVersion: 'v1.8.0',
          latestVersion: 'v1.9.0',
          hardware: 'Gaggia Classic Pro',
          channel: 'release',
          displayUpdateAvailable: true,
          controllerUpdateAvailable: false,
          updating: false,
        }));
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  port = server.address().port;
  client = new GaggimateClient(validateDeviceUrl(`http://127.0.0.1:${port}`), 1000);
});

after(async () => {
  wsServer.close();
  server.close();
  await once(server, 'close');
});

test('status merges partial WebSocket status frames', async () => {
  wsMode = 'normal';
  const status = await client.getStatus();
  assert.equal(status.tp, 'evt:status');
  assert.equal(status.sys.s, 'ready');
  assert.equal(status.ct, 93.1);
  assert.equal(status.pr, 0.2);
});

test('status resolves within fixed collection window even when frames arrive faster than 250ms', async () => {
  wsMode = 'fast-telemetry';
  try {
    const start = Date.now();
    const status = await client.getStatus();
    const elapsedMs = Date.now() - start;
    assert.equal(status.tp, 'evt:status');
    assert.equal(status.sys.s, 'ready');
    assert.equal(status.pr, 9.0);
    assert.ok(elapsedMs < 700, `Expected fixed collection window, took ${elapsedMs}ms`);
  } finally {
    wsMode = 'normal';
  }
});

test('status times out with a clear error when no status frame arrives', async () => {
  wsMode = 'silent';
  const shortClient = new GaggimateClient(validateDeviceUrl(`http://127.0.0.1:${port}`), 200);
  try {
    await assert.rejects(() => shortClient.getStatus(), /Timed out waiting for GaggiMate status/);
  } finally {
    wsMode = 'normal';
  }
});

test('profile tools use correlated, read-only WebSocket requests and surface firmware errors', async () => {
  assert.deepEqual(await client.listProfiles(), [
    { id: 'profile-1', label: 'Default', utility: false },
    { id: 'descale', label: '[Utility] Descale', utility: true },
  ]);
  const profile = await client.getProfile('profile-1');
  assert.equal(profile.label, 'Default');
  assert.equal(profile.temperature, 93);
  await assert.rejects(() => client.getProfile('missing'), /Profile not found/);
});

test('profile write/delete methods handle create, update, organize, and protect utility profiles', async () => {
  const newProfile = {
    label: 'Test Lever',
    type: 'pro',
    description: 'Smooth decline',
    temperature: 93,
    dose: 18,
    phases: [
      {
        name: 'Preinfusion',
        phase: 'preinfusion',
        valve: 1,
        duration: 8,
        pump: { target: 'pressure', pressure: 3, flow: 0 },
        targets: [{ type: 'volumetric', operator: 'gte', value: 2 }],
      },
      {
        name: 'Extract',
        phase: 'brew',
        valve: 1,
        duration: 30,
        transition: { type: 'ease-out', duration: 6, adaptive: true },
        pump: { target: 'pressure', pressure: 8, flow: 0 },
        targets: [{ type: 'ratio', operator: 'gte', value: 2 }],
      },
    ],
  };

  const created = await client.saveProfile(newProfile);
  assert.equal(created.id, 'generated-1');
  assert.equal(created.label, 'Test Lever');

  const updated = await client.saveProfile({ ...newProfile, id: 'profile-1', label: 'Updated Lever' });
  assert.equal(updated.id, 'profile-1');
  assert.equal(updated.label, 'Updated Lever');

  await assert.rejects(() => client.saveProfile({ ...newProfile, utility: true }), /Refusing to create or modify utility profile/);
  await assert.rejects(() => client.saveProfile({ ...newProfile, id: 'descale' }), /Refusing to modify utility profile/);

  assert.deepEqual(await client.selectProfile('profile-1'), { ok: true, id: 'profile-1' });
  await assert.rejects(() => client.selectProfile('missing'), /Profile not found/);
  assert.deepEqual(await client.favoriteProfile('profile-1'), { ok: true, id: 'profile-1' });
  assert.deepEqual(await client.unfavoriteProfile('profile-1'), { ok: true, id: 'profile-1' });
  assert.deepEqual(await client.reorderProfiles(['profile-1', 'descale']), { ok: true, order: ['profile-1', 'descale'] });

  assert.deepEqual(await client.deleteProfile('profile-1'), { ok: true, deleted: 'profile-1' });
  await assert.rejects(() => client.deleteProfile('descale'), /Refusing to delete utility profile/);

  const patched = await client.upsertProfile(
    { id: 'profile-1', changes: { temperature: 94.5 }, select: true, favorite: true },
    candidate => profileInputSchema.parse(candidate),
  );
  assert.equal(patched.action, 'updated');
  assert.equal(patched.profile.temperature, 94.5);
  assert.equal(patched.profile.phases.length, 1);
  assert.equal(patched.profile.phases[0].transition.target, 'volumetric');
  assert.equal(patched.selected, true);
  assert.equal(patched.favorited, true);
  assert.equal('favorite' in patched.profile, false);
  assert.equal('selected' in patched.profile, false);
  assert.equal('dose' in patched.profile, false);

  const cloned = await client.upsertProfile(
    { cloneFromId: 'profile-1', changes: { temperature: 91 } },
    candidate => profileInputSchema.parse(candidate),
  );
  assert.equal(cloned.action, 'cloned');
  assert.equal(cloned.profile.id, 'generated-1');
  assert.equal(cloned.profile.label, 'Default (Copy)');
  assert.equal(cloned.profile.temperature, 91);
  assert.equal(cloned.profile.phases[0].transition.target, 'volumetric');

  const roundTrip = await client.upsertProfile(
    {
      profile: {
        ...newProfile,
        id: 'profile-1',
        dose: 0,
        favorite: true,
        selected: false,
      },
    },
    candidate => profileInputSchema.parse(candidate),
  );
  assert.equal(roundTrip.action, 'updated');
  assert.equal('favorite' in roundTrip.profile, false);
  assert.equal('selected' in roundTrip.profile, false);
  assert.equal('dose' in roundTrip.profile, false);

  const longClone = await client.upsertProfile(
    { cloneFromId: 'long-label' },
    candidate => profileInputSchema.parse(candidate),
  );
  assert.equal(longClone.action, 'cloned');
  assert.equal(longClone.profile.label.length, 64);
  assert.ok(longClone.profile.label.endsWith(' (Copy)'));

  await assert.rejects(
    () => client.upsertProfile({ cloneFromId: 'descale' }, candidate => candidate),
    /Refusing to clone utility profile/,
  );
});

test('recent shots reads and decodes the binary shot-index format', async () => {
  const result = await client.listRecentShots(3);
  assert.equal(result.version, 2);
  assert.equal(result.entries.length, 2);
  assert.equal(result.entries[0].id, '3');
  assert.equal(result.entries[0].profileName, 'Ethiopia Guji');
  assert.equal(result.entries[0].volumeMl, 36.4);
  assert.equal(result.entries[0].averageTemperatureC, 92.5);
  assert.equal(result.entries[0].maximumPressureBar, 9.1);
  assert.equal(result.entries[0].averageFlowMlPerSecond, 3.15);
  assert.deepEqual(httpRequests.at(-1), { method: 'GET', url: '/api/history/recent.bin?limit=3' });
});

test('httpGet enforces the 64 KiB body limit via content-length and while streaming', async () => {
  await assert.rejects(() => client.httpGet('/oversized-content-length'), /64 KiB safety limit/);
  await assert.rejects(() => client.httpGet('/oversized-stream'), /64 KiB safety limit/);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(oversizedStreamClosedEarly, true);
  assert.ok(oversizedChunksSent < 64, `Expected early stream abort, sent ${oversizedChunksSent} chunks`);
});

test('httpGet rejects redirects and non-OK responses', async () => {
  await assert.rejects(() => client.httpGet('/redirect'));
  await assert.rejects(() => client.httpGet('/missing'), /status 404/);
});

test('shot parser rejects malformed indexes and truncated data', () => {
  assert.throws(() => parseRecentShotIndex(Buffer.from('invalid')), /truncated/);
  const malformed = Buffer.alloc(32);
  assert.throws(() => parseRecentShotIndex(malformed), /magic/);
  const truncated = shotIndexFixture().subarray(0, 32);
  assert.throws(() => parseRecentShotIndex(truncated), /size mismatch/);
});

test('device URL validation allows LAN IPs and rejects remote or unsafe URLs', () => {
  assert.equal(validateDeviceUrl('http://192.168.1.20').hostname, '192.168.1.20');
  assert.equal(validateDeviceUrl('http://[fd00::1]').hostname, '[fd00::1]');
  assert.throws(() => validateDeviceUrl('http://8.8.8.8'), /private or link-local/);
  assert.throws(() => validateDeviceUrl('https://192.168.1.20'), /plain HTTP/);
  assert.throws(() => validateDeviceUrl('http://user:pass@192.168.1.20'), /credentials/);
  assert.throws(() => validateDeviceUrl('http://192.168.1.20/api'), /origin only/);
  assert.throws(() => validateDeviceUrl('http://example.local'), /private or link-local/);
});

test('timeout configuration is bounded', () => {
  assert.equal(parseTimeout(undefined), 5000);
  assert.equal(parseTimeout('1000'), 1000);
  assert.throws(() => parseTimeout('999'), /between 1000 and 30000/);
  assert.throws(() => parseTimeout('30001'), /between 1000 and 30000/);
});

test('firmware info and scale info read from WS and HTTP endpoints', async () => {
  const fw = await client.getFirmwareInfo();
  assert.equal(fw.displayVersion, 'v1.8.0');
  assert.equal(fw.displayUpdateAvailable, true);
  assert.equal(fw.hardware, 'Gaggia Classic Pro');

  const scale = await client.getScaleInfo();
  assert.equal(scale.connected, true);
  assert.equal(scale.name, 'Bookoo');
  assert.equal(scale.battery, 82);
});

test('shot log, notes merge/replace/auto-ratio, and full index methods work end-to-end', async () => {
  assert.equal(await client.getLatestShotId(), '3');
  const all = await client.listAllShots();
  assert.equal(all.entries.length, 2);

  const slog = await client.getShotLog('000003');
  assert.equal(slog.id, '3');
  assert.equal(slog.profile, 'Ethiopia Guji');
  assert.equal(slog.samples.length, 4);

  const merged = await client.saveShotNotes('3', { doseOut: '36.9', balanceTaste: 'balanced' }, { merge: true });
  assert.equal(merged.notes.beanType, 'Ethiopia Guji');
  assert.equal(merged.notes.doseIn, '18.0');
  assert.equal(merged.notes.ratio, '2.05');
  assert.equal('unknownField' in merged.notes, false);

  const clearedDose = await client.saveShotNotes('3', { doseOut: '' }, { merge: true });
  assert.equal('ratio' in clearedDose.notes, false);

  const replaced = await client.saveShotNotes('3', { rating: 5, notes: 'Clean finish' }, { merge: false });
  assert.equal(replaced.notes.rating, 5);
  assert.equal(replaced.notes.beanType, undefined);
});

test('formatMachineStatus preserves live volumetric weight and process progress', () => {
  const formatted = formatMachineStatus({
    tp: 'evt:status',
    sys: { s: 'ready', m: '', c: 0 },
    m: 1,
    p: 'Adaptive v2',
    puid: 'adapt',
    ct: 93.1,
    tt: 93,
    pr: 8.5,
    pt: 8.5,
    fl: 2.1,
    cw: 24.3,
    wl: 75,
    warn: [{ k: 'switch', l: 2, a: true }],
    process: { a: 1, s: 'brew', l: 'Extraction', e: 18500, tt: 'volumetric', pt: 36, pp: 24.1 },
  });
  assert.equal(formatted.data.weightGrams, 24.3);
  assert.equal(formatted.data.process.targetType, 'volumetric');
  assert.equal(formatted.data.process.phaseTarget, 36);
  assert.equal(formatted.data.process.phaseProgress, 24.1);
  assert.equal(formatted.data.activeWarnings[0].label, 'Steam switch active');
  assert.match(formatted.text, /Scale weight: 24\.3 g/);
  assert.match(formatted.text, /yield 24\.1 \/ 36 g/);
  assert.match(formatted.text, /Steam switch active/);
});

test('formatProfile describes non-instant ramps with zero transition duration', () => {
  const timeRamp = formatProfile({
    id: 'p1',
    label: 'Time Ramp',
    type: 'pro',
    description: '',
    temperature: 93,
    phases: [{
      name: 'Ramp',
      phase: 'brew',
      valve: 1,
      duration: 20,
      transition: { type: 'linear', target: 'time', duration: 0, adaptive: false },
      pump: { target: 'pressure', pressure: 9, flow: 0 },
    }],
  });
  assert.match(timeRamp.text, /ramp linear full phase \(20s\)/);

  const volRamp = formatProfile({
    id: 'p2',
    label: 'Vol Ramp',
    type: 'pro',
    description: '',
    temperature: 93,
    phases: [{
      name: 'Ramp',
      phase: 'brew',
      valve: 1,
      duration: 20,
      transition: { type: 'ease-out', target: 'volumetric', duration: 0, adaptive: true },
      pump: { target: 'pressure', pressure: 9, flow: 0 },
    }],
  });
  assert.match(volRamp.text, /ramp ease-out auto span from volumetric target \(volumetric, adaptive\)/);
});

test('setMode switches modes with telemetry wait, idempotency, profile selection, dual-boiler mapping, and safety guards', async () => {
  try {
    // 1. standby -> brew waits for mode + post-change telemetry
    resetMockMachine();
    mockMachine.m = 0;
    mockMachine.ct = 32.0;
    mockMachine.tt = 0;
    const wakeResult = await client.setMode('brew');
    assert.equal(wakeResult.changed, true);
    assert.equal(wakeResult.previousMode, 'standby');
    assert.equal(wakeResult.mode, 'brew');
    assert.equal(wakeResult.remappedByDualBoiler, false);
    assert.equal(wakeResult.profileSelected, false);
    assert.equal(wakeResult.status.tt, 93);
    assert.equal(recordedWsMessages.filter(m => m.tp === 'req:change-mode').length, 1);
    assert.equal(recordedWsMessages.find(m => m.tp === 'req:change-mode').mode, 1);
    const wakeFormatted = formatModeChangeResult(wakeResult);
    assert.equal(wakeFormatted.data.heatingState, 'heating');
    assert.match(wakeFormatted.text, /Standby → Brew/);
    assert.match(wakeFormatted.text, /32 °C \/ 93 °C target \(preheating\)/);

    // 2. Idempotent brew -> brew does not send req:change-mode
    recordedWsMessages = [];
    const sameResult = await client.setMode('brew');
    assert.equal(sameResult.changed, false);
    assert.equal(sameResult.previousMode, 'brew');
    assert.equal(sameResult.mode, 'brew');
    assert.equal(recordedWsMessages.filter(m => m.tp === 'req:change-mode').length, 0);
    const sameFormatted = formatModeChangeResult(sameResult);
    assert.match(sameFormatted.text, /Already in Brew Mode/);

    // 3. brew with non-utility profileId selects profile and switches mode
    resetMockMachine();
    mockMachine.m = 0;
    mockMachine.ct = 94.0;
    mockMachine.tt = 0;
    const withProfile = await client.setMode('brew', { profileId: 'light-roast' });
    assert.equal(withProfile.profileSelected, true);
    assert.equal(withProfile.changed, true);
    assert.equal(withProfile.status.puid, 'light-roast');
    assert.ok(recordedWsMessages.some(m => m.tp === 'req:profiles:select' && m.id === 'light-roast'));
    assert.ok(recordedWsMessages.some(m => m.tp === 'req:change-mode' && m.mode === 1));
    const profileFormatted = formatModeChangeResult(withProfile);
    assert.match(profileFormatted.text, /Selected profile: \*\*Light Roast\*\* \(`light-roast`\)/);

    // 4. brew -> brew with profileId refreshes status without sending req:change-mode
    resetMockMachine();
    mockMachine.m = 1;
    mockMachine.ct = 94.2;
    mockMachine.tt = 93;
    const refreshProfile = await client.setMode('brew', { profileId: 'light-roast' });
    assert.equal(refreshProfile.changed, false);
    assert.equal(refreshProfile.profileSelected, true);
    assert.equal(refreshProfile.status.puid, 'light-roast');
    assert.equal(refreshProfile.status.tt, 95);
    assert.equal(recordedWsMessages.filter(m => m.tp === 'req:change-mode').length, 0);
    assert.equal(formatModeChangeResult(refreshProfile).data.heatingState, 'at_temperature');

    // 5. Utility profileId rejected before selecting or changing mode
    resetMockMachine();
    mockMachine.m = 0;
    await assert.rejects(() => client.setMode('brew', { profileId: 'descale' }), /Refusing to select utility profile/);
    assert.equal(recordedWsMessages.filter(m => m.tp === 'req:profiles:select').length, 0);
    assert.equal(recordedWsMessages.filter(m => m.tp === 'req:change-mode').length, 0);

    // 6. Non-error warning (l: 1) does NOT block waking to brew
    resetMockMachine();
    mockMachine.m = 0;
    mockMachine.warn = [{ k: 'flush', l: 1, a: true }];
    const warnResult = await client.setMode('brew');
    assert.equal(warnResult.changed, true);
    assert.match(formatModeChangeResult(warnResult).text, /\[warning\] Flush recommended/);

    // 7. Error-level warning (l: 2) blocks waking to brew/steam/water, allows standby
    resetMockMachine();
    mockMachine.m = 0;
    mockMachine.warn = [{ k: 'water', l: 2, a: true }];
    await assert.rejects(() => client.setMode('brew'), /error-level warnings are active: water/);
    await assert.rejects(() => client.setMode('steam'), /error-level warnings are active: water/);
    await assert.rejects(() => client.setMode('water'), /error-level warnings are active: water/);
    assert.equal(recordedWsMessages.filter(m => m.tp === 'req:change-mode').length, 0);

    mockMachine.m = 1;
    const sleepResult = await client.setMode('standby');
    assert.equal(sleepResult.changed, true);
    assert.equal(sleepResult.mode, 'standby');
    assert.equal(formatModeChangeResult(sleepResult).data.heatingState, 'off');
    assert.match(formatModeChangeResult(sleepResult).text, /Heater: \*\*off\*\*/);

    // 8. Guardrails block when not ready, process active, or grinding active
    resetMockMachine();
    mockMachine.sys = { s: 'starting', m: 'Warming controller', c: 0 };
    await assert.rejects(() => client.setMode('brew'), /machine state is "starting".*Warming controller/);
    assert.equal(recordedWsMessages.filter(m => m.tp === 'req:change-mode').length, 0);

    resetMockMachine();
    mockMachine.process = { a: 1, s: 'brew', l: 'Extraction' };
    await assert.rejects(() => client.setMode('standby'), /process is active \(Extraction\)/);
    assert.equal(recordedWsMessages.filter(m => m.tp === 'req:change-mode').length, 0);

    resetMockMachine();
    mockMachine.gact = 1;
    await assert.rejects(() => client.setMode('brew'), /process is active \(Grinding\)/);
    assert.equal(recordedWsMessages.filter(m => m.tp === 'req:change-mode').length, 0);

    // 9. Dual-boiler water mode maps to brew (m: 1)
    resetMockMachine();
    mockMachine.m = 0;
    mockMachine.db = true;
    mockMachine.ct = 92.5;
    const dbResult = await client.setMode('water');
    assert.equal(dbResult.changed, true);
    assert.equal(dbResult.requestedMode, 'water');
    assert.equal(dbResult.mode, 'brew');
    assert.equal(dbResult.remappedByDualBoiler, true);
    assert.match(formatModeChangeResult(dbResult).text, /Dual-boiler machine mapped `water` to \*\*Brew\*\* mode/);

    // 10. Unsupported modes and profileId with non-brew rejected
    await assert.rejects(() => client.setMode('grind'), /Unsupported mode "grind"/);
    await assert.rejects(() => client.setMode('standby', { profileId: 'profile-1' }), /only be specified when switching to brew/);
    await assert.rejects(() => client.setMode('steam', { profileId: 'profile-1' }), /only be specified when switching to brew/);

    // 10b. Steam preheat, leaving armed SteamProcess, blocking brew/water processes, dual-boiler steam remap
    resetMockMachine();
    mockMachine.m = 0;
    mockMachine.ct = 93.0;
    mockMachine.tt = 0;
    const steamResult = await client.setMode('steam');
    assert.equal(steamResult.changed, true);
    assert.equal(steamResult.mode, 'steam');
    assert.equal(steamResult.status.tt, 140);
    assert.equal(formatModeChangeResult(steamResult).data.heatingState, 'heating');

    resetMockMachine();
    mockMachine.m = 2;
    mockMachine.ct = 140.0;
    mockMachine.tt = 140;
    mockMachine.process = { a: 1 };
    const exitSteamToBrew = await client.setMode('brew');
    assert.equal(exitSteamToBrew.changed, true);
    assert.equal(exitSteamToBrew.previousMode, 'steam');
    assert.equal(exitSteamToBrew.mode, 'brew');
    assert.equal(formatModeChangeResult(exitSteamToBrew).data.heatingState, 'cooling');

    resetMockMachine();
    mockMachine.m = 2;
    mockMachine.process = { a: 1 };
    const exitSteamToStandby = await client.setMode('standby');
    assert.equal(exitSteamToStandby.changed, true);
    assert.equal(exitSteamToStandby.mode, 'standby');

    resetMockMachine();
    mockMachine.m = 2;
    mockMachine.process = { a: 1, s: 'brew', l: 'Flush' };
    await assert.rejects(() => client.setMode('standby'), /process is active \(Flush\)/);
    assert.equal(recordedWsMessages.filter(m => m.tp === 'req:change-mode').length, 0);

    resetMockMachine();
    mockMachine.m = 3;
    mockMachine.process = { a: 1 };
    await assert.rejects(() => client.setMode('standby'), /process is active/);
    assert.equal(recordedWsMessages.filter(m => m.tp === 'req:change-mode').length, 0);

    resetMockMachine();
    mockMachine.m = 0;
    mockMachine.db = true;
    mockMachine.ct = 92.5;
    const dbSteamResult = await client.setMode('steam');
    assert.equal(dbSteamResult.changed, true);
    assert.equal(dbSteamResult.requestedMode, 'steam');
    assert.equal(dbSteamResult.mode, 'brew');
    assert.equal(dbSteamResult.remappedByDualBoiler, true);
    assert.match(formatModeChangeResult(dbSteamResult).text, /Dual-boiler machine mapped `steam` to \*\*Brew\*\* mode/);

    // 11. Stale pre-change telemetry is cleared when post-change telemetry times out
    resetMockMachine();
    mockMachine.m = 1;
    mockMachine.ct = 93.0;
    mockMachine.tt = 93;
    suppressPostChangeTelemetry = true;
    const staleResult = await client.setMode('water');
    assert.equal(staleResult.changed, true);
    assert.equal(staleResult.mode, 'water');
    assert.equal(staleResult.status.ct, undefined);
    assert.equal(staleResult.status.tt, undefined);
    const staleFormatted = formatModeChangeResult(staleResult);
    assert.equal(staleFormatted.data.heatingState, 'unknown');
    assert.equal(staleFormatted.data.temperatureC, null);
    assert.equal(staleFormatted.data.targetTemperatureC, null);
    assert.doesNotMatch(staleFormatted.text, /93 °C|at temperature|preheating|cooling/);

    // 12. Over-target boiler temperature reports cooling, not at_temperature
    const coolingFormatted = formatModeChangeResult({
      changed: true,
      requestedMode: 'brew',
      mode: 'brew',
      previousMode: 'steam',
      remappedByDualBoiler: false,
      profileSelected: false,
      status: { m: 1, ct: 140.0, tt: 93.0, p: 'Default', puid: 'profile-1' },
    });
    assert.equal(coolingFormatted.data.heatingState, 'cooling');
    assert.match(coolingFormatted.text, /140 °C \/ 93 °C target \(cooling\)/);

    const exactToleranceLow = formatModeChangeResult({
      changed: false,
      requestedMode: 'brew',
      mode: 'brew',
      previousMode: 'brew',
      remappedByDualBoiler: false,
      profileSelected: false,
      status: { m: 1, ct: 91.5, tt: 93.0 },
    });
    assert.equal(exactToleranceLow.data.heatingState, 'at_temperature');

    const exactToleranceHigh = formatModeChangeResult({
      changed: false,
      requestedMode: 'brew',
      mode: 'brew',
      previousMode: 'brew',
      remappedByDualBoiler: false,
      profileSelected: false,
      status: { m: 1, ct: 94.5, tt: 93.0 },
    });
    assert.equal(exactToleranceHigh.data.heatingState, 'at_temperature');

    // 13. Mode flipped away during post-confirmation window invalidates confirmation
    resetMockMachine();
    mockMachine.m = 1;
    flipModeAfterConfirm = 1;
    await assert.rejects(() => client.setMode('standby'), /Timed out waiting for GaggiMate to switch to standby mode/);

    // 14. Mode flipped to standby during profile selection triggers guarded, confirmed transition
    resetMockMachine();
    mockMachine.m = 1;
    mockMachine.ct = 94.0;
    mockMachine.tt = 93;
    flipModeOnProfileSelect = 0;
    const flippedDuringSelect = await client.setMode('brew', { profileId: 'light-roast' });
    assert.equal(flippedDuringSelect.changed, true);
    assert.equal(flippedDuringSelect.previousMode, 'standby');
    assert.equal(flippedDuringSelect.mode, 'brew');
    assert.equal(flippedDuringSelect.profileSelected, true);
    assert.equal(flippedDuringSelect.status.m, 1);
    assert.equal(flippedDuringSelect.status.puid, 'light-roast');
    assert.equal(recordedWsMessages.filter(m => m.tp === 'req:change-mode' && m.mode === 1).length, 1);
  } finally {
    resetMockMachine();
  }
});
