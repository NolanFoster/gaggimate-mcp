import { z } from 'zod';

export const profileIdSchema = z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/);

const transitionSchema = z.object({
  type: z.enum(['instant', 'linear', 'ease-in', 'ease-out', 'ease-in-out']),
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

export const profileInputSchema = z.object({
  id: profileIdSchema.optional(),
  label: z.string().trim().min(1).max(64),
  type: z.enum(['standard', 'pro']),
  description: z.string().max(500).default(''),
  temperature: z.number().min(0).max(150),
  dose: z.number().min(1).max(100).optional(),
  utility: z.literal(false).optional(),
  phases: z.array(phaseSchema).min(1).max(12),
}).strict();
