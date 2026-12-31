import { resolve } from 'node:path';
import type { Reporter, TestModule } from 'vitest/node';

// Place this reporter before JSON. Assertion statuses alone cannot distinguish
// a failed assertion from one combined with a failed nested teardown.
export default class Attempts implements Reporter {
  onTestRunEnd(modules: ReadonlyArray<TestModule>, errors: readonly unknown[] = []) {
    for (const mod of modules) {
      const config = mod.project.config;
      const directory = resolve(config.root, config.dir || '.');
      const failed =
        errors.length > 0 ||
        mod.errors().length > 0 ||
        [...mod.children.allSuites()].some((suite) => suite.errors().length > 0);
      for (const test of mod.children.allTests()) {
        Object.assign(test.meta(), {
          testfoldAttempts: test.attempts().map((a) => a.state),
          testfoldVitest: { directory, failed },
        });
      }
    }
  }
}
