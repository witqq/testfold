import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import {
  readFileSync,
  writeFileSync,
  appendFileSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  renameSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { ObservationPlan, TestRunner } from '../../dist/core/runner.js';

const root = resolve('agent_temp_files_local');
mkdirSync(root, { recursive: true });
const cwd = mkdtempSync(join(root, 'retry-'));
const path = (f) => join(cwd, f);
const write = (f, value) => writeFileSync(path(f), value);
const read = (f) => readFileSync(path(f), 'utf8');
const cli = resolve('dist/cli/index.js');
const run = (status, ...flags) => {
  const r = spawnSync(process.execPath, [cli, ...flags], { cwd, encoding: 'utf8', timeout: 30000 });
  assert.equal(r.status, status, r.stderr + r.stdout);
  const line = r.stderr.split('\n').find((l) => l.startsWith('TESTFOLD_RUN:'));
  if (!line || status === 2) return r;
  const { runDir } = JSON.parse(line.slice(13));
  const suite = JSON.parse(readFileSync(join(runDir, 'summary.json'))).suites[0];
  if (suite.selection?.flaky.length) assert.match(r.stdout, /flaky 1/);
  return suite;
};
const suite = {
  name: 'retry',
  type: 'jest',
  command:
    'node ../../node_modules/jest/bin/jest.js --runInBand --json --outputFile "$TESTFOLD_RESULT_FILE"',
  resultFile: 'report.json',
};
const policy = { retrySafe: true, nativeRetriesDisabled: true, retries: 1 };
function configure(incremental, extra = '') {
  write(
    'test-runner.config.mjs',
    'export default {...' +
      JSON.stringify({
        artifactsDir: 'out',
        suites: [{ ...suite, incremental }],
        reporters: ['json', 'console'],
      }) +
      ',' +
      extra +
      '}',
  );
}
write('package.json', '{"private":true}');
write('jest.config.cjs', 'module.exports={transform:{}}');
mkdirSync(path('out'));
const mark = "const fs=require('node:fs');const call=k=>fs.appendFileSync('out/calls',k);";
const fresh = () => write('out/calls', '');
const calls = () => read('out/calls').split('').sort().join('');
configure(policy);
const flaky =
  mark +
  "test('flaky',()=>{call('a');expect(fs.readFileSync('out/calls','utf8').split('a').length).toBe(3)});test('other',()=>call('b'));";
write('a.test.js', flaky);
fresh();
const retried = run(0);
assert.equal(calls(), 'aab');
assert.equal(retried.selection.flaky.length, 1);
assert.deepEqual(retried.selection.attempts[retried.selection.flaky[0]], ['failed', 'passed']);
assert.equal(JSON.parse(readFileSync(retried.selection.attemptsFiles[0])).numFailedTests, 1);
assert.equal(JSON.parse(readFileSync(retried.selection.attemptsFiles[1])).numPassedTests, 1);
const history = new ObservationPlan();
const runner = await TestRunner.fromConfigFile(path('test-runner.config.mjs'), cwd);
await runner.run(undefined, history);
const evidence = history.suites.get('retry');
assert.deepEqual(evidence.tests.find((t) => t.id === retried.selection.flaky[0]).attempts, [
  'failed',
  'passed',
]);
assert.deepEqual(evidence.complete, { graph: false, calls: false, readsById: false });
assert(evidence.tests.every((t) => !t.calls && !t.inputs && !t.hits));
assert.equal(calls(), 'aab');
const journal = new DatabaseSync(path('out/.incremental/v1.sqlite'));
assert.deepEqual(
  journal
    .prepare('select statuses from attempts where identity=? order by batch')
    .all(retried.selection.flaky[0])
    .map((row) => JSON.parse(row.statuses)),
  [['failed'], ['passed']],
);
fresh();
run(0, '--grep', 'other');
assert.equal(calls(), 'b');
assert.equal(
  journal.prepare('select count(*) n from attempts where seq=(select max(seq) from runs)').get().n,
  1,
);
journal.close();
configure({ ...policy, groupByFile: true });
fresh();
run(0);
assert.equal(calls(), 'aabb');
configure({ retrySafe: true, retries: 2 });
fresh();
write('a.test.js', 'jest.retryTimes(3);' + flaky);
assert.match(run(2).stderr, /retry budget/);
assert.equal(calls(), '');
configure({ retrySafe: true });
write('a.test.js', 'jest.retryTimes(1);' + flaky);
assert.equal(run(0).selection.flaky.length, 1);
assert.equal(calls(), 'aab');
configure(policy);
fresh();
write('b.test.js', "afterAll(()=>{throw Error('shutdown')});test('pass',()=>{})");
write('a.test.js', flaky);
run(2);
assert.equal(calls(), 'ab');
rmSync(path('b.test.js'));
fresh();
write('a.test.js', flaky.replace("'flaky'", "'Test suite failed to run'"));
run(0);
assert.equal(calls(), 'aab');
fresh();
write('a.test.js', flaky + "afterAll(()=>{throw Error('shutdown')});");
run(2);
assert.equal(calls(), 'ab');
fresh();
write(
  'a.test.js',
  mark + "test('bad',()=>{call('a');throw Error('bad')});test('ok',()=>call('b'));",
);
run(1);
assert.equal(calls(), 'aab');
const db = new DatabaseSync(path('out/.incremental/v1.sqlite'));
assert.equal(
  db
    .prepare(
      "select count(*) as n from attempts where statuses like '%failed%' and seq=(select max(seq) from runs)",
    )
    .get().n,
  2,
);
db.close();
configure({ retrySafe: true });
fresh();
write(
  'a.test.js',
  mark +
    "test('bad',()=>{call('a');expect(fs.existsSync('out/fix')).toBe(true)});test('ok',()=>call('b'));",
);
write('b.test.js', mark + "require('./two');test('other',()=>call('c'))");
write('two.js', 'module.exports=1');
run(1);
fresh();
write('out/fix', '');
write('two.js', 'module.exports=2');
assert.equal(run(0, '--failed').passed, 2);
assert.equal(calls(), 'ac');

// Stop between independent file commands, exactly at the second child registration.
write('one.js', 'module.exports=1');
write('a.test.js', mark + "require('./one');test('first',()=>call('a'))");
function interrupt(hook, pending = false) {
  configure(
    { retrySafe: true },
    hook === 'guard'
      ? "hooks:{afterSuite:async()=>{if(globalThis.interruptRun){process.kill(process.pid,'SIGKILL');return {ok:false}}}}"
      : hook
        ? "hooks:{afterAll:async()=>{if(globalThis.interruptRun)process.kill(process.pid,'SIGKILL')}}"
        : '',
  );
  fresh();
  run(0, '--full');
  fresh();
  for (const file of ['one.js', 'two.js']) appendFileSync(path(file), '\n// edit');
  const program = `
 import fs from 'node:fs';import cp from 'node:child_process';import {syncBuiltinESMExports} from 'node:module';
 globalThis.interruptRun=true;
 const original=cp.spawn;let count=0;
 const write=fs.writeFileSync;
 if(!${!!hook}&&!${pending})fs.writeFileSync=(...args)=>{if(String(args[0]).includes('/child-pending-')&&count===1)process.kill(process.pid,'SIGKILL');return write(...args)};
 cp.spawn=(...args)=>{if(!${!!hook}&&++count===2)process.kill(process.pid,'SIGKILL');return original(...args)};
 syncBuiltinESMExports();process.argv=['node','testfold'];await import(${JSON.stringify(cli)});
 `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', program], {
    cwd,
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  const first = calls();
  assert.equal(first.length, hook ? 2 : 1);
  fresh();
  run(0);
  if (hook || pending) assert.equal(calls(), 'ac');
  else assert.equal((first + calls()).split('').sort().join(''), 'ac');
}
interrupt(false);
interrupt(false, true);
interrupt(true);
interrupt('guard');

// Simulate an external system with a durable file. Kill the owner while its
// detached writer finishes, then change filters and rebuild the versioned index.
const unsafe = { external: true, nativeRetriesDisabled: true };
configure(unsafe);
write(
  'a.test.js',
  mark +
    "test('external',async()=>{call('e');while(!fs.existsSync('out/release'))await new Promise(r=>setTimeout(r,20))},20000);",
);
rmSync(path('b.test.js'));
fresh();
const owner = spawn(process.execPath, [cli], { cwd, stdio: ['ignore', 'ignore', 'pipe'] });
const ended = once(owner, 'close');
let stderr = '';
owner.stderr.on('data', (c) => (stderr += c));
try {
  for (let i = 0; i < 500 && !calls(); i++) await delay(20);
  assert.equal(calls(), 'e', stderr);
  const runId = JSON.parse(stderr.split('TESTFOLD_RUN:')[1].split('\n')[0]).runId;
  assert.match(run(2, '--file', 'a.test.js').stderr, /Reconcile/);
  assert.match(run(2, '--acknowledge', runId).stderr, /still active/);
  owner.kill('SIGKILL');
  await ended;
  write('out/release', '');
  renameSync(path('out/.incremental'), path('out/archived'));
  assert.match(run(2, '--rebuild-index').stderr, /Reconcile/);
  configure(
    unsafe,
    'suites:' +
      JSON.stringify([
        { ...suite, incremental: unsafe },
        { ...suite, name: 'different' },
      ]),
  );
  assert.match(run(2).stderr, /Reconcile/);
  configure(unsafe);
  assert.equal(calls(), 'e');
  run(2, '--failed');
  run(2, '--', '--retry=2');
  assert.equal(calls(), 'e');
  const check = await import('../../dist/core/run-artifacts.js');
  for (
    let i = 0;
    i < 500 &&
    existsSync(path('out/runs/' + runId)) &&
    !(await check.writersStopped(path('out/runs/' + runId)));
    i++
  )
    await delay(20);
  run(0, '--acknowledge', runId);
  assert.equal(calls(), 'ee');
} finally {
  write('out/release', '');
  await ended;
}
// Both runners race for an initially unclaimed scope.
rmSync(path('out/release'));
fresh();
const pair = [0, 1].map(() => spawn(process.execPath, [cli], { cwd, stdio: 'ignore' }));
const exits = pair.map((p) => once(p, 'close').then(([code]) => code));
try {
  for (let i = 0; i < 500 && !calls(); i++) await delay(20);
  assert.equal(await Promise.race(exits), 2);
  assert.equal(calls(), 'e');
} finally {
  write('out/release', '');
  await Promise.all(exits);
}
assert.equal(calls(), 'e');
configure({ external: true });
run(2);
assert.equal(calls(), 'e');
write(
  'playwright.config.cjs',
  "module.exports={respectGitIgnore:false,reporter:[['json',{outputFile:process.env.TESTFOLD_RESULT_FILE}]],outputDir:process.env.TESTFOLD_ARTIFACTS_DIR+'/pw',testMatch:/serial.spec.cjs/}",
);
write(
  'serial.spec.cjs',
  mark +
    `const {test,expect}=require('@playwright/test');
test.describe.serial('flow',()=>{test('first',()=>{call('a');expect(fs.readFileSync('out/calls','utf8').length).toBe(2)});test('dependent',()=>call('b'));test.skip('disabled',()=>call('x'))})`,
);
suite.type = 'playwright';
suite.command = 'node ../../node_modules/@playwright/test/cli.js test';
configure({ ...policy, groupByFile: true });
fresh();
const serial = run(0);
assert.equal(calls(), 'aab');
assert.equal(serial.passed, 2);
assert.equal(serial.skipped, 1);
configure({ groupByFile: true, retrySafe: true });
fresh();
run(1);
run(0, '--failed');
assert.equal(calls(), 'aab');
fresh();
write(
  'serial.spec.cjs',
  mark +
    `const {test,expect}=require('@playwright/test');
test.describe.serial('flow',()=>{
 test('first',()=>{call('a');expect(fs.readFileSync('out/calls','utf8')).not.toBe('aba')});
 test('second',()=>{call('b');expect(fs.readFileSync('out/calls','utf8').length).toBeGreaterThan(2)});
 test('third',()=>call('c'))})`,
);
assert.equal(run(1).skipped, 1);
assert.equal(run(1, '--failed').skipped, 2);
assert.equal(run(0, '--failed').passed, 3);
assert.equal(calls(), 'aaabbc');
configure({ ...policy, groupByFile: true });
fresh();
write(
  'serial.spec.cjs',
  mark +
    `const {test,expect}=require('@playwright/test');
test.fail('known',()=>{throw Error('expected')});
test('transient',()=>{call('a');expect(fs.readFileSync('out/calls','utf8')).toBe('aa')})`,
);
const expected = run(0);
assert.equal(expected.selection.flaky.length, 1);
assert.deepEqual(expected.selection.attempts[expected.selection.flaky[0]], ['failed', 'passed']);
configure({ retrySafe: true });
write(
  'serial.spec.cjs',
  `const {test}=require('@playwright/test'); test.describe.configure({retries:1}); test('slow',async({},info)=>{if(!info.retry){test.setTimeout(100);await new Promise(resolve=>setTimeout(resolve,2000))}})`,
);
const timed = run(0, '--grep', 'slow');
assert.equal(timed.selection.flaky.length, 1);
assert.deepEqual(Object.values(timed.selection.attempts), [['timedOut', 'passed']]);

const vitestConfig = `import Attempts from '../../dist/incremental/vitest.js';
export default {test:{reporters:[new Attempts(),['json',{outputFile:process.env.TESTFOLD_RESULT_FILE}]]}}`;
write('vitest.config.mjs', vitestConfig);
rmSync(path('serial.spec.cjs'));
rmSync(path('a.test.js'));
suite.type = 'vitest';
suite.command = 'node ../../node_modules/vitest/vitest.mjs run';
const transient = `import {test,expect,afterAll} from 'vitest';import fs from 'node:fs';
test('unstable',()=>{fs.appendFileSync('out/calls','v');expect(fs.readFileSync('out/calls','utf8')).toBe('vv')});`;
configure(policy);
write('a.test.mjs', transient);
fresh();
assert.equal(run(0).selection.flaky.length, 1);
assert.equal(calls(), 'vv');
// Vitest 5.0 provides assertion and lifecycle evidence but lacks attempts().
write(
  'vitest.config.mjs',
  vitestConfig.replace(
    'new Attempts()',
    `new class extends Attempts {
  onTestRunEnd(modules,errors) {
    const tests = modules.flatMap(mod=>[...mod.children.allTests()]);
    try {
      for(const test of tests) test.attempts=undefined;
      super.onTestRunEnd(modules,errors);
    } finally {
      for(const test of tests) delete test.attempts;
    }
  }
}()`,
  ),
);
fresh();
assert.equal(run(1, '--full').selection.flaky.length, 0);
assert.equal(calls(), 'v');
write('vitest.config.mjs', vitestConfig);
write('a.test.mjs', transient + "afterAll(()=>{throw Error('browser close failed')});");
fresh();
run(2);
assert.equal(calls(), 'v');
for (const message of [' ', 'nested teardown']) {
  write(
    'a.test.mjs',
    transient
      .replace('import {test', 'import {describe,test')
      .replace("test('unstable'", "describe('nested',()=>{test('unstable'") +
      `afterAll(()=>{throw Error('${message}')})});`,
  );
  fresh();
  run(2);
  assert.equal(calls(), 'v');
}
suite.type = 'jest';
suite.command += ' --maxWorkers=1';
configure({});
fresh();
run(2);
assert.equal(calls(), 'v');
console.log(
  'Retries, groups, native attempts, changed inputs, interruption and external admission passed',
);
rmSync(cwd, { recursive: true });
