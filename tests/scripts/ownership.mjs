import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';

const parent = resolve('agent_temp_files_local');
mkdirSync(parent, { recursive: true });
const roots = [];
const sentinel = 'private-fixture-value';
const cli = resolve('dist/cli/index.js');
function project(engine) {
  const dir = mkdtempSync(join(parent, 'owners-'));
  roots.push(dir);
  mkdirSync(join(dir, 'node_modules'));
  symlinkSync(resolve('node_modules/.bin'), join(dir, 'node_modules/.bin'), 'dir');
  symlinkSync(resolve('.'), join(dir, 'node_modules/testfold'), 'dir');
  const write = (name, body) => writeFileSync(join(dir, name), body);
  const vite = engine === 'vitest';
  write(
    'package.json',
    JSON.stringify({
      type: vite ? 'module' : 'commonjs',
      scripts: { test: vite ? 'vitest run' : 'jest --runInBand' },
      devDependencies: { [engine]: vite ? '5' : '30' },
    }),
  );
  for (const key of ['A', 'B']) {
    write(key + '.js', (vite ? 'export default ' : 'module.exports=') + 'process.env.TF_' + key);
    write(
      key + '.test.js',
      (vite
        ? `import {test,expect} from 'vitest';import value from './${key}.js';`
        : `const value=require('./${key}');`) + `test('${key}',()=>expect(!!value).toBe(false))`,
    );
  }
  function run(code, env = {}, ...args) {
    const child = spawnSync(process.execPath, [cli, ...args], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 45000,
      env: {
        ...process.env,
        TESTFOLD_CI_PROFILE: '',
        TESTFOLD_KEEP: '1',
        TF_A: undefined,
        TF_B: undefined,
        ...env,
      },
    });
    assert.equal(child.status, code, child.stderr + child.stdout);
    assert(!(child.stderr + child.stdout).includes(sentinel));
    if (args.includes('--plan'))
      return { selection: JSON.parse(child.stdout), stderr: child.stderr };
    const runDir = JSON.parse(
      child.stderr
        .split('\n')
        .find((s) => s.startsWith('TESTFOLD_RUN:'))
        .slice(13),
    ).runDir;
    const summary = JSON.parse(readFileSync(join(runDir, 'summary.json')));
    assert.equal(summary.exitCode, code);
    return { selection: summary.suites[0].selection, stderr: child.stderr, runDir };
  }
  return { dir, write, run };
}
function compareFailure(actual, reference) {
  const failed = (report) =>
    report.selection.results
      .filter((t) => t.status === 'failed')
      .map((t) => [t.id, t.file, report.selection.attempts[t.id]]);
  assert.equal(failed(actual).length, 1);
  assert.deepEqual(failed(actual), failed(reference));
}
try {
  for (const engine of ['jest', 'vitest']) {
    const { write, run } = project(engine);
    assert.doesNotMatch(run(0).stderr, /Testfold warning/);
    assert.equal(run(0).selection.reused, 2);
    const local = run(0, { TF_A: '' }, '--plan').selection;
    assert.equal(local.reused, 1, JSON.stringify(local));
    assert.deepEqual(local.causes.find((c) => c.setting === 'TF_A').owners, ['A.test.js']);
    assert.equal(run(0, { TF_A: '' }).selection.executed, 1);
    const env = { TF_A: '', TF_B: sentinel };
    const affected = run(1, env);
    assert.equal(affected.selection.reused, 1);
    compareFailure(affected, run(1, env, '--full'));
    run(0, {}, '--full');
    const changed = { TF_B: sentinel };
    write(
      'A.js',
      engine === 'jest' ? "module.exports=require('./B')" : "export {default} from './B.js'",
    );
    const newEdge = run(0, changed, '--plan').selection;
    assert.equal(newEdge.reused, 0);
    assert.deepEqual(newEdge.causes.find((c) => c.setting === 'TF_B').owners.sort(), [
      'A.test.js',
      'B.test.js',
    ]);
    const both = run(1, changed).selection;
    assert.equal(both.executed, 2);
    assert.deepEqual(both.attempts, run(1, changed, '--full').selection.attempts);
    write('A.js', (engine === 'jest' ? 'module.exports=' : 'export default ') + 'process.env.TF_A');
    const setup = engine === 'jest' ? 'jest.config.cjs' : 'vitest.config.js';
    write(
      setup,
      engine === 'jest'
        ? "module.exports={setupFiles:['<rootDir>/setup.js']}"
        : "export default {test:{setupFiles:['./setup.js']}}",
    );
    write('setup.js', 'if(process.env.TF_A) throw Error("setup failure")');
    run(0, {}, '--full');
    const plan = run(0, { TF_A: '' }, '--plan');
    assert.equal(plan.selection.reused, 0);
    assert(plan.selection.causes.some((c) => c.file === 'setup.js' && c.scope === 'suite'));
    assert(plan.selection.causes.some((c) => c.file === 'A.js'));
    assert.match(plan.stderr, /Check selection.*2\/2.*setup.js/);
    assert.match(plan.stderr, /ask the user/);
    assert.match(run(0, { TF_A: '' }).stderr, /Testfold warning/);
    assert.doesNotMatch(run(0, { TF_A: '' }, '--full').stderr, /Check selection/);
    const failure = { TF_A: sentinel };
    const ordinary = run(2, failure);
    assert.equal(ordinary.selection.reused, 0);
    const forced = run(2, failure, '--full');
    assert.deepEqual(ordinary.selection.attempts, forced.selection.attempts);
    run(0, {}, '--full');
    write('setup.js', 'void process.env[global.key]');
    write(
      'A.js',
      (engine === 'jest' ? 'module.exports=' : 'export default ') + 'process.env[global.other]',
    );
    const multi = run(0, {}, '--plan');
    for (const name of ['A.js', 'setup.js'])
      assert(multi.selection.causes.some((c) => c.file === name && c.line === 1));
    assert.match(multi.stderr, /Check dependency tracking/);
    assert.match(multi.stderr, /ask the user/);
    write(
      'A.js',
      (engine === 'jest' ? 'module.exports=' : 'export default ') +
        'process.env[global.other] || process.env.TF_A',
    );
    run(0, {}, '--full');
    const mixed = run(0, { TF_A: sentinel }, '--plan').selection;
    assert.deepEqual(mixed.changedEnvironment, ['TF_A']);
    assert(mixed.causes.some((c) => c.setting === 'TF_A' && c.owners.includes('A.test.js')));
    assert(mixed.causes.some((c) => c.sharedBy?.includes('setup.js')));
    console.log(engine, 'local input, shared setup, simultaneous causes and warnings passed');
  }
  for (const mode of ['manifest', 'setupFiles', 'setupFilesAfterEnv']) {
    const { dir, write, run } = project('jest');
    write('A.js', 'global.fromSetup=process.env.TF_A;module.exports=42');
    write('A.test.js', "const a=require('./A'); test('A',()=>expect(a).toBe(42))");
    write('B.test.js', "test('B',()=>expect(!!global.fromSetup).toBe(false))");
    if (mode === 'manifest') {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json')));
      write('package.json', JSON.stringify({ ...pkg, jest: { setupFiles: ['<rootDir>/A.js'] } }));
    } else
      write('jest.config.cjs', `const name='A';module.exports={${mode}:['<rootDir>/'+name+'.js']}`);
    run(0, {}, '--full');
    const env = { TF_A: sentinel };
    const planned = run(0, env, '--plan').selection;
    assert.equal(planned.reused, 0);
    assert(planned.causes.some((c) => c.file === 'A.js' && c.scope === 'suite'));
    const actual = run(1, env);
    assert.equal(actual.selection.executed, 2);
    assert.equal(run(0, env, '--plan').selection.reused, 1);
    compareFailure(actual, run(1, env, '--full'));
  }
  const alias = project('jest');
  mkdirSync(join(alias.dir, 'lib'));
  alias.write(
    'jest.config.cjs',
    `module.exports={
    testMatch:['<rootDir>/A.test.js','<rootDir>/B.test.js'],
    transform:{'^.+[.]tsx?$':['ts-jest',{tsconfig:{isolatedModules:true},diagnostics:false}]},
    moduleNameMapper:{'^@example/(.+)$':'<rootDir>/lib/$1','^([.]{1,2}/.*)[.]js$':'$1'}
  }`,
  );
  alias.write('lib/index.ts', "export {value} from './value.js'");
  alias.write('lib/value.ts', 'export const value=process.env.TF_A');
  alias.write('unrelated.js', 'process.env[global.other]');
  alias.write('A.js', "module.exports=require('@example/index').value");
  alias.run(0, {}, '--full');
  const input = { TF_A: sentinel };
  const mapped = alias.run(1, input, '--explain');
  assert.equal(mapped.selection.reused, 1, JSON.stringify(mapped.selection.causes));
  assert.deepEqual(mapped.selection.causes.find((c) => c.setting === 'TF_A').owners, ['A.test.js']);
  compareFailure(mapped, alias.run(1, input, '--full'));
  alias.write(
    'A.js',
    "if(global.branch)require('@example/unseen');module.exports=require('@example/index').value",
  );
  alias.run(0, {}, '--full');
  const uncertain = alias.run(0, {}, '--plan').selection;
  assert.equal(uncertain.reused, 0);
  assert(uncertain.causes.some((c) => c.file === 'A.js' && c.source === 'import'));
  const esm = { NODE_OPTIONS: '--experimental-vm-modules' };
  alias.write(
    'package.json',
    JSON.stringify({
      type: 'module',
      scripts: { test: 'jest --runInBand' },
      devDependencies: { jest: '30' },
    }),
  );
  alias.write(
    'A.test.js',
    "import {value} from '@example/index';test('A',()=>expect(!!value).toBe(false))",
  );
  alias.write('B.test.js', "test('B',()=>expect(1).toBe(1))");
  alias.write(
    'lib/index.ts',
    "import type {Unloaded} from '@example/declarations';export {value} from './value.js'",
  );
  alias.write(
    'jest.config.cjs',
    readFileSync(join(alias.dir, 'jest.config.cjs'), 'utf8')
      .replace('module.exports={', "module.exports={extensionsToTreatAsEsm:['.ts'],")
      .replace('tsconfig:{', "useESM:true,tsconfig:{module:'ESNext',"),
  );
  alias.run(0, esm, '--full');
  const esmFailure = alias.run(1, { ...esm, ...input });
  assert.equal(esmFailure.selection.reused, 1);
  assert.deepEqual(esmFailure.selection.causes.find((c) => c.setting === 'TF_A').owners, [
    'A.test.js',
  ]);
  compareFailure(esmFailure, alias.run(1, { ...esm, ...input }, '--full'));
  const ci = {
    TESTFOLD_CI_PROFILE: 'owners',
    TESTFOLD_CI_PROJECT: 'fixture',
    TESTFOLD_CI_RESTORED: 'true',
  };
  const first = project('jest'),
    second = project('jest');
  const base = first.run(0, ci, '--full');
  function transfer(from, to) {
    mkdirSync(join(to.dir, 'test-results'), { recursive: true });
    copyFileSync(join(from.runDir, 'portable.json'), join(to.dir, 'test-results/baseline.json'));
  }
  transfer(base, second);
  const partial = second.run(0, { ...ci, TF_A: '' });
  assert.equal(partial.selection.reused, 1);
  transfer(partial, first);
  const env = { ...ci, TF_A: '', TF_B: sentinel };
  const next = first.run(1, env);
  assert.equal(next.selection.reused, 1);
  compareFailure(next, first.run(1, env, '--full'));
  console.log('Portable partial history retained the second reader');
} finally {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
}
