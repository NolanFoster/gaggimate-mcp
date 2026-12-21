import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createSnapshotCache, parseCacheSyncInterval, startCacheSync } from './cache.js';
import { GaggimateClient } from './client.js';
import { parseTimeout, validateDeviceUrl } from './security.js';
import { registerTools } from './tools.js';

const baseUrl = validateDeviceUrl(process.env.GAGGIMATE_URL ?? '');
const client = new GaggimateClient(baseUrl, parseTimeout(process.env.GAGGIMATE_TIMEOUT_MS));
const cache = createSnapshotCache(process.env.CACHE_DIR);
const cacheSyncIntervalMs = parseCacheSyncInterval(process.env.CACHE_SYNC_INTERVAL_MS);
await cache.load();

const withClient = fn => fn(client);
const server = new McpServer({ name: 'gaggimate-mcp', version: '0.1.0' });
registerTools(server, withClient, { cache });

const stopCacheSync = startCacheSync(withClient, cache, cacheSyncIntervalMs);
const transport = new StdioServerTransport();

const shutdown = exitCode => {
  stopCacheSync();
  Promise.resolve(transport.close()).catch(() => {}).finally(() => process.exit(exitCode));
};

process.once('SIGINT', () => shutdown(130));
process.once('SIGTERM', () => shutdown(143));
process.stdin.once('end', () => stopCacheSync());

await server.connect(transport);
