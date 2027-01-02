# Testing Guide

## Test Categories

| Category    | Location             | Purpose                                               |
| ----------- | -------------------- | ----------------------------------------------------- |
| Unit        | `tests/unit/`        | Test individual functions/classes in isolation        |
| Integration | `tests/integration/` | Test module integration, parser/reporter combinations |

## Running Tests

```bash
# Refresh dist/ for the self-test and tests that spawn the built CLI
npm run build

# Self-hosted unit suite through Testfold
npm test

# Unit tests only
npm run test:unit

# Integration tests only
npm run test:integration

# Real adapters, incremental selection, interruption and retries after build
npm run test:selection

# Whole commands, independent inputs, guard failures and portable history
npm run test:commands

# Complete local release gate
npm run verify
```

## Self-Testing

`npm test` runs `tests/scripts/run-all-tests.js`. The script loads `test-runner.config.ts` through the built `TestRunner.fromConfigFile()`, runs the Unit suite and exits with 0 on success or 1 on failure. Use the result's `exitCode` for the more specific Testfold status.

`npm run test:integration` runs the separate repository integration suite with Node's ESM VM support. `npm run verify` combines type checking, lint, the forced full self-test, integration tests, real engine selection and retries, workflow validation, and the isolated npm candidate check.

### CI history

For an indexing comparison, use the same checkout, dependencies, generated files and configuration. Compare `indexing.entries` and `indexing.durationMs` from a cold `--plan` with a second plan after a successful unfiltered run. Planning alone does not populate history. Record command wall time separately.

The [CI workflow](../.github/workflows/ci.yml) uses separate Node 22 and 24 artifacts for Unit. PRs read trusted base history, and master pushes can restore an ancestor. The nightly run at 02:17 UTC and manual `full` dispatch rebuild it. Choose `affected` for a manual incremental run on the selected branch. Check the restore step, Unit history, executed IDs and inventory hash in each job. A changed existing isolated Unit file can run on its own. Shared settings and uncertain source changes can require the full suite. Integration, selection and release-quality checks remain mandatory. The Node 24 Docker check runs on full checks or when a previous successful run cannot establish unchanged inputs outside isolated unit tests.

Run `node tests/scripts/reads.mjs` after building to compare cold, unindexed, reused, changed and forced runs across two directories. The unindexed comparison disables all indexing. Compare repeated runs on the same host before drawing performance conclusions.

The same script exercises the source CLI through `tsx`. A direct import and a copy read the same JSON. Changing its contents must expose the failing copy reader. In the Docker check the server lists a directory and then copies it during one request. Changing a file in that tree must select the request that copied it.

### Configuration

The self-test uses this configuration in `test-runner.config.ts`. The shell expands `TESTFOLD_RESULT_FILE` to the report path for this invocation.

```typescript
import type { Config } from './src/config/types.js';

const config: Config = {
  artifactsDir: './test-results',
  parallel: false,
  failFast: false,
  reporters: ['console', 'json', 'markdown-failures', 'timing'],
  suites: [
    {
      name: 'Unit',
      type: 'jest',
      command:
        'node --experimental-vm-modules node_modules/jest/bin/jest.js --config jest.config.js --testPathPatterns tests/unit --json --outputFile "$TESTFOLD_RESULT_FILE"',
      resultFile: 'unit.json',
      timeout: 120000,
      incremental: { nativeRetriesDisabled: true, retrySafe: true, retries: 1 },
    },
  ],
};

export default config;
```

### Output

The console reporter ends its summary with `TESTFOLD_RESULT:` followed by JSON. Read `runId` and `runDir` from that line. Open `<runDir>/summary.json` for `success`, `exitCode`, `totals` and per-suite details. Each executed suite lists absolute `resultFile` and `logFile` paths.

When testing the CLI directly, capture `TESTFOLD_RUN:` on stderr before the command starts. It supplies the same ID and directory even when the console reporter is disabled. Wait for the process to exit before checking the final status. An infrastructure error can prevent the final console line.

## Completion outcomes

