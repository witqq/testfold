import { resolve } from 'node:path';
import Dependencies from './vite.js';
import type { Reporter, TestModule } from 'vitest/node';

// Copy only the diagnostic, never arbitrary properties of a thrown object.
function describe(error: unknown) {
  if (typeof error === 'string' && error.trim()) return error;
  if (error && typeof error === 'object') {
    const { name, message, stack } = error as {
      name?: unknown;
      message?: unknown;
      stack?: unknown;
    };
    if (typeof stack === 'string' && stack.trim()) return stack;
    if (typeof message === 'string' && message.trim())
      return typeof name === 'string' ? name + ': ' + message : message;
  }
  return 'Unhandled Vitest error without a message';
}

// Place this reporter before JSON. Assertion statuses alone cannot distinguish
// a failed assertion from one combined with a failed nested teardown.
export default class Attempts implements Reporter {
  onTestRunEnd(modules: ReadonlyArray<TestModule>, errors: readonly unknown[] = []) {
    new Dependencies().onTestRunEnd(modules);
    // Vitest JSON has no run-level metadata. Carry this once, independently
    // of the assertion status and the lifecycle status of the hosting module.
    let runError = errors.length ? errors.map(describe).join('\n\n') : undefined;
    for (const mod of modules) {
      const config = mod.project.config;
      const directory = resolve(config.dir || config.root);
      const failed =
        mod.errors().length > 0 ||
        [...mod.children.allSuites()].some((suite) => suite.errors().length > 0);
      for (const test of mod.children.allTests()) {
        Object.assign(test.meta(), {
          // Vitest 5.0 has lifecycle metadata but no attempt list. Leave
          // attempts unknown so the adapter cannot authorize another retry.
          testfoldAttempts: test.attempts?.().map((a) => a.state),
          testfoldVitest: {
            directory,
            failed,
            freshTransforms: config.fsModuleCache === false,
            runError,
          },
        });
        runError = undefined;
      }
    }
    // No assertion could carry the diagnostic. Keep it in the command log.
    if (runError) console.error(runError);
  }
}
