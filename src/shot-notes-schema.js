import { z } from 'zod';

export const shotIdSchema = z.string().regex(/^[0-9]{1,6}$/, 'Shot ID must be 1 to 6 digits');

export function normalizeShotId(id) {
  return String(Number(id));
}

export function padShotId(id) {
  return normalizeShotId(id).padStart(6, '0');
}

export const numericStringSchema = z.string().regex(/^$|^[0-9]+(\.[0-9]+)?$/, 'Must be empty or a non-negative decimal string');

export const shotNotesFieldsSchema = z.object({
  rating: z.number().int().min(0).max(5).optional().describe('Star rating (1–5; 0 = unrated).'),
  beanType: z.string().max(120).optional().describe('Coffee bean name or origin.'),
  doseIn: numericStringSchema.optional().describe('Dry dose in grams (e.g. "18.0").'),
  doseOut: numericStringSchema.optional().describe('Liquid yield in grams (e.g. "36.4").'),
  ratio: numericStringSchema.optional().describe('Brew ratio (auto-computed when doseIn and doseOut are provided).'),
  grindSetting: z.string().max(64).optional().describe('Grinder setting text.'),
  balanceTaste: z.enum(['bitter', 'balanced', 'sour']).optional().describe('Taste balance classification.'),
  notes: z.string().max(200).optional().describe('Tasting notes (max 200 chars).'),
}).strict();

const ALLOWED_NOTE_KEYS = new Set(Object.keys(shotNotesFieldsSchema.shape));

export function sanitizeExistingNotes(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const clean = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!ALLOWED_NOTE_KEYS.has(key) || value === null || value === undefined) continue;
    clean[key] = value;
  }
  return clean;
}
