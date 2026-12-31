# Testfold

Read [CONTRIBUTING.md](CONTRIBUTING.md) and [CLAUDE.md](CLAUDE.md) before changes. Work on a feature branch. Use npm scripts for tests and run `npm run verify` before a PR. Never publish a package as part of verification.

For framework changes read [Engine adapters](docs/ARCHITECTURE.md#engine-adapters) and [Testing](docs/TESTING.md). Run `npm run test:engines` against real frameworks. Check nested test names. Vitest filters use a different separator from the JSON reporter.

Give Playwright a private output directory for every invocation. Playwright clears its output before running and may resolve the default from an enclosing package. Never let it use the shared Testfold artifact root.

For browser coverage and Docker tests follow [Browser and Node coverage](docs/TESTING.md#browser-and-node-coverage). Use the private build and event mount, drain jobs before collection and verify the missing-event case.
