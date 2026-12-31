import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { resolveEngine as engine, defineConfig } from 'testfold';
const root = resolve('agent_temp_files_local/engine-checks');
mkdirSync(root, { recursive: true });
const commands = {
  jest: ['jest/bin/jest.js', '--config', '{"transform":{}}', '--runInBand', '--json'],
  vitest: [
    'vitest/vitest.mjs',
    'run',
    '--reporter=' + resolve('dist/incremental/vitest.js'),
    '--reporter=json',
  ],
  playwright: ['@playwright/test/cli.js', 'test', '--reporter=json', '--retries=1'],
};
for (const [type, [bin, ...flags]] of Object.entries(commands)) {
  const cwd = mkdtempSync(join(root, 'adapter-'));
  const adapter = engine({ type, command: type });
  assert.equal(adapter.singleAttempt({ type, command: type }), undefined);
  assert(
    Array.isArray(
      adapter.singleAttempt({ type, command: type, incremental: { nativeRetriesDisabled: true } }),
    ),
  );
  writeFileSync(join(cwd, 'package.json'), '{"private":true,"type":"module"}');
  const resultFile = join(cwd, 'result.json');
  const pw = type === 'playwright';
  const header = pw
    ? "import {test,expect} from '@playwright/test';"
    : type === 'vitest'
      ? "import {test,expect,describe} from 'vitest';"
      : 'jest.retryTimes(1);';
  if (pw)
    writeFileSync(
      join(cwd, 'playwright.config.mjs'),
      "export default {outputDir:'./artifacts',respectGitIgnore:false,projects:[{name:'first'},{name:'second'}]};",
    );
  const body =
    header +
    (pw ? 'test.describe' : 'describe') +
    "('outer',()=>{for(const index of [1,2]){let n=0;test('row ['+index+'] + (a)'," +
    (type === 'vitest' ? '{retry:1},' : '') +
    "()=>{expect(++n).toBe(2)});}test.skip('skip',()=>{});});";
  const file = type === 'jest' ? 'one.test.cjs' : 'one.test.ts';
  writeFileSync(
    join(cwd, file),
    pw ? body.replace('()=>{expect(++n)', '({},info)=>{expect(info.retry+1)') : body,
  );
  writeFileSync(
    join(cwd, 'two.test.' + file.split('.').pop()),
    header + "\ntest('row [1] + (a)',()=>{});",
  );
  function invoke(args = []) {
    const proc = spawnSync(
      process.execPath,
      [
        resolve('node_modules', bin),
        ...flags,
        ...(pw ? ['--output', join(cwd, 'artifacts')] : ['--outputFile', resultFile]),
        ...args,
      ],
      { cwd, encoding: 'utf8', env: { ...process.env, PLAYWRIGHT_JSON_OUTPUT_NAME: resultFile } },
    );
    assert.equal(proc.status, 0, proc.stderr + proc.stdout);
    return adapter.read({ resultFile }, cwd);
  }
  const all = invoke();
  const wanted = all.find((t) => t.file === file && t.titles.at(-1).includes('[1]'));
  console.log(type, all.length, wanted);
  assert.equal(wanted.titles[0], 'outer');
  assert(all.some((t) => t.status === 'skipped'));
  assert.equal(
    adapter.singleAttempt({
      type,
      command: type + ' --retries=3',
      incremental: { nativeRetriesDisabled: true },
    }),
    undefined,
  );
  if (!pw)
    assert.equal(
      adapter.select(
        [wanted],
        [
          ...all,
          {
            ...wanted,
            id: 'collision',
            titles: [wanted.titles.join(type === 'vitest' ? ' > ' : ' ')],
          },
        ],
        cwd,
      ),
      undefined,
    );
  assert.deepEqual(wanted.attempts, ['failed', 'passed']);
  const args = adapter.select([wanted], all, cwd);
  assert(args);
  const selected = invoke(args).filter((t) => t.status !== 'skipped');
  assert.deepEqual(
    selected.map((t) => t.id),
    [wanted.id],
  );
  assert.equal(adapter.select([wanted], [...all, { ...wanted, id: 'duplicate' }], cwd), undefined);
  rmSync(cwd, { recursive: true });
}

const adapter = { read: () => [], select: (checks) => checks.map((t) => t.id) };
const custom = defineConfig({
  artifactsDir: 'out',
  suites: [
    {
      name: 'sample',
      command: 'other',
      type: 'custom',
      resultFile: 'result.json',
      incremental: { adapter },
    },
  ],
});
assert.deepEqual(engine(custom.suites[0]).select([{ id: 'unique' }]), ['unique']);
