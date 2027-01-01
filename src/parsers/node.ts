import { readFile } from 'node:fs/promises';
import type { TestEvent } from 'node:test/reporters';
import type { ParseResult, TestResult } from './types.js';

// The built-in runner emits start and terminal events in presentation order.
// Keep titles from the nesting stack, including on Node 22 without parent IDs.
export default async function* report(events: AsyncIterable<TestEvent>) {
  const parents: string[] = [];
  const tests: TestResult[] = [];
  const failures: ParseResult['failures'] = [];
  let infrastructure = false;
  let summary;
  let registered = 0;
  const files = new Set<string>();
  const empty = new Set<string>();
  const filtered = process.execArgv.some((arg) => /^--test-(name|skip)-pattern(?:=|$)/.test(arg));
  let synthetic = 0;
  for await (const event of events) {
    if (event.type === 'test:summary') {
      if (event.data.file) {
        files.add(event.data.file);
        registered += event.data.counts.tests;
        if (filtered && event.data.success && event.data.counts.tests === 0)
          empty.add(event.data.file);
      } else summary = event.data;
    }
    if (event.type === 'test:start') parents[event.data.nesting] = event.data.name;
    if (event.type !== 'test:pass' && event.type !== 'test:fail') continue;
    const t = event.data;
    const file = t.file ?? '';
    // A filtered file with zero matches reports its own summary before the
    // parent emits a synthetic file pass. Never discard errors or real tests.
    if (event.type === 'test:pass' && t.nesting === 0 && empty.delete(file)) {
      synthetic++;
      continue;
    }
    const name = [...parents.slice(0, t.nesting), t.name].join(' > ');
    const error =
      'error' in t.details ? (t.details.error as Error & { failureType?: string }) : undefined;
    const skipped = !!(t.skip || t.todo);
    if (error && !skipped && error.failureType !== 'subtestsFailed') {
      if (error.failureType !== 'testCodeFailure') infrastructure = true;
      failures.push({ filePath: file, testName: name, error: error.message });
    }
    if (t.details.type === 'suite') continue;
    tests.push({
      name,
      file,
      duration: t.details.duration_ms,
      status: skipped ? 'skipped' : event.type === 'test:fail' ? 'failed' : 'passed',
    });
  }
  if (!summary) throw Error('Missing final Node test summary');
  // Node emits a synthetic pass for an empty file or a pattern with no matches.
  // Only individual file summaries count registered tests.
  if (
    summary.counts.tests !== tests.length + synthetic ||
    registered !== tests.length ||
    (!tests.length && !synthetic)
  ) {
    yield JSON.stringify({
      success: false,
      passed: 0,
      failed: 0,
      skipped: 0,
      duration: summary.duration_ms,
      errorCategory: 'infra_error',
      failures: [
        {
          filePath: '',
          testName: 'Node inventory',
          error: 'Empty test file, unmatched filter or missing Node test summary',
        },
      ],
    });
    return;
  }
  const { passed, skipped, todo, cancelled } = summary.counts;
  const failed = tests.filter((t) => t.status === 'failed').length;
  const result: ParseResult = {
    filteredOut: filtered && !tests.length && synthetic > 0,
    passed: passed - synthetic,
    failed,
    skipped: skipped + todo,
    duration: summary.duration_ms,
    success: summary.success,
    failures,
    testResults: tests,
    testFiles: [...files],
    errorCategory: infrastructure || cancelled ? 'infra_error' : failed ? 'test_failure' : 'none',
  };
  yield JSON.stringify(result);
}

export const nodeParser = {
  async parse(file: string): Promise<ParseResult> {
    return JSON.parse(await readFile(file, 'utf8'));
  },
};
