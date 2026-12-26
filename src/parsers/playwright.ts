/**
 * Playwright JSON Result Parser
 */

import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import type { Parser, ParseResult, TestResult } from './types.js';
import type { FailureDetail } from '../config/types.js';

interface PlaywrightResult {
  config?: { rootDir?: string };
  errors?: Array<{ message?: string; stack?: string }>;
  suites: PlaywrightSuite[];
  stats: {
    startTime: string;
    duration: number;
    expected: number;
    unexpected: number;
    skipped: number;
    flaky: number;
  };
}

interface PlaywrightSuite {
  title: string;
  file: string;
  specs: PlaywrightSpec[];
  suites?: PlaywrightSuite[];
}

interface PlaywrightSpec {
  title: string;
  ok: boolean;
  tests: PlaywrightTest[];
}

interface PlaywrightTest {
  status?: 'expected' | 'unexpected' | 'flaky' | 'skipped';
  projectId?: string;
  projectName?: string;
  title: string;
  results: PlaywrightTestResult[];
}

interface PlaywrightTestResult {
  status: 'passed' | 'failed' | 'timedOut' | 'skipped';
  duration: number;
  error?: {
    message: string;
    stack?: string;
  };
  errors?: Array<{ message: string; stack?: string }>;
  stdout?: Array<{ text?: string }>;
  stderr?: Array<{ text?: string }>;
  attachments?: Array<{ name: string; path: string }>;
}

export class PlaywrightParser implements Parser {
  async parse(jsonPath: string, logPath?: string): Promise<ParseResult> {
    const jsonExists = existsSync(jsonPath);
    let content = '';

    if (jsonExists) {
      content = (await readFile(jsonPath, 'utf-8')).trim();
    }

    if (!jsonExists || content === '') {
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

    let data: PlaywrightResult;
    try {
      data = JSON.parse(content) as PlaywrightResult;
    } catch {
      // Corrupted/truncated JSON — try crash detection from log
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
            testName: 'Result Parse Error',
            filePath: jsonPath,
            error: 'JSON result file is corrupted or truncated',
          },
        ],
      };
    }

    const failures: FailureDetail[] = [];
    const testResults: TestResult[] = [];

    if (data.errors !== undefined && !Array.isArray(data.errors)) {
      throw new Error('Playwright global errors must be an array');
    }
    for (const error of data.errors ?? []) {
      failures.push({
        testName: 'Playwright Global Error',
        filePath: '',
        error: error.message ?? 'Playwright reported a global error',
        stack: error.stack,
      });
    }

    this.collectResults(data.suites, '', failures, testResults);

    return {
      // Playwright reports tests that passed only after a retry under `flaky`,
      // not `expected`. They are still terminally successful tests and must be
      // included in the passed/total counts; otherwise summary totals silently
      // lose executed specs while collectResults correctly marks them passed.
      passed: data.stats.expected + data.stats.flaky,
      failed: data.stats.unexpected,
      skipped: data.stats.skipped,
      duration: data.stats.duration,
      success: data.stats.unexpected === 0 && (data.errors?.length ?? 0) === 0,
      ...((data.errors?.length ?? 0) > 0 ? { errorCategory: 'infra_error' as const } : {}),
      failures,
      testResults,
      testFiles: this.collectTestFiles(data.suites, data.config?.rootDir),
    };
  }

  /**
   * Playwright reports spec files relative to its rootDir. Resolve them so they
   * can be compared with the paths requested through `--file`.
   */
  private collectTestFiles(suites: PlaywrightSuite[], rootDir?: string): string[] {
    const files = new Set<string>();
    const visit = (items: PlaywrightSuite[]) => {
      for (const suite of items) {
        if (suite.file) {
          files.add(rootDir && !isAbsolute(suite.file) ? resolve(rootDir, suite.file) : suite.file);
        }
        if (suite.suites) visit(suite.suites);
      }
    };
    visit(suites);
    return [...files];
  }

  private collectResults(
    suites: PlaywrightSuite[],
    parentTitle: string,
    failures: FailureDetail[],
    testResults: TestResult[],
  ): void {
    for (const suite of suites) {
      const suiteTitle = parentTitle ? `${parentTitle} > ${suite.title}` : suite.title;

      for (const spec of suite.specs) {
        for (const test of spec.tests) {
          // Playwright judges the outcome against the expected status, including test.fail().
          const lastResult = test.results[test.results.length - 1];
          if (!lastResult) continue;

          const project = test.projectId || test.projectName;
          const fullName = `${project ? '[' + project + '] ' : ''}${suiteTitle} > ${spec.title}`;
          const outcome = test.status ?? lastResult.status;
          const status =
            outcome === 'expected' || outcome === 'flaky' || outcome === 'passed'
              ? 'passed'
              : outcome === 'skipped'
                ? 'skipped'
                : 'failed';

          testResults.push({
            name: fullName,
            file: suite.file,
            status,
            duration: lastResult.duration,
          });

          if (status === 'failed') {
            const error =
              lastResult.error?.message ||
              lastResult.errors?.map((e) => e.message).join('\n') ||
              (lastResult.status === 'passed' ? 'Test passed unexpectedly' : 'Unknown error');

            const stack =
              lastResult.error?.stack || lastResult.errors?.map((e) => e.stack).join('\n');

            // Collect stdout/stderr/attachments from all results (all retry attempts)
            const allStdout: string[] = [];
            const allStderr: string[] = [];
            const allAttachments: Array<{ name: string; path: string }> = [];

            for (const result of test.results) {
              if (result.stdout) {
                for (const s of result.stdout) {
                  if (s.text) allStdout.push(s.text);
                }
              }
              if (result.stderr) {
                for (const s of result.stderr) {
                  if (s.text) allStderr.push(s.text);
                }
              }
              if (result.attachments) {
                for (const a of result.attachments) {
                  allAttachments.push({ name: a.name, path: a.path });
                }
              }
            }

            failures.push({
              testName: fullName,
              filePath: suite.file,
              error,
              stack,
              stdout: allStdout.length > 0 ? allStdout.join('\n') : undefined,
              stderr: allStderr.length > 0 ? allStderr.join('\n') : undefined,
              attachments: allAttachments.length > 0 ? allAttachments : undefined,
              duration: lastResult.duration,
            });
          }
        }
      }

      // Recurse into nested suites
      if (suite.suites) {
        this.collectResults(suite.suites, suiteTitle, failures, testResults);
      }
    }
  }

  private detectFrameworkCrash(log: string): boolean {
    const errorPatterns = [
      'Error:',
      'ReferenceError',
      'SyntaxError',
      'TypeError',
      'Timed out',
      'ECONNREFUSED',
      'globalSetup',
      'failed to run',
      'Cannot find module',
    ];
    return errorPatterns.some((pattern) => log.includes(pattern));
  }

  private extractErrorSnippet(log: string, lines = 10): string {
    const logLines = log.split('\n');
    const errorIndex = logLines.findIndex(
      (line) =>
        line.includes('Error:') ||
        line.includes('failed') ||
        line.includes('Cannot find') ||
        line.includes('globalSetup'),
    );

    if (errorIndex === -1) {
      return logLines.slice(0, lines).join('\n');
    }

    const start = Math.max(0, errorIndex - 2);
    const end = Math.min(logLines.length, errorIndex + lines);
    return logLines.slice(start, end).join('\n');
  }
}
