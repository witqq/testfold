/**
 * TestRunner - main entry point
 */

import { resolve } from 'node:path';
import type { Config, AggregatedResults, RunContext } from '../config/types.js';
import { ConfigSchema, type ValidatedConfig } from '../config/schema.js';
import { selectSuites } from '../config/defaults.js';
import { loadConfig, resolveConfigPath } from '../config/loader.js';
import { loadEnvFile } from '../config/env-loader.js';
import { Orchestrator } from './orchestrator.js';
import { ConsoleReporter } from '../reporters/console.js';
import { JsonReporter } from '../reporters/json.js';
import { MarkdownReporter } from '../reporters/markdown.js';
import { TimingReporter } from '../reporters/timing.js';
import { TimingTextReporter } from '../reporters/timing-text.js';
import { TextReporter } from '../reporters/text.js';
import { SummaryLogReporter } from '../reporters/summary-log.js';
import type { Reporter } from '../reporters/types.js';
import { loadCustomReporter, isReporterPath } from '../reporters/custom.js';
import { finishRun, prepareSuite, startRun } from './run-artifacts.js';

import { randomUUID } from 'node:crypto';
import { cliLoads } from '../incremental/inputs.js';
import { Session } from '../incremental/session.js';
export interface RunOptions {
  /** Cancel commands in this run and wait for teardown. */
  signal?: AbortSignal;
  portable?: import('../incremental/portable.js').PortableHistory;
  full?: boolean;
  failed?: boolean;
  affected?: boolean;
  plan?: boolean;
  explain?: boolean;
  base?: string;
  rebuildIndex?: boolean;
  acknowledge?: string;
  /** Identify an application-specific partial selection in addition to CLI filters. */
  selection?: string;
  /** Retain all artifacts for this invocation. */
  keep?: boolean;
  /** Receives the unique location before test execution. */
  onRunStart?: (run: RunContext) => void;
  /** Override config.parallel for this run. */
  parallel?: boolean;
  /** Override config.failFast for this run. */
  failFast?: boolean;
  /** Environment name (e.g., 'staging', 'prod') */
  env?: string;
  /** Config file path */
  configPath?: string;
  /** Working directory */
  cwd?: string;
  /** Reporter override (replaces config reporters) */
  reporter?: string[];
  /** Pass-through arguments appended to test commands */
  passThrough?: string[];
  /** Grep pattern to filter tests by name */
  grep?: string;
  /** Grep-invert pattern to exclude tests by name */
  grepInvert?: string;
  /** Filter by one or more test file paths */
  file?: string | string[];
}

// Internal consumers use the normal read-only plan, including configuration,
// suite selection and environment validation. Never serialize the graph in CLI output.
export class ObservationPlan {
  readonly plan = true;
  readonly suites = new Map<string, ReturnType<Session['observations']>>();
  constructor(readonly env?: string) {}
}

export class TestRunner {
  private config: ValidatedConfig;
  private readonly instance = randomUUID();
  private cwd: string;
  private configPath?: string;

  constructor(config: Config, cwd?: string) {
    // Validate config
    const result = ConfigSchema.safeParse(config);
    if (!result.success) {
      const errors = result.error.issues
        .map((e) => `  - ${e.path.join('.')}: ${e.message}`)
        .join('\n');
      throw new Error(`Invalid config:\n${errors}`);
    }

    this.config = result.data;
    this.cwd = cwd ?? process.cwd();
  }

  /**
   * Create runner from config file
   */
  static async fromConfigFile(configPath?: string, cwd?: string): Promise<TestRunner> {
    const path = resolveConfigPath(configPath);
    const config = await loadConfig(path);
    const runner = new TestRunner(config, cwd);
    runner.configPath = path;
    return runner;
  }

