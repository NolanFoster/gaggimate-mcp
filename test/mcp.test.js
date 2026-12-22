import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import { after, before, test } from 'node:test';
import { WebSocketServer } from 'ws';

let server;
let wsServer;
let port;

function shotIndexFixture() {
  const headerBytes = 32;
  const entryBytes = 128;
  const buffer = Buffer.alloc(headerBytes + entryBytes * 2);
  buffer.writeUInt32LE(0x58444953, 0);
  buffer.writeUInt16LE(1, 4);
  buffer.writeUInt16LE(entryBytes, 6);
  buffer.writeUInt32LE(2, 8);
  buffer.writeUInt32LE(3, 12);

  const entries = [
    { id: 10, timestamp: 1_700_000_010, name: 'Morning Espresso', flags: 1 },
    { id: 11, timestamp: 1_700_000_020, name: 'Turbo Bloom', flags: 5 },
  ];
  entries.forEach((entry, index) => {
    const offset = headerBytes + index * entryBytes;
    buffer.writeUInt32LE(entry.id, offset);
    buffer.writeUInt32LE(entry.timestamp, offset + 4);
    buffer.writeUInt32LE(28_000, offset + 8);
    buffer.writeUInt16LE(380, offset + 12);
    buffer.writeUInt8(5, offset + 14);
    buffer.writeUInt8(entry.flags, offset + 15);
    buffer.write('profile-1', offset + 16, 32, 'utf8');
    buffer.write(entry.name, offset + 48, 48, 'utf8');
    buffer.writeUInt16LE(930, offset + 96);
    buffer.writeUInt16LE(90, offset + 98);
    buffer.writeUInt16LE(250, offset + 100);
  });
  return buffer;
}

