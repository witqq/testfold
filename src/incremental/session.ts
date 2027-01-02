import { keyDigest } from '../instrumentation/case-inputs.js';
import { collectCalls, narrow } from './functions.js';
import { suitePaths } from '../config/defaults.js';
import { restore, publish } from './portable.js';
import { mkdirSync, readFileSync, existsSync, writeFileSync, rmSync } from 'node:fs';
import { relative, resolve, join, dirname, basename } from 'node:path';
import { hostname } from 'node:os';
import type { Suite, Config, SuiteResult, AggregatedResults } from '../config/types.js';
import type { RunOptions } from '../core/runner.js';
import {
  hash,
  framework,
  reportEngine,
  checkSchema,
  usesVitest,
  type Check,
  type Engine,
  type Policy,
} from './engine.js';
import { graphOptions, incorporateGraph, transformOptions } from './vite.js';
import {
  choose,
  dynamicSites,
  environmentScope,
  journalFailure,
  changedInput,
  snapshot,
  full,
  withGroups,
  type Index,
  type Plan,
  type Inputs,
} from './inputs.js';
import { observeCommand, incorporateReads, readInputs } from './reads.js';
import { Effects } from './effects.js';
import { SharedReads } from './shared.js';
import { History } from './history.js';
import { refineSelection, reportedGaps, warnings } from './diagnostics.js';
import { digest } from '../instrumentation/events.js';
import { collect, confirmsService, verifySources } from '../instrumentation/collect.js';

type Invoke = (suite: Suite, args: string[], rediscover?: boolean) => Promise<SuiteResult>;
type Prepared = { tests: Check[]; args: string[]; list?: string; discover: boolean };
type Job = {
  checkpoint: boolean;
  commands?: Prepared[];
  family: string;
  environment: string;
  configuration: string;
  variables: string[];
  changedEnvironment?: string[];
  causes?: ReturnType<typeof refineSelection>['causes'];
  changes?: number;
  graphGaps?: string[];
  bindEnvironment?: (state: Index) => void;
  plan: Plan;
  previous?: Index;
  policy: Policy;
  reader?: Engine;
  adapter?: Engine;
  scope: string;
  seq?: number;
  duplicate?: string;
  notCached?: string;
  coverageGap?: string;
  next?: Index;
  dir?: string;
  single?: string[];
  checks?: Check[];
  jestCoverage?: boolean;
  marker?: string;
  serviceRevision?: string;
  serviceSources?: readonly (readonly [string, string])[];

  serviceChild?: boolean;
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
function prepare(job: Job, suite: Suite) {
  const { plan, previous, adapter } = job;
  if (!plan.selected || !previous || !adapter) return;
  job.commands = [];
  const engine = !job.policy.adapter && framework(suite.command);
  if (
    engine === 'playwright' &&
    !job.policy.independentProjects &&
    plan.selected.length &&
    previous.tests.some((test) => test.project !== previous.tests[0]?.project)
  )
    return full('Playwright projects run together');
  // A checkpoint can save a completed file only when its result is reusable.
  // Files that must run again on every invocation can share one process.
  const mandatory = new Set<string>();
  if (job.checkpoint && job.policy.environment === 'auto') {
    for (const cause of job.causes ?? []) {
      if (
        cause.scope === 'files' &&
        (cause.source === 'process' ||
          cause.reason === 'Active filesystem watcher' ||
          cause.reason === 'Dynamic environment access')
      )
        for (const owner of cause.owners ?? []) mandatory.add(owner);
    }
  }
  const combineFiles = engine === 'jest' || engine === 'vitest';
  let batch: Prepared | undefined;
  let bytes = 0;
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
    // Only validated full-file selectors compose. Name filters and retries
    // stay separate so one file cannot satisfy another file's assertion.
    if (combineFiles && discover && (!job.checkpoint || mandatory.has(file))) {
      const size = Buffer.byteLength(file) + 1;
      if (batch && bytes + size < 32768) {
        batch.tests.push(...tests);
        batch.args.push(file);
        bytes += size;
        continue;
      }
      bytes = size;
      batch = { tests, args, discover };
      job.commands.push(batch);
    } else {
      batch = undefined;
      job.commands.push({ tests, args, list, discover });
    }
  }
  return undefined;
}

