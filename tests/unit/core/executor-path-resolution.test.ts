/**
 * Tests for path prefix resolution in executor
 */

import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { executeCommand } from '../../../src/core/executor.js';
import { resolvePathPrefix } from '../../../src/utils/path-resolver.js';

describe('Executor Path Resolution', () => {
  const testDir = join(process.cwd(), 'test-executor-paths');

  beforeAll(() => {
    // Create test directory structure
    mkdirSync(join(testDir, 'unit'), { recursive: true });
    mkdirSync(join(testDir, 'e2e'), { recursive: true });

    // Create test files
    writeFileSync(join(testDir, 'unit', 'auth.test.ts'), '');
    writeFileSync(join(testDir, 'unit', 'auth-service.test.ts'), '');
    writeFileSync(join(testDir, 'unit', 'user.test.ts'), '');
    writeFileSync(join(testDir, 'e2e', 'login.spec.ts'), '');
  });

  afterAll(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  describe('path prefix resolution logic', () => {
    it('resolves unique prefix to full path', () => {
      const matches = resolvePathPrefix('user', { baseDir: testDir });

      expect(matches).toHaveLength(1);
      expect(matches[0]).toContain('user.test.ts');
    });

    it('resolves prefix with multiple matches', () => {
      const matches = resolvePathPrefix('auth', { baseDir: testDir });

      // Should find both auth.test.ts and auth-service.test.ts
      expect(matches).toHaveLength(2);
    });

    it('resolves spec files', () => {
      const matches = resolvePathPrefix('login', { baseDir: testDir });

      expect(matches).toHaveLength(1);
      expect(matches[0]).toContain('login.spec.ts');
    });

    it('returns empty for non-matching prefix', () => {
      const matches = resolvePathPrefix('nonexistent', { baseDir: testDir });

      expect(matches).toEqual([]);
    });
  });

  async function argv(passThrough: string[]) {
    const result = await executeCommand(
      {
        name: 'probe',
        type: 'custom',
        command: 'node -e "console.log(JSON.stringify(process.argv.slice(1)))" --',
        resultFile: 'probe.json',
      },
      { cwd: testDir, logFile: join(testDir, 'probe.log'), passThrough },
    );
    expect(result.exitCode).toBe(0);
    return JSON.parse(result.stdout);
  }

  it('expands only unique prefixes in a positional list', async () => {
    expect(await argv(['user', 'auth', 'e2e/login.spec.ts'])).toEqual([
      join(testDir, 'unit', 'user.test.ts'),
      'auth',
      'e2e/login.spec.ts',
    ]);
  });

  it('leaves the framework in charge of mixed positional arguments and option values', async () => {
    const args = [
      'user',
      '--profile',
      'login',
      'user',
      '-t',
      'user',
      '--label=login',
      'two words',
      '',
      '--',
      'login',
    ];
    expect(await argv(args)).toEqual(args);
  });
});
