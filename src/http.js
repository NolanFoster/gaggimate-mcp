import http from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { createTargetResolver } from './resolver.js';
import { GaggimateClient } from './client.js';
import { parseTimeout } from './security.js';

const MAX_BODY_BYTES = 1024 * 1024; // 1 MiB

function parsePort(value) {
  if (value === undefined || value === '') return 8095;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be an integer between 1 and 65535');
  }
  return port;
}

function normalizeMcpPath(value) {
  const raw = (value ?? '/mcp').trim();
  if (!raw) return '/mcp';
  return raw.startsWith('/') ? raw : `/${raw}`;
}

const resolver = createTargetResolver(process.env.GAGGIMATE_URL ?? '');
const timeoutMs = parseTimeout(process.env.GAGGIMATE_TIMEOUT_MS);
const port = parsePort(process.env.PORT);
const host = process.env.HOST || '0.0.0.0';
const mcpPath = normalizeMcpPath(process.env.MCP_PATH);

async function withClient(fn) {
  const url = await resolver.resolve();
  try {
    return await fn(new GaggimateClient(url, timeoutMs));
  } catch (err) {
    resolver.invalidate();
    throw err;
  }
}

const asText = value => ({ content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] });
const readOnlyAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

function createMcpServer() {
  const server = new McpServer({ name: 'gaggimate-mcp', version: '0.1.0' });

  server.registerTool('get_machine_status', {
    description: 'Read current GaggiMate status and live telemetry. This tool is read-only.',
    inputSchema: {},
    annotations: readOnlyAnnotations,
  }, async () => asText(await withClient(client => client.getStatus())));

  server.registerTool('list_profiles', {
    description: 'List GaggiMate brew profiles by ID, label, and utility flag. Read-only.',
    inputSchema: {},
    annotations: readOnlyAnnotations,
  }, async () => asText(await withClient(client => client.listProfiles())));

  server.registerTool('get_profile', {
    description: 'Read one GaggiMate profile by its ID. Read-only.',
    inputSchema: { id: z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/) },
    annotations: readOnlyAnnotations,
  }, async ({ id }) => asText(await withClient(client => client.getProfile(id))));

  server.registerTool('list_recent_shots', {
    description: 'Read recent shot summaries from the GaggiMate history index. Read-only; does not fetch raw shot logs or notes.',
    inputSchema: { limit: z.number().int().min(1).max(50).default(8) },
    annotations: readOnlyAnnotations,
  }, async ({ limit }) => asText(await withClient(client => client.listRecentShots(limit))));

  return server;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Payload too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error('Invalid JSON body'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(JSON.stringify(payload));
}

const httpServer = http.createServer(async (req, res) => {
  let pathname;
  try {
    pathname = new URL(req.url || '/', 'http://localhost').pathname;
  } catch {
    return sendJson(res, 400, { error: 'Bad request URL' });
  }

  if (pathname === '/healthz' && req.method === 'GET') {
    return sendJson(res, 200, { status: 'ok' });
  }

  if (pathname !== mcpPath) {
    return sendJson(res, 404, { error: 'Not found' });
  }

  if (req.method === 'GET') {
    res.writeHead(405, { Allow: 'POST, DELETE', 'Cache-Control': 'no-store' });
    res.end();
    return;
  }

  if (req.method === 'DELETE') {
    res.writeHead(204, { 'Cache-Control': 'no-store' });
    res.end();
    return;
  }

  if (req.method !== 'POST') {
    res.writeHead(405, { Allow: 'POST, DELETE', 'Cache-Control': 'no-store' });
    res.end();
    return;
  }

  let parsedBody;
  try {
    parsedBody = await readJsonBody(req);
  } catch (err) {
    return sendJson(res, err.statusCode || 400, {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: err.message },
    });
  }

  // With enableJsonResponse: true, normalize missing or JSON-only Accept headers
  // so both strict MCP clients and simple JSON clients (e.g. curl) work cleanly.
  const accept = req.headers.accept || '';
  if (!accept || accept === '*/*' || !accept.includes('text/event-stream')) {
    req.headers.accept = 'application/json, text/event-stream';
  }

  const mcpServer = createMcpServer();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  let cleanedUp = false;
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    transport.close().catch(() => {});
    mcpServer.close().catch(() => {});
  };

  res.on('close', cleanup);
  res.setHeader('Cache-Control', 'no-store');

  try {
    await mcpServer.connect(transport);
    await transport.handleRequest(req, res, parsedBody);
  } catch (err) {
    if (!res.headersSent) {
      sendJson(res, 500, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32603, message: 'Internal server error' },
      });
    }
    console.error('[gaggimate-mcp] request error:', err);
  } finally {
    if (res.writableEnded) {
      cleanup();
    }
  }
});

const shutdown = signal => {
  console.log(`[gaggimate-mcp] received ${signal}, shutting down`);
  httpServer.close(() => process.exit(0));
};

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

httpServer.listen(port, host, () => {
  console.log(
    `[gaggimate-mcp] listening on http://${host}:${port}${mcpPath} (target: ${resolver.target.display}, timeout: ${timeoutMs}ms)`,
  );
  if (resolver.target.kind === 'hostname') {
    resolver.resolve()
      .then(url => console.log(`[gaggimate-mcp] resolved ${resolver.target.hostname} -> ${url.origin}`))
      .catch(err => console.warn(`[gaggimate-mcp] warning: ${err.message}`));
  }
});
