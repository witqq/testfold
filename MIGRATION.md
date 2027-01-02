# Move an existing project to Testfold

Keep the original test command available until you can account for every check it runs. Start with one repeatable suite. A successful migration preserves failures, skips, filters and setup, and shows which work a second run avoids.

This guide and the [configuration reference](README.md) ship together. Use the copy next to the installed package. `npx testfold --help` prints its location. The examples use npm and a POSIX shell.

## Choose a config filename

For new projects, use `testfold.config.ts` if you need a configuration file. If you already have `test-runner.config.ts` and use Node test discovery, **rename** it to `testfold.config.ts` and update explicit paths in scripts and CI. Keep the same extension for JavaScript or other TypeScript module formats.

If both files already exist, compare the settings and keep the intended configuration in the new file before removing the legacy file. Testfold prefers the legacy name during automatic discovery. Even with `-c testfold.config.ts`, Node can still pick up a leftover `test-runner.config.ts` as an empty test. Compare the registered tests and failures after the rename.

## Record what the project runs today

Follow the current test script through wrappers, workspace scripts, CI jobs and scheduled runs. Include checks that run outside the main framework, such as schema validation or a browser smoke script. For each suite record the following.

| Record         | Include                                                                                      |
| -------------- | -------------------------------------------------------------------------------------------- |
| Invocation     | Working directory, command, versions, filters, projects, shards, timeouts and retry limits   |
| Test inventory | Relative file, parent titles, parameter label, browser or project, outcome and skips         |
| Preparation    | Builds, fixture generation, service startup, database state, readiness checks and teardown   |
| Inputs         | Source, configuration, lockfiles, data files, inherited variable names and external services |
| Acceptance     | Exit code, coverage requirements, required CI jobs, reports and elapsed time including setup |

