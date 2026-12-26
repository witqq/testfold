/**
 * Config Schema Validation using Zod
 */

import { z } from 'zod';

export const SuiteEnvironmentSchema = z.object({
  baseUrl: z.string().url().optional(),
  envFile: z.string().optional(),
  env: z.record(z.string(), z.string()).optional(),
  urlExtractor: z.function({ input: [z.string()], output: z.string().optional() }).optional(),
});

const filename = z
  .string()
  .min(1)
  .refine(
    (value) =>
      !/[\\/:\x00]/.test(value) && value !== '.' && value !== '..' && value.trim().length > 0,
    'Use a filename without directory components',
  );

export const SuiteSchema = z.object({
  name: filename,
  type: z.enum(['jest', 'playwright', 'custom']),
  command: z.string().min(1),
  resultFile: filename,
  logFile: filename.optional(),
  timeout: z.number().positive().optional(),
  workers: z.number().int().positive().optional(),
  env: z.record(z.string(), z.string()).optional(),
  environments: z.record(z.string(), SuiteEnvironmentSchema).optional(),
  parser: z.string().optional(),
});

export const HooksSchema = z
  .object({
    beforeAll: z.function({ input: [z.any()], output: z.promise(z.void()) }).optional(),
    afterAll: z.function({ input: [z.any()], output: z.promise(z.void()) }).optional(),
    beforeSuite: z.function({ input: [z.any()], output: z.promise(z.any()) }).optional(),
    afterSuite: z.function({ input: [z.any(), z.any()], output: z.promise(z.any()) }).optional(),
  })
  .optional();

export const ConfigSchema = z.object({
  artifactsDir: z.string().min(1),
  /** Base directory for resolving path prefixes (defaults to './tests') */
  testsDir: z.string().optional().default('./tests'),
  suites: z
    .array(SuiteSchema)
    .min(1)
    .refine(
      (suites) =>
        new Set(suites.map((s) => s.name.normalize().toLowerCase().replace(/\s+/g, '-'))).size ===
        suites.length,
      'Suite names must be unique after filename normalization',
    ),
  parallel: z.boolean().optional().default(true),
  failFast: z.boolean().optional().default(false),
  reporters: z.array(z.string()).optional().default(['console', 'json', 'markdown-failures']),
  hooks: HooksSchema,
});

export type ValidatedConfig = z.infer<typeof ConfigSchema>;