// A later infrastructure error must not erase earlier assertions or their identities.
function combine(results: SuiteResult[], selection: SuiteResult['selection']): SuiteResult {
  const last = results.at(-1)!;
  if (results.length === 1) return { ...last, selection };
  return {
    ...last,
    processes: results.flatMap((r) => r.processes ?? []),
    selection,
    success: results.every((r) => r.success),
    passed: results.reduce((n, r) => n + r.passed, 0),
    failed: results.reduce((n, r) => n + r.failed, 0),
    skipped: results.reduce((n, r) => n + r.skipped, 0),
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

// Never expose coverage tokens or substitute the previous plan for results.
function identity({ id, file, project, titles }: Check) {
  return { id, file, project, titles };
}
function observation(t: Check) {
  return { ...identity(t), status: t.status, known: t.known };
}

type Ambiguities = NonNullable<NonNullable<SuiteResult['selection']>['ambiguous']>;
function readChecks(adapter: Engine, result: SuiteResult, cwd: string, ambiguous: Ambiguities) {
  const checks = checkSchema.array().parse(adapter.read(result, cwd));
  const groups = new Map<string, Check[]>();
  for (const check of checks) {
    const group = groups.get(check.id);
    if (group) group.push(check);
    else groups.set(check.id, [check]);
  }
  for (const [id, group] of groups) {
    if (group.length > 1)
      ambiguous.push({
        id,
        observations: group.map((t) => ({ ...observation(t), attempts: t.attempts })),
      });
  }
  return ambiguous.length ? checks.filter((t) => groups.get(t.id)!.length === 1) : checks;
}
function collisions(ambiguous: Ambiguities) {
  const first = ambiguous[0]?.observations;
  if (!first) return {};
  const test = first[0]!;
  return {
    ambiguous,
    notCached: `Duplicate test identity in ${test.file} › ${test.titles.join(' › ')} (${first.length} occurrences)`,
  };
}

function flaky(test: Check, attempts = test.attempts) {
  return (
    test.status === 'passed' &&
    attempts.length > 1 &&
    attempts.some((a) => a !== 'skipped' && a !== (test.expectedStatus ?? 'passed'))
  );
}

export class Session {
  private jobs = new Map<string, Job>();
  private history?: History;
  private effects?: Effects;
  private inputs?: Inputs;
  private callFiles = new Set<string>();
  private indexing?: NonNullable<SuiteResult['selection']>['indexing'];
  private root: string;
  constructor(
    private config: Config,
    private cwd: string,
    private options: RunOptions,
    private instance?: string,
    private shared = new SharedReads(),
  ) {
    this.root = resolve(cwd, config.artifactsDir);
  }
  async observe<T>(call: () => T, suite?: Suite) {
    const j = suite && this.jobs.get(suite.name);
    const lifecycle =
      j?.policy.coverage && this.config.hooks?.beforeReuse && this.config.hooks.beforeSuite
        ? () => {
            j.serviceChild = true;
          }
        : undefined;
    return this.inputs ? this.shared.during(this.cwd, call, lifecycle) : call();
  }
  private mount(s: Suite, j: Job) {
    if (!j.policy.coverage || j.marker) return;
    const dir = join(s.env!.TESTFOLD_ARTIFACTS_DIR!, 'coverage');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const marker = join(dir, '.active.json');
    writeFileSync(marker, JSON.stringify({ run: s.env!.TESTFOLD_RUN_ID }), {
      flag: 'wx',
      mode: 0o600,
    });
    j.marker = marker;
    j.dir = dir;
    writeFileSync(join(dir, '.preparing'), '', { flag: 'wx', mode: 0o600 });
    s.env!.TESTFOLD_COVERAGE_DIR = dir;
  }
  verifyService(
    s: Suite,
    phase: 'reuse' | 'start',
    guard?: import('../config/types.js').GuardResult | void,
  ) {
    const j = this.jobs.get(s.name)!;
    if (!j.policy.coverage) return;
    const revision = guard?.serviceRevision;
    const sources = guard?.serviceSources;
    const files = sources ? verifySources(this.cwd, sources) : [];
    if (phase === 'start') j.serviceSources = sources;
    const current = typeof revision === 'string' && revision.trim() ? digest(revision) : undefined;
    if (phase === 'start') j.serviceRevision = current;
    if (!j.plan.reused) return;
    if (
      current === j.previous?.serviceRevision &&
      hash(files) === hash(j.previous?.serviceSources ?? []) &&
      (current ? phase === 'reuse' || confirmsService(j.dir!, current) : !j.serviceChild)
    )
      return;
    // The guard can expand a proposed reuse before any test command runs.
    j.plan = full('Service revision changed or unconfirmed');
    j.causes = [{ source: 'selection', reason: j.plan.reason, scope: 'suite' }];
    j.commands = undefined;
    j.next = undefined;
    this.mount(s, j);
    s.env!.TESTFOLD_PLAN = JSON.stringify({ mode: 'full' });
  }
  close() {
    this.effects?.close();
    this.history?.close();
    for (const job of this.jobs.values())
      if (job.marker) {
        rmSync(job.marker, { force: true });
        rmSync(join(job.dir!, '.preparing'), { force: true });
      }
  }
  async plan(suites: Suite[]) {
    const o = this.options;
    if (o.failed && (selected(o) || o.full || o.rebuildIndex))
      throw Error('Use --failed without explicit test filters or a forced full run');
    const portable = o.portable;
    const baseline = portable ? (portable.restore === false ? {} : restore(this.root)) : undefined;
    if (
      portable &&
      (!portable.project.trim() || !portable.profile.trim() || !Array.isArray(portable.environment))
    )
      throw Error('Declare portable project, profile and environment');
    for (const s of suites) {
      const policy = s.incremental || {};
      const family = hash([
        portable ? { ...portable, restore: undefined } : [hostname(), this.cwd],
        portable && o.configPath
          ? relative(this.cwd, resolve(this.cwd, o.configPath))
          : o.configPath,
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
      // Serialized functions cannot identify captured data or validated wrappers.
      const callbacks =
        this.config.hooks ||
        policy.adapter ||
        Object.values(s.environments ?? {}).some((env) => env.urlExtractor);
      const configuration = hash([
        'config-v54-jest-deferred-owners',
        callbacks && !portable ? this.instance : undefined,
        extra,
        s,
        this.config.hooks,
        this.config.testsDir,
        this.config.parallel,
        this.config.failFast,
        o.parallel,
        o.failFast,
        readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
        process.version,
        process.platform,
        process.arch,
        process.getuid?.(),
        process.geteuid?.(),
        process.getgid?.(),
        process.getegid?.(),
      ]);
      const job: Job = {
        checkpoint:
          !!policy.retrySafe && !this.config.hooks && !policy.coverage && !policy.external,
        family,
        scope,
        configuration,
        variables: [],
        environment: configuration,
        policy,
        plan: full(
          selected(o)
            ? 'Explicit filters'
            : s.incremental === false
              ? 'Incremental selection disabled'
              : 'Unindexed command',
        ),
      };
      // A readable report need not be a safe inventory for selection or retries.
      job.reader = reportEngine(
        s,
        (reason) => {
          job.notCached = reason;
        },
        true,
      );
      if (s.incremental !== false) job.adapter = job.reader;
      job.single = job.adapter?.singleAttempt?.(s);
      if (
        policy.retries !== undefined &&
        (!job.single ||
          o.passThrough?.length ||
          (o.file && [o.file].flat().some((v) => v.startsWith('-'))))
      )
        throw Error('A retry budget requires a certified single attempt and no pass-through flags');
      if (
        policy.external &&
        (o.failed ||
          policy.retries ||
          policy.retrySafe ||
          !job.single ||
          o.passThrough?.length ||
          (o.file && [o.file].flat().some((v) => v.startsWith('-'))))
      )
        throw Error(
          'External actions require a certified single attempt, without retry or pass-through flags',
        );
      this.jobs.set(s.name, job);
      if (!job.adapter || selected(o)) continue;
      this.history ??= new History(this.root, !!o.plan);
      let duplicate: string | undefined;
      job.previous = baseline
        ? baseline[family]
        : await this.history.previous(family, (file) => {
            duplicate = file;
          });
      const runnerConfig = o.configPath
        ? relative(this.cwd, resolve(this.cwd, o.configPath)).replaceAll('\\', '/')
        : undefined;
      if (!this.inputs) {
        const start = performance.now();
        this.inputs = snapshot(
          this.cwd,
          this.root,
          o.base,
          o.rebuildIndex || job.previous?.configuration !== configuration
            ? undefined
            : job.previous.inputs,
          { file: runnerConfig, prepare: !this.instance && !!this.config.hooks?.beforeSnapshot },
          this.callFiles,
        );
        this.shared.apply(this.inputs);
        this.indexing = {
          durationMs: performance.now() - start,
          entries: Object.keys(this.inputs.files).length,
        };
      }
      const inputs = this.inputs;
      const automatic = policy.environment === 'auto';
      const entries = automatic ? Object.entries(inputs.envReads ?? {}) : [];
      const required = new Set(portable?.environment);
      if (policy.environment && policy.environment !== 'auto')
        for (const key of policy.environment) required.add(key);
      // Capture before hooks and commands can change the parent environment.
      // A cold run can establish a narrower inventory only after execution.
      const all = new Set(required);
      for (const [, reads] of entries) for (const name of reads ?? []) all.add(name);
      const hashes = new Map(
        [...all].map((key) => [
          key,
          hash([configuration, key, Object.hasOwn(process.env, key) ? process.env[key] : null]),
        ]),
      );
      // Preserve the pre-hook environment locally. Persist only fingerprints
      // for keys actually probed, distinguishing absent keys from empty strings.
      const computed = entries.filter(([file]) =>
        inputs.dynamicSites?.[file]?.some(
          (site) => site.kind === 'Computed process environment key',
        ),
      );
      const values = automatic
        ? new Map(Object.entries(process.env).map(([name, value]) => [keyDigest(name), value]))
        : undefined;
      function keyValue(id: string) {
        return hash([configuration, id, values?.get(id) ?? null]);
      }
      function fingerprint(target: Pick<Index, 'variables' | 'environment'>, state?: Index) {
        const scope =
          runnerConfig || !callbacks
            ? environmentScope(state, inputs, s, policy, runnerConfig)
            : undefined;
        if (
          values &&
          state &&
          scope?.isolated &&
          !state.incompleteJournal &&
          process.platform !== 'win32'
        ) {
          const binding = target === state;
          if (binding) state.observedValues = Object.create(null);
          // Positive observations count even if the AST never saw process.env
          // (for example, a process listener can read it through this).
          const observed = new Map<string, Set<string>>();
          const incomplete = new Set<string>();
          for (const t of state.tests) {
            const trace = state.caseReads?.[t.file];
            const record = trace?.tests[t.id];
            if (!record || t.attempts.length !== 1 || t.status === 'skipped')
              incomplete.add(t.file);
            if (!trace) continue;
            if (!observed.has(t.file)) observed.set(t.file, new Set(trace.shared.keys));
            const keys = observed.get(t.file)!;
            if (record) for (const id of record.keys) keys.add(id);
          }
          for (const [owner, keys] of observed) {
            for (const id of keys) {
              const value = keyValue(id);
              if (binding) state.observedValues![id] = value;
              else if (state.observedValues?.[id] !== value) scope.changedReaders.add(owner);
            }
          }
          // Only complete observations can clear a static uncertainty.
          for (const [file] of computed) {
            if (state.vitest?.config.length || state.vitest?.setup.length) break;
            if (state.inputs.files[file] !== inputs.files[file]) continue;
            const owners = scope.ownership(file);
            if (owners.scope !== 'files' || !owners.owners.length || !state.observedValues)
              continue;
            // A missing trace in one isolated owner cannot vouch for that file,
            // but it need not discard another owner's complete journal.
            scope.untrackedReaders.set(
              file,
              owners.owners.filter((owner) => !observed.has(owner) || incomplete.has(owner)),
            );
          }
        }
        const keys = new Set(required);
        let dynamic: Plan['cause'];
        for (const [file, reads] of entries) {
          const outside = scope && !scope.roots.has(file);
          if (outside && !scope.uncertain) continue;
          if (dynamicSites(inputs, file, scope)?.length ?? reads === null) {
            if (!dynamic || (!outside && dynamic.dependency)) {
              dynamic = outside
                ? { file, dependency: scope.uncertain, setting: 'incomplete dependency graph' }
                : { file };
            }
          }
          for (const key of reads ?? []) keys.add(key);
        }
        const names = [...keys].sort();
        if (automatic && !dynamic) {
          const child = Object.keys(state?.children ?? {})[0];
          if (inputs.sharedChild || state?.inputs.sharedChild || child)
            dynamic = { file: child ?? runnerConfig ?? '*', setting: 'Observed child process' };
        }
        target.variables = names.map((key) => hashes.get(key)!);
        target.environment = hash([configuration, target.variables]);
        return { dynamic, names, scope };
      }
      const {
        dynamic,
        names,
        scope: ownership,
      } = fingerprint(
        job,
        job.previous?.configuration === configuration ? job.previous : undefined,
      );
      if (automatic)
        job.bindEnvironment = (state) => {
          fingerprint(state, state);
          if (job.plan.selected && state.environment !== job.environment) state.incomplete = true;
        };
      job.plan =
        o.full || o.rebuildIndex || policy.external
          ? full('Forced full run')
          : duplicate && Object.hasOwn(this.inputs.files, duplicate)
            ? full('Duplicate test identity in previous report', { file: duplicate })
            : choose(
                job.previous,
                this.inputs,
                job,
                policy,
                portable?.isolatedTests,
                runnerConfig,
                dynamic,
                ownership,
              );
      const previousVariables = job.previous?.variables;
      if (
        job.previous?.configuration === configuration &&
        previousVariables &&
        job.previous.environment !== job.environment
      ) {
        const previousValues = new Set(previousVariables);
        job.changedEnvironment = names.filter((_, i) => !previousValues.has(job.variables[i]!));
      }
      const details = refineSelection(job.plan, {
        inputs,
        state: job.previous,
        scope: ownership,
        automatic,
        required,
        policy,
        runnerConfig,
        changed: job.changedEnvironment ?? [],
      });
      job.plan = narrow(details.plan, job.previous, inputs, ownership, policy, details.changes);
      job.causes = details.causes;
      if (o.plan && ownership) job.graphGaps = [...ownership.gaps];
      job.changes = details.changes;
      if (
        !o.rebuildIndex &&
        job.previous &&
        (job.plan.selected || job.previous.environment === job.environment)
      )
        this.shared.merge(job.previous.inputs, !!job.plan.selected);
      const fallback = prepare(job, s);
      if (fallback) {
        job.plan = fallback;
        job.causes.push({ reason: fallback.reason, source: 'selection', scope: 'suite' });
        job.commands = undefined;
      }
    }
  }
  observations(s: Suite) {
    const job = this.jobs.get(s.name)!;
    const state = job.previous;
    // A reusable result after an unrelated edit is not a fresh graph.
    // Planning also cannot attest to hooks which only run during execution.
    if (
      !state ||
      job.plan.selected?.length !== 0 ||
      job.changes !== 0 ||
      this.config.hooks?.beforeSnapshot ||
      this.config.hooks?.beforeReuse ||
      state.pending.length ||
      state.pendingFiles?.length ||
      state.incomplete ||
      state.environment !== job.environment ||
      state.configuration !== job.configuration ||
      state.tests.some(
        (t) => t.status !== 'passed' || !t.attempts.length || t.attempts.at(-1) !== 'passed',
      )
    )
      return;
    // A retry can replace the first attempt's evidence. Keep the outcomes,
    // but never present the final attempt as a trace of the whole run.
    const single = state.tests.every((t) => t.attempts.length === 1);
    const calls = single ? state.calls : undefined;
    const reads = single ? state.caseReads : undefined;
    return {
      observationGaps: reportedGaps(state),
      // Resolver evidence and parser uncertainty are distinct from cache eligibility.
      graphGaps: job.graphGaps,
      causes: job.causes,
      edges: state.inputs.edges,
      resolutions: state.resolutions,
      vitest: state.vitest,
      // Filesystem events name reading files, not individual assertions.
      readersByFile: state.reads,
      sharedInputs: Object.fromEntries(
        Object.entries(reads ?? {}).map(([file, value]) => [file, value.shared]),
      ),
      outside: calls?.outside,
      tests: state.tests.map(({ id, file, project, titles, status, duration, attempts }) => ({
        id,
        file,
        project,
        titles,
        attempts,
        status,
        duration,
        calls: calls?.tests[id],
        inputs: reads?.[file]?.tests[id],
        hits: single ? state.hits[id] : undefined,
      })),
      complete: {
        graph: single && job.graphGaps?.length === 0,
        calls: state.tests.every((t) => !!calls?.tests[t.id]),
        readsById: state.tests.every((t) => !!reads?.[t.file]?.tests[t.id]),
      },
    };
  }
  notices(s: Suite) {
    const job = this.jobs.get(s.name)!;
    return (
      job.causes &&
      warnings(job.plan, job.causes, job.previous?.tests.length ?? 0, job.changes ?? 0)
    );
  }
  report(s: Suite, includeNames = false) {
    const job = this.jobs.get(s.name)!;
    const p = job.plan;
    const selectedIds = p.selected && new Set(p.selected.map((t) => t.id));
    const retained = selectedIds && job.previous?.tests.filter((t) => !selectedIds.has(t.id));
    return {
      reason: p.reason,
      changedEnvironment: job.changedEnvironment,
      cause: p.cause,
      causes: job.causes,
      warnings: this.notices(s),
      observedReads: includeNames || !p.selected?.length ? job.previous?.reads : undefined,
      observationGaps:
        includeNames || !this.active(s) ? reportedGaps(job.previous, this.inputs) : undefined,
      indexing: job.adapter && !selected(this.options) ? this.indexing : undefined,
      rediscover: p.rediscover,
      reused: p.reused,
      beforeReuse: p.reused && this.config.hooks?.beforeReuse ? true : undefined,
      skipped: p.skipped,
      selected: p.selected?.map((t) => t.id),
      tests: p.selected?.map(identity),
      retained: includeNames
        ? retained?.map((t) => ({ ...identity(t), status: t.status }))
        : undefined,
      reusedIds: retained?.filter((t) => t.status === 'passed').map((t) => t.id),
      skippedIds: retained?.filter((t) => t.status === 'skipped').map((t) => t.id),
      executed: 0,
      flaky: [],
      attempts: {},
    };
  }
  invalidate(s: Suite) {
    this.jobs.get(s.name)!.next = undefined;
  }
  reuses(s: Suite) {
    return this.jobs.get(s.name)!.plan.reused > 0;
  }
  active(s: Suite) {
    return this.jobs.get(s.name)!.plan.selected?.length !== 0;
  }
  get partial() {
    return [...this.jobs.values()].some((j) => j.plan.selected !== undefined);
  }
  published(results: AggregatedResults, run: string) {
    if (results.success) this.effects?.release(run);
    if (this.options.portable && results.exitCode <= 1 && !selected(this.options)) {
      const states: Record<string, Index> = {};
      for (const j of this.jobs.values()) {
        const state = j.next ?? (j.plan.selected?.length === 0 ? j.previous : undefined);
        if (!state || j.policy.external || state.incomplete) return;
        states[j.family] = state;
      }
      publish(join(this.root, 'runs', run), states);
    }
  }
  async start(suites: Suite[], run: string) {
    const jobs = [...this.jobs.values()];
    const external = new Set(jobs.filter((j) => j.policy.external).map((j) => j.scope));
    if (external.size || Effects.exists(this.root) || this.options.acknowledge) {
      this.effects = new Effects(this.root);
      await this.effects.reserve(
        jobs.map((j) => j.scope),
        external,
        run,
        this.options.acknowledge,
      );
    }
    for (const s of suites) {
      const j = this.jobs.get(s.name)!;
      if (!this.active(s)) {
        // Publish newly observed shared inputs to reused suites as well.
        if (
          j.previous &&
          this.inputs &&
          (this.config.hooks?.beforeReuse || suites.some((x) => this.active(x)))
        ) {
          j.seq = this.history!.begin(j.family, run, j.plan.reason);
          j.next = { ...j.previous, inputs: this.inputs };
        }
        continue;
      }
      this.mount(s, j);
      if (!j.adapter) continue;
      if (selected(this.options)) {
        this.history ??= new History(this.root, false);
        j.seq = this.history.begin(hash([j.family, 'filtered']), run, 'Explicit filters');
        continue;
      }
      s.env!.TESTFOLD_PLAN = JSON.stringify({
        mode: j.plan.selected ? 'partial' : 'full',
        count: j.plan.selected?.length,
      });
      j.seq = this.history!.begin(j.family, run, j.plan.reason);
    }
  }
  async run(s: Suite, runCommand: Invoke): Promise<SuiteResult> {
    const j = this.jobs.get(s.name)!;
    if (j.marker) rmSync(join(j.dir!, '.preparing'));
    const safeArgs = j.policy.external || j.policy.retries !== undefined ? j.single! : [];
    const ambiguous: Ambiguities = [];
    const adapter = j.reader;
    if (!adapter)
      return runCommand(s, [...safeArgs, ...suitePaths(s, this.options.file, this.cwd)]);
    // All recognized Vitest invocations need fresh transforms, including
    // filters that bypass graph collection. Never rewrite opaque commands.
    const transforms =
      j.adapter && !j.policy.adapter && j.policy.unit !== 'command' && usesVitest(s)
        ? transformOptions(this.cwd)
        : [];
    const invoke: Invoke = (target, args, rediscover) =>
      runCommand(target, [...args, ...transforms], rediscover);
    if (!j.seq || selected(this.options)) {
      const result = await invoke(s, [...safeArgs, ...suitePaths(s, this.options.file, this.cwd)]);
      let checks: Check[];
      try {
        checks = readChecks(adapter, result, this.cwd, ambiguous);
      } catch {
        return result;
      }
      if (s.type === 'custom' && !j.seq && !result.testResults) return result;
      if (j.seq)
        this.history!.append(
          j.seq,
          1,
          checks.filter((t) => t.attempts.length),
        );
      result.selection = {
        ...this.report(s),
        ...collisions(ambiguous),
        executed:
          checks.filter((t) => t.status !== 'skipped').length +
          ambiguous.flatMap((g) => g.observations).filter((t) => t.status !== 'skipped').length,
        results: checks.map(observation),
        attempts: Object.fromEntries(checks.map((t) => [t.id, t.attempts])),
        attemptsFiles: [result.resultFile],
        flaky: checks.filter((t) => flaky(t)).map((t) => t.id),
      };
      return result;
    }
    let batch = 0;
    let executed = 0;
    let ambiguousSkips = 0;
    const base = dirname(s.env!.TESTFOLD_RESULT_FILE!);
    const attempts: Record<string, string[]> = Object.create(null);
    const results: SuiteResult[] = [];
    const actual = new Map<string, Check>();
    const reported = new Map<string, Check>();
    const details = new Map<string, { name: string; file: string }>();
    const diagnoses = new Map<string, SuiteResult['failures'][number]>();
    const attemptsFiles: string[] = [];
    const pending = new Set(j.plan.selected?.map((t) => t.id));
    const state: Index = {
      environment: j.environment,
      configuration: j.configuration,
      variables: j.variables,
      vitest: j.plan.selected ? j.previous?.vitest : undefined,
      missingViteGraph: j.plan.selected ? j.previous?.missingViteGraph : undefined,
      unresolvedRead: j.plan.selected ? j.previous?.unresolvedRead : undefined,
      watches: j.plan.selected ? structuredClone(j.previous?.watches) : undefined,
      children: j.plan.selected ? structuredClone(j.previous?.children) : undefined,
      resolutions: j.plan.selected ? structuredClone(j.previous?.resolutions) : undefined,
      jestSetup: j.plan.selected ? j.previous?.jestSetup?.slice() : undefined,
      inputs: this.inputs!,
      tests: j.plan.selected ? [...j.previous!.tests] : [],
      observationGaps: j.plan.selected ? structuredClone(j.previous?.observationGaps) : undefined,
      caseReads: j.plan.selected ? structuredClone(j.previous?.caseReads) : undefined,
      calls: j.plan.selected ? structuredClone(j.previous?.calls) : undefined,
      hits: j.plan.selected ? { ...j.previous!.hits } : {},
      reads: Object.assign(Object.create(null), j.plan.selected ? j.previous!.reads : {}),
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
      if (!args) return false;
      const command =
        batch === 0
          ? s
          : {
              ...s,
              resultFile: join(dirname(s.resultFile), 'attempt-' + batch, basename(s.resultFile)),
              logFile: join(dir, basename(s.logFile!)),
            };
      const retry = !!tests && !prepared;
      const observed = observeCommand(command, dir, this.cwd, this.root);
      const engine = framework(command.command);
      const deferred =
        engine === 'jest'
          ? Object.entries(state.inputs.requests ?? {}).flatMap(([file, requests]) =>
              requests.flatMap(({ id, literal }) => (literal ? [[file, id, ...literal]] : [])),
            )
          : [];
      if (
        (this.callFiles.size || deferred.length) &&
        !j.policy.adapter &&
        !j.policy.unit &&
        (engine === 'vitest' || engine === 'jest') &&
        !import.meta.url.endsWith('.ts')
      ) {
        const output = join(dir, 'calls');
        mkdirSync(output, { mode: 0o700 });
        writeFileSync(
          join(output, 'files'),
          JSON.stringify({ files: [...this.callFiles], deferred }),
          {
            mode: 0o600,
            flag: 'wx',
          },
        );
        Object.assign(observed.env, { TESTFOLD_CALL_EVENTS: output });
      }
      // A CLI reporter overrides configured reporters. Without an explicit
      // JSON flag, testfold/vitest can observe the graph from the config.
      const explicitJson = /(?:^|\s)--reporter=json(?:\s|$)/.test(command.command);
      const graph =
        !j.policy.adapter && usesVitest(command) ? join(dir, 'vite-graph.json') : undefined;
      if (graph) Object.assign(observed.env, { TESTFOLD_VITE_GRAPH: graph });
      const result = await invoke(
        observed,
        [
          ...args,
          ...(retry ? j.single! : safeArgs),
          ...(tests ? [] : suitePaths(s)),
          ...(graph && j.policy.unit !== 'command'
            ? graphOptions(explicitJson && !command.command.includes('--reporter=testfold/vitest'))
            : []),
        ],
        prepared?.discover,
      );
      attemptsFiles.push(result.resultFile);
      results.push(result);
      batch++;
      let checks: Check[] = [];
      try {
        checks = readChecks(adapter, result, this.cwd, ambiguous);
      } catch {
        if (!tests) {
          executed += result.testResults?.filter((t) => t.status !== 'skipped').length ?? 0;
          return false;
        }
      }
      if (ambiguous.length) {
        const file = ambiguous[0]!.observations[0]!.file;
        if (Object.hasOwn(state.inputs.files, file)) j.duplicate = file;
        if (this.options.explain)
          console.error(
            JSON.stringify({ suite: s.name, reason: 'Duplicate test identity', cause: { file } }),
          );
        for (const group of ambiguous) {
          for (const observation of group.observations) {
            if (observation.status !== 'skipped') executed++;
            else if (!tests || prepared?.discover || tests.some((t) => t.id === group.id))
              ambiguousSkips++;
          }
        }
      }
      incorporateReads(observed.env.TESTFOLD_READ_EVENTS, state, checks);
      if (
        graph &&
        (j.policy.unit === 'command' ||
          explicitJson ||
          state.vitest ||
          checks.some((t) => t.vitestReporter) ||
          existsSync(graph))
      )
        incorporateGraph(graph, state, checks);
      for (const t of checks) {
        // Name filters often emit skipped placeholders for unselected tests.
        if (
          t.status === 'skipped' &&
          tests &&
          !prepared?.discover &&
          !tests.some((x) => x.id === t.id)
        )
          continue;
        reported.set(t.id, t);
      }
      const ran = checks.filter((t) => t.status !== 'skipped');
      executed += ambiguous.length
        ? ran.length
        : ran.length || result.testResults?.filter((t) => t.status !== 'skipped').length || 0;
      for (const t of checks)
        if (t.attempts.length || j.notCached) (attempts[t.id] ??= []).push(...t.attempts);
      const covered = checks.filter(
        (t) =>
          t.status !== 'skipped' ||
          (t.blocked && checks.some((other) => other.status === 'failed' && other.file === t.file)),
      );

      this.history!.append(
        j.seq!,
        batch,
        checks.filter((t) => t.attempts.length),
      );
      if (
        (j.policy.external || j.policy.retries !== undefined || retry) &&
        ran.some((t) => t.attempts.length > 1)
      ) {
        result.success = false;
        result.errorCategory = 'infra_error';
        result.failures.push({
          testName: 'Attempt limit',
          filePath: '',
          error: 'Framework violated single-attempt policy',
        });
      }
      // A suite can fail independently of all its assertions. No test ID
      // would carry that failure into the next local or portable selection.
      if (!result.success && !ran.some((t) => t.status === 'failed')) return false;
      if (result.errorCategory === 'infra_error' || result.errorCategory === 'timeout')
        return false;
      const expectedFiles =
        prepared?.discover && tests ? new Set(tests.map((t) => t.file)) : undefined;
      const reportedFiles = new Set(checks.map((t) => t.file));
      if (
        j.notCached ||
        ambiguous.length ||
        (!tests && checks.filter((t) => t.status === 'skipped').length !== result.skipped) ||
        ran.filter((t) => t.status === 'failed').length !== result.failed ||
        ran.length !== result.passed + result.failed ||
        (tests &&
          (prepared?.discover
            ? !checks.length ||
              (!ran.length &&
                (checks.length !== result.skipped || checks.some((t) => t.blocked))) ||
              !expectedFiles ||
              reportedFiles.size !== expectedFiles.size ||
              [...expectedFiles].some((f) => !reportedFiles.has(f))
            : covered.length !== tests.length ||
              tests.some((t) => !covered.some((r) => r.id === t.id))))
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
      if (this.callFiles.size) collectCalls(join(dir, 'calls'), state, ran);
      const parsed = result.testResults?.filter((t) => t.status !== 'skipped');
      if (parsed?.length === ran.length)
        for (const [i, t] of ran.entries()) {
          const detail = parsed[i]!;
          details.set(t.id, detail);
          const failure = result.failures.find(
            (f) => f.filePath === detail.file && f.testName === detail.name,
          );
          if (failure) diagnoses.set(t.id, failure);
        }
      if (tests && prepared?.discover) {
        state.tests = [...state.tests.filter((t) => !reportedFiles.has(t.file)), ...checks];
        for (const t of tests) pending.delete(t.id);
      }
      for (const t of covered) {
        const prior = actual.get(t.id);
        if (prior) {
          t.tokens = [...(prior.tokens ?? []), ...(t.tokens ?? [])];
          t.attempts = [...prior.attempts, ...t.attempts];
        }
        actual.set(t.id, t);
        pending.delete(t.id);
      }
      state.tests = state.tests.map((t) => actual.get(t.id) ?? t);
      state.pending = [...pending];
      state.pendingFiles = j.plan.rediscover?.filter((f) =>
        state.tests.some((t) => t.file === f && pending.has(t.id)),
      );
      if (
        tests &&
        j.checkpoint &&
        pending.size &&
        changedInput(this.cwd, this.root, state.inputs) === undefined
      ) {
        this.shared.apply(state.inputs);
        // URL extraction for another batch may still be pending.
        this.history!.save(j.seq!, {
          ...state,
          incomplete:
            state.incomplete ||
            !!state.inputs.sharedUnknown ||
            this.config.suites.some((s) =>
              Object.values(s.environments ?? {}).some((e) => e.urlExtractor),
            ),
        });
      }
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
    const limit = j.policy.retrySafe && j.single ? (j.policy.retries ?? 0) : 0;
    for (let n = 0; ok && n < limit; n++) {
      const failed = [...actual.values()].filter((t) => t.status === 'failed');
      if (!failed.length) break;
      let retried = false;
      for (const failures of batches(failed)) {
        const group = withGroups(state.tests, new Set(failures.map((t) => t.id)), j.policy);
        if (
          group.some(
            (t) =>
              !t.blocked && (!t.known || !attempts[t.id]?.length || attempts[t.id]!.length > limit),
          )
        )
          continue;
        const calls = results.length;
        if (!(await execute(group))) {
          if (results.length === calls) continue;
          ok = false;
          break;
        }
        retried = true;
      }
      if (!retried) break;
    }
    const first = results[0]!;
    const ran = [...actual.values()].filter((t) => t.status !== 'skipped');
    // Current observations already exclude name-filter placeholders and
    // retain the last outcome per ID, even if a later command failed.
    const skipped =
      ambiguousSkips + [...reported.values()].filter((t) => t.status === 'skipped').length;
    if (ok && j.plan.selected && !ran.length && !j.plan.reused) {
      const last = results.at(-1)!;
      last.success = false;
      last.errorCategory = 'infra_error';
      last.failures.push({
        testName: 'Framework Completion',
        filePath: '',
        error: 'Framework reported no executed assertions',
      });
      ok = false;
    }
    if (ok && (ran.length || j.plan.reused)) {
      j.next = state;
      j.checks = ran;
      j.jestCoverage = framework(s.command) === 'jest';
    }
    const selection = {
      ...this.report(s),
      notCached: j.notCached,
      ...collisions(ambiguous),
      attempts,
      attemptsFiles,
      results: [...reported.values()].map(observation),
      executed,
      flaky: [...reported.values()].filter((t) => flaky(t, attempts[t.id])).map((t) => t.id),
    };
    if (!ok || initial === results.length) {
      const combined = combine(results, selection);
      if (j.plan.selected) {
        combined.skipped = skipped;
        combined.testResults = combined.testResults?.filter((t) => t.status !== 'skipped');
      }
      return combined;
    }
    const failures = ran.filter((t) => t.status === 'failed');
    return {
      ...first,
      processes: results.flatMap((r) => r.processes ?? []),
      selection,
      passed: ran.length - failures.length,
      failed: failures.length,
      skipped,
      duration: results.reduce((n, r) => n + r.duration, 0),
      success: !failures.length,
      errorCategory: failures.length ? 'test_failure' : 'none',
      testFiles: [...new Set(ran.map((t) => resolve(this.cwd, t.file)))],
      testResults: ran.map((t) => ({
        file: details.get(t.id)?.file ?? resolve(this.cwd, t.file),
        name: details.get(t.id)?.name ?? t.titles.join(' > '),
        status: t.status,
        duration: t.duration,
      })),
      failures: failures.map(
        (t) =>
          diagnoses.get(t.id) ?? {
            filePath: t.file,
            testName: t.titles.join(' > '),
            error: 'Failed after ' + attempts[t.id]!.length + ' attempt(s). See attempt reports.',
          },
      ),
    };
  }
  finish(results: AggregatedResults) {
    if (!this.history) return;
    // Validate all services before writing any successful history. A
    // failing teardown must not hide a mismatch on another suite.
    const errors: Error[] = [];
    for (const [name, j] of this.jobs) {
      const result = results.suites.find((r) => r.name === name);
      if (!result) continue;
      // Check the actual server sources even on a filtered invocation,
      // which deliberately has no reusable index.
      if (!j.policy.coverage || !j.marker) continue;
      try {
        const report = collect(
          j.dir!,
          this.cwd,
          j.checks ?? [],
          j.jestCoverage,
          j.serviceRevision,
          (detail) => {
            j.coverageGap = detail;
          },
        );
        const files = j.serviceSources ? verifySources(this.cwd, j.serviceSources) : [];
        if (j.next && j.checks) {
          const state = j.next;
          state.serviceSources = files;
          if (
            files.some((f) => !Object.hasOwn(state.inputs.files, f)) ||
            (files.length && !j.serviceRevision)
          )
            state.incomplete = true;
          state.served = files.filter(
            (file) =>
              report?.verified.has(file) ||
              (j.plan.selected &&
                j.previous?.served?.includes(file) &&
                j.previous.inputs.files[file] === state.inputs.files[file]),
          );

          state.serviceRevision = j.serviceRevision;
          if (
            (j.serviceChild && !j.serviceRevision) ||
            (j.serviceRevision && !this.config.hooks?.beforeReuse)
          )
            state.incomplete = true;
          if (!report) state.incomplete = true;
          else
            for (const [id, files] of Object.entries(report.hits)) {
              state.hits[id] = [
                ...new Set(files.flatMap((f) => readInputs(f, state.inputs.files))),
              ];
            }
        }
      } catch (error) {
        const cause = error instanceof Error ? error : new Error(String(error));
        errors.push(cause);
        result.success = false;
        result.failed++;
        result.errorCategory = 'infra_error';
        result.failures.unshift({
          testName: 'Server coverage',
          filePath: '',
          error: cause.message,
        });
      }
    }
    if (errors.length) {
      const messages = results.suites
        .flatMap((r) => r.failures.map((f) => f.error))
        .filter(Boolean);
      throw new AggregateError(errors, messages.join('\n'));
    }
    if (this.inputs) this.shared.apply(this.inputs);
    const changed = this.inputs && changedInput(this.cwd, this.root, this.inputs);
    const stable = this.inputs && changed === undefined;
    if (!stable && this.partial)
      throw Error('Project inputs changed during partial execution. Run again.');
    for (const [name, j] of this.jobs) {
      const result = results.suites.find((r) => r.name === name);
      if (!result) continue;

      if (!j.seq) continue;
      const state = stable && results.exitCode <= 1 && j.next;
      if (state && state.inputs.sharedUnknown) state.incomplete = true;
      if (state) j.bindEnvironment?.(state);
      if (result.selection && !selected(this.options)) {
        if (changed)
          result.selection.notCached = 'Project input changed during execution: ' + changed;
        else if (results.exitCode > 1)
          result.selection.notCached = 'Run ended with an infrastructure error or timeout';
        else if (!state) result.selection.notCached ??= 'No verified test inventory';
        else if (state.incomplete)
          result.selection.notCached = state.incompleteJournal
            ? journalFailure
            : 'Incomplete coverage';
        if (state) result.selection.observedReads = state.reads;
        result.selection.observationGaps = reportedGaps(state || undefined);
        if (result.selection.notCached) {
          const causes = (result.selection.causes ??= []);
          causes.push({
            reason: result.selection.notCached,
            source: 'history',
            scope: 'unknown',
            setting: j.coverageGap,
          });
          result.selection.warnings = warnings(
            j.plan,
            causes,
            j.previous?.tests.length ?? 0,
            j.changes ?? 0,
            [result.selection.notCached, j.coverageGap].filter(Boolean).join(' · '),
          );
        }
      }
      if (!state) j.next = undefined;
      this.history.save(j.seq, state || undefined, results.exitCode, j.duplicate);
    }
  }
}
