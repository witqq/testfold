# Testfold

Read [CONTRIBUTING.md](CONTRIBUTING.md) and [CLAUDE.md](CLAUDE.md) before changes. Work on a feature branch. Use npm scripts for tests and run `npm run verify` before a PR. Never publish a package as part of verification.

For framework changes read [Engine adapters](docs/ARCHITECTURE.md#engine-adapters) and [Testing](docs/TESTING.md). Run `npm run test:engines` against real frameworks. Check nested test names. Vitest filters use a different separator from the JSON reporter.

Give Playwright a private output directory for every invocation. Playwright clears its output before running and may resolve the default from an enclosing package. Never let it use the shared Testfold artifact root.

For browser coverage and Docker tests follow [Browser and Node coverage](docs/TESTING.md#browser-and-node-coverage). Use the private build and event mount, drain jobs before collection and verify the missing-event case.

When integrating a project, start with [Migrate a project](README.md#migrate-a-project). After building, `npm run test:selection` checks adapters, working-tree changes, retries, effects and interrupted runs. The full verify gate includes it. Docker coverage has its own command.

For CI history and Node file reads, start with [Share history between CI runners](README.md#share-history-between-ci-runners) and [CI history](docs/TESTING.md#ci-history). Check the installed CLI as well as engine reports. A framework can read modules for transformation before the test ever loads them. Verify that the same path read by application code still selects all readers.

For Vitest selection read [Select Vitest tests in a workspace](README.md#select-vitest-tests-in-a-workspace) and [Vitest selection](docs/TESTING.md#vitest-selection). Check both explicit JSON and the configured reporter. A second config evaluation can run project code during planning. Collect resolution from the running project and keep each suite's evidence separate.

For whole commands and reuse guards read [Index a whole command](README.md#index-a-whole-command). After building, run `npm run test:commands` and `npm run test:vitest-selection`. Check literal paths with brackets, mixed changes, partial reuse and the run after a rejected guard. A passing case alone cannot prove that a filtered CLI run succeeded. Check the exit code and reporter evidence.

Keep workspace conventions out of the input scanner. A name used for temporary data here can be a real input in another project. For changes to scan boundaries, check `npm run test:commands` and the export from a clean self-test. Use per-run artifacts for test output. An empty directory left in the project can invalidate the initial snapshot and prevent CI from exporting history.
