import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { resolveEngine as engine, defineConfig } from 'testfold';
const root = resolve('agent_temp_files_local/engine-checks');
mkdirSync(root, { recursive: true });
assert(
  engine({
    type: 'jest',
    command:
      'node --experimental-vm-modules node_modules/jest/bin/jest.js --config jest.config.js --testPathPatterns tests/unit --json --outputFile "$TESTFOLD_RESULT_FILE"',
  }),
);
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
  const adapter = engine({ type, command: type, incremental: { independentProjects: true } });
  assert.equal(adapter.singleAttempt({ type, command: type }), undefined);
  assert(
    Array.isArray(
      adapter.singleAttempt({ type, command: type, incremental: { nativeRetriesDisabled: true } }),
    ),
  );
  writeFileSync(join(cwd, 'package.json'), '{"private":true,"type":"module"}');
  const resultFile = join(cwd, 'result.json');
  const pw = type === 'playwright';
  const forbidden =
    type === 'jest'
      ? 'jest a.test.js b.test.js'
      : pw
        ? 'playwright test --repeat-each=2'
        : 'vitest run --repeats=1';
  const unsafe = { type, command: forbidden, incremental: { nativeRetriesDisabled: true } };
  assert.equal(engine(unsafe), undefined);
  assert.equal(adapter.singleAttempt(unsafe), undefined);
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
  const record = pw
    ? "appendFileSync('hits',info.project.name+index+'\\n');"
    : "appendFileSync('hits',String(index)+'\\n');";
  const imports =
    type === 'jest'
      ? "const {appendFileSync}=require('node:fs');"
      : "import {appendFileSync} from 'node:fs';";
  const body =
    imports +
    header +
    (pw ? 'test.describe' : 'describe') +
    "('outer',()=>{for(const index of [1,2]){let n=0;test('row ['+index+'] + (a)'," +
    (type === 'vitest' ? '{retry:1},' : '') +
    '()=>{' +
    record +
    "expect(++n).toBe(2)});}test.skip('skip',()=>{});});";
  const file = type === 'jest' ? 'one.test.cjs' : 'one.test.ts';
  writeFileSync(
    join(cwd, file),
    pw
      ? body
          .replace('()=>{' + record, '({},info)=>{' + record)
          .replace('expect(++n)', 'expect(info.retry+1)')
      : body,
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
  writeFileSync(join(cwd, 'hits'), '');
  const selected = invoke(args).filter((t) => t.status !== 'skipped');
  assert.deepEqual(
    selected.map((t) => t.id),
    [wanted.id],
  );
  assert.equal(adapter.select([wanted], [...all, { ...wanted, id: 'duplicate' }], cwd), undefined);
  assert.deepEqual(
    readFileSync(join(cwd, 'hits'), 'utf8').trim().split('\n'),
    Array(2).fill(pw ? wanted.project + '1' : '1'),
  );
  if (pw) {
    assert.throws(() => engine({ type, command: type }).read({ resultFile }, cwd), /independent/);
  } else {
    writeFileSync(join(cwd, file), header + "test('duplicate',()=>{});test('duplicate',()=>{});");
    assert.throws(() => invoke(), /Duplicate test identity/);
    if (type === 'vitest') {
      writeFileSync(join(cwd, file), header + "test('repeat',{repeats:1},()=>{});");
      assert.deepEqual(invoke().find((t) => t.file === file).attempts, ['passed', 'passed']);
    }
  }
  // A single-invocation command must never execute the failing body twice.
  const single = adapter.singleAttempt({
    type,
    command: type,
    incremental: { nativeRetriesDisabled: true },
  });
  writeFileSync(join(cwd, 'hits'), '');
  writeFileSync(
    join(cwd, file),
    imports +
      (type === 'jest' ? '' : header) +
      "test('single',()=>{appendFileSync('hits','x');throw Error('fail')});",
  );
  if (pw)
    writeFileSync(
      join(cwd, 'playwright.config.mjs'),
      "export default {outputDir:'./artifacts',respectGitIgnore:false,retries:2};",
    );
  if (type === 'vitest')
    writeFileSync(join(cwd, 'vitest.config.mjs'), 'export default {test:{retry:2}};');
  const one = spawnSync(
    process.execPath,
    [
      resolve('node_modules', bin),
      ...flags.filter((f) => !f.startsWith('--retries')),
      ...single,
      ...(pw ? ['--output', join(cwd, 'artifacts')] : []),
      file,
    ],
    { cwd, encoding: 'utf8', env: { ...process.env, PLAYWRIGHT_JSON_OUTPUT_NAME: resultFile } },
  );
  assert.equal(one.status, 1, one.stderr);
  assert.equal(readFileSync(join(cwd, 'hits'), 'utf8'), 'x', one.stderr + one.stdout);
  rmSync(cwd, { recursive: true });
}

for (const command of [
  'jest one.test.js two.test.js',
  'jest --config foo one.test.js',
  'jest --runTestsByPath one.test.js',
  'jest $TEST_ARGS',
  'node wrapper.mjs',
  'echo jest',
  'node wrapper.mjs jest',
  'jest && echo ok',
]) {
  assert.equal(engine({ type: 'jest', command, incremental: { retrySafe: true } }), undefined);
}
const cwd = mkdtempSync(join(root, 'other-'));
const resultFile = join(cwd, 'result.json');
writeFileSync(
  join(cwd, 'other.mjs'),
  "import {writeFileSync} from 'node:fs';writeFileSync('result.json',JSON.stringify(['a','b'].filter(id=>process.argv.length===2||process.argv.includes(id))));",
);
const adapter = {
  read: ({ resultFile }) =>
    JSON.parse(readFileSync(resultFile)).map((id) => ({
      id,
      file: 'other.mjs',
      status: 'passed',
      known: true,
      titles: [id],
      attempts: ['passed'],
      duration: 0,
    })),
  select: (checks) => checks.map((t) => t.id),
};
const custom = defineConfig({
  artifactsDir: 'out',
  suites: [
    {
      name: 'sample',
      command: 'node other.mjs',
      type: 'custom',
      parser: './parser.mjs',
      resultFile: 'result.json',
      incremental: { adapter },
    },
  ],
});
const other = engine(custom.suites[0]);
function execute(args) {
  assert.equal(spawnSync(process.execPath, ['other.mjs', ...args], { cwd }).status, 0);
  return other.read({ resultFile }, cwd);
}
const inventory = execute([]);
assert.deepEqual(
  execute(other.select([inventory[1]], inventory, cwd)).map((t) => t.id),
  ['b'],
);
rmSync(cwd, { recursive: true });
