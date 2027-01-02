# Changelog

Notable changes to Testfold are documented here. The project follows Semantic Versioning.

## 0.12.0 — 2027-01-02

- Select individual Jest and Vitest tests after supported function body edits, even when the tests and functions share files. Changes to shared initialization and incomplete observations still widen the run.
- Track computed environment reads, file permissions, child process ownership and deferred Jest imports more precisely. Batch file rediscovery when the runner can verify the results.
- Distinguish potential dependencies from observed reads. The optional `selection.observationGaps` map in JSON reports lists missing observations separately from selection reasons.
- Use `testfold.config.*` for new projects. Existing `test-runner.config.*` files retain priority. An explicit `-c` selects the requested file.
- Share a `readiness(command)` check across suites in one invocation and verify service revisions for covered builds. A successful readiness check alone cannot establish that a build is current.
- Fix TypeScript configuration loading in Node 22 workspaces by requiring `tsx` 4.23.18 or later in the 4.x series.
- Refresh the incremental index on upgrade. The first run rebuilds the evidence used for subsequent selections.

## 0.11.0 — 2027-01-02

- Explain incremental selection with `causes`, `observedReads` and `warnings`. Existing `reason` and `cause` fields remain available. The CLI flags incomplete tracking and single changes that select at least 80% of two or more tests.
- Track environment inputs by test file when the evidence supports it. Recognize local bindings, TypeScript wrappers and shared Jest setup. Rerun when indirect access, child processes or incomplete observations prevent safe reuse.
- Preserve current skips separately from retained skips, including when a later command fails. A rediscovered file can report only skips when another file supplies a verified pass. Empty or entirely skipped suites still fail.
- Refresh the dependency index on the first run after upgrading.

## 0.10.6 — 2027-01-01

- Report unhandled Vitest errors once per run with the available cause. Preserve passing assertion statuses and independent module failures. A run error exits with code 2 and prevents reuse.
- Load the matching Vitest reporter in nested workspaces. When a passing report lacks a cause for a nonzero Vitest exit, show the exit code and log path.

## 0.10.5 — 2027-01-01

- Forward CLI `SIGINT` and `SIGTERM` to active POSIX command groups and wait for shutdown and teardown. Cancellation prevents further commands and automatic retries in the run.
- Record interrupted execution as unsuccessful and preserve safe checkpoints for resuming unfinished work. Embedded runners can use a per-run `AbortSignal`.

## 0.10.4 — 2027-01-01

- Preserve the entire argument list after `--` when it contains a flag. Previously, Testfold could replace a value such as `--grep mobile` with a matching filename, silently omitting tests and hiding failures.
- Keep unique path prefix expansion for positional lists. Use the same argument handling for `--dry-run` and execution.

## 0.10.3 — 2027-01-01

- Preserve project names, test IDs, results, skips and native attempts for dependent Playwright projects, including with `incremental: false` and `--file`. Testfold leaves dependency execution to Playwright. Unverified project independence still prevents reuse and targeted retries.

## 0.10.2 — 2027-01-01

- Track direct environment reads through static ES imports of `node:process` and `process`. Dynamic keys and escaped objects still require execution.
- Preserve unique results and attempts when test names collide, including with `--file`. Inspect each repeated case in `selection.ambiguous`. Duplicate IDs prevent reuse.
- Keep observations with `incremental: false` for recognized framework reports and custom commands that return complete `testResults`.

## 0.10.1 — 2027-01-01

- Run locally installed Jest, Vitest and Playwright binaries when invoking `./node_modules/.bin/testfold` directly, without modifying PATH.
- Show file paths and nested test names in selection previews. Redirect stdout for the complete JSON plan, including retained passes and skips.
- Distinguish fully cached runs from empty execution. Reports keep prior results separate from the current run's counters.
- Identify missing commands and point to the suite log for infrastructure errors. Rerun suggestions exclude missing report files.

## 0.10.0 — 2027-01-01

- Start with an existing direct test command or a built-in Jest, Vitest, Playwright or Node preset. Run `testfold --help` to locate the installed [migration guide](MIGRATION.md).
- Group suites, verify file inventories and prepare generated inputs before selection. Unknown suites and empty filters now fail explicitly.
- Inspect a concise plan, changed variable names and framework exits. The CLI can import trusted CI history and identify the current export.

