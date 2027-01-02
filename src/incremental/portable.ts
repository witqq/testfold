import { observationGaps } from '../instrumentation/case-inputs.js';
import { shapeSchema, traceSchema } from './functions.js';
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { checkSchema, hash } from './engine.js';
import { frameworkKeys, type Index } from './inputs.js';

export interface PortableHistory {
  project: string;
  profile: string;
  environment: string[];
  /** Prevent restoration when the transport could not authenticate a producer. */
  restore?: boolean;
  /** Explicit certification of isolated test modules, without other consumers. */
  isolatedTests?: string;
}
const path = z
  .string()
  .min(1)
  .refine((p) => !/^([/\\]|[a-z]:)/i.test(p) && !p.includes('\\') && !p.split('/').includes('..'));
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const edges = z.record(path, z.array(path));
const observed = z.object({ keys: z.array(digest), files: z.array(path) });
const schema = z.object({
  observationGaps: z.record(path, z.array(z.enum(observationGaps))).optional(),
  caseReads: z
    .record(path, z.object({ shared: observed, tests: z.record(digest, observed) }))
    .optional(),
  calls: traceSchema.optional(),
  vitest: z
    .object({
      isolated: z.boolean().optional(),
      config: z.array(path),
      setup: z.array(path),
      globalSetup: z.array(path),
      edges,
    })
    .optional(),
  missingViteGraph: z.boolean().optional(),
  environment: digest,
  configuration: digest,
  serviceRevision: digest.optional(),
  serviceSources: z.array(path).optional(),
  served: z.array(path).optional(),
  variables: z.array(digest).optional(),
  observedValues: z.record(digest, digest).optional(),
  inputs: z.object({
    shapes: z.record(path, shapeSchema).optional(),
    files: z.record(path, digest),
    edges,
    unknown: z.array(path),
    unsupported: path.optional(),
    unsupportedEntries: z.array(path).optional(),
    dynamicSites: z
      .record(path, z.array(z.object({ line: z.number().int().nonnegative(), kind: z.string() })))
      .optional(),
    base: z.array(path),
    shared: z.array(path),
    sharedUnknown: z.literal(false),
    sharedChild: z.boolean().optional(),
    settings: z.record(path, z.enum(frameworkKeys)).optional(),
    opaque: z.array(path).optional(),
    nativeRequests: z.array(path).optional(),
    requests: z
      .record(
        path,
        z.array(
          z.object({
            id: digest,
            staticImport: z.boolean().optional(),
            literal: z
              .tuple([z.number().int().nonnegative(), z.number().int().positive()])
              .optional(),
            line: z.number().int().positive(),
            kind: z.string(),
            target: path.optional(),
          }),
        ),
      )
      .optional(),
    typeOnly: edges.optional(),
    envReads: z.record(path, z.array(z.string()).nullable()).optional(),
  }),
  tests: checkSchema.omit({ tokens: true }).extend({ file: path }).array().min(1),
  hits: edges,
  reads: z.record(path, z.array(z.union([path, z.literal('')]))),
  incomplete: z.boolean(),
  resolutions: z.record(path, z.record(digest, z.array(path))).optional(),
  jestSetup: z.array(path).optional(),
  unresolvedReads: z.array(path).optional(),
  incompleteJournal: z.boolean().optional(),
  watches: z.record(path, z.array(path)).optional(),
  children: z.record(path, z.array(z.union([path, z.literal('')]))).optional(),
  pending: z.array(z.string()),
  pendingFiles: z.array(path).optional(),
});
const payload = z.record(digest, schema);
// Transport authenticates the producer. The checksum detects truncation and corruption.
export function restore(root: string): Record<string, Index> {
  try {
    const data = JSON.parse(readFileSync(join(root, 'baseline.json'), 'utf8'));
    if (data.version === 1 && hash(data.jobs) === data.digest) return payload.parse(data.jobs);
  } catch {
    /* Missing or incompatible baseline. */
  }
  return {};
}
export function publish(dir: string, states: Record<string, Index>) {
  const jobs = payload.safeParse(states);
  if (!jobs.success) return;
  const target = join(dir, 'portable.json');
  writeFileSync(
    target + '.tmp',
    JSON.stringify({ version: 1, digest: hash(jobs.data), jobs: jobs.data }),
    { flag: 'wx', mode: 0o600 },
  );
  renameSync(target + '.tmp', target);
}
