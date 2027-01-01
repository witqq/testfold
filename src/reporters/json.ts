/**
 * JSON Reporter - writes summary.json
 */

import { writeFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { reuseSummary } from './reuse.js';
import type { Reporter } from './types.js';
import type { AggregatedResults, Suite, SuiteResult } from '../config/types.js';

export class JsonReporter implements Reporter {
  constructor(private outputPath: string) {}

  onStart(_suites: Suite[]): void {
    // Nothing to do
  }

  onSuiteComplete(_suite: Suite, _result: SuiteResult): void {
    // Nothing to do
  }

  async onComplete(results: AggregatedResults): Promise<void> {
    await mkdir(dirname(this.outputPath), { recursive: true });

    const failedTests: string[] = [];
    const errors: string[] = [];

    for (const suite of results.suites) {
      for (const failure of suite.failures) {
        failedTests.push(failure.testName);
        if (failure.error) {
          errors.push(failure.error);
        }
      }
    }

    const { reused, retainedSkips } = reuseSummary(results);
    const output = {
      reused,
      retainedSkips,
      runId: results.runId,
      runDir: results.runDir,
      timestamp: new Date().toISOString(),
      success: results.success,
      exitCode: results.exitCode,
      passRate: results.passRate,
      totals: results.totals,
      failedTests,
      errors,
      suites: results.suites.map((s) => ({
        name: s.name,
        selection: s.selection,
        errorCategory: s.errorCategory,
        processes: s.processes,
        filteredOut: s.filteredOut,
        testFiles: s.testFiles,
        passed: s.passed,
        failed: s.failed,
        skipped: s.skipped,
        duration: s.duration,
        success: s.success,
        resultFile: s.resultFile,
        logFile: s.logFile,
        testResults: s.testResults?.map((t) => ({
          name: t.name,
          file: t.file,
          status: t.status,
          duration: t.duration,
          error: t.error,
        })),
      })),
    };

    await writeFile(this.outputPath, JSON.stringify(output, null, 2));
  }
}
