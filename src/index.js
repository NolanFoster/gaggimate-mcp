import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { GaggimateClient } from './client.js';
import { parseTimeout, validateDeviceUrl } from './security.js';
import { registerTools } from './tools.js';

const baseUrl = validateDeviceUrl(process.env.GAGGIMATE_URL ?? '');
const client = new GaggimateClient(baseUrl, parseTimeout(process.env.GAGGIMATE_TIMEOUT_MS));
const server = new McpServer({ name: 'gaggimate-mcp', version: '0.1.0' });

registerTools(server, fn => fn(client));

const transport = new StdioServerTransport();
await server.connect(transport);
