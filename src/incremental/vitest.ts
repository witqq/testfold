import type { Reporter, TestModule } from 'vitest/node';
// Place this reporter before the JSON reporter.
export default class Attempts implements Reporter {
  onTestRunEnd(modules: ReadonlyArray<TestModule>) {
    for (const mod of modules)
      for (const test of mod.children.allTests()) {
        const diagnostic = test.diagnostic();
        if (diagnostic) Object.assign(test.meta(), { testfoldRetries: diagnostic.retryCount });
      }
  }
}
