import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setupTestEnvironment } from '../../helpers/test-environment.js';

it('rotates a discovered config with its explicit retry and keeps other configs separate', () => {
  const environment = setupTestEnvironment('config-history-' + process.pid);
  const cwd = resolve(environment.tempDir);
  const config = {
    artifactsDir: 'results',
    reporters: ['json'],
    suites: [{ name: 'unit', type: 'jest', command: 'node suite.mjs', resultFile: 'unit.json' }],
  };

  function run(...args: string[]) {
    const env = { ...process.env };
    delete env.TESTFOLD_KEEP;
    delete env.TESTFOLD_SELECTION;
    execFileSync(process.execPath, ['--import', 'tsx', resolve('src/cli/index.ts'), ...args], {
      cwd,
      env,
      stdio: 'pipe',
    });
  }

  try {
    copyFileSync(resolve('tests/fixtures/jest/success.json'), join(cwd, 'fixture.json'));
    writeFileSync(
      join(cwd, 'suite.mjs'),
      `import { copyFileSync } from 'node:fs';
       copyFileSync('fixture.json', process.env.TESTFOLD_RESULT_FILE);`,
    );
    for (const name of ['test-runner.config.mjs', 'other.mjs']) {
      writeFileSync(join(cwd, name), 'export default ' + JSON.stringify(config));
    }
    run();
    const runs = join(cwd, 'results', 'runs');
    const original = readdirSync(runs);
    expect(original).toHaveLength(1);
    const first = join(runs, original[0]!, 'summary.json');
    run('-c', 'other.mjs');
    expect(existsSync(first)).toBe(true);
    run('-c', './test-runner.config.mjs');
    expect(existsSync(first)).toBe(false);
    expect(readdirSync(runs)).toHaveLength(2);
  } finally {
    environment.cleanup();
  }
});
