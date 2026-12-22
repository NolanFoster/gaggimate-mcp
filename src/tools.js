import { z } from 'zod';
import { createNoopCache } from './cache.js';
import {
  formatMachineInfo,
  formatMachineStatus,
  formatModeChangeResult,
  formatProfile,
  formatProfilesList,
  formatRecentShots,
  formatShotAnalysis,
  formatShotNotesSaved,
  formatShotSearch,
  formatUpsertResult,
  markOfflineResult,
  toolResult,
} from './formatters.js';
import {
  manageProfileInputSchema,
  profileIdSchema,
  profileInputSchema,
  upsertProfileInputSchema,
} from './profile-schema.js';
import { analyzeShotData } from './shot-log.js';
import { normalizeShotId, shotIdSchema, shotNotesFieldsSchema } from './shot-notes-schema.js';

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

const setMachineModeInputSchema = z.object({
  mode: z.enum(['standby', 'brew', 'steam', 'water']).describe('Target mode: "brew" (wake/preheat for espresso), "steam" (preheat for steaming; maps to brew on dual-boiler machines), "water" (hot water temp; maps to brew on dual-boiler machines), or "standby" (sleep / heater off). Grind mode is excluded.'),
  profileId: profileIdSchema.optional().describe('Optional non-utility profile ID to select before preheating (only valid when mode is "brew").'),
}).superRefine((value, ctx) => {
  if (value.profileId && value.mode !== 'brew') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: '`profileId` can only be specified when `mode` is "brew".',
    });
  }
});

