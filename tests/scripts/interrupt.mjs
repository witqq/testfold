import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

if (process.platform === 'win32') process.exit(0);
const root = resolve('agent_temp_files_local');
mkdirSync(root, { recursive: true });
const cwd = mkdtempSync(join(root, 'interrupt-'));
const path = (name) => join(cwd, name);
const write = (name, data) => writeFileSync(path(name), data);
const read = (name) => readFileSync(path(name), 'utf8');
const exists = (name) => existsSync(path(name));
const running = new Set();
function start(...args) {
  const child = spawn(process.execPath, [resolve('dist/cli/index.js'), ...args], {
    cwd,
    detached: true,
    env: { ...process.env, TESTFOLD_KEEP: '1', TESTFOLD_CI_PROFILE: '' },
    timeout: 30000,
    killSignal: 'SIGKILL',
  });
  let log = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => (log += data));
  running.add(child);
  const done = once(child, 'close').then(([code, signal]) => {
    running.delete(child);
    const line = log.split('\n').find((l) => l.startsWith('TESTFOLD_RUN:'));
    assert(line, log);
    const { runDir } = JSON.parse(line.slice(13));
    return {
      code,
      signal,
      log,
      record: JSON.parse(readFileSync(join(runDir, 'run.json'))),
      summary: JSON.parse(readFileSync(join(runDir, 'summary.json'))),
    };
  });
  return { child, done };
}
async function ready(...names) {
  for (let i = 0; i < 600; i++) {
    if (names.every(exists)) return;
    await delay(25);
  }
  assert.fail('No ready marker for ' + names.filter((n) => !exists(n)).join(', '));
}
function interrupted(result, signal) {
  assert.equal(result.signal, signal, result.log);
  assert.equal(result.record.status, 'failed');
  assert.equal(result.record.interrupted, true);
  assert.equal(result.summary.success, false);
  assert.equal(result.summary.exitCode, 2);
}
try {
  mkdirSync(path('out'));
  write('package.json', '{"private":true}');
  write('jest.config.cjs', 'module.exports={transform:{}}');
  write(
    'case.test.js',
    `
    const fs=require('node:fs');
    test('interrupt',async()=>{
      fs.appendFileSync('out/calls','x');
      if(fs.existsSync('out/resume'))return;
      await new Promise(r=>setTimeout(r,1600));
      fs.writeFileSync('out/late','yes');
      throw Error('must not retry');
    });
  `,
  );
  const jest = {
    name: 'one',
    type: 'jest',
    command:
      'node ../../node_modules/jest/bin/jest.js --runInBand --json --outputFile "$TESTFOLD_RESULT_FILE"',
    resultFile: 'one.json',
    incremental: { retrySafe: true, retries: 1, nativeRetriesDisabled: true },
  };
  const command = (name) => ({
    name,
    type: 'custom',
    command: 'node worker.cjs ' + name,
    parser: './parser.mjs',
    incremental: false,
    resultFile: name + '.json',
  });
  write(
    'parser.mjs',
    `import {readFileSync} from 'node:fs';export default {async parse(file){return JSON.parse(readFileSync(file))}}`,
  );
  write(
    'worker.cjs',
    `
    const fs=require('node:fs'),name=process.argv[2];
    const mark=(key,data='yes')=>fs.writeFileSync('out/'+name+key,data);
    const pass=()=>fs.writeFileSync(process.env.TESTFOLD_RESULT_FILE,JSON.stringify({success:true,passed:1,failed:0,skipped:0,duration:1,failures:[]}));
    if(name==='next'){mark('.started');pass()}else if(name==='neighbor'){
      mark('.started');
      const timer=setInterval(()=>{if(fs.existsSync('out/release')){clearInterval(timer);pass()}},25);
      setTimeout(()=>process.exit(1),25000).unref();
    }else if(name==='leader'){
      pass();
      require('node:child_process').spawn(process.execPath,['worker.cjs','descendant'],{stdio:'ignore'});
      process.on('SIGTERM',()=>process.exit(0));
    }else{
      process.on('SIGTERM',()=>{if(name!=='stubborn')setTimeout(()=>{mark('.clean');process.exit(0)},200)});
      mark('.started',String(process.pid));
      setTimeout(()=>{mark('.late');process.exit(1)},12000);
    }
  `,
  );
  const suites = [jest, ...['next', 'leader', 'stubborn', 'neighbor'].map(command)];
  write(
    'test-runner.config.mjs',
    `import {appendFileSync,existsSync} from 'node:fs';
    export default {artifactsDir:'out',suites:${JSON.stringify(suites)},hooks:{
      async afterSuite(s){if(s.name==='leader' && !existsSync('out/descendant.clean'))throw Error('early teardown');appendFileSync('out/hooks',s.name+' ')},
      async afterAll(){appendFileSync('out/hooks','done ')}
    }}`,
  );
  const neighbor = start('neighbor');
  const first = start('one', 'next', '--no-parallel');
  await ready('out/neighbor.started', 'out/calls');
  process.kill(-first.child.pid, 'SIGINT');
  interrupted(await first.done, 'SIGINT');
  assert.equal(read('out/hooks'), 'one done ');
  assert(!exists('out/next.started'));
  assert.equal(read('out/calls'), 'x');
  const second = start('leader', 'stubborn', '--parallel');
  await ready('out/descendant.started', 'out/stubborn.started');
  second.child.kill('SIGTERM');
  const result = await second.done;
  interrupted(result, 'SIGTERM');
  assert.equal(result.summary.suites.length, 2);
  assert(result.summary.suites.every((s) => !s.success));
  assert(exists('out/descendant.clean'));
  assert.match(read('out/hooks'), /leader /);
  for (const name of ['descendant', 'stubborn']) {
    const pid = Number(read('out/' + name + '.started'));
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  }
  assert(!exists('out/late'));
  assert.equal(read('out/calls'), 'x');
  write('out/release', 'ok');
  assert.equal((await neighbor.done).code, 0);
  write('out/resume', 'ok');
  const resumed = await start('one', 'next', '--no-parallel', '--failed').done;
  assert.equal(resumed.code, 0, resumed.log);
  assert.equal(resumed.summary.suites[0].selection.executed, 1);
  assert.equal(read('out/calls'), 'xx');
  // Resume only the unfinished file after a safe checkpoint without hooks.
  write(
    'test-runner.config.mjs',
    'export default ' + JSON.stringify({ artifactsDir: 'out', suites: [jest] }),
  );
  rmSync(path('case.test.js'));
  const files = ['a', 'b'];
  for (const f of files) {
    write(f + '.js', 'module.exports=1');
    write(
      f + '.test.js',
      `
      const fs=require('node:fs');require('./${f}');
      test('${f}',async()=>{
        fs.appendFileSync('out/batches','${f}');
        if(fs.readFileSync('out/batches','utf8').length===2 && fs.existsSync('out/pause')){
          fs.writeFileSync('out/second','yes');
          await new Promise(r=>setTimeout(r,10000));
        }
      },15000);
    `,
    );
  }
  assert.equal((await start('--full').done).code, 0);
  write('out/batches', '');
  write('out/pause', '');
  for (const f of files) write(f + '.js', 'module.exports=2');
  const batch = start();
  await ready('out/second');
  batch.child.kill('SIGINT');
  interrupted(await batch.done, 'SIGINT');
  const prior = read('out/batches');
  assert.equal(prior.length, 2);
  rmSync(path('out/pause'));
  const completed = await start('--failed').done;
  assert.equal(completed.code, 0, completed.log);
  assert.equal(read('out/batches'), prior + prior[1]);
  console.log('CLI signals, teardown, process groups, isolation and resume passed');
} finally {
  for (const child of running) child.kill('SIGTERM');
  await Promise.allSettled([...running].map((child) => once(child, 'close')));
  rmSync(cwd, { recursive: true, force: true });
}
