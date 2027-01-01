import { createHash, randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { z } from 'zod';
import type { RunContext, Suite, AggregatedResults } from '../config/types.js';
import { ExitCode } from '../config/types.js';
import type { RunOptions } from './runner.js';
import { acquireArtifactsLock, processExists } from '../utils/files.js';

// No command lines, filter values, or environment secrets in the history.
const key = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const recordSchema = z.object({
  format: z.literal('testfold-run-v1'),
  runId: z.uuid(),
  host: z.string(),
  pid: z.number().int().positive(),
  family: z.string().length(64),
  selection: z.string().length(64).nullable(),
  keep: z.boolean(),
  status: z.enum(['running', 'passed', 'failed']),
  order: z.number().int().nonnegative(),
  failedTests: z.record(z.string().length(64), z.number().int().positive()),
  exitCode: z.number().int().optional(),
  interrupted: z.boolean().optional(),
  totals: z
    .object({
      failed: z.number(),
      passed: z.number(),
      skipped: z.number(),
      duration: z.number(),
    })
    .optional(),
});
type Record = z.infer<typeof recordSchema>;

export interface Run extends RunContext {
  record: Record;
}

async function save(runDir: string, data: Record) {
  const temp = join(runDir, '.' + randomUUID());
  await writeFile(temp, JSON.stringify(data), { flag: 'wx', mode: 0o600 });
  await rename(temp, join(runDir, 'run.json'));
}

export async function startRun(root: string, suites: Suite[], options: RunOptions): Promise<Run> {
  await mkdir(root, { recursive: true });
  const runs = join(await realpath(root), 'runs');
  await mkdir(runs, { recursive: true, mode: 0o700 });
  if (!(await lstat(runs)).isDirectory())
    throw new Error('Expected a real Testfold runs directory');
  const runId = randomUUID();
  const runDir = join(runs, runId);
  const files = [options.file ?? []].flat();
  const external = options.selection ?? process.env.TESTFOLD_SELECTION;
  const partial =
    external || files.length || options.grep || options.grepInvert || options.passThrough?.length;
  const record: Record = {
    format: 'testfold-run-v1',
    runId,
    host: hostname(),
    pid: process.pid,
    family: key([
      resolve(options.cwd ?? process.cwd()),
      options.configPath && resolve(options.configPath),
      options.env,
      suites.map((s) => [s.name, s.type]).sort(),
    ]),
    selection: partial
      ? key([external, files, options.grep, options.grepInvert, options.passThrough ?? []])
      : null,
    keep: options.keep ?? process.env.TESTFOLD_KEEP === '1',
    status: 'running',
    order: 0,
    failedTests: {},
  };
  await mkdir(runDir, { mode: 0o700 });
  await save(runDir, record);
  return { runDir, runId, record };
}

export async function writersStopped(dir: string): Promise<boolean> {
  // A killed runner can leave a detached framework group writing its bundle.
  for (const file of await readdir(dir)) {
    if (!file.startsWith('child-')) continue;
    const pid = Number(file.slice(6));
    if (
      !Number.isSafeInteger(pid) ||
      pid < 1 ||
      processExists(pid) ||
      (process.platform !== 'win32' && processExists(-pid))
    )
      return false;
  }
  return true;
}

async function history(runs: string, family: string) {
  const records: Record[] = [];
  const retired: string[] = [];
  for (const entry of await readdir(runs, { withFileTypes: true })) {
    const id = entry.name.replace(/^\.retired-/, '');
    if (!entry.isDirectory() || !z.uuid().safeParse(id).success) continue;
    const file = join(runs, entry.name, 'run.json');
    try {
      if (!(await lstat(file)).isFile()) continue;
      const r = recordSchema.parse(JSON.parse(await readFile(file, 'utf8')));
      if (r.runId !== id || r.host !== hostname() || r.family !== family) continue;
      if (id === entry.name) records.push(r);
      else if (!r.keep) retired.push(join(runs, entry.name));
    } catch {
      // A new directory may not have its first record yet. Unknown data stays.
    }
  }
  return { records: records.sort((a, b) => b.order - a.order), retired };
}

// Only a successful rerun of the same selection resolves its failures.
// Distinct partial successes share two slots. Full runs have a separate slot.
function retention(previous: Record[], current: Record, passed: Map<string, number>) {
  const same = previous.filter((r) => r.status !== 'running' && r.selection === current.selection);
  const failures = same.filter((r) => r.status === 'failed' && !r.keep);
  const obsolete = new Set<Record>();
  const resolved =
    current.status === 'passed' &&
    failures.every((r) =>
      Object.entries(r.failedTests).every(([id, count]) => (passed.get(id) ?? 0) >= count),
    );
  if (current.status === 'passed') {
    for (const r of same) if (!r.keep && (r.status === 'passed' || resolved)) obsolete.add(r);
    if (current.selection !== null) {
      const recent = new Set([current.selection]);
      for (const r of previous) {
        if (r.status !== 'passed' || r.keep || r.selection === null) continue;
        recent.add(r.selection);
        if (recent.size > 2) obsolete.add(r);
      }
    }
  } else if (!current.keep) {
    for (const r of failures.slice(0, -1)) {
      obsolete.add(r);
      for (const [id, count] of Object.entries(r.failedTests)) {
        current.failedTests[id] = Math.max(current.failedTests[id] ?? 0, count);
      }
    }
  }
  const recovered = resolved
    ? failures.map(({ runId, exitCode, totals }) => ({ runId, exitCode, totals }))
    : [];
  return { obsolete, recovered };
}

export async function finishRun(run: Run, result?: AggregatedResults, interrupted = false) {
  const runs = dirname(run.runDir);
  if ((await realpath(run.runDir)) !== run.runDir) throw new Error('Run directory changed');
  // A parameterized test can report several rows under the same name.
  // Only a complete group of passing rows proves recovery.
  const passed = new Map<string, number>();
  const failedTests: Record['failedTests'] = {};
  for (const suite of result?.suites ?? []) {
    const groups = new Map<string, { count: number; passed: number; failed: number }>();
    const observe = (id: string) => {
      const group = groups.get(id) ?? { count: 0, passed: 0, failed: 0 };
      groups.set(id, group);
      group.count++;
      return group;
    };
    for (const test of suite.testResults ?? []) {
      const group = observe(key([suite.name, test.file, test.name]));
      if (test.status === 'passed') group.passed++;
      if (test.status === 'failed') group.failed++;
    }
    const reported = new Map<string, number>();
    for (const failure of suite.failedAssertions ?? []) {
      const id = key([suite.name, failure.filePath, failure.testName]);
      const count = (reported.get(id) ?? 0) + 1;
      reported.set(id, count);
      if (count > (groups.get(id)?.failed ?? 0)) observe(id).failed++;
    }
    for (const [id, group] of groups) {
      if (group.failed) failedTests[id] = group.count;
      if (!interrupted && group.passed === group.count) passed.set(id, group.count);
    }
  }
  const release = await acquireArtifactsLock(runs).catch(async (error) => {
    await save(run.runDir, {
      ...run.record,
      status: 'failed',
      failedTests,
      exitCode: ExitCode.INFRA_ERROR,
    });
    throw error;
  });
  const garbage: string[] = [];
  try {
    const { records, retired } = await history(runs, run.record.family);
    garbage.push(...retired);
    const current: Record = {
      ...run.record,
      ...(interrupted && { interrupted }),
      status: result?.success && !interrupted ? 'passed' : 'failed',
      failedTests,
      order: (records[0]?.order ?? 0) + 1,
    };
    const { obsolete, recovered } = retention(records, current, passed);
    const metadata = {
      ...current,
      recovered,
      totals: result?.totals,
      exitCode: result?.exitCode ?? ExitCode.INFRA_ERROR,
    };
    await save(run.runDir, metadata);
    for (const r of records) {
      if (r.keep || r.runId === run.runId) continue;
      const dir = join(runs, r.runId);
      if (r.status === 'running' ? processExists(r.pid) : !obsolete.has(r)) continue;
      if (!(await writersStopped(dir))) continue;
      // Remove only an owned direct child. Move it out of circulation before
      // releasing the short lock so recursive removal never blocks a test.
      const trash = join(runs, '.retired-' + r.runId);
      try {
        await rename(dir, trash);
        garbage.push(trash);
      } catch (error) {
        console.warn('Testfold could not retire', dir, error);
      }
    }
  } finally {
    await release();
    await Promise.all(
      garbage.map(async (dir) => {
        try {
          await rm(dir, { recursive: true, force: true });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
            console.warn('Testfold could not clean', dir, error);
        }
      }),
    );
  }
}

export async function prepareSuite(run: RunContext, suite: Suite): Promise<Suite> {
  const part = suite.name.toLowerCase().replace(/\s+/g, '-');
  const dir = resolve(run.runDir, 'artifacts', 'suites', part);
  const resultFile = join('suites', part, suite.resultFile);
  const logFile = join(dir, suite.logFile ?? suite.resultFile + '.log');
  const output = join(dir, suite.resultFile);
  if (output.normalize().toLowerCase() === logFile.normalize().toLowerCase())
    throw new Error('Result and log paths must differ');
  await mkdir(dir, { recursive: true });
  return {
    ...suite,
    resultFile,
    logFile,
    env: {
      ...suite.env,
      TESTFOLD_RUN_ID: run.runId,
      TESTFOLD_ARTIFACTS_DIR: dir,
      TESTFOLD_RESULT_FILE: output,
    },
  };
}
