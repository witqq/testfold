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

const inputPattern = z
  .string()
  .refine(
    (p) =>
      !!p.trim() &&
      !/^(?:[!/]|[a-z]:)|[\\\0]/i.test(p) &&
      !p.split('/').some((part) => !part || part === '.' || part === '..') &&
      !(p.includes('*') && /[?{}()[\]]/.test(p)),
    'Use a project-relative path or a simple * or ** glob without other glob syntax',
  );
export const SuiteSchema = z
  .object({
    name: filename,
    files: z
      .array(
        inputPattern.refine((f) => !f.startsWith('-') && !f.includes('*') && !/[\r\n]/.test(f)),
      )
      .min(1)
      .optional(),
    type: z.enum(['jest', 'vitest', 'playwright', 'node', 'custom']),
    incremental: z
      .union([
        z.literal(false),
        z
          .object({
            unit: z.literal('command').optional(),
            inputs: z.array(inputPattern).optional(),
            environment: z
              .array(
                z
                  .string()
                  .regex(/^[^=\x00]+$/)
                  .refine((key) => !!key.trim()),
              )
              .or(z.literal('auto'))
              .optional(),
            independent: z.array(inputPattern).optional(),
            independentProjects: z.boolean().optional(),
            nativeRetriesDisabled: z.boolean().optional(),
            retries: z.number().int().min(0).max(5).optional(),
            retrySafe: z.boolean().optional(),
            external: z.boolean().optional(),
            coverage: z.boolean().optional(),
            groupByFile: z.boolean().optional(),
            rules: z.array(z.object({ input: z.string(), tests: z.string() })).optional(),
            adapter: z
              .custom<import('../incremental/engine.js').Engine>(
                (x) =>
                  !!x &&
                  typeof x === 'object' &&
                  'read' in x &&
                  typeof x.read === 'function' &&
                  'select' in x &&
                  typeof x.select === 'function',
              )
              .optional(),
          })
          .strict(),
      ])
      .optional(),
    command: z.string().min(1),
    resultFile: filename,
    logFile: filename.optional(),
    timeout: z.number().positive().optional(),
    workers: z.number().int().positive().optional(),
    env: z.record(z.string(), z.string()).optional(),
    environments: z.record(z.string(), SuiteEnvironmentSchema).optional(),
    parser: z.string().optional(),
  })
  .superRefine((suite, ctx) => {
    if (
      suite.files &&
      (!['vitest', 'node', 'jest'].includes(suite.type) ||
        new Set(suite.files).size !== suite.files.length)
    )
      ctx.addIssue({
        code: 'custom',
        path: ['files'],
        message: 'Use unique project-relative test files with Jest, Vitest or Node',
      });
    const p = suite.incremental;
    if (!p || p.unit !== 'command') return;
    if (
      !p.inputs?.length ||
      !['custom', 'vitest'].includes(suite.type) ||
      p.adapter ||
      p.external ||
      p.coverage ||
      p.retries !== undefined ||
      p.retrySafe ||
      p.nativeRetriesDisabled ||
      p.independentProjects ||
      p.groupByFile
    )
      ctx.addIssue({
        code: 'custom',
        path: ['incremental'],
        message:
          'Command units require custom or vitest with inputs and no adapter, retries, external effects, grouping or coverage options',
      });
  });

export const HooksSchema = z
  .object({
    beforeSnapshot: z
      .function({
        input: [
          z.object({
            suites: z.array(z.string()),
            groups: z.array(z.string()),
            env: z.string().optional(),
          }),
        ],
        output: z.promise(z.void()),
      })
      .optional(),
    beforeAll: z.function({ input: [z.any()], output: z.promise(z.void()) }).optional(),
    afterAll: z.function({ input: [z.any()], output: z.promise(z.void()) }).optional(),
    beforeReuse: z.function({ input: [z.any()], output: z.promise(z.any()) }).optional(),
    beforeSuite: z.function({ input: [z.any()], output: z.promise(z.any()) }).optional(),
    afterSuite: z.function({ input: [z.any(), z.any()], output: z.promise(z.any()) }).optional(),
  })
  .optional();

export const ConfigSchema = z
  .object({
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
    groups: z.record(filename, z.array(filename).min(1)).optional(),
    parallel: z.boolean().optional().default(true),
    failFast: z.boolean().optional().default(false),
    reporters: z.array(z.string()).optional().default(['console', 'json', 'markdown-failures']),
    hooks: HooksSchema,
  })
  .superRefine((config, ctx) => {
    const names = new Set(config.suites.map((s) => s.name.toLowerCase()));
    for (const [group, members] of Object.entries(config.groups ?? {})) {
      if (names.has(group.toLowerCase()) || members.some((m) => !names.has(m.toLowerCase())))
        ctx.addIssue({
          code: 'custom',
          path: ['groups', group],
          message: 'Use a distinct group name and existing suite names',
        });
    }
  });

export type ValidatedConfig = z.infer<typeof ConfigSchema>;
