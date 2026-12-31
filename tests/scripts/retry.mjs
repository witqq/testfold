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
  return JSON.parse(readFileSync(join(runDir, 'summary.json'))).suites[0];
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
configure({ ...policy, groupByFile: true });
fresh();
run(0);
assert.equal(calls(), 'aabb');
configure({ retrySafe: true, retries: 2 });
fresh();
write('a.test.js', 'jest.retryTimes(1);' + flaky);
assert.equal(run(0).selection.flaky.length, 1);
assert.equal(calls(), 'aab');
configure(policy);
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
    hook
      ? "hooks:{afterAll:async()=>{if(process.env.TESTFOLD_KEEP)process.kill(process.pid,'SIGKILL')}}"
      : '',
  );
  fresh();
  run(0, '--full');
  fresh();
  for (const file of ['one.js', 'two.js']) appendFileSync(path(file), '\n// edit');
  const program = `
 import fs from 'node:fs';import cp from 'node:child_process';import {syncBuiltinESMExports} from 'node:module';
 const original=cp.spawn;let count=0;
 const write=fs.writeFileSync;
 if(!${hook}&&!${pending})fs.writeFileSync=(...args)=>{if(String(args[0]).includes('/child-pending-')&&count===1)process.kill(process.pid,'SIGKILL');return write(...args)};
 cp.spawn=(...args)=>{if(!${hook}&&++count===2)process.kill(process.pid,'SIGKILL');return original(...args)};
 syncBuiltinESMExports();process.argv=['node','testfold'];await import(${JSON.stringify(cli)});
 `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', program], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, TESTFOLD_KEEP: '1' },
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
configure({ external: true });
run(2);
assert.equal(calls(), 'ee');
console.log(
  'Retries, groups, native attempts, changed inputs, interruption and external admission passed',
);
rmSync(cwd, { recursive: true });
