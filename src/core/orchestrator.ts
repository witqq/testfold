/**
 * Test Orchestrator - coordinates suite execution
 */

import { dirname, join, relative, resolve } from 'node:path';
import type { ValidatedConfig } from '../config/schema.js';
import type {
  Suite,
  SuiteResult,
  AggregatedResults,
  GuardResult,
  ErrorCategory,
  RunContext,
} from '../config/types.js';
import { ExitCode } from '../config/types.js';
import type { Reporter } from '../reporters/types.js';
import type { ParseResult } from '../parsers/types.js';
import { nodeParser } from '../parsers/node.js';
import { JestParser } from '../parsers/jest.js';
import { PlaywrightParser } from '../parsers/playwright.js';
import { CustomParserLoader } from '../parsers/custom.js';
import { executeCommand, executeShellCommand } from './executor.js';
import { readinessCommand } from './readiness.js';
import { readEnvFileContent } from '../config/env-loader.js';
import { createProgressCallback } from '../utils/progress.js';
import { StaleBuild } from '../instrumentation/collect.js';
import { usesVitest } from '../incremental/engine.js';
import {
  matchesVitestFile,
  matchesFileFilter,
  findUnmatchedFileFilters,
  normalizeFileFilters,
} from '../utils/file-filters.js';

import type { Session } from '../incremental/session.js';
export interface OrchestratorOptions {
  signal?: AbortSignal;
  session?: Session;
  run?: RunContext;
  config: ValidatedConfig;
  reporters: Reporter[];
  environment?: string;
  cwd: string;
  /** Pass-through arguments appended to test commands */
  passThrough?: string[];
  /** Environment variables loaded from .env file */
  envFileVars?: Record<string, string>;
  /** Grep pattern to filter tests by name */
  grep?: string;
  grepGroups?: string[][];
  /** Grep-invert pattern to exclude tests by name */
  grepInvert?: string;
  /** Filter by one or more test file paths */
  file?: string | string[];
}

export class Orchestrator {
  private session?: Session;
  private readonly signal?: AbortSignal;
  private readonly completed: SuiteResult[] = [];
  private readonly checks = new Map<string, Promise<GuardResult>>();
  private readonly context?: RunContext;
  private config: ValidatedConfig;
  private reporters: Reporter[];
  private environment?: string;
  private cwd: string;
  private passThrough: string[];
  private envFileVars: Record<string, string>;
  private grep?: string;
  private grepGroups: string[][];
  private grepInvert?: string;
  private file?: string | string[];

  constructor(options: OrchestratorOptions) {
    this.session = options.session;
    this.signal = options.signal;
    this.context = options.run;
    this.config = options.config;
    this.reporters = options.reporters;
    this.environment = options.environment;
    this.cwd = options.cwd;
    this.passThrough = options.passThrough ?? [];
    this.envFileVars = options.envFileVars ?? {};
    this.grep = options.grep;
    this.grepGroups = options.grepGroups ?? [];
    this.grepInvert = options.grepInvert;
    this.file = options.file;
  }