export function registerTools(server, withClient, { cache = createNoopCache() } = {}) {
  server.registerTool('get_machine_status', {
    description: 'Get the GaggiMate machine current live state, active profile, temperature/pressure/flow telemetry, scale weight, water level, process progress, and active warnings. Always live (never cached).',
    inputSchema: {},
    annotations: readOnlyAnnotations,
  }, async () => toolResult(formatMachineStatus(await withClient(client => client.getStatus()))));

  server.registerTool('set_machine_mode', {
    description: 'Switch the GaggiMate machine mode to wake/preheat ("brew", "steam", or "water") or put it to sleep with the heater off ("standby"). Optionally select a non-utility profile when switching to "brew" mode. Never starts brewing, flushing, grinding, or dispensing. Always live (never cached).',
    inputSchema: setMachineModeInputSchema,
    annotations: writeIdempotentAnnotations,
  }, async ({ mode, profileId }) => toolResult(formatModeChangeResult(
    await withClient(client => client.setMode(mode, { profileId })),
  )));

  server.registerTool('get_machine_info', {
    description: 'Get GaggiMate hardware, display/controller firmware versions, update availability, and Bluetooth scale info. Falls back to cached firmware info when the machine is powered off and CACHE_DIR is enabled.',
    inputSchema: {},
    annotations: readOnlyAnnotations,
  }, async () => {
    try {
      const info = await withClient(async client => {
        const [fwResult, scaleResult] = await Promise.allSettled([
          client.getFirmwareInfo(),
          client.getScaleInfo(),
        ]);
        const firmware = fwResult.status === 'fulfilled' ? fwResult.value : null;
        const scale = scaleResult.status === 'fulfilled' ? scaleResult.value : null;
        if (!firmware && !scale) {
          throw fwResult.reason ?? scaleResult.reason ?? new Error('Unable to read machine info');
        }
        return { firmware, scale };
      });
      if (info.firmware) await cache.setFirmwareInfo(info.firmware);
      return toolResult(formatMachineInfo(info));
    } catch (err) {
      const cachedFw = cache.getFirmwareInfo();
      if (cachedFw) {
        return markOfflineResult(formatMachineInfo({ firmware: cachedFw.data, scale: null }), cachedFw.cachedAt);
      }
      throw err;
    }
  });

  server.registerTool('list_profiles', {
    description: 'List all GaggiMate brew and utility profiles with their IDs and labels. Falls back to cache when offline if CACHE_DIR is configured.',
    inputSchema: {},
    annotations: readOnlyAnnotations,
  }, async () => {
    try {
      const profiles = await withClient(client => client.listProfiles());
      await cache.setProfilesList(profiles);
      return toolResult(formatProfilesList(profiles));
    } catch (err) {
      const cached = cache.getProfilesList();
      if (cached) return markOfflineResult(formatProfilesList(cached.data), cached.cachedAt);
      throw err;
    }
  });

  server.registerTool('get_profile', {
    description: 'Inspect one GaggiMate profile recipe in plain English (temperature, dose, phases, transitions, and stop conditions). Falls back to cache when offline if CACHE_DIR is configured.',
    inputSchema: { id: profileIdSchema },
    annotations: readOnlyAnnotations,
  }, async ({ id }) => {
    try {
      const profile = await withClient(client => client.getProfile(id));
      await cache.setProfile(profile);
      return toolResult(formatProfile(profile));
    } catch (err) {
      const cached = cache.getProfile(id);
      if (cached) return markOfflineResult(formatProfile(cached.data), cached.cachedAt);
      throw err;
    }
  });

  server.registerTool('list_recent_shots', {
    description: 'Review recent espresso shot summaries (duration, yield, temperature, pressure, flow, rating, notes flag). Falls back to cache when offline if CACHE_DIR is configured.',
    inputSchema: { limit: z.number().int().min(1).max(50).default(8) },
    annotations: readOnlyAnnotations,
  }, async ({ limit }) => {
    try {
      const recent = await withClient(client => client.listRecentShots(limit));
      await cache.setRecentShots(recent, { limit });
      return toolResult(formatRecentShots(recent));
    } catch (err) {
      const cached = cache.getRecentShots();
      if (cached) {
        const sliced = { version: cached.data.version, entries: cached.data.entries.slice(0, limit) };
        return markOfflineResult(formatRecentShots(sliced), cached.cachedAt);
      }
      throw err;
    }
  });

  server.registerTool('upsert_profile', {
    description: 'Create a new brew profile, patch an existing non-utility profile, or clone and tweak a base profile. Optionally select or favorite it immediately. Validates strictly against GaggiMate profile rules and protects utility profiles.',
    inputSchema: upsertProfileInputSchema,
    annotations: writeAnnotations,
  }, async args => {
    const result = await withClient(client => client.upsertProfile(args, validateProfile));
    await cache.setProfile(result.profile, { updateList: true });
    return toolResult(formatUpsertResult(result));
  });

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
    await cache.deleteProfile(result.deleted);
    return toolResult({ text: `Deleted profile \`${result.deleted}\`.`, data: result });
  });

  server.registerTool('analyze_shot', {
    description: 'Analyze an espresso shot (defaults to the most recent shot if id is omitted): metrics, per-phase breakdown, plain-English observations, tasting notes, and an optional compact pressure/flow/temp/weight curve. Falls back to cache when offline if CACHE_DIR is configured.',
    inputSchema: {
      id: shotIdSchema.optional().describe('Shot ID (omit to analyze the latest shot).'),
      includeCurve: z.boolean().default(false).describe('Include downsampled time-series curve points for detailed inspection.'),
      maxCurvePoints: z.number().int().min(10).max(200).default(40),
    },
    annotations: readOnlyAnnotations,
  }, async ({ id, includeCurve, maxCurvePoints }) => {
    try {
      const { targetId, parsed, notes, notesFetched } = await withClient(async client => {
        const resolvedId = id ? normalizeShotId(id) : (await client.getLatestShotId());
        const [logResult, notesResult] = await Promise.allSettled([
          client.getShotLog(resolvedId),
          client.getShotNotes(resolvedId),
        ]);
        if (logResult.status === 'rejected') throw logResult.reason;
        if (notesResult.status === 'fulfilled') {
          return { targetId: resolvedId, parsed: logResult.value, notes: notesResult.value, notesFetched: true };
        }
        return {
          targetId: resolvedId,
          parsed: logResult.value,
          notes: cache.getShotNotes(resolvedId)?.data ?? null,
          notesFetched: false,
        };
      });
      await cache.setShotLog(targetId, parsed);
      if (notesFetched) await cache.setShotNotes(targetId, notes);
      if (!id) await cache.setLatestShotId(targetId);
      return toolResult(formatShotAnalysis(analyzeShotData(parsed, { notes, includeCurve, maxCurvePoints })));
    } catch (err) {
      const fallbackId = id
        ? normalizeShotId(id)
        : (cache.getLatestShotId() ?? cache.getRecentShots()?.data?.entries?.[0]?.id ?? cache.getAllShots()?.data?.entries?.[0]?.id);
      const cachedLog = fallbackId ? cache.getShotLog(fallbackId) : null;
      if (cachedLog) {
        const cachedNotes = cache.getShotNotes(fallbackId)?.data ?? null;
        return markOfflineResult(
          formatShotAnalysis(analyzeShotData(cachedLog.data, { notes: cachedNotes, includeCurve, maxCurvePoints })),
          cachedLog.cachedAt,
        );
      }
      throw err;
    }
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
    await cache.setShotNotes(result.id, result.notes);
    if (!id) await cache.setLatestShotId(result.id);
    return toolResult(formatShotNotesSaved(result));
  });

  server.registerTool('search_shots', {
    description: 'Search full shot history with filters (profile, minimum rating, date range, completion) and return comparison averages plus a summary table. Falls back to cache when offline if CACHE_DIR is configured.',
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
    const filterIndex = index => {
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
    };

    try {
      const index = await withClient(client => client.listAllShots());
      await cache.setAllShots(index);
      return toolResult(formatShotSearch(filterIndex(index)));
    } catch (err) {
      const cached = cache.getAllShots();
      if (cached) return markOfflineResult(formatShotSearch(filterIndex(cached.data)), cached.cachedAt);
      throw err;
    }
  });
}
