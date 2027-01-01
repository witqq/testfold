/**
 * Jest JSON Result Parser
 */

import { isAbsolute } from 'node:path';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import type { Parser, ParseResult, TestResult } from './types.js';
import type { FailureDetail } from '../config/types.js';
import { stripAnsi } from '../utils/ansi.js';

interface JestResult {
  numPassedTests: number;
  numFailedTests: number;
  numFailedTestSuites: number;
  numPendingTests: number;
  numTotalTests: number;
  success: boolean;
  testResults: JestTestFileResult[];
}

interface JestTestFileResult {
  name: string;
  status: 'passed' | 'failed';
  message: string;
  assertionResults: JestAssertionResult[];
  startTime: number;
  endTime: number;
}

interface JestAssertionResult {
  ancestorTitles: string[];
  title: string;
  status: 'passed' | 'failed' | 'pending';
  duration: number | null;
  failureMessages: string[];
  meta?: {
    testfoldVitest?: {
      directory: string;
      failed: boolean;
      freshTransforms?: boolean;
      runError?: string;
    };
  };
}

export class JestParser implements Parser {
  constructor(
    private readonly vitest = false,
    private readonly verifyFiles = false,
    private readonly requireFreshTransforms = false,
  ) {}
  async parse(jsonPath: string, logPath?: string): Promise<ParseResult> {
    if (!existsSync(jsonPath)) {
      // Check if framework crashed by looking at log
      if (logPath && existsSync(logPath)) {
        const log = await readFile(logPath, 'utf-8');
        if (this.detectFrameworkCrash(log)) {
          return {
            passed: 0,
            failed: 1,
            skipped: 0,
            duration: 0,
            success: false,
            errorCategory: 'infra_error',
            failures: [
              {
                testName: 'Framework Crash',
                filePath: '',
                error: this.extractErrorSnippet(log),
              },
            ],
          };
        }
      }

      return {
        passed: 0,
        failed: 1,
        skipped: 0,
        duration: 0,
        success: false,
        errorCategory: 'infra_error',
        failures: [
          {
            testName: 'Missing Result File',
            filePath: jsonPath,
            error: 'The test framework did not create its configured JSON result file',
          },
        ],
      };
    }

    const content = await readFile(jsonPath, 'utf-8');
    const data = JSON.parse(content) as JestResult;
    const executionLog = logPath && existsSync(logPath) ? await readFile(logPath, 'utf-8') : '';

    const failures: FailureDetail[] = [];
    const testResults: TestResult[] = [];
    let totalDuration = 0;

    let runError: string | undefined;
    let crashedSuites = 0;
    const fileDirectories: Record<string, string[]> = Object.create(null);

    for (const fileResult of data.testResults) {
      const fileDuration = fileResult.endTime - fileResult.startTime;
      totalDuration += fileDuration;

      // A hook or collection failure can coexist with completed assertions.
      const failedAssertion = fileResult.assertionResults.filter(
        (t) => t.status === 'failed',
      ).length;
      const evidence = this.vitest
        ? fileResult.assertionResults[0]?.meta?.testfoldVitest
        : undefined;
      const verified =
        evidence &&
        typeof evidence.directory === 'string' &&
        isAbsolute(evidence.directory) &&
        typeof evidence.failed === 'boolean';
      const stale = this.requireFreshTransforms && evidence?.freshTransforms !== true;
      if (verified) (fileDirectories[fileResult.name] ??= []).push(evidence.directory);
      const headings: string[] = stripAnsi(fileResult.message ?? '').match(/^ {2}● .*$/gmu) ?? [];
      const lifecycleFailure =
        headings.length > failedAssertion && headings.includes('  ● Test suite failed to run');

      if (
        stale ||
        (fileResult.status === 'failed' && !failedAssertion) ||
        lifecycleFailure ||
        (this.vitest &&
          (evidence?.failed || ((failedAssertion || this.verifyFiles) && !verified))) ||
        ((this.vitest || !failedAssertion) && !!fileResult.message?.trim())
      ) {
        crashedSuites++;
        failures.push({
          testName: 'Test Suite Crash',
          filePath: fileResult.name,
          error: stale
            ? 'Cannot verify fresh Vitest transforms. Disable fsModuleCache and load the current testfold/vitest reporter before JSON.'
            : this.vitest && !verified && !fileResult.message?.trim()
              ? 'Missing Vitest evidence. Load testfold/vitest before JSON.'
              : this.crashMessage(fileResult.message, executionLog),
        });
      }

      for (const assertion of fileResult.assertionResults) {
        if (this.vitest) runError ??= assertion.meta?.testfoldVitest?.runError;
        const fullName = [...assertion.ancestorTitles, assertion.title].join(' > ');

        testResults.push({
          name: fullName,
          file: fileResult.name,
          status: assertion.status === 'pending' ? 'skipped' : assertion.status,
          duration: assertion.duration ?? 0,
        });

        if (assertion.status === 'failed') {
          failures.push({
            testName: fullName,
            filePath: fileResult.name,
            error: assertion.failureMessages.join('\n\n'),
            duration: assertion.duration ?? undefined,
          });
        }
      }
    }

    if (runError) failures.unshift({ testName: 'Vitest Run Error', filePath: '', error: runError });
    return {
      passed: data.numPassedTests,
      failed: data.numFailedTests + crashedSuites,
      skipped: data.numPendingTests,
      duration: totalDuration,
      success: data.success && crashedSuites === 0 && !runError,
      ...(crashedSuites > 0 || runError ? { errorCategory: 'infra_error' as const } : {}),
      failures,
      testResults,
      ...(this.vitest ? { fileDirectories } : {}),
      testFiles: data.testResults.map((fileResult) => fileResult.name),
    };
  }

  private crashMessage(message: string, log: string): string {
    const normalized = stripAnsi(message)
      .replace(/^\s*●\s*Test suite failed to run\s*/u, '')
      .trim();
    if (normalized) return message;
    if (log) return this.extractErrorSnippet(stripAnsi(log), 20);
    return 'Test suite failed to run without a reported root cause';
  }

  private detectFrameworkCrash(log: string): boolean {
    const errorPatterns = [
      'Error:',
      'ReferenceError',
      'SyntaxError',
      'TypeError',
      'failed to run',
      'Timed out',
      'ECONNREFUSED',
      'Cannot find module',
    ];
    return errorPatterns.some((pattern) => log.includes(pattern));
  }

  private extractErrorSnippet(log: string, lines = 10): string {
    const logLines = log.split('\n');
    const errorIndex = logLines.findIndex(
      (line) => line.includes('Error:') || line.includes('failed') || line.includes('Cannot find'),
    );

    if (errorIndex === -1) {
      return logLines.slice(0, lines).join('\n');
    }

    const start = Math.max(0, errorIndex - 2);
    const end = Math.min(logLines.length, errorIndex + lines);
    return logLines.slice(start, end).join('\n');
  }
}