  async run(suiteNames?: string[]): Promise<AggregatedResults> {
    this.completed.length = 0;
    this.checks.clear();
    // Filter suites if specific ones requested
    const suitesToRun =
      suiteNames && suiteNames.length > 0
        ? this.config.suites.filter(
            (s) => suiteNames.includes(s.name) || suiteNames.includes(s.name.toLowerCase()),
          )
        : this.config.suites;

    if (suitesToRun.length === 0) {
      throw new Error(
        suiteNames && suiteNames.length > 0
          ? `No matching suites found: ${suiteNames.join(', ')}`
          : 'No suites configured',
      );
    }

    // Notify reporters
    for (const reporter of this.reporters) {
      reporter.onStart(suitesToRun);
    }

    // Run hooks
    const active = suitesToRun.some((s) => !this.session || this.session.active(s));
    this.signal?.throwIfAborted();
    if (active && this.config.hooks?.beforeAll) {
      await this.observed(() => this.config.hooks!.beforeAll!(this.context));
    }

    // With --file filters, suite results are reported only after every suite has
    // finished, because an unmatched filter can be judged only across all of them.
    const fileFilters = normalizeFileFilters(this.file);
    const notifyPerSuite = fileFilters.length === 0 && !this.grepGroups.length;

    // Execute suites
    const results = this.signal?.aborted
      ? []
      : this.config.parallel
        ? await this.runParallel(suitesToRun, notifyPerSuite)
        : await this.runSequential(suitesToRun, notifyPerSuite);

    if (!notifyPerSuite && !this.signal?.aborted) {
      if (fileFilters.length) this.applyFileFilterCoverage(fileFilters, suitesToRun, results);
      for (const group of this.grepGroups) {
        const members = results.filter((r) => group.includes(r.name.toLowerCase()));
        if (members.length && members.every((r) => r.filteredOut && r.success)) {
          const target = members[0]!;
          target.success = false;
          target.errorCategory = 'infra_error';
          target.failures.push({
            testName: 'Unmatched name filter',
            filePath: '',
            error: 'No test matched --grep in ' + members.map((r) => r.name).join(', '),
          });
        }
      }
      results.forEach((result, index) => {
        const suite = suitesToRun[index];
        if (!suite) return;
        for (const reporter of this.reporters) {
          reporter.onSuiteComplete(suite, result);
        }
      });
    }

    // Aggregate results
    const aggregated = { ...this.aggregate(results), ...this.context };

    // Run hooks
    if (active && this.config.hooks?.afterAll) {
      await this.observed(() => this.config.hooks!.afterAll!(aggregated));
    }

    // Notify reporters
    for (const reporter of this.reporters) {
      await reporter.onComplete(aggregated);
    }

    return aggregated;
  }

  /**
   * Fail the run when a requested --file filter selected no test file in any
   * selected suite. Frameworks combine positional filters as a union, so without
   * this check a mistyped path is silently dropped while other paths pass.
   *
   * The check applies only when every selected suite ran and reported the test
   * files it executed. Otherwise the run already fails for that suite's own
   * reason, and an unmatched filter could belong to the suite whose files are
   * unknown. Unmatched filters are recorded as infrastructure failures on the
   * first selected suite and name every suite that was searched.
   */
  private applyFileFilterCoverage(
    filters: string[],
    suites: Suite[],
    results: SuiteResult[],
  ): void {
    const target = results[0];
    if (!target || results.length < suites.length) return;

    const unmatched = findUnmatchedFileFilters(
      filters,
      results.map((result) => result.testFiles),
      this.cwd,
      suites.map((s, i) =>
        usesVitest(s)
          ? (filter, file, cwd) =>
              results[i]?.fileDirectories?.[file]?.some((dir) =>
                matchesVitestFile(filter, file, cwd, dir),
              ) ?? false
          : matchesFileFilter,
      ),
    );
    if (!unmatched || unmatched.length === 0) return;

    const searched = suites.map((suite) => suite.name).join(', ');
    for (const filter of unmatched) {
      target.failures.push({
        testName: `Unmatched File Filter: ${filter}`,
        filePath: '',
        error: `--file ${filter} matched no test file in the selected suites (${searched}). No test from this path ran.`,
      });
      target.failed += 1;
    }
    target.success = false;
    if (target.errorCategory !== 'timeout') {
      target.errorCategory = 'infra_error';
    }
  }

  private async runParallel(suites: Suite[], notify: boolean): Promise<SuiteResult[]> {
    const promises = suites.map((suite) => this.runSuite(suite, notify));
    // A throwing hook must not finalize history while another suite still writes.
    const outcomes = await Promise.allSettled(promises);
    return outcomes.map((outcome) => {
      if (outcome.status === 'rejected') throw outcome.reason;
      return outcome.value;
    });
  }

  infrastructureFailure(): AggregatedResults {
    return { ...this.aggregate(this.completed), success: false, exitCode: ExitCode.INFRA_ERROR };
  }

  private async runSequential(suites: Suite[], notify: boolean): Promise<SuiteResult[]> {
    const results: SuiteResult[] = [];

    for (const suite of suites) {
      if (this.signal?.aborted) break;
      const result = await this.runSuite(suite, notify);
      results.push(result);

      if (this.config.failFast && !result.success) {
        break;
      }
    }

    return results;
  }

