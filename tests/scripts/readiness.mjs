import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { readiness } from 'testfold';

const parent = resolve('agent_temp_files_local');
mkdirSync(parent, { recursive: true });
const cwd = mkdtempSync(join(parent, 'ready-'));
const write = (file, body) => writeFileSync(join(cwd, file), body);
const counter = join(cwd, 'test-results', 'checks');
const count = () => (existsSync(counter) ? readFileSync(counter, 'utf8').length : 0);
const config = 'app/testfold.config.ts';
function run(code, checks, args = [], env = {}) {
  const before = count();
  const child = spawnSync(process.execPath, [resolve('dist/cli/index.js'), '-c', config, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 45000,
    env: {
      ...process.env,
      TESTFOLD_KEEP: '1',
      TESTFOLD_CI_PROFILE: '',
      TF_STOP: undefined,
      NO_COLOR: '1',
      FORCE_COLOR: undefined,
      ...env,
    },
  });
  const log = child.stdout + child.stderr;
  assert.equal(child.status, code, log);
  assert.equal(count() - before, checks, log);
  if (args.includes('--dry-run')) return;
  if (args.includes('--plan')) {
    assert.match(child.stderr, /reuse of 1 pending beforeReuse/);
    assert.doesNotMatch(child.stderr, / · cached · /);
    return;
  }
  const header = child.stderr.split('\n').find((l) => l.startsWith('TESTFOLD_RUN:'));
  const { runDir } = JSON.parse(header.slice('TESTFOLD_RUN:'.length));
  const report = JSON.parse(readFileSync(join(runDir, 'summary.json'), 'utf8'));
  assert.equal(report.exitCode, code);
  return report;
}
function results(report, history = []) {
  return report.suites
    .flatMap((s) => [
      ...(s.selection.results ?? []).map((t) => [
        s.name,
        t.id,
        t.status,
        s.selection.attempts[t.id],
      ]),
      ...(s.selection.reusedIds ?? []).map((id) =>
        history.find(([name, key]) => name === s.name && key === id),
      ),
    ])
    .sort();
}
try {
  // A CLI without the protocol sees an ordinary failed guard.
  const unsupported = readiness('node check.cjs');
  assert.equal(unsupported.ok, false);
  assert.match(unsupported.error, /compatible versions/);
  mkdirSync(join(cwd, 'node_modules'));
  symlinkSync(resolve('node_modules/.bin'), join(cwd, 'node_modules/.bin'), 'dir');
  write('package.json', '{"private":true}');
  const local = join(cwd, 'app', 'node_modules', 'testfold');
  mkdirSync(local, { recursive: true });
  cpSync(resolve('package.json'), join(local, 'package.json'));
  cpSync(resolve('dist'), join(local, 'dist'), { recursive: true });
  write(
    'check.cjs',
    `
    const fs=require('node:fs');
    fs.appendFileSync('test-results/checks','x');
    if(process.env.NO_COLOR!=='1'||process.env.FORCE_COLOR!==undefined) throw Error('Runner environment changed');
    if(process.env.TF_SUITE || process.env.TESTFOLD_RESULT_FILE) throw Error('Worker environment leaked');
    if(fs.readFileSync('stand.txt','utf8')!=='up'){console.error('Stand offline');process.exit(17)}
  `,
  );
  write('stand.txt', 'up');
  write('README.md', 'first');
  write('value.js', 'module.exports=1');
  const names = ['alpha', 'beta', 'control'];
  for (const name of names)
    write(
      name + '.test.cjs',
      `test('${name}',()=>expect(${name === 'alpha' ? "require('./value.js')" : '1'}).toBe(1))`,
    );
  function configure(command, shared = false) {
    write(
      config,
      `
      import {readiness} from 'testfold';
      ${shared ? "import {execFileSync} from 'node:child_process';" : ''}
      async function guard(s){
        if(s.name==='control')return;
        if(process.env.TF_STOP)return {ok:false,error:'Rejected before check'};
        ${shared ? `if(s.name==='alpha')process.env.SHARED_RESULT=execFileSync(process.execPath,['-p',"require('fs').readFileSync('common.txt','utf8')"],{encoding:'utf8'}).trim();` : ''}
        return readiness(${JSON.stringify(command)});
      }
      export default {failFast:false,parallel:${!shared},suites:${JSON.stringify(names.map((name) => ({ name, type: 'jest', files: [name + '.test.cjs'], env: { TF_SUITE: '1' } })))},hooks:{beforeSuite:guard,beforeReuse:guard}}
    `,
    );
  }
  configure('node check.cjs');
  run(0, 0, ['--dry-run']);
  const base = run(0, 1);
  run(0, 0, ['--plan']);
  const repeat = run(0, 1);
  assert.equal(repeat.reused, 3);
  assert.deepEqual(results(repeat, results(base)), results(base));
  write('README.md', 'updated');
  assert.equal(run(0, 1).reused, 3);
  write('stand.txt', 'down');
  const down = run(2, 1);
  const full = run(2, 1, ['--full']);
  assert.deepEqual(down.errors, full.errors);
  for (const report of [down, full]) {
    assert.equal(report.errors.filter((s) => s.includes('Stand offline')).length, 2);
    assert(report.suites.find((s) => s.name === 'control').success);
    for (const suite of report.suites.filter((s) => s.name !== 'control')) {
      assert.equal(suite.errorCategory, 'infra_error');
      assert(!suite.selection);
    }
  }
  run(0, 0, ['control']);
  run(2, 0, ['alpha'], { TF_STOP: 'yes' });
  write('stand.txt', 'up');
  run(0, 1, ['beta']);
  assert.deepEqual(results(run(0, 1, ['--full'])), results(base));
  write('value.js', 'module.exports=2');
  const broken = run(1, 1);
  assert.equal(broken.reused, 2);
  assert.deepEqual(results(broken, results(base)), results(run(1, 1, ['--full'])));
  configure('missing-testfold-readiness-command');
  assert.equal(run(2, 0, ['--full']).suites.filter((s) => !s.success).length, 2);
  // A regular hook can pass command output to another suite. Its effect
  // must still be observed even if the hook also requires readiness.
  write('value.js', 'module.exports=1');
  configure('node check.cjs', true);
  write('common.txt', 'good');
  write('control.test.cjs', "test('control',()=>expect(process.env.SHARED_RESULT).toBe('good'))");
  run(0, 1, ['--full']);
  write('common.txt', 'bad');
  const neighbor = run(1, 1);
  assert.equal(neighbor.suites.find((s) => s.name === 'control').failed, 1);
  assert.deepEqual(results(neighbor), results(run(1, 1, ['--full'])));
  console.log('Readiness, parallel guards, workspace loading and shared effects passed');
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
