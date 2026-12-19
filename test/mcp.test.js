import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';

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

test('stdio MCP transport advertises only the read-only device tools', async () => {
  const child = spawn(process.execPath, ['src/index.js'], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, GAGGIMATE_URL: 'http://127.0.0.1:1' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });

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

  const toolsResponse = waitForJsonRpc(child, 2);
  send(child, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  const result = await toolsResponse;
  assert.equal(result.error, undefined, stderr);
  assert.deepEqual(result.result.tools.map(tool => tool.name).sort(), [
    'get_machine_status', 'get_profile', 'list_profiles', 'list_recent_shots',
  ]);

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
});
