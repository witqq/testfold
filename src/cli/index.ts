#!/usr/bin/env node

/**
 * CLI entry point for testfold
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SharedReads } from '../incremental/shared.js';
import { cliLoads, watchConfigLoad } from '../incremental/inputs.js';
import { selectSuites, suitePaths } from '../config/defaults.js';
import { parseArgs } from './args.js';
import { TestRunner } from '../core/runner.js';
import { loadConfig, resolveConfigPath } from '../config/loader.js';
import { buildCommand } from '../core/executor.js';

const packageRoot = fileURLToPath(new URL('../../', import.meta.url));

function getVersion(): string {
  const pkgPath = join(packageRoot, 'package.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8'));
  return pkg.version;
}

async function main(signal: AbortSignal): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  if (args.help) {
    printHelp();
    return;
  }

  if (args.version) {
    console.log(`testfold v${getVersion()}`);
    return;
  }

  try {
    if (
      [args.full, args.failed, args.affected].filter(Boolean).length > 1 ||
      args.base === '' ||
      Array.isArray(args.base)
    )
      throw Error('Choose one selection mode and at most one nonempty --base');
    // Load config
    const configPath = resolveConfigPath(args.config, true);
    const verifyLoad = args.dryRun ? undefined : watchConfigLoad(process.cwd(), configPath);
    const reads = new SharedReads();
    const config = verifyLoad
      ? await reads.during(process.cwd(), () => loadConfig(configPath))
      : await loadConfig(configPath);

    if (
      args.passThrough.length &&
      args.passThrough.every((arg) => !arg.startsWith('-')) &&
      selectSuites(config, args.suites).every((s) => s.type === 'vitest' && s.files)
    ) {
      args.file.push(...args.passThrough);
      args.passThrough = [];
    }
    // Dry-run mode: print planned commands without executing
    if (args.dryRun) {
      printDryRun(config, args);
      return;
    }

    // Create runner
    const runner = new TestRunner(config);
    if (verifyLoad) cliLoads.set(runner, { verify: verifyLoad, reads });

    const profile = process.env.TESTFOLD_CI_PROFILE;
    const project = process.env.TESTFOLD_CI_PROJECT || process.env.GITHUB_REPOSITORY_ID;
    if (profile && !project)
      throw Error('Set TESTFOLD_CI_PROJECT to a stable repository ID for portable history.');
    const results = await runner.run(args.suites, {
      ...args,
      signal,
      portable:
        profile && project
          ? {
              project,
              profile,
              environment: [],
              restore: process.env.TESTFOLD_CI_RESTORED === 'true',
            }
          : undefined,
      configPath,
      onRunStart: (run) => console.error('TESTFOLD_RUN:' + JSON.stringify(run)),
      reporter: args.reporter.length > 0 ? args.reporter : undefined,
      failFast: args.failFast ? true : undefined,
    });

    if (profile && results.runDir) {
      const file = join(results.runDir, 'portable.json');
      console.error('TESTFOLD_HISTORY:' + JSON.stringify({ file: existsSync(file) ? file : null }));
    }
    // A forced exit can truncate a large plan written to a slow pipe.
    process.exitCode = results.exitCode;
  } catch (error) {
    console.error('Error:', error instanceof Error ? error.message : error);
    process.exitCode = 2; // Infrastructure error
  }
}

function printDryRun(
  config: Awaited<ReturnType<typeof loadConfig>>,
  args: ReturnType<typeof parseArgs>,
): void {
  const suitesToRun = selectSuites(config, args.suites, args.file);

  console.log(`\nDry Run: ${suitesToRun.length} suite(s) would execute\n`);

  for (const suite of suitesToRun) {
    const fullCommand = buildCommand(suite, {
      cwd: process.cwd(),
      testsDir: config.testsDir,
      grep: args.grep,
      grepInvert: args.grepInvert,
      file: suite.files ? undefined : args.file,
      passThrough: args.passThrough,
      exactArgs: suitePaths(suite, args.file),
    });

    console.log(`  ${suite.name} (${suite.type}):`);
    console.log(`    $ ${fullCommand}`);

    if (suite.env && Object.keys(suite.env).length > 0) {
      console.log(`    env: ${Object.keys(suite.env).join(', ')}`);
    }

    if (suite.timeout) {
      console.log(`    timeout: ${suite.timeout}ms`);
    }

    console.log();
  }

  console.log(`Parallel: ${args.parallel ?? config.parallel !== false}`);
  console.log(`Artifacts: ${config.artifactsDir}`);
}

function printHelp(): void {
  console.log(`
testfold - Incremental tests for Jest, Vitest, Playwright and Node.js

Usage:
  testfold [suites or groups...] [options] [-- pass-through-args]

Options:
  --config, -c <path>     Override automatic config discovery
                          New projects: testfold.config.ts
                          Search: test-runner.config.*, testfold.config.*, package.json
                          Extensions: ts, js, mjs, cjs, mts, cts
  --env, -e <name>        Environment name (local, staging, prod)
  --reporter, -r <name>   Override config reporters (comma-separated or repeated)
                          Built-in: console, json, markdown-failures, timing,
                          timing-text, text, summary-log
                          Custom: path to reporter module (e.g., ./my-reporter.ts)
  --grep, -g <pattern>    Filter tests by name pattern
  --grep-invert <pattern> Exclude tests matching pattern
  --file, -f <path>       Filter by test file (repeat for multiple files);
                          a file matching no test in any selected suite
                          fails the run with exit code 2
  --affected              Changed, failed and unfinished checks (default)
  --failed                Retry failures including affected and unfinished checks
  --full                  Ignore cached successes
  --base <revision>       Also consider differences against this Git revision
  --rebuild-index         Recreate the map from a full execution
  --plan                  Preview selection without setup (redirect stdout for JSON)
  --explain               Print selection reasons before execution
  --acknowledge <runId>   Only after reconciling external effects
  --dry-run               Print planned commands without executing
  --no-parallel           Run suites sequentially
  --fail-fast             Stop on first failure
  --help, -h              Show this help
  --version, -v           Show version

Connecting a project:
  Migration guide: ${join(packageRoot, 'MIGRATION.md')}
  Record the original test inventory before changing your test command.
  Presets track direct JS and TS environment reads. Declare hidden inputs explicitly.
  Try --plan in a project with a direct Jest, Vitest, Playwright or node --test script.
  Presets provide reporting. Use defineConfig({ suites: ['vitest'] }) to choose one.
  For CI set TESTFOLD_CI_PROJECT and TESTFOLD_CI_PROFILE. Restore only a trusted baseline.
  For browser and server tracing see testfold/playwright and testfold/server.
  Use --plan to inspect a cold index, filters or incomplete coverage.
  Run --full to compare. Use --rebuild-index after repairing missing inputs.
  Never repeat an uncertain external action before reconciling it.

Run artifacts:
  TESTFOLD_RUN on stderr identifies this run. Commands write their report
  to TESTFOLD_RESULT_FILE and extra files under TESTFOLD_ARTIFACTS_DIR.
  TESTFOLD_KEEP=1 pins the run. TESTFOLD_SELECTION identifies external filters.

Exit Codes:
  0   Successful run, verified reuse or successful preview
  1   One or more tests failed
  2   Infrastructure error (config, parse, spawn failure, unmatched --file)
  3   Suite killed by timeout

Pass-through Arguments:
  Arguments after -- are passed directly to test frameworks.

Examples:
  testfold                              Check affected tests in all suites
  testfold unit integration             Run specific suites
  testfold --env staging                Run with staging environment
  testfold -c custom.config.ts          Use custom config
  testfold -r json                      Use only JSON reporter
  testfold -r console,json,timing-text  Multiple reporters
  testfold -r ./my-reporter.ts          Custom reporter from file
  testfold --dry-run                    Preview commands without running
  testfold -- --testNamePattern="auth"  Pass args to test framework
`);
}

// Only the CLI owns process signals. Embedders control their own run.
const controller = new AbortController();
const interrupt = (signal: NodeJS.Signals) => controller.abort(signal);
process.on('SIGINT', interrupt);
process.on('SIGTERM', interrupt);
main(controller.signal)
  .catch((error: Error) => {
    console.error('Error:', error.message);
    process.exitCode = 2;
  })
  .finally(() => {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
    if (controller.signal.aborted) {
      const signal = controller.signal.reason;
      process.exitCode = signal === 'SIGINT' ? 130 : 143;
      if (process.platform !== 'win32') process.kill(process.pid, signal);
    }
  });
