import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import { after, before, test } from 'node:test';
import { WebSocketServer } from 'ws';
import { createTargetResolver, parseConfiguredTarget } from '../src/resolver.js';

let mockServer;
let wsServer;
let mockPort;
let mcpChild;
let mcpPort;
let mcpBaseUrl;
let mcpStderr = '';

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

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHealth(url, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/healthz`);
      if (res.ok) return;
    } catch {
      // Server not ready yet
    }
    await new Promise(r => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for ${url}/healthz. stderr:\n${mcpStderr}`);
}

async function mcpPost(body, accept = 'application/json, text/event-stream') {
  const res = await fetch(`${mcpBaseUrl}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept,
    },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  return { status: res.status, headers: res.headers, json };
}

before(async () => {
  mockServer = http.createServer((req, res) => {
    if (req.url?.startsWith('/api/history/recent.bin')) {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(shotIndexFixture());
      return;
    }
    res.writeHead(404);
    res.end();
  });
  wsServer = new WebSocketServer({ server: mockServer, path: '/ws' });
  wsServer.on('connection', socket => {
    setTimeout(() => {
      if (socket.readyState === 1) {
        socket.send(JSON.stringify({ tp: 'evt:status', sys: { s: 'ready' }, m: 0 }));
        socket.send(JSON.stringify({ tp: 'evt:status', ct: 93.2, tt: 93, pr: 0.1, fl: 0 }));
      }
    }, 15);
    socket.on('message', raw => {
      const message = JSON.parse(raw.toString());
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
          profile: { id: message.id, label: 'Default', type: 'standard', temperature: 93, phases: [] },
        }));
      }
    });
  });

  mockServer.listen(0, '127.0.0.1');
  await once(mockServer, 'listening');
  mockPort = mockServer.address().port;

  mcpPort = await getFreePort();
  mcpBaseUrl = `http://127.0.0.1:${mcpPort}`;

  mcpChild = spawn(process.execPath, ['src/http.js'], {
    cwd: new URL('..', import.meta.url),
    env: {
      ...process.env,
      GAGGIMATE_URL: `http://127.0.0.1:${mockPort}`,
      GAGGIMATE_TIMEOUT_MS: '2000',
      HOST: '127.0.0.1',
      PORT: String(mcpPort),
      MCP_PATH: '/mcp,/mcp/gaggimate',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  mcpChild.stderr.on('data', chunk => { mcpStderr += chunk.toString(); });
  await waitForHealth(mcpBaseUrl);
});

after(async () => {
  if (mcpChild && mcpChild.exitCode === null) {
    const exited = once(mcpChild, 'exit');
    mcpChild.kill('SIGTERM');
    const [code] = await exited;
    assert.equal(code, 0, `Expected clean SIGTERM exit, got ${code}. stderr:\n${mcpStderr}`);
  }
  if (wsServer) wsServer.close();
  if (mockServer) {
    mockServer.close();
    await once(mockServer, 'close');
  }
});

test('resolver accepts private IPs, localhost, and LAN hostnames, rejects unsafe targets', () => {
  assert.equal(parseConfiguredTarget('http://192.168.1.50').kind, 'static');
  assert.equal(parseConfiguredTarget('http://localhost:8080').kind, 'static');
  assert.deepEqual(parseConfiguredTarget('http://gaggimate.local'), {
    kind: 'hostname',
    hostname: 'gaggimate.local',
    port: '',
    display: 'http://gaggimate.local',
  });
  assert.equal(parseConfiguredTarget('http://gaggimate').kind, 'hostname');

  assert.throws(() => parseConfiguredTarget('http://example.com'));
  assert.throws(() => parseConfiguredTarget('https://gaggimate.local'));
  assert.throws(() => parseConfiguredTarget('http://gaggimate.local/api'));
  assert.throws(() => parseConfiguredTarget('http://user:pass@gaggimate.local'));
  assert.throws(() => parseConfiguredTarget('http://gaggimate.local?x=1'));
});

test('resolver falls back to bare router DNS and mDNS, validates private IP, and supports invalidation', async () => {
  const calls = [];
  let currentIp = '192.168.1.50';
  const bareDnsResolver = createTargetResolver('http://gaggimate.local', {
    lookupFn: async name => {
      calls.push(`dns:${name}`);
      return name === 'gaggimate' ? currentIp : null;
    },
    mdnsFn: async () => null,
  });

  const first = await bareDnsResolver.resolve();
  assert.equal(first.origin, 'http://192.168.1.50');
  const cached = await bareDnsResolver.resolve();
  assert.equal(cached.origin, 'http://192.168.1.50');
  assert.equal(calls.length, 2); // gaggimate.local + gaggimate only once

  currentIp = '192.168.1.51';
  bareDnsResolver.invalidate();
  const afterInvalidate = await bareDnsResolver.resolve();
  assert.equal(afterInvalidate.origin, 'http://192.168.1.51');

  const mdnsResolver = createTargetResolver('http://gaggimate.local', {
    lookupFn: async () => null,
    mdnsFn: async name => (name === 'gaggimate.local' ? '192.168.1.50' : null),
  });
  assert.equal((await mdnsResolver.resolve()).origin, 'http://192.168.1.50');

  const publicIpResolver = createTargetResolver('http://gaggimate.local', {
    lookupFn: async () => '8.8.8.8',
    mdnsFn: async () => null,
  });
  await assert.rejects(() => publicIpResolver.resolve(), /private or link-local IP/);
});

test('healthz, routing, and HTTP methods behave correctly', async () => {
  const health = await fetch(`${mcpBaseUrl}/healthz`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: 'ok' });

  const getMcp = await fetch(`${mcpBaseUrl}/mcp`, { method: 'GET' });
  assert.equal(getMcp.status, 405);

  const deleteMcp = await fetch(`${mcpBaseUrl}/mcp`, { method: 'DELETE' });
  assert.equal(deleteMcp.status, 204);

  const wrongPath = await fetch(`${mcpBaseUrl}/wrong`, { method: 'POST' });
  assert.equal(wrongPath.status, 404);

  const aliasPath = await fetch(`${mcpBaseUrl}/mcp/gaggimate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/list', params: {} }),
  });
  assert.equal(aliasPath.status, 200);
  const aliasJson = await aliasPath.json();
  assert.equal(aliasJson.result.tools.length, 12);
});

test('invalid JSON returns 400 JSON-RPC parse error', async () => {
  const res = await fetch(`${mcpBaseUrl}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{not-json',
  });
  assert.equal(res.status, 400);
  const json = await res.json();
  assert.equal(json.error?.code, -32700);
});

test('Streamable HTTP MCP lists and executes read-only tools with full and JSON-only Accept headers', async () => {
  const initRes = await mcpPost({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'gaggimate-http-test', version: '1.0.0' },
    },
  });
  assert.equal(initRes.status, 200, mcpStderr);
  assert.equal(initRes.json.error, undefined, mcpStderr);
  assert.equal(initRes.json.result.serverInfo.name, 'gaggimate-mcp');

  const toolsRes = await mcpPost(
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    'application/json',
  );
  assert.equal(toolsRes.status, 200, mcpStderr);
  assert.equal(toolsRes.json.error, undefined, mcpStderr);
  assert.deepEqual(toolsRes.json.result.tools.map(t => t.name).sort(), [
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
  ]);
  const byName = Object.fromEntries(toolsRes.json.result.tools.map(t => [t.name, t]));
  for (const name of ['analyze_shot', 'get_machine_info', 'get_machine_status', 'get_profile', 'list_profiles', 'list_recent_shots', 'search_shots']) {
    assert.equal(byName[name].annotations?.readOnlyHint, true);
    assert.equal(byName[name].annotations?.destructiveHint, false);
  }
  assert.equal(byName.set_machine_mode.annotations?.readOnlyHint, false);
  assert.equal(byName.set_machine_mode.annotations?.destructiveHint, false);
  assert.equal(byName.set_machine_mode.annotations?.idempotentHint, true);
  assert.equal(byName.upsert_profile.annotations?.readOnlyHint, false);
  assert.equal(byName.manage_profile.annotations?.idempotentHint, true);
  assert.equal(byName.delete_profile.annotations?.destructiveHint, true);

  const statusRes = await mcpPost({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'get_machine_status', arguments: {} },
  });
  assert.equal(statusRes.status, 200);
  assert.notEqual(statusRes.json.result?.isError, true);
  assert.match(statusRes.json.result.content[0].text, /GaggiMate Status: ready/);
  assert.equal(statusRes.json.result.structuredContent.state, 'ready');
  assert.equal(statusRes.json.result.structuredContent.temperatureC, 93.2);

  const listProfilesRes = await mcpPost({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'list_profiles', arguments: {} },
  });
  assert.equal(listProfilesRes.status, 200);
  assert.deepEqual(listProfilesRes.json.result.structuredContent.brewProfiles, [
    { id: 'profile-1', label: 'Default', utility: false },
  ]);

  const getProfileRes = await mcpPost({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: { name: 'get_profile', arguments: { id: 'profile-1' } },
  });
  assert.equal(getProfileRes.status, 200);
  assert.equal(getProfileRes.json.result.structuredContent.temperature, 93);

  const invalidProfileRes = await mcpPost({
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: { name: 'get_profile', arguments: { id: '../bad' } },
  });
  assert.ok(invalidProfileRes.json.error || invalidProfileRes.json.result?.isError);

  const shotsRes = await mcpPost({
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: { name: 'list_recent_shots', arguments: { limit: 1 } },
  });
  assert.equal(shotsRes.status, 200);
  assert.match(shotsRes.json.result.content[0].text, /Turbo Bloom/);
  assert.equal(shotsRes.json.result.structuredContent.version, 1);
  assert.equal(shotsRes.json.result.structuredContent.entries.length, 1);
  assert.equal(shotsRes.json.result.structuredContent.entries[0].id, '11');
});

