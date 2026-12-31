import { mkdirSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import { resolve, join, dirname, basename } from 'node:path';
import { hostname } from 'node:os';
import type { Suite, Config, SuiteResult, AggregatedResults } from '../config/types.js';
import type { RunOptions } from '../core/runner.js';
import { hash, engine, checkSchema, type Check, type Engine, type Policy } from './engine.js';
import { choose, snapshot, full, type Index, type Plan, type Inputs } from './inputs.js';
import { History } from './history.js';
import { collect } from '../instrumentation/collect.js';

type Invoke = (suite: Suite, args: string[]) => Promise<SuiteResult>;
type Prepared = { tests: Check[]; args: string[]; list?: string; discover: boolean };
type Job = {
  commands?: Prepared[];
  family: string;
  environment: string;
  plan: Plan;
  previous?: Index;
  policy: Policy;
  adapter?: Engine;
  scope: string;
  seq?: number;
  next?: Index;
  dir?: string;
  guarded?: boolean;
  checks?: Check[];
};
const selected = (o: RunOptions) =>
  !!(
    o.file?.length ||
    o.grep ||
    o.grepInvert ||
    o.passThrough?.length ||
    o.selection ||
    process.env.TESTFOLD_SELECTION
  );
function batches(tests: Check[]) {
  const byFile = new Map<string, Check[]>();
  for (const t of tests) {
    if (!byFile.has(t.file)) byFile.set(t.file, []);
    byFile.get(t.file)!.push(t);
  }
  return [...byFile.values()];
}

// Resolve every partial command before reserving history or entering hooks.
// Defer only the private output directory, which does not exist for --plan.
const placeholder = '__TESTFOLD_SELECTION__';
function prepare(job: Job) {
  const { plan, previous, adapter } = job;
  if (!plan.selected || !previous || !adapter) return;
  job.commands = [];
  for (const tests of batches(plan.selected)) {
    const file = tests[0]!.file;
    const discover = !!plan.rediscover?.includes(file) && !adapter.fixedInventory;
    let list: string | undefined;
    let args: string[] | undefined;
    if (discover) args = adapter.discover?.(file, previous.tests);
    else
      args = adapter.select(tests, previous.tests, placeholder, (_, data) => {
        list = data;
      });
    if (!args) return full('Cannot isolate identities');
    job.commands.push({ tests, args, list, discover });
  }
  return undefined;
}

// A later infrastructure error must not erase earlier assertions or their identities.
function combine(results: SuiteResult[], selection: SuiteResult['selection']): SuiteResult {
  const last = results.at(-1)!;
  if (results.length === 1) return { ...last, selection };
  return {
    ...last,
    selection,
    success: results.every((r) => r.success),
    passed: results.reduce((n, r) => n + r.passed, 0),
    failed: results.reduce((n, r) => n + r.failed, 0),
    skipped: selection?.selected ? 0 : results.reduce((n, r) => n + r.skipped, 0),
    duration: results.reduce((n, r) => n + r.duration, 0),
    failures: results.flatMap((r) => r.failures),
    testFiles: results.every((r) => r.testFiles)
      ? [...new Set(results.flatMap((r) => r.testFiles!))]
      : undefined,
    testResults: results.flatMap((r) => r.testResults ?? []).filter((t) => t.status !== 'skipped'),
    failedAssertions: results.flatMap((r) => r.failedAssertions ?? []),
    errorCategory:
      results.find((r) => r.errorCategory === 'timeout')?.errorCategory ??
      results.find((r) => r.errorCategory === 'infra_error')?.errorCategory ??
      results.find((r) => !r.success)?.errorCategory ??
      'none',
  };
}

export class Session {
  private jobs = new Map<string, Job>();
  private history?: History;
  private inputs?: Inputs;
  private root: string;
  constructor(
    private config: Config,
    private cwd: string,
    private options: RunOptions,
  ) {
    this.root = resolve(cwd, config.artifactsDir);
  }
  close() {
    this.history?.close();
  }
  async plan(suites: Suite[]) {
    const o = this.options;
    const environment = Object.entries(process.env)
      .filter(
        ([k]) =>
          !/^(_|SHLVL|OLDPWD|npm_config_argv|npm_lifecycle_script|TESTFOLD_KEEP|CODEX_.*|TERM_SESSION_ID)$/.test(
            k,
          ),
      )
      .sort();
    for (const s of suites) {
      const policy = s.incremental || {};
      const family = hash([
        hostname(),
        this.cwd,
        o.configPath,
        o.env,
        suites.map((x) => [x.name, x.type]).sort(),
        s.name,
        s.type,
      ]);
      const scope = hash([this.cwd, s.name]);
      const envFile = o.env && s.environments?.[o.env]?.envFile;
      const extra = [o.configPath, envFile].map((f) =>
        f && existsSync(resolve(this.cwd, f))
          ? hash(readFileSync(resolve(this.cwd, f), 'utf8'))
          : null,
      );
      const fingerprint = hash([
        extra,
        s,
        this.config.hooks,
        this.config.testsDir,
        this.config.parallel,
        this.config.failFast,
        o.parallel,
        o.failFast,
        readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
        environment,
        process.version,
        process.platform,
        process.arch,
      ]);
      const adapter = engine(s);
      const job: Job = {
        family,
        scope,
        environment: fingerprint,
        policy,
        adapter,
        plan: full('Unindexed command or explicit filters'),
      };
      this.jobs.set(s.name, job);
      if (!adapter || selected(o)) continue;
      this.history ??= new History(this.root, !!o.plan);
      job.previous = await this.history.previous(family);
      this.inputs ??= snapshot(
        this.cwd,
        this.root,
        o.base,
        o.rebuildIndex ? undefined : job.previous?.inputs,
      );
      job.plan =
        o.full || o.rebuildIndex || policy.external
          ? full('Forced full run')
          : choose(job.previous, this.inputs, fingerprint, policy);
      const fallback = prepare(job);
      if (fallback) {
        job.plan = fallback;
        job.commands = undefined;
      }
    }
  }
  report(s: Suite) {
    const p = this.jobs.get(s.name)!.plan;
    return {
      reason: p.reason,
      rediscover: p.rediscover,
      reused: p.reused,
      skipped: p.skipped,
      selected: p.selected?.map((t) => t.id),
      tests: p.selected?.map((t) => ({
        id: t.id,
        file: t.file,
        project: t.project,
        titles: t.titles,
      })),
      executed: 0,
      flaky: [],
      attempts: {},
    };
  }
  invalidate(s: Suite) {
    this.jobs.get(s.name)!.next = undefined;
  }
  active(s: Suite) {
    return this.jobs.get(s.name)!.plan.selected?.length !== 0;
  }
  get partial() {
    return [...this.jobs.values()].some((j) => j.plan.selected !== undefined);
  }
  async start(suites: Suite[], run: string) {
    for (const s of suites) {
      const j = this.jobs.get(s.name)!;
      if (!this.active(s)) continue;
      if (j.policy.external) {
        if (
          this.options.failed ||
          j.policy.retries ||
          j.policy.retrySafe ||
          !j.adapter ||
          s.type === 'jest' ||
          j.policy.adapter ||
          /\b(retries|retry)\b/.test(s.command) ||
          this.options.passThrough?.length
        )
          throw Error('Unsafe external retry configuration');
        this.history ??= new History(this.root, false);
        await this.history.guard(j.scope, run, this.options.acknowledge);
        j.guarded = true;
      }
      if (!j.adapter || selected(this.options)) continue;
      s.env!.TESTFOLD_PLAN = JSON.stringify({
        mode: j.plan.selected ? 'partial' : 'full',
        count: j.plan.selected?.length,
      });
      j.seq = this.history!.begin(j.family, run, j.plan.reason);
      j.dir = join(s.env!.TESTFOLD_ARTIFACTS_DIR!, 'coverage');
      if (j.policy.coverage) {
        mkdirSync(j.dir, { recursive: true });
        s.env!.TESTFOLD_COVERAGE_DIR = j.dir;
      }
    }
  }
  async run(s: Suite, invoke: Invoke): Promise<SuiteResult> {
    const j = this.jobs.get(s.name)!;
    const safeArgs = j.policy.external
      ? [s.type === 'playwright' ? '--retries=0' : '--retry=0']
      : [];
    if (!j.seq || !j.adapter) return invoke(s, safeArgs);
    const adapter = j.adapter;
    let batch = 0;
    let executed = 0;
    const base = dirname(s.env!.TESTFOLD_RESULT_FILE!);
    const attempts: Record<string, string[]> = Object.create(null);
    const results: SuiteResult[] = [];
    const actual = new Map<string, Check>();
    const pending = new Set(j.plan.selected?.map((t) => t.id));
    const state: Index = {
      environment: j.environment,
      inputs: this.inputs!,
      tests: j.plan.selected ? [...j.previous!.tests] : [],
      hits: j.plan.selected ? { ...j.previous!.hits } : {},
      pending: [],
      incomplete: j.plan.selected ? j.previous!.incomplete : false,
    };
    const execute = async (tests?: Check[], prepared?: Prepared): Promise<boolean> => {
      const dir = batch === 0 ? base : join(base, 'attempt-' + batch);
      mkdirSync(dir, { recursive: true });
      const args = prepared
        ? prepared.args.map((arg) =>
            arg === join(placeholder, 'selection.txt') ? join(dir, 'selection.txt') : arg,
          )
        : tests
          ? adapter.select(tests, state.tests, dir)
          : [];
      if (prepared?.list !== undefined) writeFileSync(join(dir, 'selection.txt'), prepared.list);
      if (!args) throw Error('Cannot isolate retry');
      const command =
        batch === 0
          ? s
          : {
              ...s,
              resultFile: join(dirname(s.resultFile), 'attempt-' + batch, basename(s.resultFile)),
              logFile: join(dir, basename(s.logFile!)),
            };
      const result = await invoke(command, [...args, ...safeArgs]);
      results.push(result);
      batch++;
      let checks: Check[] = [];
      try {
        checks = checkSchema.array().parse(adapter.read(result, this.cwd));
      } catch {
        if (!tests) {
          executed += result.testResults?.filter((t) => t.status !== 'skipped').length ?? 0;
          return false;
        }
      }
      const ran = checks.filter((t) => t.status !== 'skipped');
      executed +=
        ran.length || result.testResults?.filter((t) => t.status !== 'skipped').length || 0;
      const unique = new Set(checks.map((t) => t.id)).size === checks.length;
      this.history!.append(
        j.seq!,
        batch,
        checks.filter((t) => t.attempts.length),
      );
      if (result.errorCategory === 'infra_error' || result.errorCategory === 'timeout')
        return false;
      if (
        !unique ||
        (!tests && checks.filter((t) => t.status === 'skipped').length !== result.skipped) ||
        ran.filter((t) => t.status === 'failed').length !== result.failed ||
        ran.length !== result.passed + result.failed ||
        (tests &&
          (prepared?.discover
            ? !ran.length || checks.some((t) => t.file !== tests[0]!.file)
            : ran.length !== tests.length || tests.some((t) => !ran.some((r) => r.id === t.id))))
      ) {
        if (tests) {
          result.success = false;
          result.errorCategory = 'infra_error';
          result.failures.push({
            testName: 'Selection',
            filePath: '',
            error: 'Framework did not execute exactly the selected tests',
          });
        }
        return false;
      }
      if (
        !tests &&
        (!checks.length || checks.some((t) => !Object.hasOwn(state.inputs.files, t.file)))
      )
        return false;
      if (!tests) state.tests = checks;
      if (tests && prepared?.discover) {
        state.tests = [...state.tests.filter((t) => t.file !== tests[0]!.file), ...checks];
        for (const t of tests) pending.delete(t.id);
      }
      for (const t of ran) {
        const prior = actual.get(t.id);
        if (prior) t.tokens = [...(prior.tokens ?? []), ...(t.tokens ?? [])];
        actual.set(t.id, t);
        pending.delete(t.id);
        (attempts[t.id] ??= []).push(...t.attempts);
      }
      state.tests = state.tests.map((t) => actual.get(t.id) ?? t);
      state.pending = [...pending];
      if (
        tests &&
        !this.config.hooks &&
        !j.policy.coverage &&
        !j.policy.external &&
        j.policy.retrySafe &&
        pending.size
      )
        this.history!.save(j.seq!, state);
      return true;
    };
    let ok = true;
    if (j.plan.selected) {
      for (const cmd of j.commands!)
        if (!(await execute(cmd.tests, cmd))) {
          ok = false;
          break;
        }
    } else ok = await execute();
    const initial = results.length;
    const limit = j.policy.retrySafe ? (j.policy.retries ?? 0) : 0;
    for (let n = 0; ok && n < limit; n++) {
      const failed = [...actual.values()].filter((t) => t.status === 'failed');
      if (!failed.length) break;
      let retried = false;
      for (const failures of batches(failed)) {
        const group = j.policy.groupByFile
          ? state.tests.filter((t) => t.file === failures[0]!.file && t.status !== 'skipped')
          : failures;
        if (
          group.some((t) => !t.known || !attempts[t.id]?.length || attempts[t.id]!.length > limit)
        )
          continue;
        retried = true;
        if (!(await execute(group))) {
          ok = false;
          break;
        }
      }
      if (!retried) break;
    }
    const first = results[0]!;
    const ran = [...actual.values()];
    if (ok && ran.length) {
      j.next = state;
      j.checks = ran;
    }
    const selection = {
      ...this.report(s),
      attempts,
      executed,
      flaky: ran
        .filter(
          (t) =>
            t.status === 'passed' &&
            attempts[t.id]!.some((a) => a === 'failed' || a === 'timedOut'),
        )
        .map((t) => t.id),
    };
    if (!ok || initial === results.length) {
      const combined = combine(results, selection);
      if (j.plan.selected && ok) {
        combined.skipped = state.tests.filter(
          (t) => t.status === 'skipped' && j.plan.rediscover?.includes(t.file),
        ).length;
        combined.testResults = combined.testResults?.filter((t) => t.status !== 'skipped');
      }
      return combined;
    }
    const failures = ran.filter((t) => t.status === 'failed');
    return {
      ...first,
      selection,
      passed: ran.length - failures.length,
      failed: failures.length,
      skipped: j.plan.selected ? 0 : first.skipped,
      duration: results.reduce((n, r) => n + r.duration, 0),
      success: !failures.length,
      errorCategory: failures.length ? 'test_failure' : 'none',
      testFiles: [...new Set(ran.map((t) => resolve(this.cwd, t.file)))],
      testResults: ran.map((t) => ({
        file: resolve(this.cwd, t.file),
        name: t.titles.join(' > '),
        status: t.status,
        duration: t.duration,
      })),
      failures: failures.map((t) => ({
        filePath: t.file,
        testName: t.titles.join(' > '),
        error: 'Failed after ' + attempts[t.id]!.length + ' attempt(s). See attempt reports.',
      })),
    };
  }
  finish(results: AggregatedResults, run: string) {
    if (!this.history) return;
    const stable =
      this.inputs &&
      hash(this.inputs.files) === hash(snapshot(this.cwd, this.root, undefined, this.inputs).files);
    if (!stable && this.partial)
      throw Error('Project inputs changed during partial execution. Run again.');
    for (const [name, j] of this.jobs) {
      const result = results.suites.find((r) => r.name === name);
      if (!result) continue;
      if (j.guarded && result.success) this.history.release(j.scope, run);
      if (!j.seq) continue;
      const state = stable && results.exitCode <= 1 && j.next;
      if (state && j.policy.coverage) {
        const hits = collect(j.dir!, this.cwd, j.checks!);
        if (!hits) state.incomplete = true;
        else Object.assign(state.hits, hits);
      }
      this.history.save(j.seq, state || undefined, results.exitCode);
    }
  }
}
