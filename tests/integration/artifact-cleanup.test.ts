import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { TestRunner } from '../../src/core/runner.js';
import { setupTestEnvironment, type TestEnvironment } from '../helpers/test-environment.js';

describe('retention of command artifacts', () => {
  let environment: TestEnvironment;
  let root: string;
  let runner: TestRunner;
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.TESTFOLD_KEEP;
    delete process.env.TESTFOLD_SELECTION;
    environment = setupTestEnvironment('retention-' + process.pid);
    const cwd = resolve(environment.tempDir);
    root = join(cwd, 'test-results');
    writeFileSync(
      join(cwd, 'suite.mjs'),
      `import { copyFileSync, writeFileSync } from 'node:fs';
       import { join } from 'node:path';
       const { TESTFOLD_RUN_ID, TESTFOLD_RESULT_FILE, TESTFOLD_ARTIFACTS_DIR } = process.env;
       copyFileSync('fixture.json', TESTFOLD_RESULT_FILE);
       const capture = join(TESTFOLD_ARTIFACTS_DIR, 'capture.png');
       writeFileSync(capture, TESTFOLD_RUN_ID);
       writeFileSync('capture-path', capture);`,
    );
    runner = new TestRunner(
      {
        artifactsDir: 'test-results',
        reporters: ['json'],
        suites: ['unit', 'integration'].map((name) => ({
          name,
          type: 'jest',
          command: 'node suite.mjs',
          resultFile: name + '.json',
        })),
      },
      cwd,
    );
  });

  afterEach(() => {
    process.env = originalEnv;
    environment.cleanup();
  });

  async function run(grep?: string, fail = false, suite = 'unit', retry?: 'passed' | 'pending') {
    copyFileSync(
      resolve('tests/fixtures/jest', fail ? 'failures.json' : 'success.json'),
      join(environment.tempDir, 'fixture.json'),
    );
    if (retry) {
      const path = join(environment.tempDir, 'fixture.json');
      const report = JSON.parse(readFileSync(resolve('tests/fixtures/jest/failures.json'), 'utf8'));
      for (const file of report.testResults) {
        file.status = 'passed';
        for (const test of file.assertionResults)
          if (test.status === 'failed') {
            test.status = retry;
            test.failureMessages = [];
          }
      }
      report.success = true;
      report.numPassedTests += retry === 'passed' ? report.numFailedTests : 0;
      report.numPendingTests = retry === 'pending' ? report.numFailedTests : 0;
      report.numFailedTests = report.numFailedTestSuites = 0;
      writeFileSync(path, JSON.stringify(report));
    }
    const result = await runner.run([suite], { grep });
    expect(result.exitCode).toBe(fail ? 1 : 0);
    expect(result.runDir).toBe(join(root, 'runs', result.runId));
    const capture = readFileSync(join(environment.tempDir, 'capture-path'), 'utf8');
    expect(readFileSync(capture, 'utf8')).toBe(result.runId);
    return { runId: result.runId, runDir: result.runDir, capture };
  }

  async function cases(rows: string[], keep = false) {
    const assertions = rows.map((row) => {
      const [title, status] = row.split(' ');
      return {
        title,
        status,
        ancestorTitles: [],
        duration: 1,
        failureMessages: status === 'failed' ? ['failure'] : [],
      };
    });
    const count = (status: string) => assertions.filter((entry) => entry.status === status).length;
    const failed = count('failed');
    writeFileSync(
      join(environment.tempDir, 'fixture.json'),
      JSON.stringify({
        numPassedTests: count('passed'),
        numFailedTests: failed,
        numPendingTests: count('pending'),
        success: !failed,
        testResults: [
          {
            name: 'cases.test.ts',
            status: failed ? 'failed' : 'passed',
            startTime: 0,
            endTime: 1,
            assertionResults: assertions,
          },
        ],
      }),
    );
    const result = await runner.run(['unit'], { keep });
    expect(result.exitCode).toBe(failed ? 1 : 0);
    return readFileSync(join(environment.tempDir, 'capture-path'), 'utf8');
  }

  it('does not let a pinned failure displace an unresolved ordinary failure', async () => {
    const first = await cases(['A failed']);
    const last = await cases(['B failed']);
    const pinned = await cases(['A failed'], true);
    await cases(['A passed', 'B pending']);
    for (const path of [first, last, pinned]) expect(existsSync(path)).toBe(true);
    await cases(['A passed', 'B passed']);
    expect([first, last, pinned].map(existsSync)).toEqual([false, false, true]);
  });

  it('requires every like-named case even after an intermediate failure rotates', async () => {
    const first = await cases(['A failed']);
    const middle = await cases(['B passed', 'B failed']);
    const last = await cases(['C failed']);
    expect(existsSync(middle)).toBe(false);
    for (const extra of [['B pending'], []]) {
      await cases(['A passed', 'B passed', 'C passed', ...extra]);
      expect([first, last].map(existsSync)).toEqual([true, true]);
    }
    await cases(['A passed', 'B passed', 'B passed', 'C passed']);
    expect([first, last].map(existsSync)).toEqual([false, false]);
  });

  function expectRetained(...runs: Awaited<ReturnType<typeof run>>[]) {
    for (const { capture, runId } of runs) {
      expect(readFileSync(capture, 'utf8')).toBe(runId);
    }
  }

  it('rotates the last full success separately from two recently successful filters', async () => {
    mkdirSync(root);
    const legacy = join(root, 'unit.json');
    writeFileSync(legacy, 'user data');
    const other = await run(undefined, false, 'integration');
    const full = await run();
    const a = await run('A');
    const b = await run('B');
    const retry = await run('A');
    expect(existsSync(a.capture)).toBe(false);
    expectRetained(b, retry);
    const c = await run('C');
    expect(existsSync(b.capture)).toBe(false);
    expectRetained(full, retry, c);
    const next = await run();
    expect(existsSync(full.capture)).toBe(false);
    expectRetained(other, next, retry, c);
    expect(readFileSync(legacy, 'utf8')).toBe('user data');
  });

  it('retains first and last failures until the same external selection passes', async () => {
    process.env.TESTFOLD_SELECTION = 'part-one';
    const first = await run('A', true);
    const middle = await run('A', true);
    const last = await run('A', true);
    expect(existsSync(middle.capture)).toBe(false);
    process.env.TESTFOLD_SELECTION = 'part-two';
    await run('A');
    process.env.TESTFOLD_SELECTION = 'part-one';
    await run('B');
    expectRetained(first, last);
    await run('A'); // Same filter, but the failed tests are absent.
    expectRetained(first, last);
    await run('A', false, 'unit', 'pending');
    expectRetained(first, last);
    const fixed = await run('A', false, 'unit', 'passed');
    expect(existsSync(first.capture)).toBe(false);
    expect(existsSync(last.capture)).toBe(false);
    const record = JSON.parse(readFileSync(join(fixed.runDir, 'run.json'), 'utf8'));
    expect(record.recovered).toEqual(
      [last, first].map(({ runId }) =>
        expect.objectContaining({
          runId,
          exitCode: 1,
          totals: expect.objectContaining({ failed: expect.any(Number) }),
        }),
      ),
    );
  });

  it('records reporter errors as failures and retains the original test evidence', async () => {
    writeFileSync(
      join(environment.tempDir, 'broken.mjs'),
      "export default {onStart(){},onSuiteComplete(){},async onComplete(){throw Error('report failed')}}",
    );
    copyFileSync(
      resolve('tests/fixtures/jest/failures.json'),
      join(environment.tempDir, 'fixture.json'),
    );
    const dirs: string[] = [];
    for (let i = 0; i < 3; i++) {
      await expect(
        runner.run(['unit'], {
          grep: 'A',
          reporter: ['json', './broken.mjs'],
          onRunStart: ({ runDir }) => dirs.push(runDir),
        }),
      ).rejects.toThrow('report failed');
    }
    await run('A');
    expect(existsSync(dirs[1]!)).toBe(false);
    for (const dir of [dirs[0]!, dirs[2]!]) {
      expect(JSON.parse(readFileSync(join(dir, 'summary.json'), 'utf8'))).toMatchObject({
        success: false,
        exitCode: 2,
      });
      expect(JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'))).toMatchObject({
        status: 'failed',
        exitCode: 2,
        totals: { failed: 2 },
      });
    }
  });

  it('preserves explicitly kept material through recovery and later success rotation', async () => {
    process.env.TESTFOLD_KEEP = '1';
    const pinned = await run('A', true);
    delete process.env.TESTFOLD_KEEP;
    const fixed = await run('A', false, 'unit', 'passed');
    const latest = await run('A');
    expect(existsSync(fixed.capture)).toBe(false);
    expectRetained(pinned, latest);
  });

  it.each([
    'custom',
    'interrupted',
    'infra_error',
    'timeout',
    'playwright',
    'expected-failure',
  ] as const)('requires the same named assertion to pass for %s', async (scenario) => {
    const expectedFailure = scenario === 'expected-failure';
    const type = scenario === 'playwright' || expectedFailure ? 'playwright' : 'custom';
    const cwd = resolve(environment.tempDir);
    if (scenario === 'interrupted') {
      writeFileSync(
        join(cwd, 'interrupted.mjs'),
        `import './suite.mjs';
          import { readFileSync } from 'node:fs';
          if (JSON.parse(readFileSync('fixture.json','utf8')).failed) process.kill(process.pid,'SIGTERM');`,
      );
    }
    writeFileSync(
      join(cwd, 'parser.mjs'),
      `import { readFileSync } from 'node:fs';
      export default { async parse(path) { return JSON.parse(readFileSync(path, 'utf8')); } };`,
    );
    const client = new TestRunner(
      {
        artifactsDir: root,
        reporters: ['json'],
        hooks: {
          afterSuite: async (_suite, result) => ({
            ok: result.failed === 0,
            confirmsTestFailure: true,
          }),
        },
        suites: [
          {
            name: 'checks',
            type,
            command: scenario === 'interrupted' ? 'exec node interrupted.mjs' : 'node suite.mjs',
            parser: './parser.mjs',
            resultFile: 'report.json',
          },
        ],
      },
      cwd,
    );
    async function check(status: 'failed' | 'skipped' | 'passed') {
      const failed = Number(status === 'failed');
      const skipped = Number(status === 'skipped');
      const report =
        type === 'custom'
          ? {
              passed: 2 - failed - skipped,
              failed,
              skipped,
              duration: 1,
              success: !failed,
              errorCategory:
                failed && (scenario === 'timeout' || scenario === 'infra_error')
                  ? scenario
                  : undefined,
              failures: failed ? [{ testName: 'A', filePath: 'a', error: 'failure' }] : [],
              testResults: failed
                ? undefined
                : [
                    { name: 'B', file: 'b', status: 'passed', duration: 1 },
                    { name: 'A', file: 'a', status, duration: 1 },
                  ],
            }
          : {
              stats: {
                expected: 2 - failed - skipped,
                unexpected: failed,
                skipped,
                flaky: 0,
                duration: 1,
              },
              suites: [
                {
                  title: 'suite',
                  file: 'a',
                  specs: [
                    {
                      title: 'A',
                      ok: !failed,
                      tests: [
                        {
                          projectId: 'one',
                          status: 'expected',
                          expectedStatus: 'passed',
                          results: [{ status: 'passed', duration: 1 }],
                        },
                        {
                          projectId: 'two',
                          status: skipped ? 'skipped' : failed ? 'unexpected' : 'expected',
                          expectedStatus: expectedFailure ? 'failed' : 'passed',
                          results: [
                            {
                              status:
                                expectedFailure && !skipped
                                  ? failed
                                    ? 'passed'
                                    : 'failed'
                                  : status,
                              duration: 1,
                            },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            };
      writeFileSync(join(cwd, 'fixture.json'), JSON.stringify(report));
      const result = await client.run();
      const failureCode =
        scenario === 'timeout'
          ? 3
          : scenario === 'interrupted' || scenario === 'infra_error'
            ? 2
            : 1;
      expect(result.exitCode).toBe(failed ? failureCode : 0);
      if (expectedFailure) expect(result.suites[0]?.testResults?.[1]?.status).toBe(status);
      return result.runDir;
    }
    const first = await check('failed');
    await check('skipped');
    expect(existsSync(first)).toBe(true);
    await check('passed');
    expect(existsSync(first)).toBe(false);
  });
});