  private guardFailure(
    suite: Suite,
    notify: boolean,
    hook: 'beforeSuite' | 'beforeReuse',
    error: string,
  ): SuiteResult {
    const result: SuiteResult = {
      name: suite.name,
      passed: 0,
      failed: 1,
      skipped: 0,
      duration: 0,
      success: false,
      failures: [{ testName: hook + ' Guard', filePath: '', error }],
      resultFile: '',
      logFile: '',
      errorCategory: 'infra_error',
    };
    this.completed.push(result);
    if (notify) for (const reporter of this.reporters) reporter.onSuiteComplete(suite, result);
    return result;
  }

  private async guard(suite: Suite, phase: 'beforeReuse' | 'beforeSuite') {
    const result = await this.observed(() => this.config.hooks![phase]!(suite), suite);
    const command = readinessCommand(result);
    if (!command) return result;

    // Share the pending check as well as its outcome across parallel suites.
    // Only this separate process is a prerequisite. The hook above remains observed.
    const pending = this.checks.get(command);
    if (pending) return pending;
    const runDir = this.context?.runDir;
    const logFile = join(
      runDir ?? resolve(this.cwd, this.config.artifactsDir),
      `readiness-${this.checks.size}.log`,
    );
    const check = executeShellCommand(command, {
      cwd: this.cwd,
      signal: this.signal,
      runDir,
      logFile,
    }).then(
      ({ exitCode, stderr, stdout }) =>
        exitCode === 0
          ? { ok: true }
          : {
              ok: false,
              error: `Readiness failed (${exitCode}): ${stderr.trim() || stdout.trim() || logFile}`,
            },
      () => ({ ok: false, error: 'Could not run the readiness check or save its log.' }),
    );
    this.checks.set(command, check);
    return check;
  }

  private async runSuite(suite: Suite, notify: boolean): Promise<SuiteResult> {
    if (this.config.hooks?.beforeReuse && this.session?.reuses(suite)) {
      let error: string | undefined;
      try {
        const guard = await this.guard(suite, 'beforeReuse');
        if (guard === undefined || guard?.ok === true)
          this.session.verifyService(suite, 'reuse', guard);
        if (guard !== undefined && guard?.ok !== true)
          error = guard?.error || 'beforeReuse guard failed';
      } catch (cause) {
        error = cause instanceof StaleBuild ? cause.message : 'beforeReuse guard threw';
      }
      if (error) {
        this.session.invalidate(suite);
        return this.guardFailure(suite, notify, 'beforeReuse', error);
      }
    }
    if (this.session && !this.session.active(suite)) {
      const result: SuiteResult = {
        name: suite.name,
        passed: 0,
        failed: 0,
        skipped: 0,
        duration: 0,
        success: true,
        failures: [],
        resultFile: '',
        logFile: '',
        selection: this.session.report(suite),
      };
      this.completed.push(result);
      if (notify) for (const reporter of this.reporters) reporter.onSuiteComplete(suite, result);
      return result;
    }
    let serviceGuard: GuardResult | undefined;
    if (this.config.hooks?.beforeSuite) {
      const guardResult = await this.guard(suite, 'beforeSuite');
      if (guardResult?.ok === true) serviceGuard = guardResult;
      if (
        guardResult &&
        typeof guardResult === 'object' &&
        'ok' in guardResult &&
        !guardResult.ok
      ) {
        const errorMsg = (guardResult as GuardResult).error ?? 'beforeSuite guard failed';
        return this.guardFailure(suite, notify, 'beforeSuite', errorMsg);
      }
    }

    const execute = (target: Suite, args: string[], rediscover?: boolean) =>
      this.runCommand(target, args, rediscover);
    let result: SuiteResult;
    try {
      this.session?.verifyService(suite, 'start', serviceGuard);
      result = this.session ? await this.session.run(suite, execute) : await execute(suite, []);
    } catch (error) {
      // The service has already started. A failed build check or a thrown
      // invocation must still drain it before propagating the failure.
      if (this.config.hooks?.beforeSuite && this.config.hooks.afterSuite) {
        this.session?.invalidate(suite);
        const message = error instanceof Error ? error.message : String(error);
        const failure = this.guardFailure(suite, false, 'beforeSuite', message);
        await this.cleanup(suite, failure, true);
        const secondary = failure.failures[1]?.error;
        if (secondary)
          throw new AggregateError(
            [error, new Error(secondary)],
            message + '\nafterSuite: ' + secondary,
            { cause: error },
          );
      }
      throw error;
    }
    if (
      suite.files &&
      result.errorCategory !== 'timeout' &&
      result.errorCategory !== 'infra_error'
    ) {
      const expected = new Set(result.selection?.tests?.map((t) => t.file) ?? suite.files);
      const actual = new Set(
        result.testFiles?.map((f) =>
          relative(this.cwd, resolve(this.cwd, f)).replaceAll('\\', '/'),
        ),
      );
      const missing = [...expected].filter((file) => !actual.has(file));
      const extra = [...actual].filter((file) => !expected.has(file));
      if (missing.length || extra.length) {
        result.success = false;
        result.errorCategory = 'infra_error';
        result.failures.push({
          testName: 'Test inventory',
          filePath: missing[0] ?? extra[0]!,
          error:
            'Missing files: ' +
            (missing.join(', ') || 'none') +
            '. Unexpected files: ' +
            (extra.join(', ') || 'none'),
        });
        this.session?.invalidate(suite);
      }
    }
    this.completed.push(result);
    await this.cleanup(suite, result);

    // Notify reporters (after guard check so reporters see final state)
    if (notify) {
      for (const reporter of this.reporters) {
        reporter.onSuiteComplete(suite, result);
      }
    }

    return result;
  }