function waitForJsonRpc(child, id, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    let buffered = '';
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for MCP response ${id}`));
    }, timeoutMs);
    const onData = chunk => {
      buffered += chunk.toString();
      let newline;
      while ((newline = buffered.indexOf('\n')) !== -1) {
        const line = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        if (!line.trim()) continue;
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (message.id === id) {
          cleanup();
          resolve(message);
          return;
        }
      }
    };
    const onError = error => { cleanup(); reject(error); };
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout.off('data', onData);
      child.off('error', onError);
    };
    child.stdout.on('data', onData);
    child.once('error', onError);
  });
}

function send(child, message) {
  child.stdin.write(`${JSON.stringify(message)}\n`);
}

function shotLogFixture() {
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
  buf.writeUInt32LE(28_000, 20);
  buf.writeUInt32LE(1_700_000_020, 24);
  buf.write('profile-1', 28, 32, 'utf8');
  buf.write('Turbo Bloom', 60, 48, 'utf8');
  buf.writeUInt16LE(380, 108);
  buf.writeUInt16LE(0, 110);
  buf.writeUInt8(0, 112);
  buf.writeUInt8(9, 113);
  buf.write('Brew', 114, 25, 'utf8');
  buf.writeUInt8(1, 110 + 12 * 29);
  buf.writeUInt8(9, 110 + 12 * 29 + 1);
  for (let i = 0; i < sampleCount; i += 1) {
    let off = headerSize + i * sampleSize;
    buf.writeUInt32LE(i * 9_000, off); off += 4;
    buf.writeUInt16LE(930, off); off += 2;
    buf.writeUInt16LE(930, off); off += 2;
    buf.writeUInt16LE(90, off); off += 2;
    buf.writeUInt16LE(90, off); off += 2;
    buf.writeInt16LE(250, off); off += 2;
    buf.writeInt16LE(250, off); off += 2;
    buf.writeInt16LE(200, off); off += 2;
    buf.writeInt16LE(i >= 1 ? 180 : 0, off); off += 2;
    buf.writeUInt16LE(i >= 1 ? 125 * i : 0, off); off += 2;
    buf.writeUInt16LE(i >= 1 ? 125 * i : 0, off); off += 2;
    buf.writeUInt16LE(300, off); off += 2;
    buf.writeUInt16LE(0x0104, off);
  }
  return buf;
}

const mockNotes = new Map();
let mockMode = 0;

before(async () => {
  server = http.createServer((request, response) => {
    if (request.url?.startsWith('/api/history/recent.bin') || request.url === '/api/history/index.bin') {
      response.writeHead(200, { 'content-type': 'application/octet-stream' });
      response.end(shotIndexFixture());
      return;
    }
    if (request.url === '/api/history/000011.slog') {
      response.writeHead(200, { 'content-type': 'application/octet-stream' });
      response.end(shotLogFixture());
      return;
    }
    response.writeHead(404).end();
  });
  wsServer = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  server.on('upgrade', (request, socket, head) => {
    if (request.url !== '/ws') return socket.destroy();
    wsServer.handleUpgrade(request, socket, head, ws => wsServer.emit('connection', ws, request));
  });
  wsServer.on('connection', socket => {
    socket.send(JSON.stringify({ tp: 'evt:status', sys: { s: 'ready', m: '', c: 0 }, p: 'Default', puid: 'profile-1', m: mockMode }));
    const initialTelemetryTimer = setTimeout(() => {
      if (socket.readyState === socket.OPEN) {
        socket.send(JSON.stringify({ tp: 'evt:status', ct: 93.2, tt: mockMode === 0 ? 0 : 93, pr: 0.1, fl: 0 }));
      }
    }, 15);
    socket.once('close', () => clearTimeout(initialTelemetryTimer));
    socket.on('message', raw => {
      const message = JSON.parse(raw.toString());
      if (message.tp === 'req:change-mode') {
        clearTimeout(initialTelemetryTimer);
        mockMode = message.mode;
        const nextTt = mockMode === 0 ? 0 : (mockMode === 2 ? 140 : (mockMode === 3 ? 88 : 93));
        socket.send(JSON.stringify({ tp: 'evt:status', sys: { s: 'ready', m: '', c: 0 }, p: 'Default', puid: 'profile-1', m: mockMode }));
        setTimeout(() => {
          if (socket.readyState === socket.OPEN) {
            socket.send(JSON.stringify({ tp: 'evt:status', ct: 35.0, tt: nextTt, pr: 0, fl: 0 }));
          }
        }, 15);
      }
      if (message.tp === 'req:profiles:list') {
        socket.send(JSON.stringify({
          tp: 'res:profiles:list',
          rid: message.rid,
          profiles: [{ id: 'profile-1', label: 'Default', utility: false }],
        }));
      }
      if (message.tp === 'req:profiles:load') {
        socket.send(JSON.stringify({
          tp: 'res:profiles:load',
          rid: message.rid,
          profile: {
            id: message.id,
            label: 'Default',
            type: 'standard',
            description: 'House espresso',
            temperature: 93,
            utility: false,
            phases: [{
              name: 'Extract',
              phase: 'brew',
              valve: 1,
              duration: 30,
              pump: { target: 'pressure', pressure: 9, flow: 0 },
            }],
          },
        }));
      }
      if (message.tp === 'req:profiles:save') {
        socket.send(JSON.stringify({
          tp: 'res:profiles:save',
          rid: message.rid,
          profile: { ...message.profile, id: message.profile.id || 'created-1' },
        }));
      }
      if (message.tp === 'req:profiles:select') {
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
          notes: mockNotes.get(String(message.id)) ?? null,
        }));
      }
      if (message.tp === 'req:history:notes:save') {
        mockNotes.set(String(message.id), message.notes);
        socket.send(JSON.stringify({ tp: 'res:history:notes:save', rid: message.rid, msg: 'Ok' }));
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  port = server.address().port;
});

after(async () => {
  wsServer.close();
  server.close();
  await once(server, 'close');
});

test('stdio MCP transport lists and executes read-only device tools end-to-end', async () => {
  const child = spawn(process.execPath, ['src/index.js'], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, GAGGIMATE_URL: `http://127.0.0.1:${port}`, GAGGIMATE_TIMEOUT_MS: '2000' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });
  try {

  const initialized = waitForJsonRpc(child, 1);
  send(child, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'gaggimate-mcp-test', version: '1.0.0' },
    },
  });
  const initResponse = await initialized;
  assert.equal(initResponse.error, undefined, stderr);
  assert.equal(initResponse.result.serverInfo.name, 'gaggimate-mcp');
  send(child, { jsonrpc: '2.0', method: 'notifications/initialized' });

  const toolsListPromise = waitForJsonRpc(child, 2);
  send(child, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  const toolsList = await toolsListPromise;
  assert.equal(toolsList.error, undefined, stderr);
  const expectedTools = [
    'analyze_shot',
    'delete_profile',
    'get_machine_info',
    'get_machine_status',
    'get_profile',
    'list_profiles',
    'list_recent_shots',
    'log_shot_notes',
    'manage_profile',
    'search_shots',
    'set_machine_mode',
    'upsert_profile',
  ];
  assert.deepEqual(toolsList.result.tools.map(tool => tool.name).sort(), expectedTools);
  const byName = Object.fromEntries(toolsList.result.tools.map(t => [t.name, t]));
  for (const name of ['analyze_shot', 'get_machine_info', 'get_machine_status', 'get_profile', 'list_profiles', 'list_recent_shots', 'search_shots']) {
    assert.equal(byName[name].annotations?.readOnlyHint, true);
    assert.equal(byName[name].annotations?.destructiveHint, false);
  }
  assert.equal(byName.set_machine_mode.annotations?.readOnlyHint, false);
  assert.equal(byName.set_machine_mode.annotations?.destructiveHint, false);
  assert.equal(byName.set_machine_mode.annotations?.idempotentHint, true);
  assert.equal(byName.log_shot_notes.annotations?.readOnlyHint, false);
  assert.equal(byName.log_shot_notes.annotations?.idempotentHint, true);
  assert.equal(byName.upsert_profile.annotations?.readOnlyHint, false);
  assert.equal(byName.upsert_profile.annotations?.destructiveHint, false);
  assert.equal(byName.manage_profile.annotations?.readOnlyHint, false);
  assert.equal(byName.manage_profile.annotations?.idempotentHint, true);
  assert.equal(byName.delete_profile.annotations?.readOnlyHint, false);
  assert.equal(byName.delete_profile.annotations?.destructiveHint, true);

  const statusPromise = waitForJsonRpc(child, 3);
  send(child, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_machine_status', arguments: {} } });
  const statusCall = await statusPromise;
  assert.equal(statusCall.error, undefined, stderr);
  assert.notEqual(statusCall.result.isError, true);
  assert.match(statusCall.result.content[0].text, /GaggiMate Status: ready/);
  assert.match(statusCall.result.content[0].text, /93\.2 °C/);
  assert.equal(statusCall.result.structuredContent.state, 'ready');
  assert.equal(statusCall.result.structuredContent.temperatureC, 93.2);

  const listProfilesPromise = waitForJsonRpc(child, 4);
  send(child, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'list_profiles', arguments: {} } });
  const listProfilesCall = await listProfilesPromise;
  assert.equal(listProfilesCall.error, undefined, stderr);
  assert.match(listProfilesCall.result.content[0].text, /Brew profiles \(1\)/);
  assert.deepEqual(listProfilesCall.result.structuredContent.brewProfiles, [
    { id: 'profile-1', label: 'Default', utility: false },
  ]);

  const getProfilePromise = waitForJsonRpc(child, 5);
  send(child, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'get_profile', arguments: { id: 'profile-1' } } });
  const getProfileCall = await getProfilePromise;
  assert.equal(getProfileCall.error, undefined, stderr);
  assert.match(getProfileCall.result.content[0].text, /pressure 9 bar/);
  assert.equal(getProfileCall.result.structuredContent.temperature, 93);

  const invalidProfilePromise = waitForJsonRpc(child, 6);
  send(child, { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'get_profile', arguments: { id: '../bad' } } });
  const invalidProfileCall = await invalidProfilePromise;
  assert.ok(invalidProfileCall.error || invalidProfileCall.result?.isError);

  const shotsPromise = waitForJsonRpc(child, 7);
  send(child, { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'list_recent_shots', arguments: { limit: 1 } } });
  const shotsCall = await shotsPromise;
  assert.equal(shotsCall.error, undefined, stderr);
  assert.match(shotsCall.result.content[0].text, /Turbo Bloom/);
  assert.equal(shotsCall.result.structuredContent.version, 1);
  assert.equal(shotsCall.result.structuredContent.entries.length, 1);
  assert.equal(shotsCall.result.structuredContent.entries[0].id, '11');

  const savePromise = waitForJsonRpc(child, 8);
  send(child, {
    jsonrpc: '2.0',
    id: 8,
    method: 'tools/call',
    params: {
      name: 'upsert_profile',
      arguments: {
        profile: {
          label: 'Morning Lever',
          type: 'pro',
          temperature: 93,
          phases: [{
            name: 'Extract',
            phase: 'brew',
            valve: 1,
            duration: 30,
            pump: { target: 'pressure', pressure: 8, flow: 0 },
          }],
        },
        select: true,
      },
    },
  });
  const saveCall = await savePromise;
  assert.equal(saveCall.error, undefined, stderr);
  assert.notEqual(saveCall.result.isError, true);
  assert.match(saveCall.result.content[0].text, /Created profile:/);
  assert.match(saveCall.result.content[0].text, /Set as active profile/);
  assert.equal(saveCall.result.structuredContent.profile.id, 'created-1');
  assert.equal(saveCall.result.structuredContent.action, 'created');

  const clonePromise = waitForJsonRpc(child, 9);
  send(child, {
    jsonrpc: '2.0',
    id: 9,
    method: 'tools/call',
    params: {
      name: 'upsert_profile',
      arguments: {
        cloneFromId: 'profile-1',
        changes: { label: 'Hotter Default', temperature: 95 },
      },
    },
  });
  const cloneCall = await clonePromise;
  assert.equal(cloneCall.error, undefined, stderr);
  assert.notEqual(cloneCall.result.isError, true);
  assert.equal(cloneCall.result.structuredContent.action, 'cloned');
  assert.equal(cloneCall.result.structuredContent.profile.temperature, 95);

  const badSavePromise = waitForJsonRpc(child, 10);
  send(child, {
    jsonrpc: '2.0',
    id: 10,
    method: 'tools/call',
    params: {
      name: 'upsert_profile',
      arguments: {
        profile: {
          label: 'Bad Target',
          type: 'pro',
          temperature: 93,
          phases: [{
            name: 'Extract',
            phase: 'brew',
            valve: 1,
            duration: 30,
            pump: 100,
            targets: [{ type: 'weight', operator: 'gte', value: 36 }],
          }],
        },
      },
    },
  });
  const badSaveCall = await badSavePromise;
  assert.ok(badSaveCall.error || badSaveCall.result?.isError);

  const managePromise = waitForJsonRpc(child, 11);
  send(child, {
    jsonrpc: '2.0',
    id: 11,
    method: 'tools/call',
    params: { name: 'manage_profile', arguments: { action: 'favorite', id: 'profile-1' } },
  });
  const manageCall = await managePromise;
  assert.equal(manageCall.error, undefined, stderr);
  assert.match(manageCall.result.content[0].text, /Added profile `profile-1` to favorites/);

  const badManagePromise = waitForJsonRpc(child, 12);
  send(child, {
    jsonrpc: '2.0',
    id: 12,
    method: 'tools/call',
    params: { name: 'manage_profile', arguments: { action: 'reorder' } },
  });
  const badManageCall = await badManagePromise;
  assert.ok(badManageCall.error || badManageCall.result?.isError);

  const searchPromise = waitForJsonRpc(child, 13);
  send(child, {
    jsonrpc: '2.0',
    id: 13,
    method: 'tools/call',
    params: { name: 'search_shots', arguments: { profileName: 'turbo' } },
  });
  const searchCall = await searchPromise;
  assert.equal(searchCall.error, undefined, stderr);
  assert.match(searchCall.result.content[0].text, /Turbo Bloom/);
  assert.equal(searchCall.result.structuredContent.totalMatched, 1);

  const notesPromise = waitForJsonRpc(child, 14);
  send(child, {
    jsonrpc: '2.0',
    id: 14,
    method: 'tools/call',
    params: {
      name: 'log_shot_notes',
      arguments: { doseIn: '18.0', doseOut: '38.0', rating: 5, balanceTaste: 'balanced', notes: 'Sweet syrupy shot' },
    },
  });
  const notesCall = await notesPromise;
  assert.equal(notesCall.error, undefined, stderr);
  assert.match(notesCall.result.content[0].text, /shot #11/);
  assert.equal(notesCall.result.structuredContent.notes.ratio, '2.11');

  const analyzePromise = waitForJsonRpc(child, 15);
  send(child, {
    jsonrpc: '2.0',
    id: 15,
    method: 'tools/call',
    params: { name: 'analyze_shot', arguments: { includeCurve: true } },
  });
  const analyzeCall = await analyzePromise;
  assert.equal(analyzeCall.error, undefined, stderr);
  assert.match(analyzeCall.result.content[0].text, /Shot #11 — Turbo Bloom/);
  assert.match(analyzeCall.result.content[0].text, /Sweet syrupy shot/);
  assert.equal(analyzeCall.result.structuredContent.curve.length, 4);

  const setModePromise = waitForJsonRpc(child, 16);
  send(child, {
    jsonrpc: '2.0',
    id: 16,
    method: 'tools/call',
    params: { name: 'set_machine_mode', arguments: { mode: 'brew', profileId: 'profile-1' } },
  });
  const setModeCall = await setModePromise;
  assert.equal(setModeCall.error, undefined, stderr);
  assert.notEqual(setModeCall.result.isError, true);
  assert.match(setModeCall.result.content[0].text, /Standby → Brew/);
  assert.equal(setModeCall.result.structuredContent.mode, 'brew');
  assert.equal(setModeCall.result.structuredContent.profileSelected, true);
  assert.equal(setModeCall.result.structuredContent.heatingState, 'heating');

  const badModeProfilePromise = waitForJsonRpc(child, 17);
  send(child, {
    jsonrpc: '2.0',
    id: 17,
    method: 'tools/call',
    params: { name: 'set_machine_mode', arguments: { mode: 'standby', profileId: 'profile-1' } },
  });
  const badModeProfileCall = await badModeProfilePromise;
  assert.ok(badModeProfileCall.error || badModeProfileCall.result?.isError);

  const steamModePromise = waitForJsonRpc(child, 18);
  send(child, {
    jsonrpc: '2.0',
    id: 18,
    method: 'tools/call',
    params: { name: 'set_machine_mode', arguments: { mode: 'steam' } },
  });
  const steamModeCall = await steamModePromise;
  assert.equal(steamModeCall.error, undefined, stderr);
  assert.notEqual(steamModeCall.result.isError, true);
  assert.equal(steamModeCall.result.structuredContent.mode, 'steam');
  assert.equal(steamModeCall.result.structuredContent.targetTemperatureC, 140);

  const badSteamProfilePromise = waitForJsonRpc(child, 19);
  send(child, {
    jsonrpc: '2.0',
    id: 19,
    method: 'tools/call',
    params: { name: 'set_machine_mode', arguments: { mode: 'steam', profileId: 'profile-1' } },
  });
  const badSteamProfileCall = await badSteamProfilePromise;
  assert.ok(badSteamProfileCall.error || badSteamProfileCall.result?.isError);

  const badModeGrindPromise = waitForJsonRpc(child, 20);
  send(child, {
    jsonrpc: '2.0',
    id: 20,
    method: 'tools/call',
    params: { name: 'set_machine_mode', arguments: { mode: 'grind' } },
  });
  const badModeGrindCall = await badModeGrindPromise;
  assert.ok(badModeGrindCall.error || badModeGrindCall.result?.isError);

  const exited = once(child, 'exit');
  child.stdin.end();
  let exitTimer;
  const exitResult = await Promise.race([
    exited,
    new Promise((_, reject) => {
      exitTimer = setTimeout(() => reject(new Error(`MCP process did not exit cleanly: ${stderr}`)), 3000);
    }),
  ]).finally(() => clearTimeout(exitTimer));
  assert.equal(exitResult[0], 0);
  } finally {
    if (child.exitCode === null) child.kill();
  }
});
