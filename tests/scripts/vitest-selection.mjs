import { checkShared } from './shared-inputs.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
  cpSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { TestRunner } from 'testfold';

const parent = resolve('agent_temp_files_local');
mkdirSync(parent, { recursive: true });
const cwd = mkdtempSync(join(parent, 'resolution-'));
const copy = mkdtempSync(join(parent, 'portable-resolution-'));
const write = (name, content) => writeFileSync(join(cwd, name), content);
const read = (file) => readFileSync(join(cwd, file), 'utf8');
const config = {
  artifactsDir: 'out',
  reporters: ['json'],
  suites: [
    {
      name: 'math',
      type: 'jest',
      command:
        'node ../../node_modules/vitest/vitest.mjs run --reporter=json --outputFile="$TESTFOLD_RESULT_FILE"',
      resultFile: 'report.json',
    },
  ],
};
const header = "import {describe,test,expect} from 'vitest';";
const main =
  header +
  "import {value} from '@math/one';describe('nested',()=>test('unit',()=>expect(value).toBe(1)))";
const aliases = `import {fileURLToPath} from 'node:url'
import ts from './tsconfig.json' with {type:'json'}
export default {resolve:{alias:Object.entries(ts.compilerOptions.paths).map(([name,[path]])=>({
  find:new RegExp('^'+name+'$'),replacement:fileURLToPath(new URL(path,import.meta.url))
}))},test:{setupFiles:['./prepare.ts']}}`;
function cli(flag = '--explain', expected = 0, ...extra) {
  write('out/calls', '');
  const r = spawnSync(process.execPath, [resolve('dist/cli/index.js'), 'math', flag, ...extra], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, TESTFOLD_KEEP: '1' },
  });
  assert.equal(r.status, expected, r.stdout + r.stderr);
  const plan =
    flag !== '--full' &&
    JSON.parse(r.stdout.split('\n').find((line) => line.startsWith('{"suite"')));
  const calls = read('out/calls').trim().split('\n').filter(Boolean).sort();
  if (flag === '--plan') {
    assert.deepEqual(calls, []);
    return plan;
  }
  const run = JSON.parse(
    r.stderr
      .split('\n')
      .find((line) => line.startsWith('TESTFOLD_RUN:'))
      .slice('TESTFOLD_RUN:'.length),
  );
  const { selection } = JSON.parse(readFileSync(join(run.runDir, 'summary.json'), 'utf8'))
    .suites[0];
  if (flag === '--explain') assert.equal(plan.reason, selection.reason);
  return { ...selection, calls };
}
try {
  mkdirSync(join(cwd, 'out'));
  write('package.json', '{"type":"module","private":true}');
  write('test-runner.config.mjs', 'export default ' + JSON.stringify(config));
  write('vitest.config.ts', aliases);
  write(
    'tsconfig.json',
    '{"compilerOptions":{"paths":{"@math/one":["./one.ts"],"@math/shared":["./shared.ts"]}}}',
  );
  mkdirSync(join(cwd, 'sibling'));
  write('sibling/tsconfig.json', '{"extends":"uninstalled/strict"}');
  write('types.ts', "import type {Value} from '@types/missing';export type Name=Value");
  write('shared.ts', 'export const shared=1');
  write(
    'prepare.ts',
    `import '@math/shared'
import {appendFileSync} from 'node:fs'
import {beforeEach} from 'vitest'
beforeEach(({task})=>{appendFileSync('out/calls',task.name+'\\n')})`,
  );
  write('one.ts', 'export const value=1');
  write('alternate.ts', 'export const value=2');
  write('one.test.ts', main);
  write(
    'two.test.ts',
    header +
      "import './shared';test('reader',async()=>{(await import('node:fs')).readFileSync('one.ts')})",
  );
  write(
    'three.test.ts',
    header +
      "import type {Name} from './types';const data={alias:1,paths:2};test('other',()=>expect(data.paths).toBe(2))",
  );
  const all = ['other', 'reader', 'unit'];
  const base = cli();
  assert.deepEqual(base.calls, all);
  const ids = Object.keys(base.attempts);
  assert.equal(ids.length, 3);
  assert.equal(cli().reused, 3);
  write('one.test.ts', main + '\n// edited');
  const plan = cli('--plan');
  assert.equal(plan.reused, 2, JSON.stringify(plan));
  assert.deepEqual(plan.tests[0].titles, ['nested', 'unit']);
  assert(ids.includes(plan.selected[0]));
  assert.deepEqual(cli().calls, ['unit']);
  write('one.ts', 'export const value=1 // edited');
  assert.deepEqual(cli().calls, ['reader', 'unit']);
  write('shared.ts', 'export const shared=2');
  assert.equal(cli('--plan').cause.dependency, 'shared.ts');
  assert.deepEqual(cli().calls, all);
  const three = read('three.test.ts');
  const isolated = { ...config, suites: [{ ...config.suites[0] }] };
  isolated.suites[0].incremental = {
    inputs: ['bootstrap.ts', '[id].json'],
    independent: [
      '[id].json',
      '[key].txt',
      'foreign.test.ts',
      'one.ts',
      'fixture.json',
      '*.yaml',
      'leaf.ts',
    ],
    rules: [{ input: 'rule.yaml', tests: 'three.test.ts' }],
  };
  write('test-runner.config.mjs', 'export default ' + JSON.stringify(isolated));
  write('vitest.config.ts', aliases.replace('test:{', "test:{exclude:['foreign.test.ts'],"));
  write('bootstrap.ts', "import './leaf'");
  write('leaf.ts', 'export default 1');
  write('rule.yaml', 'value: 1');
  write('unknown.txt', 'a');
  for (const file of ['[id].json', '[key].txt', 'k.txt']) write(file, '{}');
  write('fixture.json', '{}');
  write('foreign.test.ts', header + "test('foreign',()=>{})");
  write(
    'three.test.ts',
    header +
      "test.each([1,2])('case %i',async()=>{(await import('node:fs')).readFileSync('fixture.json')});test.skip('pending',()=>{})",
  );
  const full = cli('--full');
  write('[id].json', '{"new":true}');
  assert.equal(cli('--plan').reason, 'Declared suite input');
  write('[id].json', '{}');
  write('k.txt', 'changed');
  assert.equal(cli('--plan').reused, 0);
  write('k.txt', '{}');
  write('[key].txt', 'edited');
  assert.equal(cli('--plan').reused, 4);
  const passed = full.results.filter((t) => t.status === 'passed');
  assert.equal(passed.length, 4);
  assert.equal(full.results.length, 5);
  for (const item of passed) assert.deepEqual(full.attempts[item.id], ['passed']);
  write('foreign.test.ts', header + "test('foreign changed',()=>{})");
  const reused = cli();
  assert.deepEqual(reused.calls, []);
  assert.deepEqual(reused.reusedIds.sort(), passed.map((t) => t.id).sort());
  assert.deepEqual(
    reused.skippedIds,
    full.results.filter((t) => t.status === 'skipped').map((t) => t.id),
  );
  write('foreign.test.ts', header + "test('foreign again',()=>{})");
  write('one.ts', 'export const value=1 // mixed');
  assert.equal(cli('--plan').reused, 2);
  const mixed = cli();
  assert.deepEqual(mixed.calls, ['reader', 'unit']);
  const oracle = cli('--full');
  const expected = oracle.results.filter((t) => ['one.test.ts', 'two.test.ts'].includes(t.file));
  assert.equal(expected.length, 2);
  const byId = (a, b) => a.id.localeCompare(b.id);
  assert.deepEqual(mixed.results.sort(byId), expected.sort(byId));
  // A skipped reader cannot prove independence. Remove it for exact selection.
  write('rule.yaml', 'value: 2');
  assert.equal(cli('--plan').reused, 0);
  write('three.test.ts', read('three.test.ts').split(';test.skip')[0]);
  cli('--full');
  for (const name of ['rule.yaml', 'fixture.json']) {
    write(name, '{"x":1}');
    assert.deepEqual(cli().calls, ['case 1', 'case 2']);
  }
  write('leaf.ts', 'export default 2');
  assert.equal(cli('--plan').reason, 'Declared suite input');
  write('leaf.ts', 'export default 1');
  write('unknown.txt', 'b');
  assert.equal(cli('--plan').reused, 0);
  write('unknown.txt', 'a');
  write('added.yaml', 'a');
  assert.equal(cli('--plan').reused, 0);
  rmSync(join(cwd, 'added.yaml'));
  rmSync(join(cwd, 'rule.yaml'));
  assert.equal(cli('--plan').reused, 0);
  for (const f of [
    '[id].json',
    '[key].txt',
    'k.txt',
    'foreign.test.ts',
    'leaf.ts',
    'bootstrap.ts',
    'fixture.json',
    'unknown.txt',
  ])
    rmSync(join(cwd, f));
  write('vitest.config.ts', aliases);
  write('test-runner.config.mjs', 'export default ' + JSON.stringify(config));
  write('three.test.ts', three);
  cli('--full');
  write('one.test.ts', main + ";test('new',()=>expect(1).toBe(2))");
  const red = cli('--explain', 2);
  assert.deepEqual(red.calls, ['new', 'unit']);
  const reference = cli('--full', 2);
  assert.deepEqual(reference.calls, ['new', ...all]);
  for (const [id, attempts] of Object.entries(red.attempts))
    assert.deepEqual(reference.attempts[id], attempts);
  write('one.test.ts', main);
  write('vitest.config.ts', 'export default {resolve:{tsconfigPaths:true}}');
  write('tsconfig.json', '{"extends":"./mapping.json"}');
  write('mapping.json', '{"compilerOptions":{"paths":{"@math/*":["./*.ts"]}}}');
  write(
    'two.test.ts',
    header +
      "import data from './mapping.json';test('reader',()=>expect(data.compilerOptions.paths).toBeDefined())",
  );
  assert.equal(cli('--full').executed, 3);
  write('mapping.json', '{"compilerOptions":{"paths":{"@math/one":["./alternate.ts"]}}}');
  assert.equal(cli('--plan').cause.dependency, 'mapping.json');
  const remapped = cli('--explain', 2);
  assert.equal(remapped.executed, 3);
  assert.deepEqual(remapped.attempts, cli('--full', 2).attempts);
  write('mapping.json', '{"compilerOptions":{"paths":{"@math/one":["./one.ts"]}}}');
  write('one.test.ts', main + ";const p='./one.ts';test('dynamic',async()=>{await import(p)})");
  cli('--full');
  write('three.test.ts', read('three.test.ts') + '\n// edited');
  assert.equal(cli('--plan').cause.dependency, 'one.test.ts');
  write('one.test.ts', main);
  write('vitest.config.ts', aliases);
  write(
    'tsconfig.json',
    '{"compilerOptions":{"paths":{"@math/one":["./one.ts"],"@math/shared":["./shared.ts"]}}}',
  );
  write('one.test.ts', main + ";import {globSync} from 'node:fs';globSync('*.ts')");
  assert.equal(cli('--full').executed, 3);
  write('one.ts', 'export const value=1 // glob');
  assert.equal(cli('--plan').cause.file, 'one.test.ts');
  write('one.test.ts', main + ";test.each([1,2])('duplicate',()=>{})");
  assert.equal(cli().executed, 5);
  const duplicate = cli('--plan');
  assert.match(duplicate.reason, /Duplicate test identity/);
  assert.equal(duplicate.cause.file, 'one.test.ts');
  write('one.test.ts', main);
  write('second.ts', "import '@math/shared';import './prepare'");
  write('alternate.ts', 'export const value=1');
  write(
    'second.config.ts',
    aliases
      .replace('./prepare.ts', './second.ts')
      .replace('new URL(path,', "new URL(name==='@math/shared'?'./one.ts':'./alternate.ts',"),
  );
  cpSync(cwd, copy, {
    recursive: true,
    filter: (path) => path !== join(cwd, 'out') && path !== join(cwd, 'node_modules'),
  });
  const portable = { project: 'vitest', profile: 'node', environment: [] };
  const suites = [
    { ...config.suites[0], type: 'vitest' },
    {
      ...config.suites[0],
      name: 'second',
      command: config.suites[0].command + ' --config second.config.ts',
    },
  ];
  const runner = (dir) =>
    new TestRunner({ ...config, parallel: true, suites }, dir).run(undefined, { portable });
  const cold = await runner(cwd);
  mkdirSync(join(copy, 'out'), { recursive: true });
  const history = readFileSync(join(cold.runDir, 'portable.json'), 'utf8');
  assert(!history.includes(cwd));
  writeFileSync(join(copy, 'out/baseline.json'), history);
  writeFileSync(join(copy, 'one.ts'), 'export const value=1 // moved');
  function compareSuites(result, expected) {
    assert.equal(result.exitCode, 0);
    assert.equal(result.suites.length, 2);
    for (const suite of result.suites) {
      const all = cold.suites.find((item) => item.name === suite.name).selection.attempts;
      assert.equal(Object.keys(all).length, 3);
      const wanted = expected[suite.name] ?? Object.keys(all);
      assert.equal(suite.selection.executed, wanted.length, suite.selection.reason);
      assert.deepEqual(
        { ...suite.selection.attempts },
        Object.fromEntries(wanted.map((id) => [id, all[id]])),
      );
    }
  }
  // The same input is a private leaf in one project and shared setup in the other.
  compareSuites(await runner(copy), { math: plan.selected });
  // Isolate the other project's alias target against the same trusted baseline.
  writeFileSync(join(copy, 'one.ts'), read('one.ts'));
  writeFileSync(join(copy, 'alternate.ts'), 'export const value=1 // second only');
  const privateChange = await runner(copy);
  // No known reader in math cannot prove absence of an external consumer.
  assert.equal(
    privateChange.suites.find((s) => s.name === 'math').selection.reason,
    'Unknown impact: alternate.ts',
  );
  compareSuites(privateChange, { second: plan.selected });
  writeFileSync(join(copy, 'out/baseline.json'), '{}');
  compareSuites(await runner(copy), {});
  write(
    'vitest.config.ts',
    `export default {test:{projects:[
    {test:{name:'a',include:['one.test.ts','two.test.ts']}},
    {test:{name:'b',include:['three.test.ts']}}
  ]}}`,
  );
  write('one.test.ts', main.replace('@math/one', './one'));
  assert.equal(cli('--full').executed, 3);
  assert.match(cli('--plan').reason, /Incomplete Vitest dependency graph/);
  write('one.ts', 'export const value=1 // no project evidence');
  assert.match(cli('--plan').reason, /Incomplete Vitest dependency graph/);
  // Configured reporter with lifecycle evidence only, as in Vitest 5.0.
  const implicit = {
    ...config.suites[0],
    type: 'vitest',
    command: 'node ../../node_modules/vitest/vitest.mjs run',
  };
  write(
    'vitest.config.ts',
    `import Attempts from '../../dist/incremental/vitest.js';
    class Legacy extends Attempts {
      onTestRunEnd(modules,errors){
        super.onTestRunEnd(modules,errors)
        for(const m of modules)for(const t of m.children.allTests())delete t.meta().testfoldAttempts
      }
    }
    ` +
      read('vitest.config.ts').replace(
        'projects:',
        "reporters:[new Legacy(),['json',{outputFile:process.env.TESTFOLD_RESULT_FILE}]],projects:",
      ),
  );
  write(
    'test-runner.config.mjs',
    'export default ' + JSON.stringify({ ...config, suites: [implicit] }),
  );
  assert.equal(cli('--full').executed, 3);
  write('one.ts', 'export const value=1 // changed again');
  assert.match(cli('--plan').reason, /Incomplete Vitest dependency graph/);
  const incomplete = await new TestRunner({ ...config, suites: [implicit] }, cwd).run(undefined, {
    portable,
  });
  assert.equal(incomplete.exitCode, 0);
  assert(!existsSync(join(incomplete.runDir, 'portable.json')));

  // Whole-command Vitest groups keep their configured reporter and discovery.
  write(
    'vitest.config.ts',
    `import Attempts from '../../dist/incremental/vitest.js';
    export default {test:{reporters:[new Attempts(),['json',{outputFile:process.env.TESTFOLD_RESULT_FILE}]]}}`,
  );
  // The reporter is outside the project until copied into the fixture.
  for (const f of ['vitest.js', 'vite.js']) cpSync(resolve('dist/incremental', f), join(cwd, f));
  write('elsewhere.txt', 'one');
  const group = {
    ...implicit,
    incremental: {
      unit: 'command',
      inputs: ['shared.ts'],
      independent: ['elsewhere.txt', 'one.ts'],
    },
  };
  write(
    'test-runner.config.mjs',
    'export default ' + JSON.stringify({ ...config, suites: [group] }),
  );
  cli('--full');
  assert.equal(cli('--plan').reason, 'Incomplete Vitest dependency graph');
  write(
    'vitest.config.ts',
    read('vitest.config.ts').replace('../../dist/incremental/vitest.js', './vitest.js'),
  );
  const grouped = cli('--full');
  write('elsewhere.txt', 'two');
  const reuse = cli();
  assert.equal(reuse.reused, 3, JSON.stringify(reuse));
  write('one.ts', 'export const value=1 // group');
  assert.deepEqual(Object.keys(cli().attempts).sort(), Object.keys(grouped.attempts).sort());
  // A full command must load the new alias even when a previous
  // transform and an explicit environment value would keep the old one.
  const single = read('vitest.config.ts');
  const plain = read('one.test.ts');
  const originalCompiler = read('tsconfig.json');
  const reports = single.replace(
    'export default {test:',
    'export default {resolve:{tsconfigPaths:true},test:',
  );
  write('vitest.config.ts', reports);
  write('one.test.ts', main);
  write('tsconfig.json', '{"extends":"./mapping.json"}');
  write('mapping.json', '{"compilerOptions":{"paths":{"@math/one":["./one.ts"]}}}');
  write('alternate.ts', 'export const value=2');
  write(
    'test-runner.config.mjs',
    'export default ' +
      JSON.stringify({
        ...config,
        suites: [{ ...group, env: { VITEST_FS_MODULE_CACHE: 'true' } }],
      }),
  );
  const initialGroup = cli('--full');
  write('mapping.json', '{"compilerOptions":{"paths":{"@math/one":["./alternate.ts"]}}}');
  assert.equal(cli('--plan').cause.dependency, 'mapping.json');
  const changed = cli('--explain', 1);
  const failedId = changed.results.find((t) => t.status === 'failed').id;
  assert(initialGroup.results.some((t) => t.id === failedId && t.status === 'passed'));
  assert.deepEqual(changed.attempts, cli('--full', 1).attempts);
  assert.deepEqual(Object.keys(cli('--explain', 1, '--file', 'one.test.ts').attempts), [failedId]);
  write('mapping.json', '{"compilerOptions":{"paths":{"@math/one":["./one.ts"]}}}');
  assert.deepEqual(cli('--explain', 0, '--failed').attempts, initialGroup.attempts);
  write('vitest.config.ts', reports.replace('reporters:', 'fsModuleCache:true,reporters:'));
  cli('--full', 2);
  assert.equal(cli('--plan').reused, 0);
  // Explicit filters bypass graph capture but must still resolve fresh aliases.
  write('vitest.config.ts', reports);
  write(
    'test-runner.config.mjs',
    'export default ' + JSON.stringify({ ...config, suites: [implicit] }),
  );
  const filtered = (code, ...args) =>
    cli('--explain', code, ...args).results.find((t) => t.id === failedId);
  const file = ['--file', 'one.test.ts'];
  assert.equal(filtered(0, ...file).status, 'passed');
  write('mapping.json', '{"compilerOptions":{"paths":{"@math/one":["./alternate.ts"]}}}');
  assert.equal(filtered(1, ...file).status, 'failed');
  assert.equal(filtered(1, '--grep', 'unit').status, 'failed');
  assert.equal(filtered(1, '--', 'one.test.ts').status, 'failed');
  assert.equal(cli('--full', 1).results.find((t) => t.id === failedId).status, 'failed');
  write('mapping.json', '{"compilerOptions":{"paths":{"@math/one":["./one.ts"]}}}');
  assert.equal(filtered(0, ...file).status, 'passed');
  write('one.test.ts', plain);
  write('vitest.config.ts', single);
  write('tsconfig.json', originalCompiler);
  write('alternate.ts', 'export const value=1');
  const guarded = [];
  let allowed = true;
  const guardedRunner = new TestRunner(
    {
      ...config,
      suites: [implicit],
      hooks: {
        async beforeReuse(s) {
          guarded.push(s.name);
          return { ok: allowed };
        },
      },
    },
    cwd,
  );
  const runGuard = (options) => guardedRunner.run(undefined, options);
  assert.equal((await runGuard({ full: true })).exitCode, 0);
  write('one.ts', 'export const value=1 // guarded');
  const partial = await runGuard();
  assert.equal(partial.exitCode, 0);
  assert.equal(partial.suites[0].selection.executed, 1);
  assert.equal(partial.suites[0].selection.reusedIds.length, 2);
  allowed = false;
  write('one.ts', 'export const value=1 // rejected');
  const rejected = await runGuard();
  assert.equal(rejected.exitCode, 2);
  assert(!rejected.suites[0].selection?.reusedIds?.length);
  const resumed = await runGuard({ failed: true });
  assert.equal(resumed.suites[0].selection.executed, 3);
  assert.equal(resumed.exitCode, 0);
  assert.deepEqual(guarded, ['math', 'math']);

  // Changing the input of a Testfold hook affects even tests with no direct import.
  write('vitest.config.ts', 'export default {}');
  write('settings.mjs', "export const mode='ok'");
  write(
    'custom.mjs',
    `import {mode} from './settings.mjs';
    export default {...${JSON.stringify(config)},hooks:{beforeSuite:async s=>{s.env={...s.env,CASE_MODE:mode}}}}`,
  );
  write('one.test.ts', header + "import './settings.mjs';test('direct',()=>{})");
  write('two.test.ts', header + "test('hook',()=>expect(process.env.CASE_MODE).toBe('ok'))");
  const custom = ['-c', 'custom.mjs'];
  assert.equal(cli('--full', 0, ...custom).executed, 3);
  write('settings.mjs', "export const mode='changed'");
  const affected = cli('--explain', 2, ...custom);
  assert.deepEqual(affected.cause, { file: 'custom.mjs', dependency: 'settings.mjs' });
  assert.deepEqual(affected.attempts, cli('--full', 2, ...custom).attempts);
  await checkShared({ cwd, config, cli, write, header });
  console.log('Vitest resolution, setup, selection and portable history passed');
} finally {
  for (const dir of [cwd, copy]) rmSync(dir, { recursive: true, force: true });
}