  private async cleanup(suite: Suite, result: SuiteResult, combining = false) {
    if (this.config.hooks?.afterSuite) {
      let guardResult: GuardResult | void;
      try {
        guardResult = await this.observed(
          () => this.config.hooks!.afterSuite!(suite, result),
          suite,
        );
      } catch (error) {
        if (!combining && !(suite.incremental && suite.incremental.coverage)) throw error;
        guardResult = { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
      if (
        guardResult &&
        typeof guardResult === 'object' &&
        'ok' in guardResult &&
        !guardResult.ok &&
        !(result.errorCategory === 'test_failure' && guardResult.confirmsTestFailure === true)
      ) {
        const errorMsg = (guardResult as GuardResult).error ?? 'afterSuite guard failed';
        result.success = false;
        result.failed += 1;
        result.failures.push({ testName: 'afterSuite Guard', filePath: '', error: errorMsg });
        this.session?.invalidate(suite);
        if (result.errorCategory !== 'timeout') {
          result.errorCategory = 'infra_error';
        }
      }
    }
  }

  private async observed<T>(call: () => T, suite?: Suite) {
    return this.session ? this.session.observe(call, suite) : call();
  }

  private async runCommand(suite: Suite, args: string[], rediscover = false): Promise<SuiteResult> {
    // Determine environment
    const envConfig =
      this.environment && suite.environments ? suite.environments[this.environment] : undefined;

    // Build env variables: suite.env < envFileVars < envConfig.env
    const env: Record<string, string> = {
      ...suite.env,
      ...this.envFileVars,
      ...(envConfig && typeof envConfig === 'object' ? envConfig.env : {}),
    };

    // Determine baseUrl - static or extracted from env file
    if (envConfig && typeof envConfig === 'object') {
      if (envConfig.urlExtractor && envConfig.envFile) {
        // Extract URL from env file using extractor function
        const envContent = readEnvFileContent(envConfig.envFile, this.cwd);
        if (envContent) {
          const extractedUrl = await this.observed(() => envConfig.urlExtractor!(envContent));
          if (extractedUrl) {
            env['TEST_BASE_URL'] = extractedUrl;
          }
        }
      } else if (envConfig.baseUrl) {
        // Use static baseUrl
        env['TEST_BASE_URL'] = envConfig.baseUrl;
      }
    }

    // Determine file paths
    const resultFile = join(this.config.artifactsDir, suite.resultFile);
    const logFile =
      suite.logFile ?? join(this.config.artifactsDir, suite.resultFile.replace('.json', '.log'));
    if (this.context) {
      if (suite.env?.TESTFOLD_COVERAGE_DIR)
        env.TESTFOLD_COVERAGE_DIR = suite.env.TESTFOLD_COVERAGE_DIR;
      env.TESTFOLD_RUN_ID = this.context.runId;
      env.TESTFOLD_RESULT_FILE = resultFile;
      env.TESTFOLD_ARTIFACTS_DIR = dirname(resultFile);
    }

    // Command units include filtered invocations and wrappers. Preserve argv
    // and require the reporter to confirm the final resolved configuration.
    if (suite.type === 'vitest' && suite.incremental && suite.incremental.unit === 'command')
      env.VITEST_FS_MODULE_CACHE = 'false';

    // Execute command with progress tracking
    const progress = createProgressCallback(suite.name, suite.type);
    const execResult = await executeCommand(suite, {
      signal: this.signal,
      runDir: this.context?.runDir,
      cwd: this.cwd,
      env,
      timeout: suite.timeout,
      logFile,
      passThrough: this.passThrough,
      exactArgs: args,
      testsDir: this.config.testsDir,
      grep: this.grep,
      grepInvert: this.grepInvert,
      file: suite.files ? undefined : this.file,
      onOutput: progress.onOutput,
    });

    // Parse results with graceful error recovery
    // Attempt to parse even if executor returned non-zero exit code
    let parseResult: ParseResult;
    let failedAssertions: SuiteResult['failedAssertions'];
    let errorCategory: ErrorCategory = 'none';

    // Determine initial error category from executor result
    if (execResult.timedOut) {
      errorCategory = 'timeout';
    }

    try {
      const parser = this.getParser(suite);
      parseResult = await parser.parse(resultFile, logFile);
      if (
        parseResult.errorCategory !== undefined &&
        !['none', 'test_failure', 'infra_error', 'timeout'].includes(parseResult.errorCategory)
      ) {
        throw new Error('Parser returned an invalid error category');
      }
      if (
        (parseResult.testFiles !== undefined &&
          (!Array.isArray(parseResult.testFiles) ||
            parseResult.testFiles.some((file) => typeof file !== 'string'))) ||
        (parseResult.testResults !== undefined &&
          (!Array.isArray(parseResult.testResults) ||
            parseResult.testResults.some((test) => !test || typeof test.file !== 'string')))
      ) {
        throw new Error('Parser returned invalid file metadata');
      }
      if (
        ![parseResult.passed, parseResult.failed, parseResult.skipped].every(
          (count) => Number.isSafeInteger(count) && count >= 0,
        ) ||
        !Number.isFinite(parseResult.duration) ||
        parseResult.duration < 0 ||
        typeof parseResult.success !== 'boolean' ||
        !Array.isArray(parseResult.failures)
      ) {
        throw new Error('Parser returned invalid counts, duration, success or failures');
      }
      // Infrastructure errors can coexist with named assertion failures.
      // Capture only parser evidence, before adding our own diagnostics.
      if (
        suite.type === 'custom' &&
        parseResult.failed >
          (parseResult.testResults?.filter((test) => test.status === 'failed').length ?? 0)
      ) {
        failedAssertions = parseResult.failures.map(({ testName, filePath }) => ({
          testName,
          filePath,
        }));
      }
    } catch (parseError) {
      // Parse failure = infrastructure error
      errorCategory = errorCategory === 'timeout' ? 'timeout' : 'infra_error';
      parseResult = {
        errorCategory: 'infra_error',
        passed: 0,
        failed: 1,
        skipped: 0,
        duration: 0,
        success: false,
        failures: [
          {
            testName: 'Result Parse Error',
            filePath: resultFile,
            error: parseError instanceof Error ? parseError.message : String(parseError),
          },
        ],
      };
    }

    // A missing report is secondary when the shell could not start the runner.
    if (execResult.exitCode === 127 || execResult.exitCode === 126) {
      const tool = execResult.stderr.match(
        /(?:^|: )([\w.@/+-]+): (?:command )?not found(?:\r?$)/m,
      )?.[1];
      if (tool)
        parseResult.failures.unshift({
          testName: 'Command not found',
          filePath: '',
          error: `Cannot find ${tool}. Check local dependencies and the suite command.`,
        });
    }

    // If no category set yet, determine from test results
    if (
      errorCategory === 'none' &&
      parseResult.errorCategory &&
      parseResult.errorCategory !== 'none'
    ) {
      errorCategory = parseResult.errorCategory;
    } else if (errorCategory === 'none' && parseResult.failed > 0) {
      errorCategory = 'test_failure';
    }

    // Keep partial assertion counts while treating completion as independent evidence.
    const completionErrors: string[] = [];
    if (execResult.timedOut) {
      completionErrors.push('Framework process exceeded the suite timeout');
    } else if (this.signal?.aborted) {
      errorCategory = 'infra_error';
      completionErrors.push('Run cancelled');
    } else if (execResult.signal) {
      errorCategory = 'infra_error';
      completionErrors.push(`Framework process was interrupted by ${execResult.signal}`);
    } else if (
      execResult.exitCode !== 0 &&
      (parseResult.failed === 0 || execResult.exitCode !== 1)
    ) {
      errorCategory = 'infra_error';
      if (usesVitest(suite)) {
        const diagnostic = `Vitest exited with code ${execResult.exitCode}. See ${logFile}`;
        const runFailure = parseResult.failures.find((f) => !f.filePath);
        if (runFailure) runFailure.error += '\n' + diagnostic;
        else completionErrors.push(diagnostic);
      } else completionErrors.push(`Framework process exited with code ${execResult.exitCode}`);
    }
    if (parseResult.failed === 0 && !parseResult.success && parseResult.failures.length === 0) {
      errorCategory = errorCategory === 'timeout' ? 'timeout' : 'infra_error';
      completionErrors.push('Parser reported unsuccessful framework completion');
    }
    // Scope an explicit group grep across its members. Never excuse an empty
    // file, an actual skipped match, a bad exit or failed lifecycle evidence.
    const grouped =
      this.grep && this.grepGroups.some((group) => group.includes(suite.name.toLowerCase()));
    const pattern = grouped ? new RegExp(this.grep!, 'i') : undefined;
    const filteredOut =
      !!pattern &&
      errorCategory === 'none' &&
      parseResult.success &&
      !parseResult.failures.length &&
      !parseResult.passed &&
      !parseResult.failed &&
      ((suite.type === 'node' && parseResult.filteredOut === true) ||
        ((suite.type === 'jest' || suite.type === 'vitest') &&
          parseResult.skipped > 0 &&
          parseResult.testResults?.length === parseResult.skipped &&
          parseResult.testResults.every((t) => t.status === 'skipped' && !pattern.test(t.name))));
    // Rediscovery runs one whole file. Only the session can check whether
    // another file in the suite supplied an assertion or a verified pass.
    const deferred =
      rediscover &&
      parseResult.skipped > 0 &&
      parseResult.testResults?.length === parseResult.skipped &&
      parseResult.testResults.every((t) => t.status === 'skipped');
    if (
      !filteredOut &&
      !deferred &&
      parseResult.passed + parseResult.failed === 0 &&
      parseResult.success
    ) {
      errorCategory = errorCategory === 'timeout' ? 'timeout' : 'infra_error';
      completionErrors.push('Framework reported no executed assertions');
    }
    if (errorCategory === 'none' && (!parseResult.success || parseResult.failures.length > 0)) {
      errorCategory = 'infra_error';
    }
    const result: SuiteResult = {
      name: suite.name,
      ...(filteredOut ? { filteredOut: true } : {}),
      passed: parseResult.passed,
      failed: parseResult.failed,
      skipped: parseResult.skipped,
      duration: parseResult.duration || execResult.duration,
      processes: [
        { exitCode: execResult.exitCode, signal: execResult.signal, timedOut: execResult.timedOut },
      ],
      success:
        execResult.exitCode === 0 &&
        !execResult.signal &&
        parseResult.failed === 0 &&
        parseResult.success &&
        (parseResult.passed > 0 || filteredOut || deferred) &&
        errorCategory === 'none',
      failures: [
        ...parseResult.failures,
        ...completionErrors.map((error) => ({
          testName: 'Framework Completion',
          filePath: '',
          error,
        })),
      ],
      logFile,
      resultFile,
      testResults: parseResult.testResults,
      failedAssertions,
      ...(parseResult.fileDirectories ? { fileDirectories: parseResult.fileDirectories } : {}),
      testFiles:
        errorCategory === 'timeout' ||
        execResult.timedOut ||
        execResult.signal ||
        (execResult.exitCode !== 0 && (parseResult.failed === 0 || execResult.exitCode !== 1))
          ? undefined
          : this.getTestFiles(parseResult),
      errorCategory,
    };

    return result;
  }

  /**
   * Test files the suite ran. Parsers that do not report them (custom parsers)
   * fall back to the files of their test results, but only when those results
   * account for every counted test; a partial list cannot prove a filter missed.
   */
  private getTestFiles(parseResult: ParseResult): string[] | undefined {
    if (parseResult.testFiles) return parseResult.testFiles;
    const tests = parseResult.testResults;
    const counted = parseResult.passed + parseResult.failed + parseResult.skipped;
    if (!tests || tests.length !== counted) return undefined;
    return [...new Set(tests.map((test) => test.file))];
  }

  private getParser(suite: Suite) {
    switch (suite.type) {
      case 'node':
        return nodeParser;
      case 'vitest':
      case 'jest':
        return new JestParser(
          usesVitest(suite),
          normalizeFileFilters(this.file).length > 0 || this.grepGroups.length > 0,
          !!suite.incremental && suite.incremental.unit === 'command',
        );
      case 'playwright':
        return new PlaywrightParser();
      case 'custom':
        if (!suite.parser) {
          throw new Error(`Suite "${suite.name}" has type "custom" but no parser path specified`);
        }
        return new CustomParserLoader(suite.parser, this.cwd);
      default:
        throw new Error(`Unknown parser type: ${suite.type}`);
    }
  }

  private aggregate(results: SuiteResult[]): AggregatedResults {
    const totals = results.reduce(
      (acc, r) => ({
        passed: acc.passed + r.passed,
        failed: acc.failed + r.failed,
        skipped: acc.skipped + r.skipped,
        duration: acc.duration + r.duration,
      }),
      { passed: 0, failed: 0, skipped: 0, duration: 0 },
    );

    const total = totals.passed + totals.failed + totals.skipped;
    const passRate = total > 0 ? (totals.passed / total) * 100 : 100;

    // Compute semantic exit code: worst category wins
    // Priority: timeout > infra_error > test_failure > pass
    const exitCode = this.signal?.aborted ? ExitCode.INFRA_ERROR : this.computeExitCode(results);

    return {
      suites: results,
      totals,
      success: results.every((result) => result.success) && exitCode === ExitCode.PASS,
      passRate,
      exitCode,
    };
  }

  /**
   * Compute semantic exit code from suite results.
   * Priority: timeout (3) > infra_error (2) > test_failure (1) > pass (0)
   */
  private computeExitCode(results: SuiteResult[]): ExitCode {
    let worst = ExitCode.PASS;

    for (const r of results) {
      switch (r.errorCategory) {
        case 'timeout':
          return ExitCode.TIMEOUT; // highest priority, return immediately
        case 'infra_error':
          worst = ExitCode.INFRA_ERROR;
          break;
        case 'test_failure':
          if (worst < ExitCode.TEST_FAILURE) {
            worst = ExitCode.TEST_FAILURE;
          }
          break;
        default:
          // Safety fallback: if suite failed but has no errorCategory, treat as test failure
          if (!r.success && worst < ExitCode.TEST_FAILURE) {
            worst = ExitCode.TEST_FAILURE;
          }
          break;
      }
    }

    return worst;
  }
}
