import { z } from 'zod';
import { profileIdSchema, profileInputSchema } from './profile-schema.js';

const asText = value => ({ content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] });

const readOnlyAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const writeIdempotentAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const writeAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};

const destructiveAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
};

export function registerTools(server, withClient) {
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
    inputSchema: { id: profileIdSchema },
    annotations: readOnlyAnnotations,
  }, async ({ id }) => asText(await withClient(client => client.getProfile(id))));

  server.registerTool('list_recent_shots', {
    description: 'Read recent shot summaries from the GaggiMate history index. Read-only; does not fetch raw shot logs or notes.',
    inputSchema: { limit: z.number().int().min(1).max(50).default(8) },
    annotations: readOnlyAnnotations,
  }, async ({ limit }) => asText(await withClient(client => client.listRecentShots(limit))));

  server.registerTool('save_profile', {
    description: 'Create a new GaggiMate brew profile (omit id) or update an existing non-utility profile (provide id). Validated against GaggiMate profile schema.',
    inputSchema: { profile: profileInputSchema },
    annotations: writeAnnotations,
  }, async ({ profile }) => asText(await withClient(client => client.saveProfile(profile))));

  server.registerTool('select_profile', {
    description: 'Select the active GaggiMate brew profile by its ID.',
    inputSchema: { id: profileIdSchema },
    annotations: writeIdempotentAnnotations,
  }, async ({ id }) => asText(await withClient(client => client.selectProfile(id))));

  server.registerTool('favorite_profile', {
    description: 'Add a GaggiMate profile to the favorites list on the touchscreen.',
    inputSchema: { id: profileIdSchema },
    annotations: writeIdempotentAnnotations,
  }, async ({ id }) => asText(await withClient(client => client.favoriteProfile(id))));

  server.registerTool('unfavorite_profile', {
    description: 'Remove a GaggiMate profile from the favorites list on the touchscreen.',
    inputSchema: { id: profileIdSchema },
    annotations: writeIdempotentAnnotations,
  }, async ({ id }) => asText(await withClient(client => client.unfavoriteProfile(id))));

  server.registerTool('reorder_profiles', {
    description: 'Set the display order of GaggiMate profiles by passing the ordered list of profile IDs.',
    inputSchema: { order: z.array(profileIdSchema).min(1).max(100) },
    annotations: writeIdempotentAnnotations,
  }, async ({ order }) => asText(await withClient(client => client.reorderProfiles(order))));

  server.registerTool('delete_profile', {
    description: 'Delete a non-utility GaggiMate profile by its ID. Utility profiles (descale, backflush) cannot be deleted.',
    inputSchema: { id: profileIdSchema },
    annotations: destructiveAnnotations,
  }, async ({ id }) => asText(await withClient(client => client.deleteProfile(id))));
}
