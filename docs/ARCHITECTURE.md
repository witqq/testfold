# Architecture

## Overview

testfold is a unified test runner that orchestrates multiple test frameworks (Jest, Vitest, Playwright) with parallel execution and detailed failure reporting.

## Layer Structure

```
┌─────────────────────────────────────────────────────┐
│                     CLI Layer                        │
│              src/cli/index.ts, args.ts               │
├─────────────────────────────────────────────────────┤
│                    Core Layer                        │
│     TestRunner → Orchestrator → Executor            │
├─────────────────────────────────────────────────────┤
│          Parsers              │      Reporters       │
│   JestParser, PlaywrightParser │ Console, JSON, MD   │
├─────────────────────────────────────────────────────┤
│                   Utils Layer                        │
│          ANSI, Files, Sanitize                       │
├─────────────────────────────────────────────────────┤
│                  Config Layer                        │
│           Schema, Loader, Types                      │
└─────────────────────────────────────────────────────┘
```

## Component Descriptions

### Config Layer (`src/config/`)

- **types.ts** - TypeScript interfaces for configuration
- **schema.ts** - Zod schemas for validation
- **loader.ts** - Loads and validates config from file or object

### Core Layer (`src/core/`)

- **runner.ts** - `TestRunner` selects suites, creates reporters for each invocation and publishes the final result
- **run-artifacts.ts** - Allocates run and suite directories, records completion and rotates local history
- **orchestrator.ts** - Coordinates suite execution (parallel/sequential), guard-aware hooks, filter flag passing, and `--file` coverage: a requested file that selected no test in any selected suite fails the run with exit code 2
- **executor.ts** - Registers detached child processes for cleanup, captures output, streams progress and escalates timeouts to SIGKILL on POSIX

### Parsers (`src/parsers/`)

- **types.ts** - `Parser` and `ParseResult` interfaces
- **jest.ts** - Parses Jest JSON reporter output, crash detection from logs
- **playwright.ts** - Parses Playwright JSON reporter output, crash detection from logs (missing/empty/corrupted JSON)
- **custom.ts** - Lazy-loading custom parser from file path

### Reporters (`src/reporters/`)

- **types.ts** - `Reporter` interface
- **console.ts** - Colored terminal output with summary table, artifact inventory, and test hierarchy display
- **json.ts** - Generates `summary.json` with failedTests[], errors[], per-suite testResults[]
- **markdown.ts** - Individual failure reports in Markdown with test hierarchy
- **timing.ts** - Generates `timing.json` with tests sorted by duration
- **timing-text.ts** - Per-suite `.txt` files with top slowest tests and file grouping
- **text.ts** - Plain text output for CI/tool integration (no ANSI, no markdown)
- **summary-log.ts** - ANSI-free `test-summary.log` matching console summary format
- **custom.ts** - Dynamic loading of custom reporters from file paths

### Utils (`src/utils/`)

- **ansi.ts** - Strip ANSI escape codes
- **sanitize.ts** - Sanitize strings for filenames
- **files.ts** - File operations, history lock and process checks
- **file-filters.ts** - Matches `--file` filters against the test files each suite ran; used by the orchestrator to fail runs where a requested file selected no test

### CLI (`src/cli/`)

- **index.ts** - Entry point, parses args, runs tests
- **args.ts** - Argument parsing with minimist

## Data Flow

```
1. Config Loading
   config file → loader.ts → schema validation → ValidatedConfig

2. TestRunner.run()
   Select suites → create RunContext { runId, runDir } → onRunStart
   Create reporters → prepare suite paths and environment

3. Orchestrator.run()
   onStart(suites) → beforeAll(run)
   For each suite (parallel or sequential):
   ├── beforeReuse(suite) when retaining previous passes
   ├── beforeSuite(suite)
   ├── executeCommand → framework report and captured log
   └── Parser.parse(resultFile, logFile) + process outcome → afterSuite
   onSuiteComplete for each result (deferred until coverage is known with --file)
   Aggregate results → afterAll → reporter completion callbacks

4. TestRunner finalization
   JSON summary → publish history and retire obsolete runs → console summary
   Return AggregatedResults with runId and runDir
```

## Key Interfaces

### Config

```typescript
interface Config {
  artifactsDir: string;
  testsDir?: string;
  suites: Suite[];
  parallel?: boolean;
  failFast?: boolean;
  reporters?: string[];
  hooks?: HooksConfig;
}

interface Suite {
  name: string;
  type: 'jest' | 'vitest' | 'playwright' | 'custom';
  command: string;
  resultFile: string;
  logFile?: string;
  timeout?: number;
  workers?: number;
  env?: Record<string, string>;
  environments?: Record<string, SuiteEnvironment>;
  parser?: string;
}
```

