import { jest } from '@jest/globals';
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { mkdirSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Suite } from '../../../src/config/types.js';
import { setupTestEnvironment, type TestEnvironment } from '../../helpers/test-environment.js';

let environment: TestEnvironment;
let runDir: string;
let observeSpawn: (child: ChildProcess) => void;

// Observe the real process after creation, before the executor receives its PID.
jest.unstable_mockModule('node:child_process', () => ({
  spawn(command: string, options: SpawnOptions) {
    const child = spawn(command, options);
    observeSpawn(child);
    return child;
  },
}));
const { executeCommand } = await import('../../../src/core/executor.js');
const suite: Suite = { name: 'unit', type: 'jest', command: 'echo ok', resultFile: 'unit.json' };

beforeEach(() => {
  environment = setupTestEnvironment('registration-' + process.pid);
  runDir = resolve(environment.tempDir);
});
afterEach(() => environment.cleanup());

it('protects the writer during spawn and replaces the pending marker with its PID', async () => {
  let duringSpawn: string[] = [];
  let pid: number | undefined;
  observeSpawn = (child) => {
    duringSpawn = readdirSync(runDir);
    pid = child.pid;
  };
  const result = await executeCommand(suite, { runDir, cwd: runDir, logFile: join(runDir, 'log') });
  expect(result.exitCode).toBe(0);
  expect(duringSpawn).toEqual([expect.stringMatching(/^child-pending-/)]);
  expect(readdirSync(runDir).filter((name) => name.startsWith('child-'))).toEqual(['child-' + pid]);
});

it('waits for the writer to stop if its PID cannot be published', async () => {
  let closed = false;
  observeSpawn = (child) => {
    mkdirSync(join(runDir, 'child-' + child.pid));
    child.on('close', () => {
      closed = true;
    });
  };
  await expect(
    executeCommand(suite, { runDir, cwd: runDir, logFile: join(runDir, 'log') }),
  ).rejects.toThrow(/child-/);
  expect(closed).toBe(true);
  expect(readdirSync(runDir)).not.toContainEqual(expect.stringMatching(/^child-pending-/));
});

it('clears the pending marker when the shell cannot start', async () => {
  observeSpawn = () => {};
  const result = await executeCommand(suite, {
    runDir,
    cwd: join(runDir, 'missing'),
    logFile: join(runDir, 'log'),
  });
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toMatch(/ENOENT/);
  expect(readdirSync(runDir)).toEqual(['log']);
});
