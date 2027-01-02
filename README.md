# testfold

[![CI](https://github.com/witqq/testfold/actions/workflows/ci.yml/badge.svg)](https://github.com/witqq/testfold/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/testfold)](https://www.npmjs.com/package/testfold)
[![license](https://img.shields.io/npm/l/testfold)](LICENSE)

Testfold runs Jest, Vitest, Playwright, Node’s built-in test runner and custom commands. On the first run it builds a local history. On the next run it selects affected, failed and unfinished tests, reuses verified passes and reports skips separately. You can always request a full run.

**Moving an existing project?** Follow the [migration guide](MIGRATION.md) before replacing your test script. It covers the original test inventory, setup, retries, CI and how to check that selection preserves results. Run `npx testfold --help` after installation to find the guide on disk.

## What happens on a change

| Situation                        | What Testfold does                                      | What the project supplies                                                                 |
| -------------------------------- | ------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| A source file or fixture changes | Follows imports and observed Node reads to find readers | Direct engine commands, stable test names and rules for hidden dependencies               |
| Nothing relevant changes         | Reuses eligible passes and can skip starting services   | [Environment inputs](#declare-environment-inputs) and any required checks before reuse    |
| A test fails or a run stops      | Includes failures and unfinished work on the next run   | [Retry limits and safety guarantees](#retries-and-interrupted-runs) for automatic retries |
| Browser or server code changes   | Uses recorded coverage to select E2E scenarios          | [Private test builds, fixtures and coverage collection](#trace-browser-and-server-code)   |
| A fresh CI runner starts         | Can reuse a compatible, trusted baseline                | [CI history transport](#share-history-between-ci-runners) and periodic full runs          |

An unknown change can trigger a full suite. Testfold cannot detect every hidden input. If a service, environment variable or external tool can change an outcome, declare the dependency, validate it before reuse or keep the suite on full runs.

### One function changes in a shared module

Run your usual Testfold command. In Jest and Vitest, four tests in one file can call four different functions in a single module. With a verified baseline, editing the body of one independent function can run just its caller and reuse the other three. Look for `Executed changed function in` in `--explain`. If the function also ran during initialization, Testfold keeps the wider selection.

This optimization works automatically for a limited set of direct synchronous `test` or `it` cases with literal names, simple `expect` assertions and named computations. It needs both a stable test inventory and V8 call evidence. Complex expressions, setup hooks, concurrent tests, missing counters, explicit grouping rules and changes to imports can keep selection at file or suite level. When Vitest loads a project config file, Testfold may still collect call profiles and incur that cost. It keeps the wider selection because a plugin can rewrite several functions after a single source edit. Testfold skips call profiling for unrecognized Jest transforms. Existing coverage and debugger sessions take precedence. After a failure, recovery can run the whole affected file.

Use `--full` to compare IDs and outcomes. A smaller selection can still take as long as a full run when most of the time goes into starting the framework. Compare wall time for your normal command, including indexing.

### Example from the browser and Docker tests

Two Playwright scenarios exercised a Node server and SQLite database in Docker. One local run on macOS with Node 24 measured the time inside `runner.run()`, including setup when needed.

| Run                    | Executed | Reused | Time   |
| ---------------------- | -------- | ------ | ------ |
| Empty history          | Both     | None   | 8.06 s |
| No changes             | None     | Both   | 0.12 s |
| Server edit            | Alpha    | Beta   | 6.46 s |
| Client edit            | Beta     | Alpha  | 5.99 s |
| Forced full comparison | Both     | None   | 6.71 s |

The unchanged run avoided starting the stack. Running even one browser test still paid the setup cost. These are individual observations from [the Docker fixture](https://github.com/witqq/testfold/blob/master/tests/scripts/docker-e2e.mjs). Measure your own wall time before choosing suite boundaries.

## First run

Use Node.js 22.18 or newer. Install Testfold alongside the frameworks your project already uses.

```sh
npm install --save-dev testfold
```

**Try the existing project first.** No Testfold config is required for a direct `jest`, `jest --runInBand`, `vitest`, `vitest run`, `playwright test` or `node --test` script in `package.json`. Keep the original script during migration. Testfold supplies the report destination, Vitest graph reporter and private Playwright output.

Run the following in an isolated environment. With a local installation you can also call `./node_modules/.bin/testfold` directly. Bare Jest, Vitest and Playwright commands use the executable in the project’s `node_modules/.bin` when present. No PATH edit is required. Check [external effects](#retries-and-interrupted-runs) before running commands that change shared state.

```sh
npx testfold --plan     # Inspect the decision without running tests
npx testfold --full     # Establish a full reference
npx testfold --explain  # Repeat without edits and inspect reuse
```

If there is no test script or the script is just `testfold`, Testfold can infer one locally installed framework from direct package dependencies. Ambiguous projects, wrappers, lifecycle scripts and unsupported flags need [explicit suites](#setup). This prevents skipping checks hidden in a script. Presets use framework CLI reporters, which can replace configured reporters. Preserve any custom coverage or release checks before switching.

After an edit, use `npx testfold` for normal selection or `npx testfold --failed` to recover after a failure. A successful exit alone cannot tell you whether a test ran. Check the executed, reused and skipped counts.

## Output

Each invocation owns a directory. Before commands start, the CLI prints `TESTFOLD_RUN:{"runId":"…","runDir":"…"}` to stderr. Use that absolute `runDir` to find this invocation's reports. The JSON reporter puts `summary.json` there with the run ID, status, exit code, counts and suite paths.

```
test-results/runs/<runId>/
  run.json
  summary.json
  artifacts/
    timing.json
    results.txt
    suites/unit/
      unit.json
      unit.json.log
    failures/unit/
      01-user-service-login.md
```

The reporters you enable determine which files are present. Start with `summary.json` and open the relevant suite log for details.

## Setup

To select a framework explicitly, put this in `testfold.config.ts` at the project root. No reporter setup is needed for the preset.

```ts
import { defineConfig } from 'testfold';

export default defineConfig({ suites: ['vitest'] });
```

An explicit `-c <path>` takes priority. Without it, Testfold looks in the working directory for `test-runner.config.*` first to preserve existing configurations, then `testfold.config.*`, then the test script in `package.json`. Each filename uses the extension order `ts`, `js`, `mjs`, `cjs`, `mts`, `cts`. When both names are present, Testfold reports its choice and loads only that config.

Node can discover `test-runner.config.ts` as an empty test because it matches `test-*`. [Rename the existing file](MIGRATION.md#choose-a-config-filename) when using Node test discovery.

Available presets are `jest`, `vitest`, `playwright` and `node`. Add options only where the project needs them. For example, run two independent Vitest partitions together with `npx testfold fast` or one with `npx testfold pricing`.

```ts
import { defineConfig } from 'testfold';

export default defineConfig({
  groups: { fast: ['pricing', 'accounts'] },
  suites: [
    {
      name: 'pricing',
      type: 'vitest',
      files: ['tests/tax.test.ts', 'tests/discount.test.ts'],
      incremental: { environment: ['TZ'] },
    },
    { name: 'accounts', type: 'vitest', files: ['tests/login.test.ts'] },
  ],
});
```

Use `files` for an exact partition of a Jest, Vitest or Node project. Supply project-relative filenames. The runner compares observed files with the expected full or selected inventory. Unmatched filters, missing files and unexpected files fail the run. Keep a discovery check for newly added tests outside a fixed list. Omit `files` for normal framework discovery. A named group expands to its suites once in configuration order. Unknown names fail even alongside valid ones.

Use `configFile` for a Jest, Vitest or Playwright preset with its own framework config. For an existing wrapper, specify the complete `command` and `resultFile` instead. Use the local executable on the npm script PATH. Keep separate working directories in separate invocations. Examples use a POSIX shell.

## Migrate a project

Use [MIGRATION.md](MIGRATION.md) for the end-to-end procedure and acceptance checks. The sections below are the configuration reference. Examples target Jest 30, Vitest 5 and Playwright 1.66. Keep configuration imports free of side effects because planning loads the configuration.

### Connect the engines

- **Jest** uses the `jest` preset or an explicit command such as `jest --json --outputFile "$TESTFOLD_RESULT_FILE"`. Keep test titles unique within each file and include parameters in names.
- **Node** uses `node --test` with the bundled `testfold/node` reporter. Empty files and missing per-file summaries cannot prove a pass. Node cases have identities for comparison. Reruns cover the command as a unit.
- **Vitest** uses the `vitest` preset for automatic graph and assertion metadata. To preserve additional framework reporters, use a manual suite such as `{ name: 'components', type: 'vitest', command: 'vitest run', resultFile: 'components.json' }`. In `vitest.config.ts`, import `Attempts` as the default export of `testfold/vitest`. Set `test.reporters` to `[new Attempts(), ['json', { outputFile: process.env.TESTFOLD_RESULT_FILE }]]`. Keep assertion metadata enabled. Testfold uses `testfoldVitest` for lifecycle evidence. On Vitest versions that expose `test.attempts()`, it also uses `testfoldAttempts` to account for native retries. With Vitest 5.0.3 the final outcome is available but Testfold cannot authorize an extra retry or identify a native flake. Removing the reporter or filtering out its evidence can turn a failed assertion or a file-filtered run into exit 2. A CLI reporter override can replace the configured reporters. Use the local binary on the npm script PATH.
- **Playwright** needs a private output directory per command. Playwright clears this directory. Never point it at a shared artifact root. Testfold keeps dependent projects together. It can reuse a complete run with a single passing attempt for every case across all named projects. If any project needs to run, Playwright runs the group in dependency order. Use `incremental: false` for a live service whose code cannot be verified. A client selected with `--file` also reports the setup cases Playwright ran. If setup fails, blocked tests keep their skipped status and have no attempts. Set `incremental: { independentProjects: true }` only when no project depends on another for setup or teardown. Repeated tests and ambiguous identities prevent exact selection. See [Trace browser and server code](#trace-browser-and-server-code) for E2E.
- **Other engines** need a custom parser for outcomes. [Index a whole command](#index-a-whole-command) or supply `incremental.adapter` implementing the exported `Engine` for individual selection. Return stable unique IDs, project-relative files, titles and attempts from `read`. Return exact arguments or `undefined` from `select`. Use the supplied writer for selection files so planning stays read-only. Implement `discover` for inventory changes and certify `singleAttempt` only if you can enforce it. See [Engine adapters](https://github.com/witqq/testfold/blob/master/docs/ARCHITECTURE.md#engine-adapters).

Replace shell pipelines, environment prefixes and script wrappers with direct commands when possible. Use suite `env` for variables. Keep JSON and attachments under the generated paths in [Output](#output). If a wrapper changes the selection, set `TESTFOLD_SELECTION` before invoking Testfold. Commands without an indexing contract and runs with explicit filters bypass reuse. Check wrappers that already consume `--base`. Testfold uses it for a Git revision. Forward engine flags after `--`.

### Move setup and guards

Use `hooks.beforeSnapshot({ suites, groups, env })` for repeatable input generation needed before selection. It runs once per execution, including cache hits. It receives the selected suite names, explicitly requested group names and environment name. Planning and dry runs skip it and see only files already present. Keep service startup and non-repeatable operations out of this hook.

Start disposable services in `beforeSuite` and drain them in `afterSuite`. An entirely cached run skips setup and teardown. Use `beforeReuse` for checks required to accept a cached result. A guard that expects every file on each run must use the current `result.testFiles` and `result.selection` for partial runs. Preserve a failed result if the engine returned different IDs. Compare full inventory only on a forced, unfiltered run. See [Guard Hooks](#guard-hooks).

Testfold scans working files including uncommitted additions and deletions. Keep disposable outputs under `artifactsDir`. Keep generated inputs that affect future tests in the scanned tree. Put source, lockfiles and build inputs inside the project root. Use rules such as `incremental: { rules: [{ input: 'schema/**', tests: 'tests/api/**' }] }` to add dependencies missing from imports. The scan excludes Git internals, installed package trees except selected install metadata, and artifact directories. Rebuild after local dependency patches. If external services, time, ignored inputs or runtime discovery can change outcomes without a tracked change, use `incremental: false` or run unfiltered with `--full`. Review [Retries and interrupted runs](#retries-and-interrupted-runs) before enabling retries or running external actions.

Node filesystem tracking includes access checks, existence probes and path resolution, including native realpath calls. Testfold also observes files opened by Node through `process.loadEnvFile()`, including the default `.env` path. A permission change can rerun a reader even if the bytes are unchanged. Adding or removing a name can change discovery, so Testfold checks the full inventory. File watchers and filesystem capacity queries cannot be verified from a content snapshot. An isolated test file with a known watcher runs again. When the watcher is shared or its owner is unknown, the suite runs again. Treat inputs such as ACLs, ownership, timestamps and external process state as external dependencies. Use `incremental: false` when they can change a result independently of tracked inputs.

A failed `afterSuite` check is an infrastructure failure (exit 2), even alongside failed assertions. A timeout still takes priority (3). If your guard only mirrors an existing assertion failure, remove that redundant check or return `{ ok: false, confirmsTestFailure: true }` for that case alone to retain exit 1. Never use this flag for cleanup, missing tests or other independent errors.

### Declare environment inputs

Automatic discovery and presets use `incremental.environment: 'auto'`. The existing JS and TS scan collects names from direct reads such as `process.env.MODE`, `process.env['MODE']`, simple destructuring and `import.meta.env.MODE`. It follows static ES imports from `node:process` and `process`, including default, namespace and named `env` aliases. For example, `import runtime from 'node:process'` followed by `runtime.env.MODE` tracks `MODE`. A local parameter or property named `process` does not by itself read the environment. A TypeScript field declaration such as `interface Job { process: string }` adds no input. Both `(global as any).process.env.MODE` and `(import.meta as any).env.MODE` still track `MODE`. Testfold treats calls that can return `process`, `import.meta` or their environment objects, such as `process.env.valueOf()`, as dynamic access. Reading `import.meta.url` alone does not trigger that fallback. Testfold inherits the caller’s environment. It adds its own instrumentation variables to indexed commands.

After a full run, supported Jest, Vitest and Node presets use the suite's test inventory, configuration, setup, imports, observed reads and declared inputs to decide which environment reads matter. A change to a variable read only by an unrelated module can leave the suite cached. The scanner still checks the working tree for new files and changed dependencies. On an unchanged tree, an automatic environment change confined to known readers can rediscover only those test files. Shared setup and explicit environment contracts apply to the whole suite. A missing or uncertain dependency graph widens the analysis to the project. Playwright and opaque commands retain project-wide analysis in automatic mode.

For isolated Jest suites, an unresolved preset in an unchanged nested TypeScript or JavaScript configuration can be local to a group of tests. On a file edit Testfold reruns every known consumer if it can establish the entire group. A changed configuration, an uncertain reader or a shared dependency can require the whole suite. Check `selection.causes` for the configuration path and affected files. When a file edit forces a full run, the plan explains that decision even if some tests also depend on the environment.

For isolated Jest tests that use `@swc/jest` to transform TypeScript to ES modules, Testfold can ask Jest where a literal package import such as `import('@example/tools')` would resolve from a loaded module. This lookup does not execute the target or count as an observed load. Testfold checks each consuming test file separately. A lookup can remain valid after edits to existing data files outside the dependency graph. Changes to code, configuration, JSON, tracked inputs or the file inventory require a fresh check. Reuse requires complete observations and a lookup from the module that contains the import. Loading the same target from another module cannot supply that evidence. Testfold reruns consumers with missing records and widens the selection for shared setup or conflicting targets. Custom resolvers remain outside this optimization.

When several files need rediscovery, Testfold can pass them to Jest or Vitest together. Every requested file must appear in the report. A literal relative `import()` inside the CLI configuration’s `beforeSnapshot` hook can load a builder for just the selected suites. The CLI observes preparation before taking the snapshot. A preview does not run preparation.

Isolated Jest and Vitest workers can also track the keys actually read by `process.env[name]`. On a warm index a changed key reruns its reading files, including cases that may share a cached value. Importing an unused function need not invalidate the result. A missing variable and an empty value are distinct. A missing worker record, shared setup, enumeration or replacement of the environment can prevent this optimization. Existing explicit environment contracts still apply.

With Vitest setup files, Testfold can associate an asynchronous launch with the test that issued it. Setup dependencies remain shared. Testfold does not use partial setup observations to narrow computed environment keys or function calls.

If a computed key or a potential child launch forces a repeat, check `selection.causes` for `Incomplete test observations`. The file and `setting` identify what prevented attribution, such as enumerating, deleting or replacing environment entries. No values are recorded. These details require a previous observation from a version that records the reason.

Vitest files with `isolate: false` can share module state. When a change or an unfinished test requires execution, Testfold runs the suite together.

Use `--plan` to see why a suite will run. Passing the process or its environment to other code, indirect evaluation and global aliases such as `globalThis.global` can require a full suite run.

Testfold also reruns the suite when a loader can hide executable dependencies. Examples include a computed `require(name)`, passing `require` to a callback, unverified loaders from `node:module`, and using `getBuiltinModule` through the process object or a named import. The scanner also checks Jest and Vitest loaders such as `jest.requireActual` and `vi.importActual`. Passing the framework object to a callback can also prevent reuse because the callback can invoke a loader indirectly. A direct `require('./data.json')` keeps its ordinary file dependency. When the dependency graph is incomplete, `cause.dependency` can point to the module that prevented narrowing. Verify a change with `--full` before relying on reuse.

**Fixed loaders in Jest.** An automatic suite can reuse results on an unchanged snapshot when a local `createRequire` loads an indexed file through an unambiguous literal path. For example, a shared setup can read a fixture like this.

```js
import { createRequire } from 'node:module';
const load = createRequire(import.meta.url);
const score = load('./score.json');
```

The CommonJS form `const { createRequire } = require('node:module')` with `createRequire(__filename)` also works. Use explicit relative filenames. Testfold checks that Jest resolved the request from this file to the expected target and that the same reader appears in the read journal. A plain Node resolution from another file cannot establish this. Passing the loader around, missing evidence, a changed tree, ambiguous requests or a native addon can still require a run. A dormant branch stays unverified until it runs. Other engines keep their conservative behavior.

In automatic mode, Testfold also observes calls to the standard Node child process APIs in test workers, configuration and hooks. It records the launch in the caller, even when the child replaces its environment. Command arguments and variable values stay out of the event. With complete records from isolated workers, importing a child process API alone need not rerun a file. Files that launched commands still run. Jest and Vitest can rediscover several such files together even when checkpointing is enabled.

On POSIX, a synchronous command that inherits the Node preload can receive a temporary `TESTFOLD_PARENT_LAUNCH` identifier. Shells and native programs can see it. Testfold skips tagging for dynamic options such as getters and proxies. The launch still counts. The Node preload consumes it before application code runs. It links a descendant’s reads to the original launch even when a shell sits between Node processes. A missing link leaves ownership uncertain. A previous run cannot rule out an unexecuted branch, so a potential loader can still require execution.

If `selection.notCached` or the next plan says `Incomplete read journal`, Testfold could not verify all filesystem observations. Check for interrupted workers or cleanup of the run directory while tests are running. The next run repeats the suite. A complete run restores the evidence needed for reuse.

Automatic detection cannot see every input, including shell commands, hidden aliases, dependencies outside the project and external services. When needed, list **all** inherited inputs for the suite, including setup, hooks, children and tools. An explicit list replaces automatic detection. Manual commands default to an empty list and can opt into `'auto'`.

```ts
incremental: {
  environment: ['TZ', 'FEATURE_ORDERS', 'DATABASE_SCHEMA_VERSION'],
}
```

Adding, changing or removing a listed variable reruns that suite. An empty value differs from an absent variable. A change to an unrelated job ID alone leaves the cache valid. The suite's explicit `env`, resolved configuration and selected environment file remain inputs. Use `env` to set values and `incremental.environment` to track inherited values.

**Migration from 0.9.0 and earlier.** Review inherited inputs before relying on reuse. Local runs previously hashed most of the environment. Portable history previously added `CI`, `NODE_ENV`, `NODE_OPTIONS`, `TZ`, `LANG`, `LC_ALL` and `TEST_BASE_URL` automatically. Declare those that matter, including runtime settings such as locale and executable search paths. A missing declaration can hide a failure. When you cannot establish the inputs, use `incremental: false` or run with `--full`.

Verify your list by changing a real input, inspecting `--plan`, and comparing the resulting test IDs and outcomes with `--full`. Repeat with the variable unset. Use the same environment for the comparison.

### Declare dependencies between suites

Set these options on each indexed suite. For `inputs` and `independent`, use project-relative paths with forward slashes and no `./` prefix. Paths without a star are literal. For example, `fixtures/[id].json` matches that exact filename. Use `*` and `**` for simple globs. Do not combine them with brackets, braces, parentheses or question marks. Verify that the files are inside the scan and that changes in both directions match an unfiltered `--full` run.

```ts
incremental: {
  inputs: ['scripts/prepare.ts', 'fixtures/common/**'],
  rules: [{ input: 'fixtures/accounts/**', tests: 'tests/accounts/**' }],
  independent: ['tests/other-suite/**'],
}
```

A change to an `inputs` match or a reachable import runs the suite. Use `rules` for dependencies of specific test files. Use `independent` only when you can guarantee that changes to those existing files cannot affect this suite, including its setup and discovery. An incorrect guarantee can hide failures. Check each suite separately. Declaring independence in one direction says nothing about the reverse direction.

Known dependencies, observed reads, configuration, rules and inventory checks take priority. With a complete Vitest graph, changing an unrelated test alongside a local input still selects the local readers. For isolated Jest and Vitest suites, Testfold can reuse results when an existing data file has no reader in the dependency graph or read journal. A metadata lookup such as `fs.statSync` also counts as a read. The snapshot compares file contents and mode bits. Use a full run for tests that depend on timestamps or ownership. A gap confined to particular test files keeps those files in the run. Shared or unattributed uncertainty widens the selection. New and deleted paths still require discovery. Keep unobserved external actions and native inputs covered by your suite contract. Incomplete coverage forces a run even on an unchanged tree. A virtual source such as `logo.svg?url` can contain generated JavaScript. Stripping the suffix cannot establish a match with the original asset. Keep all build inputs covered when a map omits sources entirely.

### Index a whole command

Use one suite per repeatable command when you can describe all its inputs. This works for Node commands with a custom parser and for Vitest groups. Keep the normal Vitest adapter when individual selection is possible.

```ts
import type { Config } from 'testfold';

const suite: Config['suites'][number] = {
  name: 'catalog',
  type: 'custom',
  command: 'node scripts/check-catalog.mjs',
  parser: './scripts/parse-catalog.mjs',
  resultFile: 'catalog.json',
  incremental: {
    unit: 'command',
    inputs: ['scripts/check-catalog.mjs', 'scripts/parse-catalog.mjs', 'catalog/**', 'fixtures/**'],
    independent: ['tests/unrelated/**'],
  },
};
```

Write the report to `process.env.TESTFOLD_RESULT_FILE`. The [custom parser](#custom-parsers) must return a complete `testResults` list. Each result needs a stable, unique combination of project file and case name, status and duration. Use the command script as the file for scenarios without separate test files. Check the expected case list in `afterSuite`. A parser that silently omits a case from both counts and results can hide missing work.

For a Vitest group use `type: 'vitest'` and the [configured reporter](#select-vitest-tests-in-a-workspace). The command must collect the complete group. Testfold adds no selection or graph flags to a command unit. For Vitest command units, use the current `testfold/vitest` reporter and a release that supports `test.fsModuleCache: false` (tested with Vitest 5.1.2). Testfold sets `VITEST_FS_MODULE_CACHE=false` for the command, including filtered runs. Remove any conflicting CLI or config override. Without reporter confirmation that disk transform caching is off, the command fails with exit 2. This prevents stale aliases after changes to inherited TypeScript settings.

Missing graph evidence, incomplete Node read tracking, skipped cases or an ambiguous inventory prevent reuse. Do not combine this mode with a custom adapter, retry options, external effects, grouping flags or browser coverage.

Run `testfold catalog --full` and compare its IDs with a normal run. Change an unrelated test and inspect `testfold catalog --plan`. An unchanged resolver setting such as TypeScript paths alone does not invalidate declared independence. Changes to compiler presets referenced through `extends` take precedence over `independent`.

An unresolved workspace import or alias in a custom command can still trigger `Unresolved suite input`. A read of the expected file alone cannot prove how a loader resolved the import. Keep public imports intact when their resolution is part of the test. Use a Vitest graph where applicable or accept the full run. Direct relative imports can work when they preserve the intended behavior.

Then change a shared fixture and confirm the whole command runs. Use `--failed` after failure or interruption. It includes affected commands as well. A suite failure without a failed case ID leaves no reusable result, even if every named case passed. Expect a full run when upgrading from the previous history fingerprint. Keep the same suite set and environment for all comparisons.

### Explain a full run

Run `npx testfold --plan` for each suite’s decision and supporting evidence on stderr without running tests or hooks. Redirect stdout to a file outside the project for newline-delimited JSON. Use `--explain` for the same decisions before execution. A tracked variable change lists names in `changedEnvironment` without values. The final JSON report includes `processes` with framework exits, `errorCategory` and available `testFiles`. A verified reuse has no process to inspect. Start with `reason`. When a specific input forced expansion, `cause.file` identifies the project-relative source. Look for `cause.setting` or `cause.dependency` to find the configuration key or the dependency involved. A cold index has no previous input to compare.

**Check automatic warnings.** Ordinary runs, `--plan` and `--explain` write warnings to stderr. They also appear in `selection.warnings` with a code and message. Warnings leave the exit code unchanged.

- `broad-selection` means one changed input selected at least 80% of a previous inventory of two or more tests. Check whether the named input really belongs in shared setup. Cold starts, explicit full runs and configuration resets do not trigger this size warning.
- `incomplete-tracking` calls out missing evidence, dynamic access or another obstacle to reuse. Check the named file and line, loader and observed reads. Even a successful full run can report a broken read journal.

Investigate the cause first. Compare with `--full` on the same inputs before narrowing selection. If it remains unclear whether the behavior is shared by design, ask the project owner.

**Playwright reruns only in CI?** Check for `Observed child process` in `--plan`. Playwright can run Git to collect commit and diff metadata on CI. Automatic tracking cannot prove what a child process reads. If tests, fixtures and reporters can all work without that metadata, set `captureGitInfo: { commit: false, diff: false }` in the Playwright config. Compare two runs with the same configuration. Keep collection enabled if anything depends on it.

**Why did a file search trigger a rerun?** Testfold cannot always trace Node glob searches. A simple relative `fs.globSync` search with just `{ cwd }` in a private subdirectory of `artifactsDir` can reuse results when the search stays inside generated output. Recursive patterns, parent traversal and symlinks along the search path keep the conservative fallback. Keep real inputs outside the artifact directory.

**Why does an esbuild test run after an unrelated edit?** The Go service can read source files through entry points or imports in stdin. Those reads can be absent from both the Vite graph and the Node read journal. Testfold treats imports of `esbuild` as an incomplete dependency graph. Declaring environment variables cannot prove which files the bundler used.

**Read all causes together.** The original `reason` and `cause` remain available. In `causes[]`, each entry describes its `source`, `reason` and `scope`. A file and line, setting or dependency provide context when available. `files` lists known test files in `owners`, `suite` indicates shared scope and `unknown` indicates missing attribution. Check `sharedBy` for common roots. Owners describe individual inputs. Other causes can still require the entire suite. With an incomplete graph, a dependency shown beside a potential environment read identifies a gap that widened the search. It does not establish a direct import.

`observedReads` maps project-relative paths to readers. An empty string indicates a read without a verified test caller. An absent path says nothing about unexecuted branches. A static import alone does not establish execution.

In `causes[]`, `potential: true` marks a project-wide candidate that Testfold could not link to the suite. The CLI groups these entries by count. Redirect `--plan` stdout for the complete list. Diagnose the reported graph gaps first. A single gap can bring hundreds of candidates into scope without establishing any direct edges. An unmarked cause can still come from static analysis. Use `observedReads` to check actual file reads. Plans use saved evidence. A completed indexed run can include newly collected reads.

`indexing.durationMs` measures the planning snapshot, including file hashing and dependency analysis. `indexing.entries` counts indexed paths, including directories. Indexed suites share this cost, so do not add their times together. The measurement excludes CLI startup, config loading, test execution and the final stability check. Explicit filters and unindexed commands can skip the snapshot. The same fields appear in `suite.selection` after execution.

Within each suite, compare `selection.results` from execution with the full reference by `id`. Each observation includes `file`, `titles`, optional `project`, final `status` and `known`. When `known` is false the engine could not establish the complete attempt history. Look up available outcomes in `selection.attempts[id]`. Give parameterized cases distinct names.

If several cases share an ID, Testfold lists them separately in `selection.ambiguous`. Each group has an `id` and an `observations` array. Its length gives the number of cases. Each observation includes its own status and attempts. Only unique cases appear in `results` and `attempts`. A collision prevents reuse of the suite and automatic Testfold retries. The raw framework report remains available through `selection.attemptsFiles`.

Set `incremental: false` to run on every invocation while keeping observations from recognized framework reports. For a custom command, return complete `testResults` from the parser. Testfold uses the same file and name IDs as a whole command and records the reported outcome with `known: false`. No history or retry configuration is needed.

The terminal previews up to six cases per suite with their file, nested title and action. In the redirected JSON plan, `tests` lists scheduled identities and `retained` lists previous passes and skips by ID, file, project, title path and status. An initial cold run has no known names yet.

`selection.tests` describes the plan before rediscovery. Use `reusedIds` for previous passes and `skippedIds` for previous skips retained by the plan. Check `results` for newly observed skips and `ambiguous[].observations` for repeated IDs. If a collision prevents verification of a partial selection, Testfold returns 2 and still counts the observed skips. A cached suite may have no observations. Treat missing or ambiguous evidence as unverified.

### Select Vitest tests in a workspace

Use the [Vitest preset or reporter configuration](#connect-the-engines) and a local Vitest installation. An existing `vitest run --reporter=json --outputFile="$TESTFOLD_RESULT_FILE"` command also records dependencies, including when the suite type is `jest`. Keep the configured `testfold/vitest` reporter for assertion and retry evidence. A CLI reporter flag replaces configured reporters.

Run the suite once with `--full`. Testfold records how Vite resolved the imports, including aliases generated from TypeScript paths. For recognized local Vitest 5 commands it disables the persistent transform cache even on filtered invocations so a changed compiler preset cannot leave stale targets in use. Use stable, unique test names within each file and parent suite. Include a descriptive case label in parameterized names. A duplicate identity prevents reuse.

Check the next `--plan` without editing anything. Then edit one alias target. Expect the files that use it, including readers through filesystem calls. Changing an active config, inherited compiler settings or a dependency of `setupFiles` can affect every test. A changed test file can be selected for discovery to pick up new cases.

If the graph is incomplete, check for multiple Vitest projects, browser mode, external paths or missing reporter output. Use a separate suite per project when practical. An opaque dynamic import or an untracked filesystem operation can require a full run. For tests that send source text to an external bundler, declare **all** additional inputs through `incremental.rules` or run that suite with `incremental: false`. An import hidden in a string can be invisible even when another test directly imports the same module.

In `afterSuite`, compare the reported files with the unique project-relative paths from `result.selection?.tests?.map(test => test.file)` when that list is present. Keep your normal inventory check for full runs and account for explicit filters separately. `tests` describes the previous identities. Files listed in `rediscover` can contain different names or counts now. Validate their current results. For large selections compare wall time with `--full`. Testfold starts Vitest separately for each selected file, and retries can add launches. Check `selection.attemptsFiles` for the individual reports.

### Track shared Testfold inputs

The CLI observes project files read through Node while loading the Testfold config, including a custom `-c` path. The runner also observes reads during hooks and URL extraction. Return the promise for asynchronous work. A shared helper can load data once for several suites, so these reads apply across the invocation. Expect a full suite when a shared input changes, even when a single test also imports it.

In a programmatic hook, call the current Node API, for example `fs.readFileSync('mode.json', 'utf8')` with `import fs from 'node:fs'`. A copied function such as `const read = fs.readFileSync` obtained before observation starts can bypass tracking. If that function reads a shared input, add `incremental: { rules: [{ input: 'mode.json', tests: '**/*' }] }` to every affected suite or disable its cache. Use `--rebuild-index` to discard old shared paths after removing a conditional read.

Keep inputs in the indexed project tree. The runner cannot observe a config object that your program already constructed, work continuing after a hook returns, or reads inside a separate service through these callbacks. Map those dependencies explicitly or disable incremental reuse for the affected suite. Changing the index format requires a fresh full run.

### Reuse a programmatic runner

In local mode keep one `TestRunner` instance while the values captured by hooks, custom adapters and URL extractors stay fixed. A new instance with such functions starts cold. This also applies to `TestRunner.fromConfigFile()`. Passing `configPath` to `run()` cannot establish callback identity. Recreate the runner with fresh configuration when a captured value changes. Use a new process to reload imported modules. For reuse between invocations, run the CLI with stable project-local config files.

If a local input changes while the CLI loads configuration, rerun on a stable tree. Keep config helpers inside the indexed root and outside generated directories. Declare dependencies on external services or mutable state through tracked inputs or disable caching for that suite. File checks cannot observe changes to a remote service or a closed-over variable.

### Track data read by tests

For indexed Node commands Testfold preloads a reader via `NODE_OPTIONS`. Testfold registers before user `--require` and `--import` modules. Keep this variable and the Testfold environment in child processes. Disabling synchronous ESM loading in a worker leaves observation incomplete, prevents export and forces a full run after input changes. Public `fs` and `fs/promises` operations such as `readdirSync`, `readFile`, open and streams supply project-relative paths. A test that constructs a JSON path can now run alongside a test importing the same file. Reads made by shared helpers can select every importing test file. File selection lets the engine discover new cases generated from data. Adding or deleting files or empty directories can force a full run. Unknown readers of changed data widen selection. For example, a separately launched project script can read the same file as an imported helper. If the launch cannot be linked to a test, Testfold treats the script's reads as shared. Missing records or mismatched journal checksums prevent export and force a full run after input changes.

For supported Jest installations Testfold records actual local resolutions, including mapped modules. An asynchronous module read can use the matching importer from the same worker. Opening a test for discovery and listing it in `testMatch` do not make it a shared input. A test reading that same file through `fs` still contributes a dependency. An unobserved alias can remain unresolved even when Node can resolve it, since Jest can choose a different target. Explicit `import type` declarations cannot execute a module. Inline type specifiers may retain a side-effect import under some compiler settings.

When a test copies data with Node's `cp`, `cpSync` or `fs.promises.cp`, Testfold tracks the source. Copying a directory can select the reader after any indexed file under that directory changes, even when a copy filter excluded that file. An asynchronous copy can also widen selection if Node loses the caller's stack. Put test copies under the suite's artifact directory so they don't become new project inputs.

Keep data under the project root. Native I/O, some module loaders, subprocesses that drop the preload, and services outside this process tree need explicit rules or full runs. Keep secrets out of paths, titles and IDs. Read journals contain paths and caller information. Restrict access to the artifact directory.

### Share history between CI runners

For the CLI, set `TESTFOLD_CI_PROFILE` to a stable runtime profile and `TESTFOLD_CI_PROJECT` to a unique repository ID (defaults to `GITHUB_REPOSITORY_ID` on GitHub). Declare inherited variables on each suite. The CLI starts cold unless the transport explicitly sets `TESTFOLD_CI_RESTORED=true` after authenticating and placing a compatible baseline. Read `TESTFOLD_HISTORY` on stderr for the export path. A null file means there is no verified export. Do not upload stale history.

```sh
TESTFOLD_CI_PROJECT=acme/shop TESTFOLD_CI_PROFILE=linux-node24 npx testfold
```

For programmatic control use the Node API in a fresh checkout with a dedicated `artifactsDir`. Start with an empty directory. If your CI authenticates a compatible producer, download its `portable.json` as `<artifactsDir>/baseline.json` before starting. In this example the CI restore step sets `TRUSTED_BASELINE=true` only after verification.

```js
import { TestRunner } from 'testfold';

const runner = await TestRunner.fromConfigFile();
const result = await runner.run(undefined, {
  full: process.env.FULL_TESTS === 'true',
  portable: {
    project: 'acme/shop',
    profile: 'ubuntu-24.04-chromium-orders-v1',
    environment: ['FEATURE_ORDERS', 'DATABASE_SCHEMA_VERSION'],
    restore: process.env.TRUSTED_BASELINE === 'true',
  },
});
console.log(
  result.runDir,
  result.suites.map((suite) => suite.selection?.reason),
);
process.exitCode = result.exitCode;
```

- Use a unique project identifier. Change the profile for different images, browsers, services, callback inputs or other runtime differences. Portable mode accepts your guarantee that hooks and adapters behave consistently across instances. List shared CI inputs in `portable.environment`. Testfold combines them with each suite’s [environment inputs](#declare-environment-inputs). It also tracks Node version, platform, architecture, configuration and file hashes. A new hostname, checkout path or job ID alone can reuse history. Absolute paths embedded in configuration can still invalidate it.
- After the run, upload only `<result.runDir>/portable.json` if present. Include confirmed assertion failures so the next job retries them. Never transfer SQLite, logs, or permissions for external actions. The JSON contains test identities, paths, dependency and coverage data, hashes and outcomes. Use it only if these are safe for all readers. Avoid inputs whose hashes could reveal sensitive data.
- On a PR accept only the target branch's trusted CI run at the base commit. Check the repository, workflow, event, branch, commit, run attempt, Node lane and artifact digest. A checksum alone cannot authenticate the producer. Never accept PR uploads as a branch baseline. Give tests no publishing credentials. On a missing, cancelled or unverified latest attempt start cold. Do not fall back to an older success.
- Schedule unfiltered full runs with `FULL_TESTS=true` to renew the baseline. Use the same switch for a manual comparison. Check actual IDs in `selection.attempts` against the full reference and include transfer time. If the exported file is missing, inspect infrastructure failures, filters, external suites and incomplete coverage. Look for `Cold index` or `Environment or config changed` in the next plan. With no confirmed state, the next clean runner checks the whole suite.

See the [workflow](https://github.com/witqq/testfold/blob/master/.github/workflows/ci.yml), [producer checks](https://github.com/witqq/testfold/blob/master/scripts/restore-history.mjs) and [runner](https://github.com/witqq/testfold/blob/master/tests/scripts/run-all-tests.js) for a GitHub Actions integration. The optional `isolatedTests` glob certifies that existing matching test modules have no other consumers, shared effects or dynamic readers. Omit it unless you can guarantee this even with custom resolution.

### Trace browser and server code

For a private HTTP test service, set `incremental: { coverage: true }` and `NODE_ENV=test` on the Jest or Playwright suite. Jest associates Node HTTP and built-in fetch requests with the running test, even when a client was created in shared setup. No client wrapper is required. Completed requests from Jest `beforeAll` and `afterAll` hooks count as dependencies of every test in that file. Unattributed requests, redirects, unfinished responses and missing observations prevent reuse. Use a fresh service built from current inputs or verify the running build in both `beforeSuite` and `beforeReuse`. See [Jest HTTP coverage](docs/TESTING.md#jest-http-coverage) and [verification for separately built services](docs/TESTING.md#verify-a-separately-built-service) for the server setup and its limits.

For Playwright use Chromium and `use: { serviceWorkers: 'block' }`. Mount the suite's `TESTFOLD_COVERAGE_DIR` writable in the isolated Node test container. Use this same private directory for all attempts in the suite. Set the variable to the mounted path inside the container.

Coverage files are private (mode `0600`). On Linux with a standard Docker daemon, run the test server with `--user "$(id -u):$(id -g)"` so the host runner can read the files. With user namespace mapping, use the container identity that maps to the runner. Check ownership on the mount if collection fails with `EACCES`.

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

Allow only exact trusted HTTP(S) origins. Use adjacent local JS and v3 maps with embedded sourcesContent matching project files. All sources in an executed chunk count. In a separate test build with both test variables set, transform server modules with `instrument(code, relativeFile)` from `testfold/server`. For a read-only copy of a project data folder at `/app/data`, create `serverCoverage({ root: '/app/data', prefix: 'data' })` from `testfold/server`. Use the project-relative path as the prefix. Reads under the root join request coverage. For shared initialization or data outside the root, add rules. Create one coverage instance per server process, wrap application requests with `coverage.request(req, res, handle)`, stop accepting requests, then await `coverage.close(drainJobs)` and process exit before the hook returns. Mark missing context or uncertain work with `coverage.incomplete()`. Cover shared initialization and non-function reads with rules. Keep instrumentation, maps and private reports out of production. For unsupported traffic, extra pages, workers or unbounded jobs disable reuse. See [the complete Docker example](https://github.com/witqq/testfold/blob/master/docs/TESTING.md#browser-and-node-coverage).

### Diagnose selection

Run `npx testfold --plan` before starting services. Compare the first unfiltered run with a second unchanged run, then edit an indirect dependency. Use `--explain` to see the reasons and provisional IDs before execution. Compare actual IDs in `selection.attempts` with `--full` on the same revision. A cold index, new files, unresolved imports, shared setup, changed environment and incomplete coverage can all expand the selection. For missing coverage check the attempt attachments, event mount and shutdown manifest. Use `--rebuild-index` after fixing the cause.

Keep a stable working directory, suite list, environment and artifact root. SQLite history lives in `artifactsDir/.incremental`. A missing confirming run after artifact rotation makes the next run cold. Measure launch time including scanning, SQLite, browser startup and services. A smaller selection can still cost as much as a full run. Retain periodic unfiltered checks in CI.

## Usage

Run `npx testfold` locally or use `testfold` in an npm script. After verifying the migration, use `"test": "testfold"` when a config or a single installed framework identifies the suite. To preserve an existing script, add `"check": "testfold"` instead. For a custom launcher, import `parseArgs` and `selectSuites` from `testfold` to reuse the CLI argument and group handling.

```bash
testfold                              # Check all suites incrementally
testfold --plan                       # Inspect the selection without running hooks
testfold --affected --explain         # Show the reasons and run the selection
testfold --base main                  # Also include changes against main
testfold --full                       # Run all tests in the requested scope
testfold --rebuild-index              # Build a fresh index from a full run
testfold unit e2e                     # Run specific suites
testfold -e staging                   # Use staging environment
testfold -r json                      # Override reporters
testfold -r console,json,timing-text  # Multiple reporters (comma-separated)
testfold -r console -r json           # Multiple reporters (repeated flag)
testfold -r ./my-reporter.ts          # Custom reporter from file
testfold -g "auth"                    # Filter tests by name pattern
testfold --grep "login" unit          # grep maps to --testNamePattern (Jest and Vitest) or --grep (Playwright)
testfold --grep-invert "slow"         # Exclude tests matching pattern
testfold -f auth.test.ts              # Run specific test file
testfold -f auth.test.ts -f api.test.ts # Run multiple test files
testfold -- --testNamePattern="auth"  # Pass args to test framework
testfold -- user                      # Path prefix resolution: "user" -> tests/unit/user.test.ts
testfold --dry-run                    # Preview commands without executing
```

Testfold uses the configured parallel setting unless you pass `--parallel` or `--no-parallel`. If both are present, serial execution wins. Use `--dry-run` to preview the command.

After `--`, a list of positional paths supports unique test filename prefixes. If any argument starts with `-`, Testfold forwards the entire list in order without resolving prefixes. For example, `testfold landing -- --grep mobile` keeps `mobile` as the pattern even if a file starts with that word. Use a full path or Testfold’s `--file` before the separator when combining a file filter with engine flags.

### Incremental runs

When upgrading from 0.9.0 or earlier, [declare environment inputs](#declare-environment-inputs) and expect one fresh run. Workspace names no longer exclude files from selection.

Use `--plan` to see the decision without running tests and `--explain` to print it before execution. The console and `summary.json` show the selection reason. A change to a declared variable reports `Declared environment changed`. A different suite configuration or Node runtime reports `Configuration or runtime changed`. If inputs changed during a full run, check `suites[].selection.notCached` for the first changed path. Move disposable output into the artifact directory and rerun on stable inputs.

In the JSON from `--plan` and `--explain`, `observationGaps` lists recorded gaps from the previous inventory by project-relative test file. It excludes deleted or rewritten test files. In `summary.json`, `suites[].selection.observationGaps` combines fresh observations with retained records for reused files. Each entry contains gap types only, such as `Environment key written`. An empty object means all test IDs have observations with no recorded gaps. If the field is absent, no verified map is available. A file can appear here even when its results were reused. See `causes` for the reasons behind the selection.

Large local workspaces increase scan time. Git ignore rules do not exclude inputs. Put disposable output in the configured artifact tree or outside the project. Use a private directory per invocation for concurrent writers. Keep inputs stable while tests run. If an input changes during partial execution, repeat the run on a stable tree.

`--affected` names the default incremental selection explicitly. You can omit it. A normal run already includes failed and unfinished work. Use `--failed` to request recovery with its additional safeguards for filters and external actions.

The first unfiltered run of an indexed suite executes all its tests. Later runs check working files, imports, configuration and environment before starting services. Explicit file, name and pass-through filters run as requested outside the index. Use `--full` for an independent comparison. See [selection and storage](https://github.com/witqq/testfold/blob/master/docs/ARCHITECTURE.md#selection-and-storage) for trust boundaries and exclusions.

The console and JSON `suites[].selection` separate executed tests from reused results and prior skips. Counts in `totals` come from the current invocation. When the console shows `CACHE HIT`, no test process ran. The top-level `reused` and `retainedSkips` counts in `summary.json` and `TESTFOLD_RESULT` cover previous outcomes. Current-run totals exclude them. Check `exitCode` and `success`. A suite with only skips fails. If two tests report skips and one more skip comes from history, the summary shows `totals.skipped: 2` and `retainedSkips: 1` even on failure. During rediscovery a skipped file can coexist with a verified pass elsewhere in the suite. A missing report yields exit code 2 and zero confirmed executions even when a diagnostic failure appears in the summary.

### Retries and interrupted runs

Run `testfold --failed` after a fix. Testfold adds changed and unfinished checks to the failures from the latest matching index. Use the same suite selection and environment, without file or name filters. Unknown impact or a cold index can require the full suite.

For safe, independent tests, set `incremental: { retrySafe: true, retries: 1, nativeRetriesDisabled: true }` on the suite. First verify that test code, framework settings and wrappers cannot repeat tests or override retry flags. Otherwise omit the declaration. Testfold makes no extra automatic attempts without a certified single invocation. The configured limit is zero to five retries per test in a run. Setting `retries`, even to zero, requires `nativeRetriesDisabled: true` and a supported command without pass-through arguments. To use native retries instead, omit the Testfold budget and configure the framework limit. Explicit filters disable automatic Testfold retries. Testfold records attempts when it can decode the filtered report. Place each dependent Playwright serial group in a dedicated file and set `groupByFile: true`. A blocked test can expand a retry to its whole file, including independent neighbors. The group shares the most restrictive remaining budget.

Inspect `selection.attempts`, `selection.flaky` and `selection.attemptsFiles` in the suite summary. Each extra command has a separate log and JSON report. Playwright attempts retain raw statuses. A repeated expected failure under `test.fail()` is stable. Attempt statuses persist in the SQLite attempts table. Raw reports follow artifact rotation. Use `TESTFOLD_KEEP=1` to retain them.

On POSIX, Ctrl+C (`SIGINT`) and `SIGTERM` stop the CLI from starting further suites or retries. It forwards the first signal to each active command group and allows up to five seconds for shutdown before sending `SIGKILL` to remaining group members. It waits for teardown hooks and exits by the original signal. An interrupted run records a failure, even when a command handles the signal and exits successfully. Use `runner.run(names, { signal: controller.signal })` to cancel one embedded run without installing process signal handlers.

Keep service cleanup in `afterSuite` or `afterAll`. Testfold cannot terminate services managed by a separate daemon, such as Docker, or processes that have left the command group. On Windows termination targets the direct child only. A forced kill of the CLI cannot run cleanup.

A stopped run can resume between safe independent file commands when the runner and child processes are gone. Open hooks, incomplete writer registration and pending coverage prevent early reuse. An interruption inside a single command leaves that command unverified.

**External actions** require explicit configuration. Set `incremental: { external: true, nativeRetriesDisabled: true }` only after disabling every native retry and repeat, including per-test overrides. Use a single stable working directory, suite name and artifact root. Testfold cannot coordinate independent machines or protect effects in unrelated commands. Prefer an isolated test service with idempotency keys. Do not delete `.testfold-effects.sqlite` from the artifact root. An unresolved run blocks another invocation of the same suite across filters and cache rebuilds. Check the external system and any live processes before using `testfold --acknowledge <runId>`. That command **authorizes a new execution**. Use it only when safe. External suites reject automatic retries, `--failed` and pass-through arguments.

### Reporters

| Reporter            | Output                                                                                     |
| ------------------- | ------------------------------------------------------------------------------------------ |
| `console`           | Terminal output with colors, hierarchy, agent-friendly failure sections, JSON summary line |
| `json`              | `summary.json` with structured data, failedTests[], errors[]                               |
| `markdown-failures` | Per-test failure reports in `failures/`                                                    |
| `timing`            | `timing.json` with slowest tests                                                           |
| `timing-text`       | Per-suite `.txt` files with top slowest tests and file grouping                            |
| `text`              | Plain text output for CI (no ANSI, no markdown)                                            |
| `summary-log`       | ANSI-free `test-summary.log` with summary table                                            |
| Custom path         | `./my-reporter.ts` — load Reporter from file                                               |

### Environment Support

For environment-specific settings, extend the relevant suite in your config.

```typescript
import type { Config } from 'testfold';

export default {
  artifactsDir: './test-results',
  suites: [
    {
      name: 'E2E',
      type: 'playwright',
      command:
        'npx playwright test --reporter=json --output="$TESTFOLD_ARTIFACTS_DIR/playwright" > "$TESTFOLD_RESULT_FILE"',
      resultFile: 'results.json',
      environments: {
        staging: {
          baseUrl: 'https://staging.example.com',
        },
        production: {
          envFile: '.env.prod',
          urlExtractor: (content) => content.match(/APP_URL=(.+)/)?.[1],
        },
      },
    },
  ],
} satisfies Config;
```

Run with: `testfold -e staging`

### Custom Parsers

For other test frameworks, supply a custom parser. For exact selection also supply an [engine adapter](https://github.com/witqq/testfold/blob/master/docs/ARCHITECTURE.md#engine-adapters).

```typescript
// testfold.config.ts
import type { Config } from 'testfold';

export default {
  artifactsDir: './test-results',
  suites: [
    {
      name: 'Custom',
      type: 'custom',
      command: 'my-test-runner --json > "$TESTFOLD_RESULT_FILE"',
      resultFile: 'results.json',
      parser: './parsers/my-parser.ts', // Path to custom parser
    },
  ],
} satisfies Config;
```

```typescript
// parsers/my-parser.ts
import { readFile } from 'node:fs/promises';
import type { Parser, ParseResult } from 'testfold';

export default class MyParser implements Parser {
  async parse(jsonPath: string, logPath?: string): Promise<ParseResult> {
    // This example assumes the command emits the ParseResult format.
    return JSON.parse(await readFile(jsonPath, 'utf8'));
  }
}
```

### Custom Reporters

Load reporters from file paths. For example, save this module as `reporters/slack.ts`.

```typescript
import type { Reporter, Suite, SuiteResult, AggregatedResults } from 'testfold';

export default class SlackReporter implements Reporter {
  onStart(suites: Suite[]) {
    /* notify start */
  }
  onSuiteComplete(suite: Suite, result: SuiteResult) {
    /* notify per suite */
  }
  async onComplete(results: AggregatedResults) {
    /* send summary */
  }
}
```

Use via CLI: `testfold -r ./reporters/slack.ts` or in config `reporters: ['console', './reporters/slack.ts']`.

### Guard Hooks

Use `hooks.beforeReuse` to validate readiness before accepting any previous passes, including partial reuse. It receives the suite before its execution hooks. An entirely cached run does not call `beforeAll`, `beforeSuite`, `afterSuite` or `afterAll`. Keep the guard independent of setup. Return nothing or `{ ok: true }` on success. Throwing or returning `{ ok: false }` fails the suite as infrastructure (exit 2), without claiming cached passes. The next local run must recheck that suite. The read-only plan marks a pending guard with `beforeReuse: true`. Forced full runs and filtered runs bypass reuse.

For a shared service with a read-only health check, return `readiness(command)` from **both** guards. Return the object directly so the runner can recognize it. The following example checks one service for two suites. The unit suite can run on its own.

```ts
import { defineConfig, readiness, type Suite } from 'testfold';

async function checkService(suite: Suite) {
  if (suite.name === 'unit') return;
  return readiness('node scripts/check-service.mjs');
}

export default defineConfig({
  suites: [
    { name: 'unit', type: 'jest', configFile: 'jest.unit.cjs' },
    { name: 'api', type: 'jest', configFile: 'jest.api.cjs' },
    { name: 'browser', type: 'playwright' },
  ],
  hooks: { beforeSuite: checkService, beforeReuse: checkService },
});
```

Testfold runs each identical command once per invocation, including parallel suites and fully cached runs. The shell runs in the runner's working directory with its environment, without suite variables or test filters. Only the exit status determines readiness. A failed check blocks execution and reuse for its callers with exit code 2. With `failFast: false`, independent suites continue. The log is in the run directory. Keep secrets out of the command and its output.

`--plan` shows pending reuse without running the check. `--dry-run` skips it too. Compatible workspace installations share the readiness protocol. If the CLI rejects an unsupported check, use compatible versions in the workspace and the package that loads the config.

Use this check only for availability. Keep service code and data validation in place. [Verify the service revision](docs/TESTING.md#verify-a-separately-built-service) when using coverage with an external build. Commands launched directly inside hooks still count as shared observations.

A changed import can register new cases. Jest and Vitest rediscover tests in affected files. The previous IDs in the plan are provisional for files listed under `rediscover`. Testfold checks whether all partial commands can be built before running hooks. Read `suite.env.TESTFOLD_PLAN` for an indexed command's mode and partial count. In `afterSuite`, check `result.selection?.selected` and the executed inventory instead of requiring every project file. Reused files do not appear in `testFiles`.

Hooks can return a `GuardResult` to fail a suite even when all tests pass (e.g., leak detection):

```typescript
import type { Config, GuardResult } from 'testfold';

export default {
  hooks: {
    beforeSuite: async (suite) => {
      const stats = await getResourceStats();
      return { ok: true }; // or { ok: false, error: 'Resource leak detected' }
    },
    afterSuite: async (suite, result) => {
      const leaks = await checkForLeaks();
      if (leaks.length > 0) return { ok: false, error: `${leaks.length} leaks found` };
    },
  },
  // ...
} satisfies Config;
```

Returning `void` or `undefined` is treated as success (backward compatible).

### File Filters

With a named group, `--grep` can match a test in one member while another member reports only nonmatching cases. Testfold records the latter as `filteredOut` when the framework supplies sufficient evidence. A group with no matches fails with exit 2. Empty files, missing reports, setup errors and interrupted processes still fail. An assertion failure remains exit 1 unless an infrastructure error or timeout also occurred.

When every selected suite is a Vitest partition with `files`, positional paths after `--` are routed like `--file` if the tail contains only paths. Use explicit `--file` when also passing engine flags.

Vitest matches literal path substrings without regard to case, relative to each project's discovery directory (`dir` or `root`). For example, `--file ADMIN.TEST.TS` can match `admin.test.ts`, while `--file admin.test.ts$` searches for a literal dollar sign. Set `type: 'vitest'` for wrapped commands. A Vitest file error such as a failed `afterAll` blocks retries even if an assertion also failed.

For Vitest 5, enable `test.includeTaskLocation` in the Vitest config to select a declaration by line. Pass a full relative or absolute filename, for example `testfold components --file tests/lines.test.ts:2 --file tests/lines.test.ts:4`. The API accepts the same strings in `file`. Vitest selects the lines. Testfold checks the reported filename without the final numeric suffix. In a custom guard compare filenames to `result.testFiles` and leave line selection to Vitest. Ranges such as `:2-4` are unsupported.

`--file` (`-f`) values are passed to Jest and Playwright as positional test-path filters, which the frameworks treat as regular expressions searched in each test file's path; Playwright also accepts a `:line` suffix. The frameworks combine several filters as a union, so testfold checks each requested filter after the run:

- A filter must select at least one test file that one of the selected suites ran. A filter that matches a file in any selected suite is satisfied; it does not have to match every suite.
- Each filter that selected no test file in any selected suite is recorded as an infrastructure failure named `Unmatched File Filter: <filter>`, attached to the first selected suite. The run fails with exit code `2`, even when other filters matched and their tests passed.
- The check applies only when every selected suite ran and reported the test files it executed. When a suite was skipped by fail-fast, stopped by a `beforeSuite` guard, timed out, interrupted by a signal, exited nonzero without failed assertions, produced no result file, or uses a custom parser that reports neither `testFiles` nor a complete `testResults` list, the check is skipped because the filter may belong to that suite; such a run already fails or depends on that suite's own result.

With `--file`, reporters receive each suite's result after all selected suites finish, so a suite is never shown as passed before the check.

Custom parsers can return `testFiles` (the test files the framework ran) in their `ParseResult` to take part in the check.

Optional `testFiles` must be an array of strings. Optional `testResults` must be an array whose entries have string `file` paths. Invalid metadata is reported as an infrastructure error before filter evaluation or reporting.

### Path Prefix Resolution

Pass partial test file names and testfold resolves them to full paths:

```bash
testfold unit -- auth              # Resolves to tests/unit/auth.test.ts (if unique match)
testfold unit -- user-service      # Resolves to tests/unit/user-service.test.ts
```

Configure the search directory:

```typescript
export default {
  testsDir: './tests', // Default: './tests'
  // ...
} satisfies Config;
```

### Graceful Error Recovery

Even when tests crash or timeout, testfold attempts to parse partial results. Non-zero exit codes don't prevent result extraction.

A suite needs at least one passing test, either executed successfully or verified from history. Each command must exit successfully and produce a valid report. During incremental rediscovery, one file may report only skipped tests while another file supplies a verified pass. Testfold records the skips and checks the outcome across the suite. A nonzero exit, interruption, enforced timeout, unsuccessful parser result, Playwright global error, or empty/skipped-only run fails the suite and aggregate result. Partial assertion counts remain available; completion diagnostics do not add invented failed assertions. A normal failed-test report with a nonzero framework exit retains its original failed-test count.

Use `success` and the CLI exit code to decide whether a run passed. `failed: 0` and a 100% assertion pass rate can accompany an infrastructure failure; details appear in the suite failures, logs, and summary errors.

Vitest can exit with an unhandled error even when every test passed. The preset uses the reporter from the running Testfold installation, including inside nested workspaces. For manual configurations, load the same version of `testfold/vitest` before the JSON reporter. Both approaches report the error once as `Vitest Run Error`, alongside any actual module or hook failures. Testfold keeps the reported test outcomes, exits with code 2 and does not reuse the failed run. If Vitest returns a nonzero exit with a passing JSON report and no diagnostic, check the exit code and suite log in the completion error.

### Concurrent runs and retention

Two invocations can run different parts of the same suite at once. For example, in a POSIX shell with both filters matching tests, start both and record each exit code.

```sh
npx testfold unit -g login & login=$!
npx testfold unit -g checkout & checkout=$!
wait "$login" && echo "login passed" || echo "login failed"
wait "$checkout" && echo "checkout passed" || echo "checkout failed"
```

Each command gets `TESTFOLD_RUN_ID`, an absolute `TESTFOLD_RESULT_FILE` for its parser and a private `TESTFOLD_ARTIFACTS_DIR` for bundles, videos and screenshots. Use filenames for `resultFile` and `logFile`. Suite names must be distinct after lowercasing and replacing whitespace with hyphens. Put generated material inside the suite directory. Isolate shared application resources such as databases and ports separately.

The API returns `runId` and `runDir` from `await runner.run(['Unit'], { grep: 'login' })`. Use `onRunStart` or `beforeAll` for early access. Suite hooks receive the paths in `suite.env`. A custom reporter class receives the run's artifacts directory in its constructor. Keep reporter state local to the invocation.

Within one local working directory, config, environment and selected suite set, Testfold keeps the latest full success and the two most recent distinct successful selections. File filters, grep, inverse grep and pass-through arguments identify partial runs. Set `TESTFOLD_SELECTION` or the API option `selection` to a stable identifier for additional filtering performed by your command.

For each unresolved selection, Testfold keeps the first and latest unpinned failure. A successful retry of the same selection must pass the known failed tests to release their bundles. When several cases share a suite, file and name, all must pass and the group must contain at least as many cases as in the failed run. Give parameterized cases distinct names so Testfold can identify replacements. The successful run records the recovered IDs, exit codes and counts in `run.json`.

Custom parsers should return `testResults` with stable file and test names so a retry can prove recovery. If a partial report counts failed tests without listing them all in `testResults`, Testfold uses the named entries in `failures` even after a timeout or infrastructure error. Use zero failed assertions for a purely operational error.

Playwright names include the project identifier when available. Testfold uses the outcome for that project, so an unexpected pass of a test marked with `test.fail()` counts as a failure.

Use `TESTFOLD_KEEP=1 npx testfold` or `{ keep: true }` for release evidence or material you need to retain. Pinned runs and unresolved selections can accumulate. Cleanup runs at completion and skips unrecognized directories, active writers and uncertain ownership after interruption. It manages only local Testfold run directories. A caller reading a result after later runs have rotated it needs to pin it at launch.

### Agent-Friendly Output

When tests fail, the console reporter outputs:

- **Consolidated failures** — all failing tests across suites in one section
- **Re-run instructions** — suggestions for failed suites and files. To verify recovery, repeat the original suite selection, filters, arguments and environment.
- **Agent instructions block** — structured `=== AGENT INSTRUCTIONS ===` section with error patterns and suggested actions
- **JSON summary line** — `TESTFOLD_RESULT:{json}` as the last line of a completed console report
- **Coverage detection** — prints path to `coverage/` directory when present
- **Real-time progress** — emits `[SuiteName] … N tests` to stderr during long-running suites

Semantic exit codes: `0` = pass, `1` = test failures, `2` = infrastructure error, `3` = timeout.

Use `--dry-run` to preview resolved commands without execution.

## Development and releases

Node.js 22.18.0 and newer are supported. Local development is pinned to Node.js 24.20.0 through `.nvmrc` and `.node-version`, while `packageManager` pins npm 11.19.1. Install the locked dependencies and run the complete local gate:

```bash
npm ci --no-audit --no-fund
npm run verify
```

`npm run verify` checks types, lint, the forced full unit suite, integration behavior, real framework selection and retries, GitHub workflow contracts, and the exact npm candidate in an isolated consumer. Publishing is performed from an accepted GitHub Release asset through npm trusted publishing; it does not require an `NPM_TOKEN` repository secret.

See [CONTRIBUTING.md](https://github.com/witqq/testfold/blob/master/CONTRIBUTING.md) for development expectations and [docs/RELEASE.md](https://github.com/witqq/testfold/blob/master/docs/RELEASE.md) for the release procedure.

## Docs

- [Architecture](https://github.com/witqq/testfold/blob/master/docs/ARCHITECTURE.md)
- [Development](https://github.com/witqq/testfold/blob/master/docs/DEVELOPMENT.md)
- [Testing](https://github.com/witqq/testfold/blob/master/docs/TESTING.md)
- [Release runbook](https://github.com/witqq/testfold/blob/master/docs/RELEASE.md)
- [Changelog](https://github.com/witqq/testfold/blob/master/CHANGELOG.md)
- [Security policy](https://github.com/witqq/testfold/blob/master/SECURITY.md)

## License

[MIT](LICENSE)
