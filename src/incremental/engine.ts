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
  vitestReporter: z.boolean().optional(),
  expectedStatus: z.string().optional(),
  blocked: z.boolean().optional(),
  duration: z.number().nonnegative(),
  tokens: z.array(z.string()).optional(),
});
export type Check = z.infer<typeof checkSchema>;
export interface Engine {
  /** Extra flags for a single invocation with all native retries disabled.
   * Absent if the adapter cannot enforce this for the configured command. */
  singleAttempt?(suite: Suite): string[] | undefined;
  /** Select every test in a file, allowing new cases to appear. */
  discover?(file: string, all: Check[]): string[] | undefined;
  /** Only for custom engines whose inventory cannot depend on imported data. */
  fixedInventory?: boolean;
  read(result: SuiteResult, cwd: string): Check[];
  select(
    tests: Check[],
    all: Check[],
    dir: string,
    write?: (path: string, data: string) => void,
  ): string[] | undefined;
}
export interface Policy {
  /** Index one complete invocation. Never append test selectors. */
  unit?: 'command';
  /** Project guarantees no test or framework config overrides retry flags. */
  nativeRetriesDisabled?: boolean;
  /** Shared project inputs of this suite, including reachable imports. */
  inputs?: string[];
  /** Inherited environment variables that affect this suite, including setup and children. */
  environment?: string[] | 'auto';
  /** Certified unrelated files. Observed dependencies always take precedence. */
  independent?: string[];
  independentProjects?: boolean;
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
            .object({
              testfoldVitest: z.unknown().optional(),
              testfoldAttempts: z.array(z.enum(['failed', 'passed', 'skipped'])).optional(),
            })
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
    !framework(suite.command) ||
    /--retr(?:ies|y)\b/.test(suite.command)
  )
    return;
  return flags;
}
function unit(vitest: boolean): Engine {
  return {
    discover(file, all) {
      if (file.startsWith('-') || /[\r\n]/.test(file)) return;
      if (
        vitest &&
        all.some((t) => t.file !== file && t.file.toLowerCase().includes(file.toLowerCase()))
      )
        return;
      return vitest ? [file] : ['--runTestsByPath', file];
    },
    singleAttempt: (s) => singleAttempt(s, vitest ? ['--retry=0'] : []),
    read(result, cwd) {
      const data = jest.parse(JSON.parse(readFileSync(result.resultFile, 'utf8')));
      return data.testResults.flatMap((row) =>
        row.assertionResults.map((a) => {
          const file = relative(cwd, resolve(cwd, row.name)).replaceAll('\\', '/');
          const titles = [...a.ancestorTitles, a.title];
          const status =
            a.status === 'passed' || a.status === 'failed' ? a.status : ('skipped' as const);
          const native = vitest ? a.meta?.testfoldAttempts : undefined;
          const n = vitest ? undefined : a.invocations;
          return {
            id: hash([file, titles]),
            file,
            titles,
            status,
            duration: a.duration ?? 0,
            known: native !== undefined || !!n,
            // Reporter presence and native retry evidence are independent.
            ...(vitest && a.meta?.testfoldVitest ? { vitestReporter: true } : {}),
            attempts: native ?? [
              ...Array<string>(Math.max(0, (n ?? 1) - 1)).fill('failed'),
              ...(status === 'skipped' && (n ?? 0) <= 1 ? [] : [status]),
            ],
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
      expectedStatus: z.string().optional(),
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
function browser(
  independent: boolean,
  unselectable: (reason: string) => void,
  together: boolean,
): Engine {
  return {
    discover(file) {
      if (/[\r\n]/.test(file)) return;
      return [
        '(?:^|[\\\\/])' + file.split('/').map(escape).join('[\\\\/]') + '$',
        ...(independent ? ['--no-deps'] : []),
      ];
    },
    singleAttempt: (s) => singleAttempt(s, ['--retries=0']),
    read(result, cwd) {
      const data = z
        .object({
          config: z.object({
            rootDir: z.string(),
            projects: z
              .array(z.object({ name: z.string().optional(), repeatEach: z.number() }))
              .min(1),
          }),
          suites: z.array(z.unknown()),
        })
        .parse(JSON.parse(readFileSync(result.resultFile, 'utf8')));
      const collect = (items: unknown[], parents: string[], root: boolean): Check[] =>
        items.flatMap((item) => {
          const b = block.parse(item);
          const path = root ? [] : [...parents, b.title];
          const tests = b.specs.flatMap((s) =>
            s.tests.map((t): Check => {
              const titles = [...path, s.title],
                project = t.projectName;
              const file = relative(cwd, resolve(data.config.rootDir, s.file)).replaceAll(
                '\\',
                '/',
              );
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
                expectedStatus: t.expectedStatus,
                blocked: t.status === 'skipped' && t.expectedStatus !== 'skipped',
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
      const tests = collect(data.suites, [], true);
      // The JSON reporter omits project dependencies. Only a complete,
      // successful joint invocation can be reused as a single unit.
      const projects = new Set(tests.map((test) => test.project));
      const complete =
        together &&
        projects.size === data.config.projects.length &&
        data.config.projects.every((p) => p.name && projects.has(p.name)) &&
        tests.every(
          (test) =>
            test.status === 'passed' && test.attempts.length === 1 && test.attempts[0] === 'passed',
        );
      if (
        data.config.projects.some((p) => p.repeatEach !== 1) ||
        (data.config.projects.length > 1 && !independent && !complete)
      )
        unselectable('Playwright project inventory requires independent, non-repeated projects');
      return tests;
    },
    select(tests, all, dir, write = writeFileSync) {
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
      write(path, lines.join('\n'));
      return ['--test-list', path, ...(independent ? ['--no-deps'] : [])];
    },
  };
}

// This is a deliberately small language, not a shell parser. A wrapper or
// positional filter can silently union its own tests with appended selectors.
function identify(command: string) {
  const tokens = command.trim().split(/[ \t]+/);
  if (/[\n\r]/.test(command)) return;
  let name = tokens.shift();
  if (name === 'node') {
    if (tokens[0] === '--experimental-vm-modules') tokens.shift();
    const bin = tokens.shift()?.replace(/^(?:\.\.?\/)*node_modules\//, '');
    name =
      bin === 'jest/bin/jest.js'
        ? 'jest'
        : bin === 'vitest/vitest.mjs'
          ? 'vitest'
          : bin === '@playwright/test/cli.js'
            ? 'playwright'
            : undefined;
  } else {
    if (name === 'corepack' && tokens[0] === 'pnpm') name = tokens.shift();
    if ((name === 'pnpm' && tokens.shift() === 'exec') || name === 'npx') name = tokens.shift();
    name = name?.replace(/^\.\/node_modules\/\.bin\//, '');
  }
  if (name !== 'jest' && name !== 'vitest' && name !== 'playwright') return;
  return { name, tokens };
}

// Interpreting a report never grants permission to rewrite a command.
export function usesVitest(suite: Suite) {
  return (
    suite.type === 'vitest' || (suite.type === 'jest' && identify(suite.command)?.name === 'vitest')
  );
}

export function framework(command: string) {
  const input = identify(command);
  if (!input) return;
  const { name, tokens } = input;
  if ((name === 'vitest' && tokens[0] === 'run') || (name === 'playwright' && tokens[0] === 'test'))
    tokens.shift();
  while (tokens.length) {
    const token = tokens.shift()!;
    if (name === 'jest' && ['--runInBand', '--json', '--verbose', '--silent'].includes(token))
      continue;
    if (name === 'vitest' && token === '--reporter=testfold/vitest') continue;
    if (name !== 'jest' && token === '--reporter=json') continue;
    if (
      (name === 'playwright' && /^--retries=\d+$/.test(token)) ||
      (name === 'vitest' && /^--retry=\d+$/.test(token))
    )
      continue;
    if (name === 'playwright' && token === '>"$TESTFOLD_RESULT_FILE"' && !tokens.length) continue;
    if (
      name === 'playwright' &&
      token === '>' &&
      tokens.length === 1 &&
      tokens.shift() === '"$TESTFOLD_RESULT_FILE"'
    )
      continue;
    if (name === 'playwright' && /^--output="\$TESTFOLD_ARTIFACTS_DIR\/[\w.-]+"$/.test(token))
      continue;
    const [key, ...values] = token.split('=');
    if (
      ![
        '--config',
        ...(name === 'jest' ? ['--testPathPatterns'] : []),
        ...(name !== 'playwright' ? ['--outputFile'] : []),
      ].includes(key!)
    )
      return;
    const value = values.length ? values.join('=') : tokens.shift();
    if (
      !value ||
      !(key === '--outputFile'
        ? value === '"$TESTFOLD_RESULT_FILE"'
        : /^[\w./][\w./-]*$/.test(value))
    )
      return;
  }
  return name;
}

function commandEngine(vitest: boolean): Engine {
  return {
    select: () => undefined,
    read(result, cwd) {
      if (vitest) return unit(true).read(result, cwd);
      return (result.testResults ?? []).map((t) => {
        const file = relative(cwd, resolve(cwd, t.file)).replaceAll('\\', '/');
        if (!file || file.startsWith('../') || !t.name?.trim())
          throw Error('Missing command identity');
        return {
          id: hash([file, t.name]),
          file,
          titles: [t.name],
          status: t.status,
          duration: t.duration,
          known: false,
          attempts: t.status === 'skipped' ? [] : [t.status],
        };
      });
    },
  };
}

// Reading the report is useful even when the suite cannot reuse results.
export function reportEngine(
  s: Suite,
  unselectable: (reason: string) => void,
  together = false,
): Engine | undefined {
  const policy = s.incremental || undefined;
  if (policy?.adapter) return policy.adapter;
  if (s.type === 'node' || (s.type === 'custom' && s.incremental === false))
    return commandEngine(false);
  if (policy?.unit === 'command') return commandEngine(s.type === 'vitest');
  const name = framework(s.command);
  if (!name || (name !== s.type && !(s.type === 'jest' && name === 'vitest'))) return;
  return name === 'playwright'
    ? browser(!!policy?.independentProjects, unselectable, together)
    : unit(name === 'vitest');
}

// The public selector requires unique IDs. Sessions can also report collisions.
export function engine(s: Suite): Engine | undefined {
  if (s.incremental === false) return;
  const adapter = reportEngine(s, (reason) => {
    throw Error(reason);
  });
  if (!adapter || s.incremental?.adapter) return adapter;
  return {
    ...adapter,
    read(result, cwd) {
      const checks = adapter.read(result, cwd);
      const seen = new Set<string>();
      for (const check of checks) {
        if (seen.has(check.id)) throw Error('Duplicate test identity');
        seen.add(check.id);
      }
      return checks;
    },
  };
}