  /**
   * Run tests
   * @param suiteNames - Optional list of suite names to run
   * @param options - Run options
   */
  async run(
    suiteNames?: string[],
    options: RunOptions = {},
  ): Promise<AggregatedResults & RunContext> {
    if (options instanceof ObservationPlan) options.suites.clear();
    options.signal?.throwIfAborted();
    const cwd = options.cwd ?? this.cwd;
    // Load environment-specific .env file
    let envFileVars: Record<string, string> = {};
    if (options.env) {
      const envResult = loadEnvFile(options.env, cwd, {});
      envFileVars = envResult.env;
    }

    const files = [options.file ?? []].flat();
    if (files.some((f) => !f.trim() || f.startsWith('-'))) throw Error('Invalid --file filter');
    const suitesToRun = selectSuites(this.config, suiteNames, files, cwd);
    const verifyLoad = cliLoads.get(this);
    if (!options.plan && this.config.hooks?.beforeSnapshot) {
      verifyLoad?.verify(resolve(cwd, this.config.artifactsDir));
      const prepare = () =>
        this.config.hooks!.beforeSnapshot!({
          suites: suitesToRun.map((s) => s.name),
          groups: suiteNames?.filter((name) => Object.hasOwn(this.config.groups ?? {}, name)) ?? [],
          env: options.env,
        });
      await (verifyLoad ? verifyLoad.reads.prepare(cwd, prepare) : prepare());
    }
    const session = new Session(
      this.config,
      resolve(cwd),
      {
        ...options,
        configPath: options.configPath ?? this.configPath,
      },
      verifyLoad ? undefined : this.instance,
      verifyLoad?.reads,
    );
    try {
      await session.plan(suitesToRun);
      const emitted = new Set<string>();
      function warn(suite: string, notices?: { message: string }[]) {
        for (const notice of notices ?? []) {
          const line = `Testfold warning · ${suite} · ${notice.message}`;
          if (!emitted.has(line)) console.error(line);
          emitted.add(line);
        }
      }
      if (options.plan || !this.config.hooks?.beforeSnapshot)
        verifyLoad?.verify(resolve(cwd, this.config.artifactsDir));
      if (!options.plan && !options.explain)
        for (const s of suitesToRun) warn(s.name, session.notices(s));
      if (options instanceof ObservationPlan) {
        for (const suite of suitesToRun)
          options.suites.set(suite.name, session.observations(suite));
      } else if (options.plan || options.explain) {
        for (const s of suitesToRun) {
          const report = session.report(s, true);
          const scope = report.selected
            ? report.selected.length
              ? 'selected ' + report.selected.length
              : 'cached'
            : 'run';
          const why = [
            report.reason,
            report.cause?.file,
            report.cause?.dependency,
            report.cause?.setting,
            report.changedEnvironment?.join(', '),
          ].filter(Boolean);
          const reuse = report.beforeReuse
            ? `reuse of ${report.reused} pending beforeReuse`
            : 'reused ' + report.reused;
          console.error(
            [
              s.name,
              report.beforeReuse && scope === 'cached' ? 'planned' : scope,
              reuse,
              ...why,
            ].join(' · '),
          );
          let potential = 0;
          let imports = 0;
          for (const cause of report.causes ?? []) {
            if (cause.potential) {
              if (cause.source === 'import') imports++;
              else potential++;
              continue;
            }
            if (cause.reason === report.reason && !cause.file && !cause.setting) continue;
            const point = cause.file && cause.file + (cause.line ? ':' + cause.line : '');
            const readers = cause.owners?.length ? ' · ' + cause.owners.join(', ') : '';
            const shared = cause.sharedBy?.length
              ? ' · shared via ' + cause.sharedBy.join(', ')
              : '';
            console.error(
              '  ' +
                [cause.reason, point, cause.setting, cause.dependency, cause.scope]
                  .filter(Boolean)
                  .join(' · ') +
                readers +
                shared,
            );
          }
          if (imports)
            console.error(
              '  Potential import gaps outside the known graph: ' +
                imports +
                ' (see causes in JSON).',
            );
          if (potential)
            console.error(
              '  Potential environment sites outside the known graph: ' +
                potential +
                ' (see causes in JSON). These are not observed reads.',
            );
          warn(s.name, report.warnings);
          const rows = [
            ...(report.tests ?? []).map((t) => ({ label: 'run', ...t })),
            ...(report.retained ?? []).map((t) => ({
              label: t.status !== 'passed' ? 'skip' : report.beforeReuse ? 'pending' : 'reuse',
              ...t,
            })),
          ];
          for (const row of rows.slice(0, 6))
            console.error(
              '  ' +
                row.label +
                ' ' +
                [row.project, row.file, ...row.titles].filter(Boolean).join(' › '),
            );
          if (rows.length > 6)
            console.error(
              '  … ' + (rows.length - 6) + ' more. Redirect stdout for the complete JSON plan.',
            );
          if (!process.stdout.isTTY) console.log(JSON.stringify({ suite: s.name, ...report }));
        }
      }
      if (options.plan)
        return {
          runId: '',
          runDir: '',
          suites: [],
          success: true,
          exitCode: 0,
          passRate: 100,
          totals: { passed: 0, failed: 0, skipped: 0, duration: 0 },
        };
      options.signal?.throwIfAborted();
      const run = await startRun(resolve(cwd, this.config.artifactsDir), suitesToRun, {
        ...options,
        ...(session.partial
          ? { selection: JSON.stringify(suitesToRun.map((s) => session.report(s).selected)) }
          : {}),
        cwd,
        configPath: options.configPath ?? this.configPath,
      });
      const context = { runId: run.runId, runDir: run.runDir };
      let orchestrator: Orchestrator | undefined;
      let results: AggregatedResults | undefined;
      let jsonReporter: JsonReporter | undefined;
      let consoleReporter: ConsoleReporter | null;
      try {
        options.onRunStart?.({ ...context });
        const artifactsDir = resolve(run.runDir, 'artifacts');

        // Create reporters (use override if provided)
        const reporterNames =
          options.reporter && options.reporter.length > 0
            ? options.reporter
            : this.config.reporters;
        const output = await this.createReporters(artifactsDir, reporterNames, cwd);
        consoleReporter = output.consoleReporter;
        jsonReporter = output.jsonReporter;

        // Create and run orchestrator
        const effectiveConfig: ValidatedConfig = {
          ...this.config,
          artifactsDir,
          suites: await Promise.all(suitesToRun.map((s) => prepareSuite(context, s))),
          ...(options.parallel !== undefined ? { parallel: options.parallel } : {}),
          ...(options.failFast !== undefined ? { failFast: options.failFast } : {}),
        };
        options.signal?.throwIfAborted();
        await session.start(effectiveConfig.suites, run.runId);
        orchestrator = new Orchestrator({
          signal: options.signal,
          session,
          config: effectiveConfig,
          run: context,
          reporters: output.reporters,
          environment: options.env,
          cwd,
          passThrough: options.passThrough,
          envFileVars,
          grep: options.grep,
          grepGroups: options.grep
            ? (suiteNames ?? []).flatMap((name) => {
                const members = this.config.groups?.[name];
                return Array.isArray(members) ? [members.map((m) => m.toLowerCase())] : [];
              })
            : [],
          grepInvert: options.grepInvert,
          file: options.file,
        });

        results = await orchestrator.run();
        if (options.signal?.aborted)
          results = { ...orchestrator.infrastructureFailure(), ...context };
        else session.finish(results);
        for (const suite of results.suites) warn(suite.name, suite.selection?.warnings);
        await jsonReporter?.onComplete(results);
      } catch (error) {
        const failure = orchestrator?.infrastructureFailure();
        await finishRun(run, failure);
        if (failure) await jsonReporter?.onComplete({ ...failure, ...context });
        throw error;
      }
      try {
        if (options.signal?.aborted && results.success) {
          results = { ...orchestrator.infrastructureFailure(), ...context };
          await jsonReporter?.onComplete(results);
        }
        await finishRun(run, results, options.signal?.aborted);
        if (!options.signal?.aborted) session.published(results, run.runId);
      } catch (error) {
        await jsonReporter?.onComplete({ ...orchestrator.infrastructureFailure(), ...context });
        throw error;
      }
      await consoleReporter?.onComplete(results);
      return { ...results, ...context };
    } finally {
      session.close();
    }
  }