Test the result boundary with real child processes, including a child that writes valid passing JSON and then exits nonzero. Assert failed suite and aggregate status, a nonzero CLI exit, preserved assertion counts, and actionable diagnostics. A timeout or interrupted child may leave valid partial JSON; that report remains diagnostic evidence and cannot establish success.

Custom parsers must return nonnegative safe-integer counts, a finite nonnegative duration, boolean `success`, and a failures array. Empty or skipped-only execution fails the suite. Playwright global errors fail independently of test statistics. Keep normal assertion failures counted once when the framework exits nonzero, and check `success` rather than only `failed` or pass rate.

Optional `errorCategory` is `none`, `test_failure`, `infra_error`, or `timeout`; `none` is neutral and does not override actual failed assertions. Unknown categories are invalid parser output. Optional file inventories must be arrays of string paths, and optional test-result lists must contain string `file` paths. Interrupted or incomplete process results cannot prove a requested file filter matched nothing; completed matching and missing-file cases must be checked on the same runtime as completion outcomes.

## Test Structure

```
tests/
├── unit/                     # Unit tests
│   ├── parsers/
│   │   ├── jest.test.ts      # Jest parser tests
│   │   └── playwright.test.ts # Playwright parser tests
│   ├── reporters/
│   │   └── console.test.ts   # Console reporter tests
│   └── utils/
│       ├── ansi.test.ts      # ANSI stripping tests
│       └── sanitize.test.ts  # Filename sanitization tests
├── integration/              # Integration tests
│   ├── run-artifacts.test.ts # Concurrent CLI processes
│   └── artifact-cleanup.test.ts # Rotation and recovery
├── fixtures/                 # Test data
│   ├── jest/
│   │   ├── success.json      # Jest success output
│   │   └── failures.json     # Jest failure output
│   └── playwright/
│       ├── success.json      # Playwright success output
│       └── failures.json     # Playwright failure output
├── helpers/                  # Test utilities
│   └── test-environment.ts   # Environment setup/cleanup
├── utils/
│   └── test-config.ts        # Test configuration
└── scripts/
    ├── run-all-tests.js      # Unified test runner
    ├── run-unit-tests.js     # Unit test runner
    └── run-integration-tests.js # Integration test runner
```

## Writing Tests

### Unit Test Example

```typescript
// tests/unit/parsers/jest.test.ts
import { JestParser } from '../../../src/parsers/jest.js';
import { resolve } from 'node:path';
import { describe, expect, it } from '@jest/globals';

describe('JestParser', () => {
  const parser = new JestParser();
  const fixturesDir = resolve('tests/fixtures/jest');

  it('should parse successful test results', async () => {
    const result = await parser.parse(
      resolve(fixturesDir, 'success.json'),
      resolve(fixturesDir, 'success.log'),
    );

    expect(result.passed).toBeGreaterThan(0);
    expect(result.failed).toBe(0);
    expect(result.success).toBe(true);
  });

  it('should extract failures', async () => {
    const result = await parser.parse(
      resolve(fixturesDir, 'failures.json'),
      resolve(fixturesDir, 'failures.log'),
    );

    expect(result.failed).toBeGreaterThan(0);
    expect(result.failures.length).toBeGreaterThan(0);
    const failure = result.failures[0]!;
    expect(failure.error).toBeTruthy();
    expect(result.testResults).toContainEqual(
      expect.objectContaining({ name: failure.testName, file: failure.filePath, status: 'failed' }),
    );
  });
});
```

### Integration Test Example

Use an isolated artifact root and have the command write a real fixture to the assigned report path. This example runs from the repository root in a POSIX shell.

```typescript
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from '@jest/globals';
import { TestRunner } from '../../src/index.js';
import { setupTestEnvironment } from '../helpers/test-environment.js';

it('reads the summary for this run', async () => {
  const env = setupTestEnvironment('summary-' + process.pid);
  try {
    const runner = new TestRunner({
      artifactsDir: env.tempDir,
      suites: [
        {
          name: 'Unit',
          type: 'jest',
          command: 'cp tests/fixtures/jest/success.json "$TESTFOLD_RESULT_FILE"',
          resultFile: 'unit.json',
        },
      ],
      reporters: ['json'],
    });

    const { runId, runDir } = await runner.run();
    const summary = JSON.parse(await readFile(join(runDir, 'summary.json'), 'utf8'));
    expect(summary).toMatchObject({ runId, runDir, success: true, exitCode: 0 });
  } finally {
    env.cleanup();
  }
});
```

