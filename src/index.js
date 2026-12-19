import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { GaggimateClient } from './client.js';
import { parseTimeout, validateDeviceUrl } from './security.js';

const baseUrl = validateDeviceUrl(process.env.GAGGIMATE_URL ?? '');
const client = new GaggimateClient(baseUrl, parseTimeout(process.env.GAGGIMATE_TIMEOUT_MS));
const server = new McpServer({ name: 'gaggimate-mcp', version: '0.1.0' });
const asText = value => ({ content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] });
const readOnlyAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

server.registerTool('get_machine_status', {
  description: 'Read current GaggiMate status and live telemetry. This tool is read-only.',
  inputSchema: {},
  annotations: readOnlyAnnotations,
}, async () => asText(await client.getStatus()));

server.registerTool('list_profiles', {
  description: 'List GaggiMate brew profiles by ID, label, and utility flag. Read-only.',
  inputSchema: {},
  annotations: readOnlyAnnotations,
}, async () => asText(await client.listProfiles()));

server.registerTool('get_profile', {
  description: 'Read one GaggiMate profile by its ID. Read-only.',
  inputSchema: { id: z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/) },
  annotations: readOnlyAnnotations,
}, async ({ id }) => asText(await client.getProfile(id)));

server.registerTool('list_recent_shots', {
  description: 'Read recent shot summaries from the GaggiMate history index. Read-only; does not fetch raw shot logs or notes.',
  inputSchema: { limit: z.number().int().min(1).max(50).default(8) },
  annotations: readOnlyAnnotations,
}, async ({ limit }) => asText(await client.listRecentShots(limit)));

const transport = new StdioServerTransport();
await server.connect(transport);
