import { z } from 'zod';
import {
  formatMachineStatus,
  formatProfile,
  formatProfilesList,
  formatRecentShots,
  formatUpsertResult,
  toolResult,
} from './formatters.js';
import {
  manageProfileInputSchema,
  profileIdSchema,
  profileInputSchema,
  upsertProfileInputSchema,
} from './profile-schema.js';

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

function validateProfile(candidate) {
  return profileInputSchema.parse(candidate);
}

export function registerTools(server, withClient) {
  server.registerTool('get_machine_status', {
    description: 'Get the GaggiMate machine current state, active profile, temperature/pressure/flow telemetry, water level, scale status, and any active warnings.',
    inputSchema: {},
    annotations: readOnlyAnnotations,
  }, async () => toolResult(formatMachineStatus(await withClient(client => client.getStatus()))));

  server.registerTool('list_profiles', {
    description: 'List all GaggiMate brew and utility profiles with their IDs and labels.',
    inputSchema: {},
    annotations: readOnlyAnnotations,
  }, async () => toolResult(formatProfilesList(await withClient(client => client.listProfiles()))));

  server.registerTool('get_profile', {
    description: 'Inspect one GaggiMate profile recipe in plain English (temperature, dose, phases, transitions, and stop conditions).',
    inputSchema: { id: profileIdSchema },
    annotations: readOnlyAnnotations,
  }, async ({ id }) => toolResult(formatProfile(await withClient(client => client.getProfile(id)))));

  server.registerTool('list_recent_shots', {
    description: 'Review recent espresso shot summaries (duration, yield, temperature, pressure, flow, rating, notes flag).',
    inputSchema: { limit: z.number().int().min(1).max(50).default(8) },
    annotations: readOnlyAnnotations,
  }, async ({ limit }) => toolResult(formatRecentShots(await withClient(client => client.listRecentShots(limit)))));

  server.registerTool('upsert_profile', {
    description: 'Create a new brew profile, patch an existing non-utility profile, or clone and tweak a base profile. Optionally select or favorite it immediately. Validates strictly against GaggiMate profile rules and protects utility profiles.',
    inputSchema: upsertProfileInputSchema,
    annotations: writeAnnotations,
  }, async args => toolResult(
    formatUpsertResult(await withClient(client => client.upsertProfile(args, validateProfile))),
  ));

  server.registerTool('manage_profile', {
    description: 'Organize profiles on the GaggiMate: select the active profile, favorite/unfavorite a profile, or set display order.',
    inputSchema: manageProfileInputSchema,
    annotations: writeIdempotentAnnotations,
  }, async ({ action, id, order }) => {
    const result = await withClient(async client => {
      if (action === 'select') return { action, ...(await client.selectProfile(id)) };
      if (action === 'favorite') return { action, ...(await client.favoriteProfile(id)) };
      if (action === 'unfavorite') return { action, ...(await client.unfavoriteProfile(id)) };
      return { action, ...(await client.reorderProfiles(order)) };
    });
    const text = action === 'reorder'
      ? `Reordered ${result.order.length} profiles: ${result.order.join(', ')}.`
      : {
        select: `Selected active profile \`${result.id}\`.`,
        favorite: `Added profile \`${result.id}\` to favorites.`,
        unfavorite: `Removed profile \`${result.id}\` from favorites.`,
      }[action];
    return toolResult({ text, data: result });
  });

  server.registerTool('delete_profile', {
    description: 'Delete a non-utility GaggiMate profile by its ID. Utility profiles (descale, backflush) cannot be deleted.',
    inputSchema: { id: profileIdSchema },
    annotations: destructiveAnnotations,
  }, async ({ id }) => {
    const result = await withClient(client => client.deleteProfile(id));
    return toolResult({ text: `Deleted profile \`${result.deleted}\`.`, data: result });
  });
}