For concurrency tests, wait until both commands have written their own files before releasing either one. Finish them in both orders. For distinct filters, verify that both summaries, reports, logs and media still contain the expected run identifiers. For identical filters, verify that completing one run leaves the other command's directory intact.

For recovery tests, retry the same selection with the failed assertion missing, skipped and then passing. Only the last case should retire the first and latest failure directories. Check `recovered` in the successful run's `run.json` and read a pinned file after rotation to confirm it survived.

## Test Configuration

### No Hardcoded URLs

Always use `tests/utils/test-config.ts`:

```typescript
// tests/utils/test-config.ts
export function getTestArtifactsDir(): string {
  return process.env.TEST_ARTIFACTS_DIR || './test-results/artifacts';
}

export function getTestTimeout(): number {
  return parseInt(process.env.TEST_TIMEOUT || '30000', 10);
}
```

### Test Fixtures

Place test data in `tests/fixtures/`:

- `jest/` - Jest JSON output samples
- `playwright/` - Playwright JSON output samples

Fixtures should represent real-world outputs from the respective test frameworks.

## Test Artifacts

The self-test and release checks use separate directories under `test-results/`.

```
test-results/
├── runs/<runId>/
│   ├── run.json                  # History and recovery metadata
│   ├── summary.json              # Aggregated results
│   └── artifacts/
│       ├── suites/unit/
│       │   ├── unit.json         # Jest results
│       │   └── unit.json.log     # Captured command output
│       ├── timing.json
│       └── failures/unit/        # Markdown reports on failure
└── package/
    ├── candidate-…/              # Accepted tarball and its record
    └── candidate-evidence.json   # Most recent completed acceptance
```

