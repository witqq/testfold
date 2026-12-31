import { readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Suite, SuiteResult } from '../config/types.js';

export function hash(value: unknown) {
  return createHash('sha256')
    .update(JSON.stringify(value, (_, v) => (typeof v === 'function' ? String(v) : v)))
    .digest('hex');
}

export const checkSchema = z.object({
  id: z.string().min(1),
  file: z.string().min(1),
  titles: z.array(z.string()),
  project: z.string().optional(),
  location: z.string().optional(),
  status: z.enum(['passed', 'failed', 'skipped']),
  attempts: z.array(z.string()),
  known: z.boolean(),
  duration: z.number().nonnegative(),
  tokens: z.array(z.string()).optional(),
});
export type Check = z.infer<typeof checkSchema>;
export interface Engine {
  /** Extra flags for a single invocation with all native retries disabled.
   * Absent if the adapter cannot enforce this for the configured command. */
  singleAttempt?(suite: Suite): string[] | undefined;
  read(result: SuiteResult, cwd: string): Check[];
  select(tests: Check[], all: Check[], dir: string): string[] | undefined;
}
export interface Policy {
  /** Project guarantees no test or framework config overrides retry flags. */
  nativeRetriesDisabled?: boolean;
  retries?: number;
  retrySafe?: boolean;
  external?: boolean;
  coverage?: boolean;
  groupByFile?: boolean;
  rules?: { input: string; tests: string }[];
  adapter?: Engine;
}
const jest = z.object({
  testResults: z.array(
    z.object({
      name: z.string(),
      assertionResults: z.array(
        z.object({
          title: z.string(),
          ancestorTitles: z.array(z.string()),
          status: z.string(),
          duration: z.number().nullish(),
          invocations: z.number().int().min(0).max(10000).optional(),
          meta: z
            .object({ testfoldRetries: z.number().int().min(0).max(10000).optional() })
            .nullish(),
        }),
      ),
    }),
  ),
});
const escape = (s: string) => s.replace(/[.*+?^$()|[\]\\]/g, '\\$&');
function singleAttempt(suite: Suite, flags: string[]) {
  if (
    !suite.incremental ||
    !suite.incremental.nativeRetriesDisabled ||
    /--retr(?:ies|y)\b/.test(suite.command)
  )
    return;
  return flags;
}
function unit(vitest: boolean): Engine {
  return {
    singleAttempt: (s) => singleAttempt(s, vitest ? ['--retry=0'] : []),
    read(result, cwd) {
      const data = jest.parse(JSON.parse(readFileSync(result.resultFile, 'utf8')));
      return data.testResults.flatMap((row) =>
        row.assertionResults.map((a) => {
          const file = relative(cwd, resolve(cwd, row.name)).replaceAll('\\', '/');
          const titles = [...a.ancestorTitles, a.title];
          const status =
            a.status === 'passed' || a.status === 'failed' ? a.status : ('skipped' as const);
          const n = vitest
            ? a.meta?.testfoldRetries
            : a.invocations === undefined
              ? undefined
              : Math.max(0, a.invocations - 1);
          return {
            id: hash([file, titles]),
            file,
            titles,
            status,
            duration: a.duration ?? 0,
            known: n !== undefined,
            attempts: status === 'skipped' ? [] : [...Array<string>(n ?? 0).fill('failed'), status],
          };
        }),
      );
    },
    select(tests, all) {
      const file = tests[0]!.file;
      const separator = vitest ? ' > ' : ' ';
      const pattern = new RegExp(
        '^(?:' + tests.map((t) => escape(t.titles.join(separator))).join('|') + ')$',
        vitest ? '' : 'i',
      );
      if (
        tests.some((t) => t.file !== file) ||
        /[\r\n]/.test(file) ||
        file.startsWith('-') ||
        all.some(
          (t) =>
            !tests.includes(t) &&
            (vitest ? t.file.toLowerCase().includes(file.toLowerCase()) : t.file === file) &&
            pattern.test(t.titles.join(separator)),
        )
      )
        return;
      return [...(vitest ? [] : ['--runTestsByPath']), file, '--testNamePattern=' + pattern.source];
    },
  };
}
const spec = z.object({
  title: z.string(),
  file: z.string(),
  tests: z.array(
    z.object({
      projectName: z.string().default(''),
      projectId: z.string().optional(),
      status: z.enum(['expected', 'unexpected', 'flaky', 'skipped']),
      results: z.array(
        z.object({
          status: z.string(),
          duration: z.number(),
          attachments: z.array(z.object({ name: z.string() })).default([]),
        }),
      ),
    }),
  ),
});
const block = z.object({
  title: z.string(),
  specs: z.array(spec),
  suites: z.array(z.unknown()).default([]),
});
const browser: Engine = {
  singleAttempt: (s) => singleAttempt(s, ['--retries=0']),
  read(result, cwd) {
    const data = z
      .object({ config: z.object({ rootDir: z.string() }), suites: z.array(z.unknown()) })
      .parse(JSON.parse(readFileSync(result.resultFile, 'utf8')));
    const collect = (items: unknown[], parents: string[], root: boolean): Check[] =>
      items.flatMap((item) => {
        const b = block.parse(item);
        const path = root ? [] : [...parents, b.title];
        const tests = b.specs.flatMap((s) =>
          s.tests.map((t): Check => {
            const titles = [...path, s.title],
              project = t.projectName;
            const file = relative(cwd, resolve(data.config.rootDir, s.file)).replaceAll('\\', '/');
            return {
              id: hash([file, t.projectId, project, titles]),
              file,
              titles,
              project,
              location: s.file,
              status:
                t.status === 'unexpected'
                  ? 'failed'
                  : t.status === 'skipped'
                    ? 'skipped'
                    : 'passed',
              known: true,
              attempts: t.results.map((r) => r.status),
              duration: t.results.reduce((sum, r) => sum + r.duration, 0),
              tokens: t.results.flatMap((r) =>
                r.attachments
                  .filter((a) => a.name.startsWith('testfold-'))
                  .map((a) => a.name.slice(9)),
              ),
            };
          }),
        );
        return [...tests, ...collect(b.suites, path, false)];
      });
    return collect(data.suites, [], true);
  },
  select(tests, all, dir) {
    const lines = [];
    for (const t of tests) {
      if (
        !t.location ||
        /:\d+(?::\d+)?$/.test(t.location) ||
        [t.location, t.project ?? '', ...t.titles].some(
          (s) => /[\r\n›]/.test(s) || s.trim() !== s,
        ) ||
        all.some(
          (other) =>
            !tests.includes(other) &&
            other.file === t.file &&
            other.project === t.project &&
            t.titles.every((v, i) => other.titles[i] === v),
        )
      )
        return;
      lines.push(['[' + t.project + ']', t.location, ...t.titles].join(' › '));
    }
    const path = join(dir, 'selection.txt');
    writeFileSync(path, lines.join('\n'));
    return ['--test-list', path];
  },
};
export function engine(s: Suite): Engine | undefined {
  if (s.incremental === false) return;
  if (s.incremental?.adapter) return s.incremental.adapter;
  if (!s.incremental && !/(?:^|[ /])(?:jest|vitest|playwright)(?:[ ./]|$)/.test(s.command)) return;
  if (s.type === 'playwright') return browser;
  if (s.type === 'vitest' || s.type === 'jest')
    return unit(s.type === 'vitest' || /\bvitest\b/.test(s.command));
  return;
}
