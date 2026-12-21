import { z } from 'zod';

export const profileIdSchema = z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/);

const transitionSchema = z.object({
  type: z.enum(['instant', 'linear', 'ease-in', 'ease-out', 'ease-in-out']),
  target: z.enum(['time', 'volumetric', 'pumped']).optional(),
  duration: z.number().min(0).max(300),
  adaptive: z.boolean(),
}).strict();

const pumpSimpleSchema = z.number().int().min(0).max(100);

const pumpAdvancedSchema = z.object({
  target: z.enum(['pressure', 'flow']),
  pressure: z.union([z.literal(-1), z.number().min(0).max(12)]),
  flow: z.union([z.literal(-1), z.number().min(0).max(15)]),
}).strict();

const targetSchema = z.object({
  type: z.enum(['volumetric', 'ratio', 'pressure', 'flow', 'pumped']),
  operator: z.enum(['gte', 'lte']).default('gte'),
  value: z.number().min(0),
}).strict();

const phaseSchema = z.object({
  name: z.string().trim().min(1).max(48),
  phase: z.enum(['preinfusion', 'brew']),
  valve: z.union([z.literal(0), z.literal(1)]),
  duration: z.number().min(0.5).max(300),
  temperature: z.union([z.literal(0), z.number().gt(0).max(150)]).optional(),
  transition: transitionSchema.optional(),
  pump: z.union([pumpSimpleSchema, pumpAdvancedSchema]),
  targets: z.array(targetSchema).max(8).optional(),
}).strict();

export function normalizeFirmwareProfile(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const { favorite: _favorite, selected: _selected, ...rest } = raw;
  if (rest.dose === 0) {
    delete rest.dose;
  }
  return rest;
}

const rawProfileInputSchema = z.object({
  id: profileIdSchema.optional(),
  label: z.string().trim().min(1).max(64),
  type: z.enum(['standard', 'pro']),
  description: z.string().max(500).default(''),
  temperature: z.number().min(0).max(150),
  dose: z.number().min(1).max(100).optional(),
  utility: z.literal(false).optional(),
  phases: z.array(phaseSchema).min(1).max(12),
}).strict();

export const profileInputSchema = z.preprocess(normalizeFirmwareProfile, rawProfileInputSchema);

export const profilePatchSchema = z.object({
  label: z.string().trim().min(1).max(64).optional(),
  type: z.enum(['standard', 'pro']).optional(),
  description: z.string().max(500).optional(),
  temperature: z.number().min(0).max(150).optional(),
  dose: z.number().min(1).max(100).optional(),
  phases: z.array(phaseSchema).min(1).max(12).optional(),
}).strict();

export const upsertProfileInputSchema = z.object({
  id: profileIdSchema.optional().describe('Existing non-utility profile ID to patch with `changes`.'),
  cloneFromId: profileIdSchema.optional().describe('Existing non-utility profile ID to clone as a new profile (apply optional `changes`).'),
  profile: z.preprocess(normalizeFirmwareProfile, rawProfileInputSchema).optional().describe('Complete profile definition to create (omit `profile.id`) or replace (set `profile.id`). Firmware metadata (`favorite`, `selected`) and unset `dose: 0` are normalized automatically.'),
  changes: profilePatchSchema.optional().describe('Partial fields to apply when patching `id` or cloning `cloneFromId`.'),
  select: z.boolean().default(false).describe('If true, also set the saved profile as active on the machine.'),
  favorite: z.boolean().default(false).describe('If true, also add the saved profile to touchscreen favorites.'),
}).superRefine((value, ctx) => {
  const modeCount = [value.profile, value.id, value.cloneFromId].filter(Boolean).length;
  if (modeCount !== 1) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Provide exactly one of: `profile` (create/replace), `id` (patch existing), or `cloneFromId` (clone and customize).',
    });
  }
  if (value.profile && value.changes) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Do not pass `changes` together with a full `profile` object.',
    });
  }
  if (value.id && (!value.changes || Object.keys(value.changes).length === 0)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Patching an existing profile via `id` requires at least one field in `changes`.',
    });
  }
});

export const manageProfileInputSchema = z.object({
  action: z.enum(['select', 'favorite', 'unfavorite', 'reorder']),
  id: profileIdSchema.optional().describe('Profile ID (required for select, favorite, unfavorite).'),
  order: z.array(profileIdSchema).min(1).max(100).optional().describe('Ordered list of profile IDs (required for reorder).'),
}).superRefine((value, ctx) => {
  if (value.action === 'reorder') {
    if (!value.order) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: '`order` is required when action is "reorder".' });
    }
  } else if (!value.id) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: '`id` is required for select, favorite, and unfavorite actions.' });
  }
});
