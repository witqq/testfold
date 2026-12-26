# Project Memory: testfold

## Project Type

Testfold is an npm package for running Jest, Playwright and custom test suites with isolated artifacts for each run.

## Tech Stack

- **Runtime:** Node.js 22.18.0+; repository default 24.20.0
- **Language:** TypeScript (strict mode)
- **Package Manager:** npm 11.19.1
- **Testing:** Jest 30
- **Validation:** Zod 4

## Источники паттернов

Модуль основан на наработках из:
- MCP Moira: `/Users/mike/WebstormProjects/mcp-moira-dev2/tests/scripts/`
- Claude Supervisor: `/Users/mike/WebstormProjects/claude-supervisor-dev/tests/scripts/`

## Git Rules

**FORBIDDEN:**
- Direct commits to `master` branch
- Amend commits in `master`

**ALWAYS:**
1. Create feature branch from master
2. Make commits in feature branch
3. Create PR
4. Merge via GitHub after approval

## Development

### Quick Start

```bash
npm ci
npm run dev
```

### Scripts

| Script                     | Purpose                                   |
| -------------------------- | ----------------------------------------- |
| `npm run dev`              | Watch mode for CLI                        |
| `npm run build`            | Build TypeScript                          |
| `npm test`                 | Run the unit suite through built Testfold |
| `npm run test:unit`        | Run Jest unit tests directly              |
| `npm run test:integration` | Run integration tests                     |
| `npm run lint`             | Run ESLint                                |
| `npm run format`           | Run Prettier                              |

## CLI Usage

These examples assume a consuming project with the named suites, files and reporters. Use `testfold` in npm scripts or `npx testfold` from the project root.

```bash
# Basic usage
testfold                              # Run all suites
testfold unit integration             # Run specific suites

# Options
testfold -c custom.config.ts          # Custom config
testfold -e staging                   # Environment
testfold -r json                      # Override reporter
testfold -r console,json,timing-text  # Multiple reporters
testfold -r ./my-reporter.ts          # Custom reporter from file
testfold -g "auth"                    # Filter by test name
testfold --grep-invert "slow"         # Exclude tests by pattern
testfold -f auth.test.ts              # Filter by file (a filter matching no test in any selected suite fails the run, exit 2)
testfold --dry-run                    # Preview commands without running
testfold --dry-run unit               # Preview only unit suite

# Pass-through to test framework
testfold -- --testNamePattern="auth"  # Args after -- passed to test command
testfold -- --verbose --coverage      # Multiple pass-through args

# Path prefix resolution (automatic)
testfold unit -- user                 # "user" resolved to tests/unit/user.test.ts
testfold unit -- auth                 # If unique match, resolved to full path
```

### Exit Codes

| Code | Meaning                                                                  |
| ---- | ------------------------------------------------------------------------ |
| 0    | All selected suites succeeded                                            |
| 1    | Test failure                                                             |
| 2    | Infrastructure error, including unmatched file filters or history errors |
| 3    | Suite timed out                                                          |

## Testing

### Run tests only via npm scripts

```bash
npm run build
npm test
npm run test:unit -- tests/unit/core/runner.test.ts
npm run test:integration
```

### Self-test artifacts

`npm test` uses the API and maps any failure to exit code 1. For a completed run, read the semantic exit code from the console report or `summary.json`. Use the reported `runDir` to locate this run under `test-results/runs/<runId>/`.

- `summary.json` contains the aggregate result and suite paths.
- `artifacts/suites/unit/unit.json` and `artifacts/suites/unit/unit.json.log` contain the Jest report and log.
- `artifacts/failures/unit/` contains individual Markdown failure reports.
- `artifacts/timing.json` contains test timings.

## Temporary Files

**ALWAYS use project temp directory:**
```bash
./claude-temp-files/script.ts
./claude-temp-files/analysis.json
```

**FORBIDDEN:**
```bash
/tmp/file.ts
./tmp/file.ts
```

## Architecture

```
src/
├── index.ts              # Public exports
├── config/               # Config loading & validation
├── core/                 # Runner, run artifacts, orchestrator, executor
├── parsers/              # Jest, Playwright, Custom parsers
├── reporters/            # Console, JSON, Markdown, Timing, Timing-Text, Text, Summary-Log, Custom reporters
├── utils/                # ANSI strip, file ops, sanitization, path resolver, progress formatter
└── cli/                  # CLI entry point
```

## Key Patterns

### Config Schema (Zod)

Use `src/config/schema.ts` for defaults and validation. Configure a nonempty `artifactsDir` and at least one suite. Use filenames without directory components for the suite name, `resultFile` and optional `logFile`. Result and log filenames must differ. Suite names must remain unique after Unicode normalization, lowercasing and replacing whitespace runs with hyphens.

