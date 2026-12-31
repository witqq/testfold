import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { TestRunner } from 'testfold';

const earlyRead = readFileSync;

export async function checkShared({ cwd, config, cli, write, header }) {
  const input = 'mode.json';
  const value = (mode) => write(input, JSON.stringify({ mode }));
  write('vitest.config.ts', 'export default {}');
  write('one.test.ts', header + "import './mode.json';test('direct',()=>{})");
  write('two.test.ts', header + "test('hook',()=>expect(process.env.CASE_MODE).toBe('ok'))");
  write('three.test.ts', header + "test('other',()=>{})");
  write(
    'helper.mjs',
    `import {readFile} from 'node:fs/promises';
    export const get = async () => JSON.parse(await readFile(['mode','json'].join('.'),'utf8')).mode;`,
  );
  const body = JSON.stringify(config);
  for (const [name, init, mode] of [
    [
      'test-runner.config.mjs',
      "import {readFileSync} from 'node:fs';const {mode}=JSON.parse(readFileSync('mode.json','utf8'));",
      'mode',
    ],
    ['custom.config.mjs', "import {get} from './helper.mjs';const mode=await get();", 'mode'],
    ['custom.mjs', "import {get} from './helper.mjs';", 'await get()'],
    ['custom.ts', "import {get} from './helper.mjs';let mode;", 'mode'],
  ]) {
    const args = name.startsWith('test-runner') ? [] : ['-c', name];
    const beforeAll = name === 'custom.ts' ? 'beforeAll:async()=>{mode=await get()},' : '';
    write(
      name,
      `${init}
      export default {...${body},hooks:{${beforeAll}beforeSuite:async s=>{s.env={...s.env,CASE_MODE:${mode}}}}}`,
    );
    value('ok');
    assert.equal(cli('--full', 0, ...args).executed, 3);
    assert.equal(cli('--plan', 0, ...args).reused, 3);
    value('bad');
    const planned = cli('--plan', 0, ...args);
    assert.equal(planned.reused, 0);
    assert(input === planned.cause.file || input === planned.cause.dependency);
    const actual = cli('--explain', 2, ...args);
    assert.equal(actual.executed, 3);
    assert.deepEqual(actual.attempts, cli('--full', 2, ...args).attempts);
  }

  value('ok');
  write('switch', '1');
  write(
    'test-runner.config.mjs',
    `import {readFileSync} from 'node:fs';
    const mode=readFileSync('switch','utf8')==='1'?JSON.parse(readFileSync('mode.json','utf8')).mode:'ok';
    export default {...${body},hooks:{beforeSuite:async s=>{s.env={...s.env,CASE_MODE:mode}}}}`,
  );
  cli('--full');
  write('switch', '0');
  assert.equal(cli('--explain', 0, '--rebuild-index').executed, 3);
  value('bad');
  assert.deepEqual(
    cli('--plan').tests.map((t) => t.file),
    ['one.test.ts'],
  );
  assert.equal(cli().executed, 1);

  // An fs function copied before instrumentation needs an explicit input.
  const runner = new TestRunner(
    {
      ...config,
      suites: [{ ...config.suites[0], incremental: { rules: [{ input, tests: '**/*' }] } }],
      hooks: {
        beforeSuite: async (s) => {
          s.env = { ...s.env, CASE_MODE: JSON.parse(earlyRead(join(cwd, input), 'utf8')).mode };
        },
      },
    },
    cwd,
  );
  value('ok');
  assert.equal((await runner.run(undefined, { full: true })).exitCode, 0);
  value('bad');
  const failed = await runner.run();
  assert.equal(failed.exitCode, 2);
  assert.equal(failed.suites[0].selection.executed, 3);
  assert.deepEqual(
    failed.suites[0].selection.attempts,
    (await runner.run(undefined, { full: true })).suites[0].selection.attempts,
  );
  value('ok');
  write('two.test.ts', header + "test('other',()=>{})");
  write('global.ts', "import './init';export default function(){}");
  write('init.ts', 'export const flag=1');
  write('vitest.config.ts', "export default {test:{globalSetup:['./global.ts']}}");
  write('test-runner.config.mjs', 'export default ' + body);
  cli('--full');
  write('init.ts', 'export const flag=2');
  assert.deepEqual(cli('--plan').cause, {
    file: 'global.ts',
    setting: 'globalSetup',
    dependency: 'init.ts',
  });
  assert.equal(cli().cause.setting, 'globalSetup');

  // Only the second suite starts in the middle run. Its first lazy read
  // must reach the reused suite before exporting the next baseline.
  const portable = { project: 'shared', profile: 'node', environment: [] };
  write('env.txt', 'BASE=local');
  let starts = 0;
  const read = () => readFileSync(join(cwd, input), 'utf8');
  async function run(active, where = 'beforeSuite') {
    const options = {
      ...config,
      parallel: true,
      suites: ['first', 'second'].map((name) => ({
        ...config.suites[0],
        name,
        env: { ACTIVE: active && name === 'second' ? '1' : '0' },
        environments: {
          local: {
            envFile: 'env.txt',
            urlExtractor: () => {
              if (where === 'url') read();
              return 'http://localhost';
            },
          },
        },
      })),
      hooks: {
        beforeSuite: async (s) => {
          starts++;
          if (where === 'beforeSuite' && s.env.ACTIVE === '1') read();
        },
        afterSuite: async () => {
          if (where === 'afterSuite') read();
        },
        afterAll: async () => {
          if (where === 'afterAll') read();
        },
      },
    };
    const result = await new TestRunner(options, cwd).run(undefined, { env: 'local', portable });
    assert.equal(result.exitCode, 0);
    const data = readFileSync(join(result.runDir, 'portable.json'), 'utf8');
    assert(!data.includes(cwd));
    write('out/baseline.json', data);
    return result.suites.sort((a, b) => a.name.localeCompare(b.name)).map((s) => s.selection);
  }
  const counts = (plans) => plans.map((s) => s.executed);
  for (const where of ['beforeSuite', 'url', 'afterSuite', 'afterAll']) {
    write('out/baseline.json', '{}');
    assert.deepEqual(counts(await run(false, where)), [3, 3]);
    if (where === 'beforeSuite') {
      assert.deepEqual(counts(await run(true, where)), [0, 3]);
      const last = starts;
      assert.deepEqual(counts(await run(true, where)), [0, 0]);
      assert.equal(starts, last);
    }
    value(where);
    const changed = await run(where === 'beforeSuite', where);
    assert.deepEqual(counts(changed), [3, 3]);
    for (const plan of changed) assert.equal(plan.cause?.file, input, where + ' ' + plan.reason);
  }
  write('init.ts', 'export const flag=3');
  for (const plan of await run(false, 'afterAll')) assert.equal(plan.cause.setting, 'globalSetup');
}
