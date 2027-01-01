import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { setupTestEnvironment } from '../helpers/test-environment.js';

const command = `
  import { existsSync, writeFileSync } from 'node:fs';
  import { join } from 'node:path';
  const { TESTFOLD_RUN_ID: runId, TESTFOLD_RESULT_FILE: result, TESTFOLD_ARTIFACTS_DIR: dir } = process.env;
  const filter = process.argv[2].split('=')[1];
  const label = process.env.GATE_LABEL;
  const marker = filter + '/' + runId;
  writeFileSync(join(dir, 'video.mov'), marker);
  writeFileSync(result, JSON.stringify({
    runId, dir, result, success: true, numPassedTests: 1, numFailedTests: 0, numPendingTests: 0,
    testResults: [{
      name: 'suite.test.ts', startTime: 0, endTime: 1, status: 'passed',
      assertionResults: [{ title: filter, ancestorTitles: [], status: 'passed', duration: 1 }]
    }]
  }));
  console.log(marker);
  const gate = setInterval(release, 25);
  function release() {
    if (existsSync(label + '.go')) clearInterval(gate);
  }
  writeFileSync(label + '.ready', '');
  release();
`;

function start(cwd: string, filter: string, label: string) {
  // The other CLI may still be checking project inputs during config load.
  const gateDir = join(cwd, 'results', 'gates');
  mkdirSync(gateDir, { recursive: true });
  const marker = join(gateDir, label);
  const cli = spawn(
    process.execPath,
    [resolve('dist/cli/index.js'), '-c', 'config.mjs', '-g', filter],
    {
      cwd,
      env: { ...process.env, GATE_LABEL: marker },
      stdio: ['ignore', 'ignore', 'pipe'],
    },
  );
  let stderr = '';
  const done = once(cli, 'close').then(([code]) => ({ code, stderr }));
  const release = () => writeFileSync(marker + '.go', '');
  const ready = new Promise<string>((resolveReady) => {
    // A directory event can be lost even when both marker files exist.
    const timer = setInterval(check, 25);
    cli.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderr += chunk;
      check();
    });
    function check() {
      const announcement = /^TESTFOLD_RUN:(.+)\n/m.exec(stderr)?.[1];
      if (announcement && existsSync(marker + '.ready')) {
        clearInterval(timer);
        resolveReady(announcement);
      }
    }
    check();
    cli.once('close', () => clearInterval(timer));
  });
  return {
    filter,
    release,
    done,
    ready: Promise.race([
      ready.then((announcement) => JSON.parse(announcement)),
      done.then(({ code, stderr }) => {
        throw new Error(`CLI ${filter} exited before the barrier (${code}): ${stderr}`);
      }),
    ]),
  };
}

async function overlap(first: number, secondFilter = 'B') {
  const environment = setupTestEnvironment('parallel-cli-' + process.pid);
  const cwd = resolve(environment.tempDir);
  const config = {
    artifactsDir: 'results',
    reporters: ['json'],
    suites: [
      {
        name: 'unit',
        type: 'jest',
        command: 'node suite.mjs',
        resultFile: 'unit.json',
        timeout: 10000,
      },
    ],
  };
  writeFileSync(join(cwd, 'suite.mjs'), command);
  writeFileSync(join(cwd, 'config.mjs'), 'export default ' + JSON.stringify(config));
  const runs = [start(cwd, 'A', 'one'), start(cwd, secondFilter, 'two')];
  try {
    const [a, b] = await Promise.all(runs.map((run) => run.ready));
    expect(a.runId).not.toBe(b.runId);
    for (const run of [runs[first]!, runs[1 - first]!]) {
      run.release();
      expect(await run.done).toMatchObject({ code: 0 });
    }
    const retained = secondFilter === 'A' ? [runs[1 - first]!] : runs;
    for (const { ready, filter } of retained) {
      const { runId, runDir } = await ready;
      expect(runDir).toBe(join(cwd, 'results', 'runs', runId));
      const summary = JSON.parse(readFileSync(join(runDir, 'summary.json'), 'utf8'));
      expect(summary).toMatchObject({
        runId,
        runDir,
        success: true,
        suites: [{ name: 'unit', testResults: [{ name: filter, status: 'passed' }] }],
      });
      const { resultFile, logFile } = summary.suites[0];
      const report = JSON.parse(readFileSync(resultFile, 'utf8'));
      expect(report).toMatchObject({ result: resultFile, runId });
      for (const path of [resultFile, logFile, report.dir]) {
        expect(path.startsWith(runDir + sep)).toBe(true);
      }
      const marker = filter + '/' + runId;
      expect(readFileSync(logFile, 'utf8')).toContain(marker);
      expect(readFileSync(join(report.dir, 'video.mov'), 'utf8')).toBe(marker);
    }
  } finally {
    for (const run of runs) run.release();
    await Promise.allSettled(runs.map((run) => run.done));
    environment.cleanup();
  }
}

it.each([0, 1])(
  'keeps both concurrent CLI selections when process %i finishes first',
  async (first) => {
    await overlap(first);
  },
);

it('keeps an active command when a concurrent retry of its selection succeeds', async () => {
  await overlap(0, 'A');
});
