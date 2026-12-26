import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { TestRunner } from '../../../src/core/runner.js';
import { appendShellArgs } from '../../../src/core/executor.js';
import { setupTestEnvironment, type TestEnvironment } from '../../helpers/test-environment.js';
import type { Config } from '../../../src/config/types.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

describe('TestRunner', () => {
  let environment: TestEnvironment;
  const successFixture = resolve(__dirname, '../../fixtures/jest/success.json');
  const copyReport =
    "require('node:fs').copyFileSync(process.argv[1], process.env.TESTFOLD_RESULT_FILE)";

  beforeEach(() => {
    environment = setupTestEnvironment(`runner-${process.pid}`);
  });

  afterEach(() => environment.cleanup());

  describe('reporter override', () => {
    it('does not publish a successful console result if history cannot be locked', async () => {
      const artifactsDir = resolve(environment.tempDir);
      await mkdir(resolve(artifactsDir, 'runs'));
      await writeFile(resolve(artifactsDir, 'runs/.testfold-lock'), 'foreign');
      const runner = new TestRunner({
        artifactsDir,
        reporters: ['console', 'json'],
        suites: [
          {
            name: 'one',
            type: 'jest',
            command: appendShellArgs('node', ['-e', copyReport, '--', successFixture]),
            resultFile: 'jest.json',
          },
        ],
      });
      const original = console.log;
      const lines: string[] = [];
      try {
        console.log = (...args) => lines.push(args.join(' '));
        let dir = '';
        await expect(
          runner.run(undefined, {
            onRunStart: ({ runDir }) => {
              dir = runDir;
            },
          }),
        ).rejects.toThrow('Invalid Testfold history lock');
        expect(JSON.parse(await readFile(resolve(dir, 'summary.json'), 'utf8'))).toMatchObject({
          success: false,
          exitCode: 2,
        });
        expect(lines.join('\n')).not.toContain('TESTFOLD_RESULT:');
      } finally {
        console.log = original;
      }
    });

    it('writes a JSON summary in the run directory when requested', async () => {
      const config: Config = {
        suites: [
          {
            name: 'test-suite',
            type: 'jest',
            command: appendShellArgs('node', ['-e', copyReport, '--', successFixture]),
            resultFile: 'jest-result.json',
          },
        ],
        artifactsDir: resolve(environment.tempDir),
        reporters: ['console', 'markdown-failures'],
      };
      const runner = new TestRunner(config, __dirname);
      const results = await runner.run(undefined, { reporter: ['json'] });

      expect(results.success).toBe(true);
      const summary = JSON.parse(await readFile(resolve(results.runDir, 'summary.json'), 'utf8'));
      expect(summary.totals).toEqual(results.totals);
    });
  });

  describe('passThrough arguments', () => {
    it('should pass arguments through to test command', async () => {
      const config: Config = {
        suites: [
          {
            name: 'test-suite',
            type: 'jest',
            command: appendShellArgs('node', [
              '-e',
              `require('node:assert/strict').deepEqual(process.argv.slice(2), ['--verbose', '--coverage']); ${copyReport}`,
              '--',
              successFixture,
            ]),
            resultFile: 'passthrough-result.json',
          },
        ],
        artifactsDir: resolve(environment.tempDir),
        reporters: ['console'],
      };

      const runner = new TestRunner(config, __dirname);
      const results = await runner.run(undefined, {
        passThrough: ['--verbose', '--coverage'],
      });

      expect(results.success).toBe(true);
      expect(results.totals.passed).toBe(5);
    });
  });

  describe('CLI execution policy overrides', () => {
    it('applies explicit parallel and fail-fast overrides without mutating the runner config', async () => {
      const runner = new TestRunner({
        suites: [
          { name: 'first', type: 'jest', command: 'unused', resultFile: 'first.json' },
          { name: 'second', type: 'jest', command: 'unused', resultFile: 'second.json' },
        ],
        hooks: { beforeSuite: async () => ({ ok: false }) },
        artifactsDir: resolve(environment.tempDir),
        parallel: true,
        failFast: false,
        reporters: [],
      });

      const stopped = await runner.run(undefined, { parallel: false, failFast: true });
      expect(stopped.suites.map((suite) => suite.name)).toEqual(['first']);

      const sequential = await runner.run(undefined, { parallel: false });
      expect(sequential.suites).toHaveLength(2);
      const parallel = await runner.run(undefined, { failFast: true });
      expect(parallel.suites).toHaveLength(2);
    });
  });
});