Run the original unfiltered command on a fixed revision and save its report outside the scanned tree. Record existing failures. If a command charges a customer, sends a message or mutates shared data, use an isolated substitute for migration checks. Review [external actions](README.md#retries-and-interrupted-runs) before enabling it.

## Connect one suite alongside the current script

Install Testfold as a development dependency and keep the project's framework versions. Use Node.js 22.18 or newer. Check the installed version, especially if the project already has a lockfile.

```sh
npm install --save-dev testfold
npx testfold --version
npx testfold --help
```

Keep `npm test` on its original command for the comparison. Try `npx testfold --plan` first. A direct framework script can work without a Testfold config. For several suites, wrappers or extra inputs, use the [preset examples](README.md#setup). Give each suite a stable name. Presets provide isolated report files. If your framework has its own required reporters, preserve them and check their output before switching. Choose the smallest unit the existing command can reliably run and report.

| Existing suite             | Start here                                                                                                                    | Verify before reuse                                                                   |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Jest                       | `jest` preset                                                                                                                 | Nested names and parameter labels identify a single case within each file.            |
| Vitest                     | [Connect the engines](README.md#connect-the-engines) and [workspace resolution](README.md#select-vitest-tests-in-a-workspace) | Keep the Testfold reporter before JSON. Check an alias target and a setup dependency. |
| Playwright                 | Private output directory per invocation and [browser and server tracing](README.md#trace-browser-and-server-code)             | Preserve project dependencies, serial groups and test-specific coverage.              |
| Repeatable custom command  | [Index a whole command](README.md#index-a-whole-command)                                                                      | Its parser identifies all expected cases and all inputs are covered.                  |
| Node built-in tests        | `node --test` script or `node` preset                                                                                         | A real per-file summary exists, including for nested cases.                           |
| Opaque or stateful command | Keep the original check mandatory or use `incremental: false`                                                                 | Verify exit codes and reports even when other suites reuse results.                   |

Preserve the original assertion strength and discovery patterns. Give parameterized cases unique titles. A duplicate title can hide which case failed. Keep wrappers that enforce coverage thresholds, service checks or required inventory until equivalent checks are in place.

Run `npx testfold --dry-run` to inspect the command and `npx testfold --plan` to inspect selection. Both load the configuration. Keep its imports free of side effects. A plan does not verify that the service is healthy or that tests will pass.

## Describe what can change the answer

Start with automatic import tracking and [observed Node reads](README.md#track-data-read-by-tests). Check actual changes before adding declarations. Here is an example for a suite that uses a feature flag, shared generated data and a directory of tax fixtures.

```ts
incremental: {
  environment: ['FEATURE_TAX', 'TZ'],
  inputs: ['generated/rates.json'],
  rules: [{ input: 'fixtures/tax/**', tests: 'tests/tax/**' }],
}
```

- **Environment.** Presets track visible JS and TS reads automatically. A manual command defaults to an empty list. If you supply a list, include all inherited variables that affect setup, tools, children and assertions. It replaces automatic detection. Declare names only. The process still receives its environment. Review [previous CI defaults](README.md#declare-environment-inputs) when upgrading.
- **Files.** Use `inputs` for the entire suite and `rules` for specific readers. Include templates and generator inputs when tests consume generated code. Keep reusable input files inside the scanned project. Put disposable logs and reports under `artifactsDir`.
- **Other suites.** Use [independent paths](README.md#declare-dependencies-between-suites) only after demonstrating there are no shared readers, discovery dependencies or setup effects. Check both directions. A passing run with fewer tests cannot establish independence.
- **External state.** An unchanged URL does not prove an unchanged database. Use isolated data and [guards](README.md#guard-hooks) for verifiable preconditions. If you cannot establish what changed, keep a full run.

## Move expensive setup behind selection

Use `beforeSnapshot` for repeatable generation of inputs before selection. A preview skips generation. If those inputs are absent, the first real run may differ from the plan. Keep checks required on every invocation outside optional setup. Use `beforeReuse` for conditions that must hold before using prior passes. Start disposable services in `beforeSuite` and drain work in `afterSuite`. Confirm that a fully cached invocation skips startup. Test a failed guard and verify that it cannot return success.

For E2E, trace two concurrent requests from the host browser to the private server build. Forward test IDs only to trusted origins. Mount the suite's event directory, collect source maps from the matching build and wait for background jobs to finish. Check one client change, one server change and one missing map or event. Incomplete evidence must expand execution. Never ship test instrumentation or private maps to production.

## Prove selection preserves the test inventory

Use the same revision, suite list, environment and data for each comparison. Keep one history directory for the experiment. Save each report immediately using the `runDir` in the CLI's `TESTFOLD_RUN` message. Do not assume a fixed path to the latest report.

```sh
npx testfold --full       # Compare this inventory with the original runner
npx testfold --explain    # Repeat unchanged and check service startup
# Make one controlled edit to an indirect dependency
npx testfold --plan       # Inspect the proposed readers without running them
npx testfold --explain    # Save this result before the reference run
npx testfold --full       # Compare on the same edited tree
```

First compare the original framework report with Testfold's full report by suite, project, relative file and complete title. Resolve missing, extra or ambiguous cases before switching commands. Then use Testfold IDs within each suite for subsequent comparisons.

For example, if the reference contains A passed, B passed and C skipped, an incremental result of A executed and passed, B reused and C retained as skipped accounts for all three. A missing B is a failure of the comparison even if the command exits zero.

Use `selection.results` for observed outcomes, `reusedIds` for prior passes and `skippedIds` for retained skips. Compare their combined identities and statuses with the full reference. Check attempts and flaky cases separately. Discovery can change IDs, so compare actual results after execution. For an unindexed command use its native report. See [selection evidence](README.md#explain-a-full-run).

| Change one thing at a time                                          | Expected evidence                                                                       |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Repeat without edits                                                | Eligible passes are reused. Every full rerun has an explanation.                        |
| Edit an indirect import or a JSON file read through a computed path | Every reader runs, including readers through shared helpers.                            |
| Add, rename or delete a test or fixture                             | Current discovery agrees with the full reference.                                       |
| Set, change and unset a declared variable                           | The dependent suite runs. Changing an unrelated invocation ID alone preserves reuse.    |
| Introduce an isolated assertion failure                             | Exit 1. After fixing it, `--failed` includes affected and unfinished work.              |
| Interrupt a safe run                                                | The next run covers all unverified work, possibly through a full run.                   |
| Break setup or remove a required report                             | Exit 2 for an infrastructure failure. A suite timeout returns 3.                        |
| Exercise a safe flaky case                                          | Check the first failure, attempts and final outcome. Respect the engine's retry budget. |

Keep [automatic retries](README.md#retries-and-interrupted-runs) off until you can certify a single native attempt and safe repetition. Never repeat an uncertain external action to test recovery.

## Diagnose a slow or unexpectedly full run

If a framework does not start, check the command error and the suite log. A missing report is an output failure. Do not pass the report path as a test filter. On a cache hit check the separate reuse count. Use `--plan` to see case names and redirect stdout for the complete list.

Start with `selection.reason` and `selection.cause` in the JSON report. Check `selection.notCached` in the **previous** report when the next run repeatedly starts cold.

| Observation                               | Check                                                                                                                               |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Cold on every invocation                  | Stable working directory, suite list, history and retained reports. Check for files written into the scanned tree during execution. |
| Declared environment changed              | Compare declared variable names and presence across processes. Keep values out of logs.                                             |
| Unindexed command or explicit filters     | Inspect the resolved command and forwarded flags. Run an unfiltered comparison.                                                     |
| Unknown dependency or incomplete coverage | Inspect the named source, dynamic loaders, maps and event collection. Keep broad execution until the dependency is understood.      |
| Few tests selected but little time saved  | Measure indexing once per invocation, framework launches, service startup and cache transfer.                                       |

Use `--rebuild-index` after repairing stale inputs. Rebuilding cannot fix a missing declaration. Preserve an expensive opaque suite as a separate full check if its dependencies cannot be represented.

## Switch local and CI commands

Switch the project's test script only after the comparisons pass. If discovery used the old command, retain it as `test` and add `check` for Testfold, or select a preset explicitly before replacing the script. Preserve filters and the exit code through any wrapper. Keep `npm test -- --full` available when the script directly invokes Testfold.

Follow [Share history between CI runners](README.md#share-history-between-ci-runners) for the CLI, Node API and transport. Use a trusted target-branch baseline for pull requests. Separate incompatible runtime profiles. Never let a pull request replace the trusted baseline. Keep required checks, release gates and scheduled full comparisons. Exercise a missing baseline, an unchanged restore on a second runner and recovery after a failed job.

## Hand off the result

Report the original and new commands, revision, test inventory, changed inputs, mismatches and remaining full-only suites. Include elapsed time for the original command, full comparison, unchanged repeat and representative edit. Count startup and cache transfer. Report executed, reused, skipped and flaky cases separately.

If the comparison fails, retain the original command as the required check. Preserve the failing example and fix its cause before enabling reuse.
