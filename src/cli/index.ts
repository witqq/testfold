#!/usr/bin/env node

/**
 * CLI entry point for testfold
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SharedReads } from '../incremental/shared.js';
import { cliLoads, watchConfigLoad } from '../incremental/inputs.js';
import { parseArgs } from './args.js';
import { TestRunner } from '../core/runner.js';
import { loadConfig, resolveConfigPath } from '../config/loader.js';
import { appendShellArgs, buildFilterArgs, buildWorkersArg } from '../core/executor.js';

function getVersion(): string {
  const __dirname = dirname(fileURLToPath(import.meta.url));
  const pkgPath = join(__dirname, '..', '..', 'package.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8'));
  return pkg.version;
}

async function main(): Promise<void> {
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
    const configPath = resolveConfigPath(args.config);
    const verifyLoad = args.dryRun ? undefined : watchConfigLoad(process.cwd(), configPath);
    const reads = new SharedReads();
    const config = verifyLoad
      ? await reads.during(process.cwd(), () => loadConfig(configPath))
      : await loadConfig(configPath);

    // Dry-run mode: print planned commands without executing
    if (args.dryRun) {
      printDryRun(config, args);
      return;
    }

    // Create runner
    const runner = new TestRunner(config);
    if (verifyLoad) cliLoads.set(runner, { verify: verifyLoad, reads });

    // Run tests
    const results = await runner.run(args.suites, {
      ...args,
      configPath,
      onRunStart: (run) => console.error('TESTFOLD_RUN:' + JSON.stringify(run)),
      env: args.env,
      reporter: args.reporter.length > 0 ? args.reporter : undefined,
      passThrough: args.passThrough,
      grep: args.grep,
      grepInvert: args.grepInvert,
      file: args.file,
      parallel: args.parallelOverride,
      failFast: args.failFast ? true : undefined,
    });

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
  // Filter suites if specific ones requested
  const suitesToRun =
    args.suites.length > 0
      ? config.suites.filter(
          (s) => args.suites.includes(s.name) || args.suites.includes(s.name.toLowerCase()),
        )
      : config.suites;

  if (suitesToRun.length === 0) {
    console.log('No matching suites found.');
    return;
  }

  console.log(`\nDry Run: ${suitesToRun.length} suite(s) would execute\n`);

  for (const suite of suitesToRun) {
    const filterArgs = buildFilterArgs(suite.type, {
      grep: args.grep,
      grepInvert: args.grepInvert,
      file: args.file,
    });

    const workersArg = suite.workers ? buildWorkersArg(suite.type, suite.workers) : null;

    const fullCommand = appendShellArgs(suite.command, [
      ...filterArgs,
      ...(workersArg ? [workersArg] : []),
      ...args.passThrough,
    ]);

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

  console.log(`Parallel: ${args.parallelOverride ?? config.parallel !== false}`);
  console.log(`Artifacts: ${config.artifactsDir}`);
}

function printHelp(): void {
  console.log(`
testfold - Unified test runner for Jest, Vitest and Playwright

Usage:
  testfold [suites...] [options] [-- pass-through-args]

Options:
  --config, -c <path>     Config file path (default: test-runner.config.ts)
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
  --plan                  Print selection without commands or hooks
  --explain               Print selection reasons before execution
  --acknowledge <runId>   Only after reconciling external effects
  --dry-run               Print planned commands without executing
  --no-parallel           Run suites sequentially
  --fail-fast             Stop on first failure
  --help, -h              Show this help
  --version, -v           Show version

Connecting a project:
  See "Migrate a project" in the installed testfold README.
  Use direct framework commands. Write JSON to TESTFOLD_RESULT_FILE.
  For Vitest load testfold/vitest before its JSON reporter.
  For browser and server tracing see testfold/playwright and testfold/server.
  Use --plan to inspect a cold index, filters or incomplete coverage.
  Run --full to compare. Use --rebuild-index after repairing missing inputs.
  Never repeat an uncertain external action before reconciling it.

Run artifacts:
  TESTFOLD_RUN on stderr identifies this run. Commands write their report
  to TESTFOLD_RESULT_FILE and extra files under TESTFOLD_ARTIFACTS_DIR.
  TESTFOLD_KEEP=1 pins the run. TESTFOLD_SELECTION identifies external filters.

Exit Codes:
  0   All tests passed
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

main();