Commands write their report to `TESTFOLD_RESULT_FILE` and additional files under `TESTFOLD_ARTIFACTS_DIR`. Each command also receives `TESTFOLD_RUN_ID`. See [Development Guide](docs/DEVELOPMENT.md#configure-suite-output) for Jest and Playwright examples.

### Parser Interface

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

### Custom Parser

For a command that writes JSON to stdout, redirect its report to the path supplied by Testfold.

```typescript
import type { Suite } from 'testfold';

const suite: Suite = {
  name: 'my-suite',
  type: 'custom',
  command: 'my-test-runner --json > "$TESTFOLD_RESULT_FILE"',
  resultFile: 'results.json',
  parser: './parsers/my-parser.ts',
};
```

Export a default class, default object or named `parser` implementing `Parser`. Use stable file and test names in `failures` and `testResults`. Return individual `passed` results on retries so Testfold can confirm recovery. Playwright test names include a project identifier when available.

### Reporter Interface

```typescript
interface Reporter {
  onStart(suites: Suite[]): void;
  onSuiteComplete(suite: Suite, result: SuiteResult): void;
  onComplete(results: AggregatedResults): Promise<void>;
}
```

The `onRunStart` option and `beforeAll` hook receive `{ runId, runDir }`. Suite hooks and reporters can read the command paths from `suite.env`. The aggregate result includes the run context. Custom reporter classes receive the run's `artifacts/` directory in their constructor. Keep mutable state local to each invocation.

### Available Reporters

Paths are relative to `runDir`.

| Reporter            | Output                                                              |
| ------------------- | ------------------------------------------------------------------- |
| `console`           | Terminal summary, failures, rerun commands and JSON status line     |
| `json`              | `summary.json` with run context, status, counts, paths and failures |
| `markdown-failures` | Per-test failure reports in `artifacts/failures/<suite>/`           |
| `timing`            | `artifacts/timing.json` with slowest tests sorted by duration       |
| `timing-text`       | `artifacts/<suite>-timing.txt` with slow tests and file grouping    |
| `text`              | Plain text in `artifacts/results.txt`                               |
| `summary-log`       | ANSI-free summary table in `artifacts/test-summary.log`             |
| Custom path         | Reporter loaded from a file such as `./my-reporter.ts`              |

## Run Behavior

### Graceful Error Recovery
Orchestrator attempts to parse test results even when executor returns non-zero exit code. Partial results extracted from failed runs.

Suite success requires zero process exit, valid successful parser output and executed passing tests. Nonzero exit, interruption, enforced timeout, parser-declared failure, empty/skipped-only execution and Playwright global errors prevent aggregate success. Completion diagnostics preserve assertion counts; use aggregate `success` and semantic `exitCode`, never a zero failed count alone.

### Environment Routing
Load environment-specific `.env` files via CLI flag `-e`. Supports static baseUrl or dynamic URL extraction via `urlExtractor` function.

### Run retention

Independent invocations can execute the same suite concurrently. Testfold locks history updates only. Projects manage shared resources such as databases and ports.

Each local working directory, config path, environment and selected suite set has a separate history. Testfold keeps the latest full success and two partial successes for distinct selections. A repeat success replaces the result for that selection. File filters, grep, inverse grep and pass-through arguments identify partial selections. Set `TESTFOLD_SELECTION` or `selection` for additional filters applied by the command.

Testfold retains the first and latest unresolved failure per selection. To release their artifacts, a successful retry of that selection must explicitly pass every known failed test. The successful run records recovered IDs, exit codes and totals in `run.json`. Pin evidence at launch with `TESTFOLD_KEEP=1` or `keep: true`. Cleanup skips pinned runs, unrecognized directories and potentially active writers.

### Path Prefix Resolution

Pass-through arguments that look like file prefixes are resolved to full paths. Single-match prefixes resolved automatically, multi-match kept unchanged.

## Agent-Friendly Features

### Semantic Exit Codes
Exit codes 0-3 instead of boolean. See exit codes table above. `ErrorCategory` on SuiteResult enables categorization.

### Dry-Run Mode
`--dry-run` prints resolved commands for each suite without execution.

### Consolidated Failure Summary
On failure, all failing tests across all suites shown in one section with suite name, test name, file path, truncated error.

### Re-Run Instructions

The console suggests failed suites and individual files when a suite has up to five distinct failing files. Repeat the original filters and environment to verify recovery for the same selection.

### Agent Instructions Block
`=== AGENT INSTRUCTIONS ===` delimited block with failure count, affected suites, top error patterns, suggested actions. Only on failure.

### JSON Summary Line

Before commands start, the CLI writes `TESTFOLD_RUN:{json}` to stderr with `runId` and `runDir`. After history is saved, the console reporter ends its output with `TESTFOLD_RESULT:{json}` containing those fields plus `success`, `passed`, `failed`, `skipped`, `duration` and `exitCode`. If the reporter is disabled or execution throws, use the CLI exit code.

### Coverage Detection
Checks for `coverage/` directory in project root. Prints path when found.

### Real-Time Progress
Orchestrator streams executor output through progress formatter. Emits `[SuiteName] … N tests (X passed, Y failed) Ns` to stderr every 10 tests. Supports Jest and Playwright patterns.