  private async createReporters(artifactsDir: string, reporterNames: string[], cwd: string) {
    const reporters: Reporter[] = [];
    let consoleReporter: ConsoleReporter | null = null;
    let jsonReporter: JsonReporter | undefined;

    for (const name of reporterNames) {
      // Check if reporter name is a file path (custom reporter)
      if (isReporterPath(name)) {
        const custom = await loadCustomReporter(name, cwd, artifactsDir);
        reporters.push(custom);
        continue;
      }

      switch (name) {
        case 'console':
          // Console reporter added last to see all artifacts
          consoleReporter = new ConsoleReporter(artifactsDir);
          break;
        case 'json':
          jsonReporter = new JsonReporter(resolve(artifactsDir, '../summary.json'));
          break;
        case 'markdown-failures':
          reporters.push(new MarkdownReporter(artifactsDir));
          break;
        case 'timing':
          reporters.push(new TimingReporter(resolve(artifactsDir, 'timing.json')));
          break;
        case 'timing-text':
          reporters.push(new TimingTextReporter({ outputDir: artifactsDir }));
          break;
        case 'text':
          reporters.push(new TextReporter(resolve(artifactsDir, 'results.txt')));
          break;
        case 'summary-log':
          reporters.push(new SummaryLogReporter(resolve(artifactsDir, 'test-summary.log')));
          break;
        default:
          console.warn(`Unknown reporter: ${name}`);
      }
    }

    // Publish the final console status only after history has been committed.
    if (consoleReporter) {
      reporters.push({
        onStart: consoleReporter.onStart.bind(consoleReporter),
        onSuiteComplete: consoleReporter.onSuiteComplete.bind(consoleReporter),
        onComplete: async () => {},
      });
    }

    return { reporters, consoleReporter, jsonReporter };
  }
}
