# Development Guide

## Prerequisites

- Node.js 22.18.0+
- npm 10+

## Setup

```bash
git clone https://github.com/witqq/testfold.git
cd testfold
npm ci --no-audit --no-fund
npm run build
```

## Development Workflow

### Watch mode

```bash
npm run dev
```

Runs `tsx watch src/cli/index.ts` for hot reload during development. Use `npm run dev -- --full` to force a full run. Build first because some repository tests invoke the compiled CLI. The source CLI loads its file observer directly from source through `tsx`. The installed CLI loads the compiled observer.

### Build

```bash
npm run build
```

Compiles TypeScript to `dist/`.

### Scripts

| Script                     | Description                                     |
| -------------------------- | ----------------------------------------------- |
| `npm run dev`              | Watch mode for CLI development                  |
| `npm run build`            | Build TypeScript                                |
| `npm test`                 | Run the self-hosted unit suite through Testfold |
| `npm run test:unit`        | Run the Jest unit suite directly                |
| `npm run test:integration` | Run repository integration tests                |
| `npm run typecheck`        | Check strict TypeScript without emitting files  |
| `npm run lint`             | Run ESLint                                      |
| `npm run format`           | Format code with Prettier                       |
| `npm run format:check`     | Check formatting                                |
| `npm run check:workflows`  | Validate GitHub Actions release contracts       |
| `npm run pack:check`       | Build and inspect an isolated npm candidate     |
| `npm run verify`           | Run the complete local release gate             |

## Project Structure

```
src/
├── index.ts              # Public exports
├── config/               # Configuration loading and validation
│   ├── types.ts          # TypeScript types
│   ├── schema.ts         # Zod schemas
│   ├── loader.ts         # Config file loader
│   └── index.ts          # Exports
├── core/                 # Core runner logic
│   ├── runner.ts         # TestRunner class
│   ├── run-artifacts.ts  # Run directories, suite paths and history retention
│   ├── orchestrator.ts   # Suite orchestration
│   ├── executor.ts       # Command execution
│   └── index.ts          # Exports
├── parsers/              # Test result parsers
│   ├── types.ts          # Parser interfaces
│   ├── jest.ts           # Jest JSON parser
│   ├── playwright.ts     # Playwright JSON parser
│   └── index.ts          # Exports
├── reporters/            # Output reporters
│   ├── types.ts          # Reporter interfaces
│   ├── console.ts        # Console reporter
│   ├── json.ts           # JSON summary reporter
│   ├── markdown.ts       # Failure markdown reporter
│   └── index.ts          # Exports
├── utils/                # Utilities
│   ├── ansi.ts           # ANSI code stripping
│   ├── sanitize.ts       # Filename sanitization
│   ├── files.ts          # File operations
│   └── index.ts          # Exports
└── cli/                  # CLI entry point
    ├── index.ts          # Main entry
    └── args.ts           # Argument parsing
```

## Testing During Development

Run the smallest relevant suite while developing, then the complete gate before handoff:

```bash
npm run test:unit
npm run test:integration
npm run verify
```

## Local package testing

```bash
npm run pack:check
```

The package check creates a tarball below `test-results/package/`, installs that exact file in a clean isolated consumer, and verifies package metadata, ESM imports, TypeScript declarations, and the CLI. It does not use the published registry version or a global link.

## Migration from Local Test Scripts

To replace a local test script, install Testfold in the consuming project. Keep the test frameworks and their configuration in that project.

### Install Testfold

```bash
npm install --save-dev testfold
```

### Configure suite output

Create `test-runner.config.ts` in the project root. Keep the suites you use. These commands assume a POSIX shell.

```typescript
import type { Config } from 'testfold';

const config: Config = {
  artifactsDir: './test-results',
  reporters: ['console', 'json', 'markdown-failures'],
  suites: [
    {
      name: 'Unit',
      type: 'jest',
      command:
        'node --experimental-vm-modules node_modules/jest/bin/jest.js --json --outputFile "$TESTFOLD_RESULT_FILE"',
      resultFile: 'unit.json',
    },
    {
      name: 'E2E',
      type: 'playwright',
      command:
        'npx playwright test --reporter=json --output="$TESTFOLD_ARTIFACTS_DIR/playwright" > "$TESTFOLD_RESULT_FILE"',
      resultFile: 'playwright-report.json',
    },
  ],
};

export default config;
```