- **Migration required.** Declare inherited variables that affect each suite in `incremental.environment`. Presets detect direct JS and TS reads by default. Manual commands default to an empty list. An explicit list replaces detection. Portable runs add the names in `portable.environment`. Review the previously automatic CI inputs `CI`, `NODE_ENV`, `NODE_OPTIONS`, `TZ`, `LANG`, `LC_ALL` and `TEST_BASE_URL`. Missing declarations can hide failures. See [Declare environment inputs](README.md#declare-environment-inputs).
- Keep the full process environment available to tests. Changes to unrelated invocation IDs alone no longer invalidate local results. Expect one fresh run after upgrading.
- Include working files regardless of workspace naming conventions. Keep disposable outputs under `artifactsDir` or outside the project.
- Distinguish changed environment inputs from configuration changes in selection reports. Check `selection.notCached` for the first input changed during execution.
- Share the same parallel override between command previews and execution.

## 0.9.0 — 2027-01-01

- Declare shared suite inputs and explicitly independent paths. Known configuration, readers, rules and inventory changes take priority. Unresolved dependencies still trigger broad selection.
- Index repeatable Node commands and Vitest groups with `incremental.unit: 'command'`. Use `beforeReuse` to validate readiness before accepting previous passes. Suite failures without a failed case ID now invalidate the result.
- Compare observed IDs, status and attempt evidence with a full run. Inspect retained passes and skips separately. Large plans finish writing to slow pipes.
- Refresh Vitest 5 transforms after inherited alias changes, including on explicit filters. Vitest command units require the current `testfold/vitest` reporter before JSON and disk transform caching disabled.
- Repeat incomplete coverage even when the tree is unchanged. Expect a full run when upgrading history.

## 0.8.0 — 2026-12-31

- Select affected Vitest files using the running project's resolved imports, including aliases generated from TypeScript paths. Changes to shared setup and uncertain dependencies can still require a full run.
- Track shared Node file reads during CLI configuration loading, hooks and URL extraction. A fresh full run rebuilds incompatible history. Use explicit rules for external build inputs and filesystem references captured before observation.
- Inspect the reason, input and snapshot cost with `--plan` and `--explain`. Typed suite hooks can inspect planned files and discovery targets.
- Keep Vitest lifecycle reporting on versions without native attempt lists. Testfold skips additional retries when the attempt history is unknown.

## 0.7.0 — 2026-12-31

- [Share test history between CI runners](README.md#share-history-between-ci-runners) through the Node API. Configure trusted producers, a project and environment profile, and the inputs that can change test results.
- [Track files and directories read by Node tests](README.md#track-data-read-by-tests), including computed JSON paths, early preloads and recursive copies. Changes select both direct and dynamic readers. Missing observations widen the selection.
- Associate file reads on an instrumented Node server with Playwright requests. Use a private writable mount for coverage files and match the container user to the runner.
- Testfold's own GitHub Actions workflow now checks affected, failed and unfinished tests, keeps Node 22 and 24 histories separate, and refreshes them with scheduled and manual full runs.

## 0.6.0 — 2026-12-31

- **Breaking change.** Indexed suites run affected, failed and unfinished tests by default. Execution hooks can be skipped on a cache hit. See [Migrate a project](README.md#migrate-a-project) before upgrading.
- Inspect the selection with `--plan` or `--explain`, force a reference run with `--full` and include affected tests after a fix with `--failed`.
- Track local history, retries and flaky outcomes for Jest, Vitest and Playwright. Configure the Vitest reporter before JSON and authorize automatic retries only for repeatable tests.
- Link browser and Node test coverage to requests with `testfold/playwright` and `testfold/server`. Incomplete evidence broadens selection when inputs change.

## 0.5.0 — 2026-12-26

- **Breaking change.** Each invocation writes to `<artifactsDir>/runs/<runId>`. Configure commands to write their parser input to `TESTFOLD_RESULT_FILE` and bundles to `TESTFOLD_ARTIFACTS_DIR`. Use filenames for suite result and log settings.
- Run filtered checks concurrently and locate each summary using the CLI’s `TESTFOLD_RUN` message or the API’s `runDir`.
- Retain full and filtered successes separately, protect unresolved failures and active writers, and pin evidence with `TESTFOLD_KEEP=1`.
- Distinguish Playwright projects in test names and report the exit code in JSON summaries.

## 0.4.6 — 2026-10-11

- Reject false passes from nonzero or interrupted framework processes, unsuccessful parser results, empty execution and Playwright global errors while preserving partial assertion counts and normal failed-test diagnostics.
- Preserve the actionable Jest root cause from the execution log when a crashed suite emits only the generic `Test suite failed to run` JSON message, and classify the result as an infrastructure error.

## 0.4.5 — 2026-09-24

- Fail the run with exit code 2 and name each `--file` filter that selected no test file in any selected suite, instead of silently dropping it when another filter matched. A filter that matches a file in another selected suite is not an error.

## 0.4.4 — 2026-09-07

- Count Playwright tests that pass on retry as successful tests in suite totals instead of silently omitting flaky outcomes from the summary.

## 0.4.2 — 2026-09-06

- Update the full dependency tree, including ESLint 10, Jest 30, TypeScript 6, and Zod 4, while preserving the Node.js 22.18.0 runtime contract.
- Remove all reported npm audit vulnerabilities and replace the deprecated transitive `glob` release used by the coverage toolchain.
- Pin local development and continuous integration to npm 11.19.1, with Node.js 24.20.0 as the repository default and Node.js 22/24 compatibility coverage.
- Publish only the downloaded, SHA-256-verified GitHub Release asset and verify the exact registry bytes before and after retry-safe trusted publication.

## 0.4.1 — 2026-09-04

- Make the CLI `--no-parallel`, `--parallel`, and `--fail-fast` flags override execution policy for the current run while preserving config defaults when no override is supplied.

## 0.4.0 — 2026-09-04

- Add continuous integration, verified npm release candidates, trusted publishing through GitHub Actions, and public repository maintenance documents.
- Require Node.js 22.18.0 or newer so documented TypeScript configuration files load consistently on every supported runtime.

## 0.3.2 — 2026-09-04

- Preserve grep, file, worker, and pass-through arguments containing spaces or shell metacharacters as literal framework arguments.
- Make dry-run output mirror executable quoting.
- Test the current local package tarball instead of an older registry version.

## 0.3.1 — 2026-09-04

- Support repeated `--file` filters reliably.
- Treat missing framework result files as infrastructure failures instead of false successes.
- Make focused self-test file selection reliable.

## 0.3.0 — 2026-02-09

- Add migration features and agent-oriented console, JSON, failure, timing, and progress output.