Use `TESTFOLD_KEEP=1 npm test` to preserve the self-test run across [history rotation](ARCHITECTURE.md#retention). The separate integration script runs Jest directly. Its test environments clean up their temporary directories under `test-results/temp/`.

## Release contract checks

```bash
npm run check:workflows
npm run pack:check
```

The workflow check parses the committed YAML and enforces immutable Action pins, the supported Node.js matrix, least-privilege OIDC permissions, exact release-asset digest checks, and absence of npm tokens or source rebuilds in the publish job.

The package check builds one candidate, compares npm and tar inventories, scans every packaged file for private paths and credential-shaped data, validates metadata and executable properties, installs the tarball with an isolated npm cache, and exercises ESM, TypeScript, and CLI entry points. It writes `test-results/package/candidate-evidence.json` for the release operator.

Each check uses a private directory for extraction, installation and caches. It removes the directory on success or failure. A later check can reclaim interrupted work on the same host once the owning process and its POSIX process group have exited. Identical checks of the same revision reuse the accepted files. Use the record only after a successful check and match its revision and working tree status to the release source.

## Debugging Tests

### Run single test file

```bash
npx jest tests/unit/parsers/jest.test.ts
```

### Verbose output

```bash
npm run test:unit -- --verbose
```

### Watch mode

```bash
npx jest --watch
```

## Browser and Node coverage

Run the reference project with Node 24, Docker, the `node:24-alpine` image and host Chromium installed for the repository's Playwright version.

```sh
mkdir -p agent_temp_files_local
cp -n tests/fixtures/browser.env.example agent_temp_files_local/browser.env
npm run test:docker
```

Choose a free loopback port in that local file for each checkout. The example uses 3017. [The harness](../tests/scripts/docker-e2e.mjs) creates private build and event directories, starts Node with SQLite inside a disposable container, and runs [two parallel tests](../tests/fixtures/browser/parallel.spec.mjs). A second container must fail to bind the same address. The test checks IDs against a forced run, native retry, missing events and maps, context loss, late callbacks, interruption and redirects. The harness transfers a portable baseline to a fresh runner and changes the JSON read by one request. A warm cache skips the hooks. Single-test runs still pay the cost of starting Chromium and Docker.

### Browser setup

Set `incremental: { coverage: true }` and `NODE_ENV=test` on the suite. In Playwright use Chromium, `use: { serviceWorkers: 'block' }`, a private output directory and the JSON reporter writing to `process.env.TESTFOLD_RESULT_FILE`. See [the configuration](../tests/fixtures/browser/playwright.config.mjs). All tests must use the fixture.

```ts
import { coverageFixture, coverageTest } from 'testfold/playwright';
import { test as existing } from './fixtures.js';

const options = {
  trustedOrigins: [process.env.APP_ORIGIN!],
  maps: { '/app.js': 'build/app.js.map' },
};
export const test = coverageTest(options);
export const extended = existing.extend<{ testfoldCoverage: void }>(coverageFixture(options));
```

Use exact owned HTTP(S) origins with no trailing slash. Requests receive a random correlation ID. The fixture fetches a single hop and fulfills the browser route. A redirect invalidates coverage. Never inject the header globally. Use a dedicated browser context and avoid competing routes, additional pages, workers, frames, direct API clients or unobserved background traffic. Disable caching for unsupported flows.

Generate external v3 source maps with embedded `sourcesContent` in the same test build as the adjacent JavaScript. Map each URL pathname to its local `.js.map`. Use filesystem paths relative to the map for original sources inside the project. The fixture compares script and source contents and includes every source of an executed chunk. Bundle splitting improves selectivity. Keep the build and maps private. Coverage events contain relative file paths and opaque IDs. Raw test reports and logs can contain sensitive data.

### Readiness checks

Run `node tests/scripts/readiness.mjs` after building. It loads a separate package copy through a TypeScript workspace config and counts checks across parallel suites, previews and reuse. Compare the result for an unavailable service with `--full` and verify the independent suite still runs. Keep a control in which a hook passes command output to a different suite.

### Jest HTTP coverage

Run `npm run test:docker` to exercise [two Jest clients](../tests/scripts/http-coverage.mjs) and a [private server](../tests/fixtures/http-server.mjs) before the browser tests. The clients use built-in fetch and a reusable Node HTTP client. The test edits each handler separately, breaks shared startup, checks the results against full runs and rejects a stale build.

Use a Jest suite with `incremental: { coverage: true }` and `NODE_ENV=test`. Send test-specific requests inside the test body and await response consumption. The worker observes Node HTTP and Undici at dispatch. A test server returns a random request ID in the response if the request has no browser correlation header. The worker never adds an outbound header. A match requires corresponding private server events and a completed response. Request URLs, credentials and response bodies are excluded from coverage events.

Concurrent or repeated attempts, redirects, unclosed streams and unsupported transports can leave gaps. Use `incremental: false` if traffic can bypass observation. Jest associates completed `beforeAll` and `afterAll` requests with the whole test file. For an event stream, check every request, including a resume with `Last-Event-ID`. Requests dispatched in a test must finish within that test. An in-flight request from a shared hook can finish until Jest ends the file. A callback that initiates another request after its hook ends cannot claim that scope. Cancellation without confirmed completion prevents reuse. A transport that keeps an open connection across tests needs a separate way to prove which test caused each server operation.

When Jest reports incomplete HTTP coverage, inspect the warning and the history cause in `selection.causes`. Compare the number of completed requests with the counts missing a client or an instrumented handler. These counts can overlap. An incomplete event can also indicate a cancelled or unattributed request. Check the service and its initialization paths before relying on cached results.

### Verify a separately built service

For a coverage suite that starts its own test containers, use the existing build digest. Include the image, common configuration and shared runtime inputs. Keep individually instrumented handlers separate only if your build verifies that each deployed handler corresponds to its current source. If the image is indivisible, use its full digest and expect an image change to run the suite.

- Have each test server call `serverCoverage({ serviceRevision })` with its actual build identity before loading the application.
- In `beforeReuse`, verify the intended deployment against the build and its inputs, even when the container has yet to start. Return `{ ok: true, serviceRevision }`.
- In `beforeSuite`, start the service, check readiness, verify the running image and mounted files and return the same shape using the observed revision. Return `{ ok: false, error }` for a failed check.
- Close and drain every server in `afterSuite`. Keep the event mount private until the suite completes.

If the compiler already generates a manifest of separately instrumented handlers, pass its `serviceSources` alongside `serviceRevision` from both guards. Use pairs of project-relative paths and SHA-256 hex digests of the exact UTF-8 inputs to `instrument`. Testfold verifies the source bytes separately from application reads. Keep actual reads in the guards when those files also influence shared setup. Only independently deployed handlers belong in this manifest. Include shared data, libraries, top-level effects and other runtime inputs in the verified common build. Missing local resolution of an unchanged static import can be satisfied by the verified service build for an executed handler. Dynamic loaders still require tracking.

A missing or changed revision at reuse or startup expands selection. A readiness failure or a mismatch between the verified revision and the server report fails the run. Validated coverage lets these lifecycle hooks manage processes without making them test dependencies. Commands launched by tests or global configuration keep their usual tracking. The revision supplements the request journal and never certifies missing events. Ordinary local suites need no service revision.

### Node setup

In the suite preparation hook give a **separate test build process** `NODE_ENV=test` and the suite's `TESTFOLD_COVERAGE_DIR`. Transform each application module with `instrument(code, projectRelativePath)` from `testfold/server` and write the returned ESM into that build. Keep generated code, maps, the event directory and instrumentation imports out of production. Mount the build read-only and mount that same event directory writable at the server's `TESTFOLD_COVERAGE_DIR`. Restrict the test server to the isolated test network.

```ts
import { serverCoverage } from 'testfold/server';
import { createServer } from 'node:http';

const coverage = serverCoverage();
const { handle } = await import('./private-build/app.mjs');
const server = createServer((req, res) => {
  coverage.request(req, res, () => handle(req, res));
});
```

If the application must exercise its `NODE_ENV=production` branches, keep the compiler and test client in test mode. Start the isolated server with the application's environment, the current suite's `TESTFOLD_RUN_ID` and its private writable `TESTFOLD_COVERAGE_DIR` including the run marker. Call `serverCoverage()` before importing the instrumented application in **each** server process. Use a fresh directory for each invocation. Never deploy the test build or expose this directory to other processes.

The collector checks the source hash of each recorded function against the working tree. A mismatch fails the run. A warm reuse can skip server startup entirely, so a persistent endpoint must also verify the build and its inputs in `beforeReuse` and `beforeSuite`. Return `{ ok: false, error: 'Stale build' }` when that check fails. If there is no reliable way to check the endpoint, disable reuse.

Instrumented initialization and readiness requests during `beforeSuite` are shared by all observed tests. Finish readiness checks before returning from the hook. Once tests start, an extra request without a matching client or a late callback without a request context invalidates coverage. Wrap all application requests before dispatch. The transform records entries into functions with the current request context. AsyncLocalStorage carries the ID. It cannot partition global V8 counters. Cover top-level statements outside instrumented functions, shared values, indirect reads and uninstrumented code with broad explicit rules. Call `coverage.incomplete()` for any lost work or incomplete instrumentation. Disable reuse if the integration cannot guarantee these boundaries.

In `afterSuite`, stop accepting requests, await server shutdown, then `await coverage.close(drainJobs)` in the server process. The drain callback must wait for all registered work. Wait for every process to exit before returning from the hook. See [the server example](../tests/fixtures/browser/server.mjs). Incomplete attempts, missing request pairs, missing hits, a missing close manifest or background hits after response completion force broad selection on changes. A failed hook remains an infrastructure failure.

The suite hook receives the private coverage directory on filtered runs and for opaque commands too. Explicit filters keep their own history and cannot publish a complete map. Artifact rotation can retire the previous map's validating `run.json`, which makes the next run cold. Pin the run with `TESTFOLD_KEEP=1` if you need its evidence across several different selections. Treat a write error as incomplete even if application code catches it. Testfold withholds the server's closing manifest in that case.

The package gate also runs the installed CLI with a Vitest configuration importing `testfold/vitest` and a Testfold config importing the package root. Keep each public subpath resolvable from the dependency scanner. Check an indirect source change against a forced full inventory. The framework packages for these consumer checks come from the checkout.

## Automatic environment selection

After building, run `npm run test:environment`. The CLI fixture checks parameter shadowing, an imported process alias, a new edge to an existing module, unowned filesystem reads, Jest setup, evaluation, subprocesses and two Vitest suites in a single invocation. Exercise indirect evaluation, global aliases and named module loaders separately so one dynamic read cannot mask another. Compare the assertion IDs, statuses, attempts and exit codes after changing the input with the same input under `--full`. Test both the first repeat and the first run after an inventory change.

Run a child through a computed module name, `createRequire`, a callback that receives the loader, Jest `requireActual` and Vitest `importActual`. Compare each failure with `--full` while a separate suite reading a fixed JSON path remains reusable.

Run `node tests/scripts/ownership.mjs` after building. Check an existing environment key assignment against the worker’s native behavior. Separate a dormant import from an actual child launch. Verify that synchronous shell wrappers preserve the caller of a nested file read, a watcher and a controlled failure. Count framework invocations separately from retry attempts.

Compare importing a build helper with invoking it from configuration and hooks. Include a child with an empty environment. Check the same Jest test file during discovery and when the test explicitly reads its own source. Only the latter should contribute a filesystem dependency on itself.

Check a TypeScript type member and a cast of the global object alongside a real environment read. Simulate an event without a matching checksum while an unrelated file uses a dynamic key. Expect `Incomplete read journal` in the result and the next plan, then verify recovery after a complete run.

Run `npm run test:ownership` after building. Check two files in a single suite, then read the same key in setup. Inspect `causes`, `owners`, `sharedBy` and `warnings` in the JSON plan and verify the ordinary stderr warning before execution. Cover Jest CommonJS and ESM resolution, a literal test inventory, a never-loaded import, an explicit type import and a newly reachable reader. After a partial run of A, transfer the history to another checkout, change B and compare its failure and attempts with `--full`. Keep warning text out of the JSON stream.

For `createRequire`, exercise a shared Jest setup with an explicit local JSON path in CommonJS and ESM. Check the recorded reader, repeat on the same tree, then change the target and redirect the request in Jest. Compare the first execution of a dormant branch with `--full` by ID, outcome and attempts. Check that another caller or a duplicate literal cannot supply missing evidence. Keep native addons and escaped loaders conservative. Verify that potential sites remain in JSON without a fabricated edge to the first graph gap.

Check parentheses and TypeScript casts around `import.meta` with a real Vitest failure. Separately, change a passing file to skipped in Jest and Vitest. Verify that the next plan retains the skipped ID and the independent passing ID separately. Run both file orders with a passing or failing sibling. A wholly skipped suite, missing report or empty filter must still return 2.

## Vitest selection

After building, run `npm run test:vitest-selection`. The CLI fixture checks actual calls against the plan and a forced run, including nested names, setup, computed aliases, an inherited paths change, unknown reads and missing project evidence. The portable fixture gives the same file different roles in two concurrent suites. Compare IDs in each suite with its own full report. The absence of a known consumer still requires a full run.

The shared-input fixture changes an input consumed by one test directly and by the others through configuration or a hook. Compare the result with `--full` for default and custom config names. Exercise a mixed run where only one suite starts, transfer its history, then change a newly observed shared input. Both suites must run. Check `cause.setting` for both `globalSetup` and `setupFiles`.

Run `npm run pack:check` to verify the installed reporter, alias resolution, setup changes and the public `afterSuite` contract. The retry fixture in `npm run test:selection` checks engines with and without an attempt list. Preserve the real assertion exit code in both cases.

### Command selection regressions

Use `npm run test:commands` after building to check mixed custom and Vitest suites, inherited compiler inputs and complete JSON output over a slow pipe. Run `npm run test:vitest-selection` to change an inherited alias for both normal selection and command units. Compare the actual assertion with a clean transform. A stale cache can give the same incorrect result on an incremental run and on `--full`.
