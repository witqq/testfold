import { mkdir, readFile, readdir, symlink, writeFile, unlink } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setupTestEnvironment, type TestEnvironment } from '../../helpers/test-environment.js';
import { startRun, finishRun } from '../../../src/core/run-artifacts.js';
import { TestRunner } from '../../../src/core/runner.js';
import { ExitCode, type Suite } from '../../../src/config/types.js';

const suite: Suite = {
  name: 'UI Tests',
  type: 'jest',
  command: 'unused',
  resultFile: 'results.json',
};
const success = {
  suites: [],
  totals: { passed: 1, failed: 0, skipped: 0, duration: 1 },
  success: true,
  exitCode: ExitCode.PASS,
  passRate: 100,
};
let environment: TestEnvironment;
let root: string;
beforeEach(() => {
  environment = setupTestEnvironment('history-' + process.pid);
  root = resolve(environment.tempDir, 'results');
});
afterEach(() => environment.cleanup());

it.each(['../outside', '..', '/tmp/test', 'one\\two'])(
  'refuses paths outside the managed suite: %s',
  (bad) => {
    for (const property of ['resultFile', 'logFile', 'name']) {
      expect(
        () => new TestRunner({ artifactsDir: root, suites: [{ ...suite, [property]: bad }] }),
      ).toThrow('Invalid config');
    }
  },
);

it('keeps unknown directories and does not descend into a symlink when reclaiming a run', async () => {
  const old = await startRun(root, [suite], { keep: false });
  const outside = join(root, 'runs', randomUUID());
  await mkdir(outside);
  await writeFile(join(outside, 'run.json'), '{}');
  await symlink(outside, join(old.runDir, 'external'), 'dir');
  await finishRun(old, success);
  await finishRun(await startRun(root, [suite], {}), success);
  expect(await readFile(join(outside, 'run.json'), 'utf8')).toBe('{}');
  expect(await readdir(join(root, 'runs'))).not.toContain(old.runId);
});

it('refuses a linked runs root', async () => {
  await mkdir(root, { recursive: true });
  await symlink(resolve(environment.tempDir), join(root, 'runs'), 'dir');
  await expect(startRun(root, [suite], {})).rejects.toThrow(/real Testfold/);
});

it('isolates API callers writing to a shared root from different working directories', async () => {
  const first = await startRun(root, [suite], { cwd: environment.tempDir });
  await finishRun(first, success);
  await finishRun(await startRun(root, [suite], { cwd: root }), success);
  expect(await readdir(join(root, 'runs'))).toContain(first.runId);
});

it('reclaims an abandoned run only after its writer exits', async () => {
  const old = await startRun(root, [suite], { keep: false });
  const record = join(old.runDir, 'run.json');
  // An exited child gives us a real, no longer active pid.
  const child = spawn(process.execPath, ['-e', '']);
  await once(child, 'exit');
  await writeFile(record, JSON.stringify({ ...old.record, pid: child.pid }));
  const writer = join(old.runDir, 'child-' + process.pid);
  await writeFile(writer, '');
  await finishRun(await startRun(root, [suite], {}), success);
  expect(await readdir(join(root, 'runs'))).toContain(old.runId);
  await unlink(writer);
  await finishRun(await startRun(root, [suite], {}), success);
  expect(await readdir(join(root, 'runs'))).not.toContain(old.runId);
});