### Parser

```typescript
interface Parser {
  parse(jsonPath: string, logPath?: string): Promise<ParseResult>;
}

interface ParseResult {
  passed: number;
  failed: number;
  skipped: number;
  duration: number;
  success: boolean;
  failures: FailureDetail[];
  errorCategory?: ErrorCategory;
  testResults?: TestResult[];
  testFiles?: string[];
}
```

### Reporter

```typescript
interface Reporter {
  onStart(suites: Suite[]): void;
  onSuiteComplete(suite: Suite, result: SuiteResult): void;
  onComplete(results: AggregatedResults): Promise<void>;
}
```

## Extension Points

### Engine adapters

The internal `ObservationPlan` uses the same read-only planning path as `TestRunner`. An unchanged reusable suite can supply successful outcomes, project names, ordered attempt statuses, recorded durations and file-level observation gaps. When a test passes after a retry, its duration follows the framework result and may cover only the final attempt. The plan withholds per-test traces across the suite and marks completeness false because it cannot reconstruct all attempts. Match IDs within the same root and suite. Identical titles alone cannot identify a test. A missing entry requires fresh evidence. Call records and coverage hits use test IDs. The read journal retains file readers, including the empty shared reader. Compatible isolated Jest and Vitest workers also report file reads and digests of environment keys during each test. Values are never recorded. A key probe counts even if it returned no value. Reads outside test hooks stay separate. The presence of records for all IDs does not establish that a helper never cached a value for another test. An ambiguous title, a retry, overlapping hooks, environment enumeration or a missing trace can prevent attribution. The file graph and shared inputs remain authoritative in those cases. Graph completeness covers known resolution gaps in the suite scope. A cached outcome can still have unresolved imports. Call completeness means every test supplied a record, and does not certify execution of individual source lines.

Testfold batches whole-file discovery unless a safe retry policy permits checkpoints between files. Each checkpoint and the final check rescan names, contents and permissions without rebuilding the dependency graph. A change during partial execution invalidates the run.

For eligible Jest and Vitest files the worker samples V8 function counters around individual tests. The worker begins recording before test module evaluation and keeps calls outside test boundaries separate. A private invocation directory contains digests of test identities and file/function pairs. The counters belong to one isolate. Overlap, duplicate names, absent evidence and coverage conflicts cannot certify independence. Never replace a project's existing setup to obtain a trace. Run `npm exec --offline -- node tests/scripts/calls.mjs` after building so the history reader and the nested npm test command share the same Node environment. Use this check to check attribution against the actual reporter IDs and module initialization.

The file planner runs first. A single changed input can narrow that plan if its structural digest and test registrations are stable, the old and new bodies belong to the supported expression subset, and each candidate test has positive call evidence. A file-level rediscovery remains mandatory when those checks fail. A partial run replaces evidence for executed IDs and retains untouched IDs. Local and portable snapshots carry hashes of structure and function bodies. The trace does not contain source text.