Use distinct filenames for `resultFile` and `logFile`, without directory components. The log defaults to the result filename with `.log` appended. Suite names must be valid filenames and remain unique after Unicode normalization, lowercasing and replacing whitespace runs with hyphens.

Testfold gives each command a `TESTFOLD_RUN_ID`, an absolute `TESTFOLD_RESULT_FILE` for the parser and a suite directory in `TESTFOLD_ARTIFACTS_DIR`. Put bundles, screenshots and videos under that directory. Separate invocations can run the same suite concurrently. Your project must isolate any other shared resources, such as ports or databases.

### Update the npm script

```json
{
  "scripts": {
    "test": "testfold"
  }
}
```

Run `npm test` for all configured suites or `npm test -- unit` for the Jest suite above. Before execution, the CLI writes `TESTFOLD_RUN:` followed by JSON containing `runId` and the absolute `runDir` to stderr.

If your project needs a JavaScript wrapper, use the API in an ES module. The `onRunStart` callback exposes the same location before the commands run.

```javascript
import { TestRunner } from 'testfold';

const runner = await TestRunner.fromConfigFile();
const results = await runner.run(undefined, {
  onRunStart: ({ runId, runDir }) => console.error(runId, runDir),
});
process.exitCode = results.exitCode;
```

### Find and retain evidence

Use the reported `runDir` to open `test-results/runs/<runId>/`. With the configuration above, look for these files relative to that directory.

- `summary.json` contains the aggregate `success` and `exitCode`, counts and suite paths. Check the status even if the failure count is zero.
- `artifacts/suites/unit/unit.json` and `artifacts/suites/unit/unit.json.log` contain the Jest report and command log.
- `artifacts/suites/e2e/playwright-report.json` contains the Playwright report. Playwright writes its test output under `artifacts/suites/e2e/playwright/`.
- `artifacts/failures/<suite>/` contains Markdown reports for failures.

Testfold keeps separate histories by local working directory, config path, environment and selected suite set. Each history retains the latest full success. Partial runs share two slots for the most recent distinct successful selections. A repeat success replaces the result for that selection.

File filters, grep, inverse grep and arguments after `--` count as partial selections. For filters applied inside your command, supply a stable `TESTFOLD_SELECTION` value or the API option `selection`. This label identifies the selection for retention. Your command still applies the filter.

Testfold keeps the first and latest unresolved failure for each selection. A successful rerun of that same selection must explicitly pass all known failed tests. Missing and skipped tests leave the failures unresolved. The successful run records recovered run IDs, exit codes and totals in `run.json`.

Use `TESTFOLD_KEEP=1 npm test` or `{ keep: true }` at launch to preserve a run and its links across future cleanups. Pinned runs and unresolved selections can accumulate. Cleanup at completion can reclaim interrupted runs once their processes have stopped. It skips unrecognized directories and runs whose writers may still be active.

## Contribution and release contracts

- Work on a feature branch; do not commit directly to `master`.
- Keep TypeScript strict and run ESLint on source, tests, and release-support scripts.
- Use Prettier for files you change; repository-wide legacy formatting is not rewritten as part of unrelated work.
- Do not commit `dist/`, test results, npm candidates, caches, or Moira workspaces.
- Follow [../CONTRIBUTING.md](../CONTRIBUTING.md) for contributions and [RELEASE.md](RELEASE.md) for releases.

Pushes, pull requests, tags, GitHub Releases, and npm publication are separate operator actions.

### Vitest

Use `type: 'vitest'` with Vitest 5. Its JSON output uses the Jest parser. Put the Testfold reporter before JSON to include native retry counts. The reporter reads `test.attempts()` and adds ordered `testfoldAttempts` statuses to assertion metadata. Preserve `testfoldVitest` too. It carries the discovery directory and a failure flag for module, nested suite and unhandled errors. An empty message cannot prove a successful teardown.

```ts
import { defineConfig } from 'vitest/config';
import Attempts from 'testfold/vitest';

export default defineConfig({
  test: {
    reporters: [new Attempts(), ['json', { outputFile: process.env.TESTFOLD_RESULT_FILE }]],
  },
});
```

Run this configuration with `vitest run`. Keep the JSON reporter's metadata enabled. Testfold treats missing retry counts as unknown. To check the adapter contracts in the Testfold repository, run `npm run test:engines`.
