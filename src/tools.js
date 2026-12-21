import { z } from 'zod';
import {
  formatMachineStatus,
  formatProfile,
  formatProfilesList,
  formatRecentShots,
  formatShotAnalysis,
  formatShotNotesSaved,
  formatShotSearch,
  formatUpsertResult,
  toolResult,
} from './formatters.js';
import {
  manageProfileInputSchema,
  profileIdSchema,
  profileInputSchema,
  upsertProfileInputSchema,
} from './profile-schema.js';
import { analyzeShotData } from './shot-log.js';
import { shotIdSchema, shotNotesFieldsSchema } from './shot-notes-schema.js';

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

  server.registerTool('analyze_shot', {
    description: 'Analyze an espresso shot (defaults to the most recent shot if id is omitted): metrics, per-phase breakdown, plain-English observations, tasting notes, and an optional compact pressure/flow/temp/weight curve.',
    inputSchema: {
      id: shotIdSchema.optional().describe('Shot ID (omit to analyze the latest shot).'),
      includeCurve: z.boolean().default(false).describe('Include downsampled time-series curve points for detailed inspection.'),
      maxCurvePoints: z.number().int().min(10).max(200).default(40),
    },
    annotations: readOnlyAnnotations,
  }, async ({ id, includeCurve, maxCurvePoints }) => {
    const analysis = await withClient(async client => {
      const targetId = id ?? (await client.getLatestShotId());
      const [parsed, notes] = await Promise.all([
        client.getShotLog(targetId),
        client.getShotNotes(targetId).catch(() => null),
      ]);
      return analyzeShotData(parsed, { notes, includeCurve, maxCurvePoints });
    });
    return toolResult(formatShotAnalysis(analysis));
  });

  server.registerTool('log_shot_notes', {
    description: 'Log or update tasting notes, bean info, dose/yield, grind setting, taste balance, and rating for a shot (defaults to the most recent shot if id is omitted). Auto-computes brew ratio when doseIn and doseOut are provided.',
    inputSchema: {
      id: shotIdSchema.optional().describe('Shot ID (omit to update the latest shot).'),
      merge: z.boolean().default(true).describe('Merge with existing notes (true) or replace all fields (false).'),
      ...shotNotesFieldsSchema.shape,
    },
    annotations: writeIdempotentAnnotations,
  }, async ({ id, merge, ...updates }) => {
    const result = await withClient(async client => {
      const targetId = id ?? (await client.getLatestShotId());
      return client.saveShotNotes(targetId, updates, { merge });
    });
    return toolResult(formatShotNotesSaved(result));
  });

  server.registerTool('search_shots', {
    description: 'Search full shot history with filters (profile, minimum rating, date range, completion) and return comparison averages plus a summary table.',
    inputSchema: {
      profileId: profileIdSchema.optional(),
      profileName: z.string().min(1).max(64).optional().describe('Case-insensitive substring match against profile name.'),
      minRating: z.number().int().min(1).max(5).optional(),
      sinceTimestamp: z.number().int().min(0).optional().describe('Unix epoch seconds (inclusive).'),
      untilTimestamp: z.number().int().min(0).optional().describe('Unix epoch seconds (inclusive).'),
      completedOnly: z.boolean().optional(),
      limit: z.number().int().min(1).max(100).default(20),
    },
    annotations: readOnlyAnnotations,
  }, async ({ profileId, profileName, minRating, sinceTimestamp, untilTimestamp, completedOnly, limit }) => {
    const result = await withClient(async client => {
      const index = await client.listAllShots();
      const needle = profileName?.toLowerCase();
      const matched = index.entries.filter(entry => {
        if (profileId && entry.profileId !== profileId) return false;
        if (needle && !String(entry.profileName || '').toLowerCase().includes(needle)) return false;
        if (minRating !== undefined && (entry.rating === null || entry.rating < minRating)) return false;
        if (sinceTimestamp !== undefined && entry.timestamp < sinceTimestamp) return false;
        if (untilTimestamp !== undefined && entry.timestamp > untilTimestamp) return false;
        if (completedOnly && !entry.completed) return false;
        return true;
      });
      const avgOf = selector => {
        const vals = matched.map(selector).filter(v => typeof v === 'number' && Number.isFinite(v));
        if (vals.length === 0) return null;
        return Number((vals.reduce((s, v) => s + v, 0) / vals.length).toFixed(2));
      };
      return {
        version: index.version,
        totalMatched: matched.length,
        aggregates: {
          avgDurationMs: avgOf(e => e.durationMs),
          avgVolumeMl: avgOf(e => e.volumeMl),
          avgPeakPressureBar: avgOf(e => e.maximumPressureBar),
          avgTemperatureC: avgOf(e => e.averageTemperatureC),
        },
        entries: matched.slice(0, limit),
      };
    });
    return toolResult(formatShotSearch(result));
  });
}
