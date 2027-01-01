import { resolve } from 'node:path';
import Dependencies from './vite.js';
import type { Reporter, TestModule } from 'vitest/node';

// Place this reporter before JSON. Assertion statuses alone cannot distinguish
// a failed assertion from one combined with a failed nested teardown.
export default class Attempts implements Reporter {
  onTestRunEnd(modules: ReadonlyArray<TestModule>, errors: readonly unknown[] = []) {
    new Dependencies().onTestRunEnd(modules);
    for (const mod of modules) {
      const config = mod.project.config;
      const directory = resolve(config.dir || config.root);
      const failed =
        errors.length > 0 ||
        mod.errors().length > 0 ||
        [...mod.children.allSuites()].some((suite) => suite.errors().length > 0);
      for (const test of mod.children.allTests()) {
        Object.assign(test.meta(), {
          // Vitest 5.0 has lifecycle metadata but no attempt list. Leave
          // attempts unknown so the adapter cannot authorize another retry.
          testfoldAttempts: test.attempts?.().map((a) => a.state),
          testfoldVitest: { directory, failed, freshTransforms: config.fsModuleCache === false },
        });
      }
    }
  }
}