test('MCP_AUTH_TOKEN enforces constant-time Bearer auth on MCP routes while keeping /healthz open', async () => {
  const token = '0123456789abcdef0123456789abcdef';
  const authPort = await getFreePort();
  const authUrl = `http://127.0.0.1:${authPort}`;
  const child = spawn(process.execPath, ['src/http.js'], {
    cwd: new URL('..', import.meta.url),
    env: {
      ...process.env,
      GAGGIMATE_URL: `http://127.0.0.1:${mockPort}`,
      GAGGIMATE_TIMEOUT_MS: '2000',
      HOST: '127.0.0.1',
      PORT: String(authPort),
      MCP_AUTH_TOKEN: token,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    await waitForHealth(authUrl);

    const health = await fetch(`${authUrl}/healthz`);
    assert.equal(health.status, 200);

    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    const missingAuth = await fetch(`${authUrl}/mcp/gaggimate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body,
    });
    assert.equal(missingAuth.status, 401);
    assert.equal(missingAuth.headers.get('www-authenticate'), 'Bearer realm="gaggimate-mcp"');

    const wrongAuth = await fetch(`${authUrl}/mcp/gaggimate`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        authorization: 'Bearer wrong-token-0123456789abcdef',
      },
      body,
    });
    assert.equal(wrongAuth.status, 401);

    const validAuth = await fetch(`${authUrl}/mcp/gaggimate`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        authorization: `Bearer ${token}`,
      },
      body,
    });
    assert.equal(validAuth.status, 200);
    const json = await validAuth.json();
    assert.equal(json.result.tools.length, 12);
  } finally {
    if (child.exitCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      await exited;
    }
  }
});

test('MCP_AUTH_TOKEN shorter than 16 characters fails fast on startup', async () => {
  const shortPort = await getFreePort();
  const child = spawn(process.execPath, ['src/http.js'], {
    cwd: new URL('..', import.meta.url),
    env: {
      ...process.env,
      GAGGIMATE_URL: `http://127.0.0.1:${mockPort}`,
      HOST: '127.0.0.1',
      PORT: String(shortPort),
      MCP_AUTH_TOKEN: 'short',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });
  const [code] = await once(child, 'exit');
  assert.notEqual(code, 0);
  assert.match(stderr, /MCP_AUTH_TOKEN must be at least 16 characters/);
});