The loader prefers an explicit config, then a project config, then a supported direct package script or an unambiguous local dependency. [Presets](../README.md#setup) expand to normal suites before validation. Discovery reads package metadata without executing package scripts. The CLI and the runner share group expansion and exact file selection. The Node reporter verifies the final count against per-file summaries before accepting a command. Vitest presets install the graph reporter before JSON. Keep custom setup and external effects explicit.

A [whole command](../README.md#index-a-whole-command) uses an internal reader for custom parser results or the existing Vitest JSON reader. Its selector cannot generate arguments. The planner keeps the same history, checks all declared roots and known dependencies and permits only complete reuse or full execution. For explicit command contracts, stable framework settings alone do not override proven independence. Compiler configuration edges, including inherited presets, take priority over independence for every declared command. Missing expected Vitest graphs still prevent reuse. Vitest command units request fresh transforms through the child environment and require resolved reporter evidence at parse time, including on filter paths that bypass indexing. The session starts a history generation before a reuse guard so a rejected guard cannot leave the previous local success current.

Use `resolveEngine(suite)` from `testfold` to get the adapter for a recognized framework command. A custom suite can provide `incremental.adapter` alongside its parser. The runner combines the process status and parser outcome. The adapter maps the report to selectable tests. It may read the report directly when a custom parser omits individual results.

- `read(result, cwd)` returns one `Check` per test. Supply a stable unique ID within the suite, project-relative file, title hierarchy, duration in milliseconds, final status and ordered attempt statuses. Keep secrets out of names and IDs. Mark `known` false if native retries cannot be counted.
- `select(tests, all, dir)` receives a nonempty subset of the same inventory objects for one file. Return argument strings for exactly those tests, or `undefined` when the framework cannot distinguish them. During planning, use the supplied fourth argument to defer writing `selection.txt` in the supplied directory. Treat the directory as symbolic until execution. Keep planning free of side effects. Jest and Vitest match different title separators. Playwright uses a project-qualified test list.
- `discover(file, all)` can select a file without restricting test names. This lets newly generated cases run after imported data changes. Only declare `fixedInventory: true` if a dependency change cannot change the test inventory. Without either capability the planner widens the run.
- `singleAttempt(suite)` may supply flags for one invocation without native retries. Return `undefined` when this cannot be guaranteed. The built-in adapters require the project to certify `nativeRetriesDisabled`. Check test-level overrides before doing so.

Report interpretation and permission to append selectors are separate decisions. The suite type and executable identify Vitest even when flags prevent analysis of the entire command. Validate each file filter against its own framework's inventory before combining matches. A Vitest file error is independent of assertion failures. An independent guard failure also overrides an assertion failure, while a timeout remains authoritative. See [guard migration](../README.md#move-setup-and-guards).

Built-in adapters accept direct commands such as `npx playwright test`, `vitest run` and `jest`. Use simple commands with configuration in the framework config file. Positional file filters, shell wrappers, unrecognized options and repeat flags such as `--repeats` or `--repeat-each` disable built-in selection. Supply an adapter for other forms. Before declaring `nativeRetriesDisabled`, also exclude test-level repeats and retry overrides. The public selector rejects duplicate identities and Playwright `repeatEach` above one. With several Playwright projects, only set `incremental.independentProjects: true` after checking that no project needs another project's setup or teardown. This enables `--no-deps` for targeted commands. Otherwise a multi-project report remains observable. The session preserves framework order and native attempts while withholding the inventory from reuse and targeted retries.

See [the real engine checks](../tests/scripts/engines.mjs) for a round trip from report to selected command.

### Custom Parsers

Implement `Parser` and read the paths passed to `parse`. Use stable file paths and test names in `testResults`. If the list omits failed assertions, report each one through `failures` with `filePath` and `testName`. On a successful retry, include matching `file` and `name` entries with `status: 'passed'` in `testResults` so Testfold can verify recovery. Classify infrastructure errors and timeouts separately from assertion failures.

### Custom Reporters

Testfold passes `<runDir>/artifacts` to the constructor of a default-exported reporter class. A reporter exported as an object can use `results.runDir` at completion. Keep per-run state separate when invocations overlap.

```typescript
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AggregatedResults, Reporter } from 'testfold';

export default class StatusReporter implements Reporter {
  private readonly outputDir: string;
  constructor(outputDir: string) {
    this.outputDir = outputDir;
  }
  onStart() {}
  onSuiteComplete() {}
  async onComplete(results: AggregatedResults) {
    await writeFile(join(this.outputDir, 'exit-code.txt'), String(results.exitCode));
  }
}
```

### Hooks

```typescript
import type { HooksConfig } from 'testfold';

export const hooks: HooksConfig = {
  beforeAll: async (run) => {
    console.log('Starting', run.runId, run.runDir);
  },
  beforeSuite: async (suite) => {
    console.log('Report destination', suite.env?.TESTFOLD_RESULT_FILE);
  },
  afterSuite: async (suite, result) => {
    console.log(suite.name, result.logFile);
  },
  afterAll: async (results) => {
    console.log('Suites completed', results.runId);
  },
};
```

`beforeSuite` and `afterSuite` receive the prepared suite, including its command paths in `suite.env`. Either hook can return a `GuardResult` such as `{ ok: false, error: 'Setup failed' }` to fail the suite. A failed `beforeSuite` guard prevents execution and leaves the result and log paths empty in `SuiteResult`.

## Artifact Management

Each `TestRunner.run()` allocates a unique ID and an absolute `runDir` under the configured `artifactsDir`. The API exposes both through `onRunStart` before execution. The CLI writes the same JSON object after `TESTFOLD_RUN:` on stderr. A dry run prints the plan without allocating a directory.

```
<artifactsDir>/runs/<runId>/
  run.json                         # Local history record
  summary.json                     # JSON reporter
  artifacts/
    suites/ui-tests/               # Suite named "UI Tests"
      results.json                 # Configured resultFile
      results.json.log             # Default logFile
    failures/ui-tests/             # Markdown reporter on failure
    timing.json                    # Timing reporter
```

Suite names, `resultFile` and optional `logFile` must be single filename components. Suite names must stay unique after Unicode normalization, lowercasing and replacing whitespace runs with hyphens. The log defaults to `<resultFile>.log` and must differ from the result file.

The child receives `TESTFOLD_RUN_ID`, the absolute report path in `TESTFOLD_RESULT_FILE` and its suite directory in `TESTFOLD_ARTIFACTS_DIR`. Write the framework report to that path and place related bundles, screenshots and video under the suite directory. Testfold rotates the entire run together. Projects coordinate shared services and manage files written elsewhere.

### Retention

Within one artifact root on one host, Testfold groups runs by working directory, resolved config path (when supplied), environment name and selected suite names and types. The CLI and `TestRunner.fromConfigFile()` use the resolved path even for auto-discovered configs. Selecting only one suite creates a separate history from running it alongside other suites.

File filters, grep patterns, inverted grep patterns and pass-through arguments identify partial selections. For filters applied by the application, supply a stable `selection` option or `TESTFOLD_SELECTION`. This labels the selection for retention. The application still applies its filter.

- Each group keeps the latest unfiltered success and the latest success for each of the two most recently successful distinct partial selections, in completion order.
- For each exact selection, including the unfiltered one, Testfold keeps the first and latest unresolved unpinned failures. A pinned failure leaves both in place. A successful retry must explicitly pass every known failed assertion, including those from intermediate unpinned failures. The identity includes suite, file and test name. Playwright prefixes the name with the project ID or project name when available.
- If several cases share an identity, all reported cases in that group must pass. The retry must cover at least the largest number of cases seen in a failure of that group. Use distinct stable names when cases can change. A replacement with the same name and count is indistinguishable from the original.
- After recovery, the successful run records the retained failures' IDs, exit codes and available totals in `run.json` under `recovered`. These entries remain only as long as that successful run.
- `keep: true` or `TESTFOLD_KEEP=1` pins the whole invocation outside rotation. Pinned runs and the number of distinct unresolved selections have no automatic size limit.

Commands can overlap even for identical selections. Testfold locks history only while publishing results and moving obsolete directories aside. Recursive deletion happens after release. A later completion in the same group can reclaim an abandoned run once the runner and registered writers have exited. On POSIX, this includes child process groups. Pending registrations, unrecognized directories and records from another host are left alone.

## Error Handling

- Config validation errors throw immediately with detailed messages
- Suite execution errors are captured and reported, don't stop other suites
- Parser errors result in `success: false` with error in failures
- Successful suites require a zero process exit, a valid successful parser result, and executed passing tests. Process interruption, enforced timeout and Playwright global errors prevent success even when parsed assertion failures are zero.
- Completion diagnostics preserve partial assertion counts. Aggregate success requires every suite to succeed and its semantic exit code to be zero; consumers must not infer success from assertion counts alone.
- Invalid custom categories or file metadata fail before downstream filter/reporter consumption. Incomplete process results leave file inventories unknown, so partial output cannot establish an unmatched-file failure.
- A custom reporter exception or history lock failure rejects `run()` and the CLI exits with code 2. When available, the JSON reporter records the infrastructure failure. The console prints its final `TESTFOLD_RESULT:` line only after history publication succeeds. Failures to move or delete obsolete directories produce warnings.

## Selection and storage

Session measures the shared planning snapshot once per invocation. Its duration stays out of the fingerprint. The scanner classifies each source path once per parse and stores the first recognized framework key per file for diagnostics. The planner reports the blocking input through `selection.cause` without serializing configuration values.

The runner plans before setup. Its session compares a project snapshot with the latest generation for this host, working directory, config, environment, suite set and suite. It hashes file content, configuration and environment, including uncommitted files. It follows JS and TS imports in both dependency graphs. Add suite rules for dependencies outside the import graph, for example `incremental: { rules: [{ input: 'templates/**', tests: 'tests/mail/**' }] }`. Paths are relative to the project root. Rules add edges. Without a verified Vitest graph, shared setup or custom resolution settings detected in project sources or JSON can widen any source change to the full suite, even when only one test directly imports the changed helper. New or missing files, changed test inventory, global inputs, unmapped changes or uncertain imports can force the entire suite.

For a single non-browser Vitest project, the reporter reads the live Vite module graph from the test and setup roots. It records relative module links and configuration dependencies in a private file per invocation. The session checks the file inventory against the JSON results and snapshot before merging links into that suite's history. Partial runs retain previous links. The reporter can supply lifecycle metadata even on a version without an attempt list. A missing expected graph forces full selection even without changes and prevents portable export. Planning never evaluates the Vitest config a second time.

The Testfold config selected by the CLI, including a custom path passed with `-c`, remains a separate shared root. Its imported helpers can affect all tests through hooks even when a single test imports the same helper. The graph keeps the origin of `globalSetup` distinct from `setupFiles` for diagnostics. The planner combines Vite links with the previous and current import graphs, recorded reads, coverage and explicit rules. It excludes type-only links from the static runtime traversal. Vite can resolve a static alias but cannot establish the target of an arbitrary dynamic import or native require. The TypeScript parser records extended configurations even when their filenames do not contain `config`. Missing presets in a sibling tree outside the Vite inputs do not invalidate the active project.

Node reads during CLI config loading and awaited callbacks contribute shared project paths to the session snapshot. The inventory covers changes to the set of names returned by directory and glob operations in the parent. Test worker globs still signal incomplete coverage. Callbacks must use live Node filesystem functions or supply explicit dependencies. References copied before observation can bypass it. Shared paths survive partial execution. An explicit index rebuild starts with fresh observations. When a suite is fully reused alongside an active one, the runner saves its test evidence together with the new shared inputs before publishing portable history. A missing observation can force a full selection and prevent export.

Keep source, configuration and build inputs in the working directory. Use a dedicated artifact directory. The scan skips the configured artifact tree, `.git` and installed `node_modules` trees, with selected install metadata checked separately. Other names receive no special treatment, including Git-ignored workspace data. Presets track names from direct environment reads while walking the JS and TS syntax trees. Computed keys block reuse. A project may replace detection with a complete `incremental.environment` list. Manual commands default to no inherited inputs. Portable runs add the shared `portable.environment` list. The index stores aggregate digests for configuration and declared inputs. A missing declaration can allow stale reuse. See [Declare environment inputs](../README.md#declare-environment-inputs). Keep lockfiles and install metadata current. Treat dependencies outside the snapshot, external services, mutable databases and non-file inputs as untrusted. Set `incremental: false` or run with `--full` when they can change independently. Avoid secrets in test titles, file paths and IDs. Keep reports and the local database private.

Only the single-use CLI checks local file membership and change times across configuration import and planning. API configurations with callbacks rely on a per-runner identity because validation wrappers and function text can hide captured values. Keep those values stable within an instance. This affects the fingerprint, leaving external effect reservations independent of the cache version.

Each indexed command gives Node processes a private journal. Existing input paths use the physical spelling returned by the filesystem so alternate casing on macOS can resolve to one file while distinct Linux names stay separate. The preload records each new read edge before I/O so a worker can exit without a shutdown callback. The collector checks worker registration, record counts and ordered SHA-256 digests against a separate ledger. This detects accidental loss within a worker log. The collector checks project frames against the current command’s test report. When a read has no test file in its stack, even in a framework worker, it becomes a shared dependency. Otherwise the calling tests and importers of the nearest helper can all be affected. The collector combines relative paths and callers with both import graphs. Unknown attribution broadens selection on the changed file. New directory entries also change the input inventory. In Docker, scoped server reads use request coverage and its shutdown manifest.

A directory listing depends on membership. A recursive copy also depends on file contents. The observer marks the copied tree with a trailing slash before request or journal deduplication. Both collectors expand that prefix against the same input snapshot, including nested files. A copy of a single file records the source directly. Changes to the observation rules require a new input fingerprint so an earlier snapshot cannot silently omit a reader.

[Portable history](../README.md#share-history-between-ci-runners) replaces the local lookup with a validated JSON snapshot. The runner exports eligible state only after the run record closes. It strips request tokens and keeps assertion failures. A fully reused suite forwards the previous snapshot. The CI transport authenticates the producer before restoring it. Keep local history private.

SQLite lives in `<artifactsDir>/.incremental/v1.sqlite`. Each writer has its own generation. A prepared snapshot is usable only with its matching final run record. A missing, corrupt or incompatible snapshot triggers a cold run. Storage failures can fail the command. Keep the old database when diagnosing a failure. An unfiltered `--rebuild-index` regenerates the graph. Existing reports rotate independently. Use `npm run test:incremental` in this repository to check real working tree changes, publication and hook behavior.
