import { performance } from 'node:perf_hooks';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { TestRunner } from 'testfold';

const parent = resolve('agent_temp_files_local');
mkdirSync(parent, { recursive: true });
const cwd = mkdtempSync(join(parent, 'commands-'));
const copy = mkdtempSync(join(parent, 'portable-commands-'));
const write = (file, text) => writeFileSync(join(cwd, file), text);
const read = (file) => readFileSync(join(cwd, file), 'utf8');
const suite = (name) => ({
  name,
  type: 'custom',
  command: 'node run.mjs ' + name,
  resultFile: name + '.json',
  parser: './parser.mjs',
  incremental: {
    unit: 'command',
    ...(name === 'a' && { environment: ['TESTFOLD_FIXTURE_FEATURE_MODE'] }),
    inputs: ['run.mjs', 'parser.mjs', name + '.txt', 'bootstrap.mjs'],
    independent: ['**/*.txt', '*.test.ts', '*.json'],
    rules: [{ input: 'rule.txt', tests: 'run.mjs' }],
  },
});
const config = { artifactsDir: 'out', reporters: ['json'], suites: ['a', 'b'].map(suite) };
function configure() {
  write(
    'test-runner.config.mjs',
    `import {appendFileSync,readFileSync} from 'node:fs';
 const action=()=>readFileSync('out/mode','utf8');
 export default {...${JSON.stringify(config)},hooks:{
 async beforeAll(){appendFileSync('out/log','start ')},
 async beforeReuse(s){
 appendFileSync('out/log','guard-'+s.name+' ');
 if(action()==='throw')throw Error('private-canary');
 return {ok:action()!=='deny'}
 },
 async afterSuite(){if(action()==='stop')process.kill(process.pid,'SIGKILL')}
 }}`,
  );
}
function cli(expected, flags = [], mode = '') {
  write('out/log', '');
  write('out/mode', mode);
  const start = performance.now();
  const child = spawnSync(process.execPath, [resolve('dist/cli/index.js'), ...flags], {
    cwd,
    timeout: 30000,
    encoding: 'utf8',
    env: { ...process.env, TESTFOLD_KEEP: '1' },
  });
  const log = read('out/log').trim().split(/\s+/).filter(Boolean).sort().join(' ');
  console.log(
    'commands',
    Math.round(performance.now() - start),
    'ms',
    flags.join(' '),
    mode,
    child.status,
    log,
  );
  if (mode === 'stop') {
    assert.equal(child.signal, 'SIGKILL');
    return;
  }
  assert.equal(child.status, expected, child.stdout + child.stderr);
  assert(!child.stderr.includes('private-canary'));
  if (flags.includes('--plan')) {
    assert.equal(log, '');
    return child.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
  }
  const run = JSON.parse(
    child.stderr
      .split('\n')
      .find((l) => l.startsWith('TESTFOLD_RUN:'))
      .slice(13),
  );
  const summary = JSON.parse(readFileSync(join(run.runDir, 'summary.json'), 'utf8'));
  assert.equal(summary.exitCode, expected);
  return { log, byName: Object.fromEntries(summary.suites.map((s) => [s.name, s.selection])) };
}
try {
  mkdirSync(join(cwd, 'out'));
  write('package.json', '{"type":"module","private":true}');
  write('tsconfig.json', '{"compilerOptions":{"paths":{"@app/*":["src/*"]}}}');
  for (const f of [
    'a.txt',
    'b.txt',
    'rule.txt',
    'other.test.ts',
    'unknown.dat',
    'leaf.json',
    'read.txt',
  ])
    write(f, '{}');
  // Local workspace conventions are valid application input names elsewhere.
  const folders = ['agent_temp_files_local', 'moira-ws', 'claude-temp-files'];
  for (const folder of folders) mkdirSync(join(cwd, folder));
  const data = [...folders.map((folder) => folder + '/value.txt'), '.agent-status'];
  for (const file of data) write(file, 'ok');
  write('bootstrap.mjs', "import leaf from './leaf.json' with {type:'json'};export default leaf");
  write(
    'run.mjs',
    `import {readFileSync,writeFileSync,appendFileSync} from 'node:fs';
 const [name,...extra]=process.argv.slice(2);
 if(extra.length)throw Error('unexpected extra arguments');
 appendFileSync('out/log',name+' ');
 const changed=${JSON.stringify(data)}.some(file=>readFileSync(file,'utf8')!=='ok');
 const mode=changed || (name==='a' && process.env.TESTFOLD_FIXTURE_FEATURE_MODE==='private-canary')?'fail':readFileSync('out/mode','utf8');
 readFileSync('read.txt');
 if(mode==='mutate'&&name==='a')writeFileSync('a.txt','mutated');
 if(mode==='slow'&&name==='a')await new Promise(r=>setTimeout(r,10000));
 writeFileSync(process.env.TESTFOLD_RESULT_FILE,JSON.stringify({name,mode}));
 if(name==='a'&&mode==='fail')process.exitCode=1;`,
  );
  write(
    'parser.mjs',
    `import {readFileSync} from 'node:fs';
 export default {async parse(file){
 const {name,mode}=JSON.parse(readFileSync(file));
 const fail=name==='a'&&mode==='fail', skip=mode==='skip';
 const suiteFailure=name==='a'&&mode==='suite-failure';
 const item=(key,status)=>({name:key,file:'run.mjs',duration:1,status});
 return {success:!fail&&!suiteFailure,...suiteFailure?{errorCategory:"test_failure"}:{},duration:2,passed:fail||skip?1:2,failed:fail?1:0,skipped:skip?1:0,
 failures:fail||suiteFailure?[{testName:name,filePath:'run.mjs',error:'failure'}]:[],
 testResults:[item(name,fail?'failed':'passed'),...mode==='partial'?[]:[item(mode==='duplicate'?name:name+' 2',skip?'skipped':'passed')]]};
 }}`,
  );
  configure();
  const both = 'a b start',
    cached = 'guard-a guard-b';
  const cold = cli(0);
  assert.equal(cold.log, both);
  assert.equal(cold.byName.a.results.length, 2);
  const uncached = new TestRunner(
    { ...config, suites: [{ ...suite('a'), incremental: false }] },
    cwd,
  );
  for (const mode of ['', 'fail']) {
    write('out/mode', mode);
    const result = await uncached.run();
    assert.equal(result.exitCode, mode ? 1 : 0);
    const report = result.suites[0].selection;
    assert.equal(report.reused, 0);
    assert.equal(report.executed, 2);
    assert.deepEqual(
      report.results.map((t) => t.id),
      cold.byName.a.results.map((t) => t.id),
    );
    assert.deepEqual(report.attempts[report.results[0].id], [mode ? 'failed' : 'passed']);
  }
  write('out/scratch.txt', 'not an input');
  assert.equal(cli(0).log, cached);
  for (const file of data) {
    write(file, 'red');
    const red = cli(1, ['--explain']);
    assert.equal(red.log, both);
    assert.deepEqual(red.byName.a.results, cli(1, ['--full']).byName.a.results);
    write(file, 'ok');
    assert.equal(cli(0, ['--failed']).log, both);
  }
  process.env.TESTFOLD_FIXTURE_FEATURE_MODE = '';
  assert.equal(cli(0).log, 'a guard-b start');
  process.env.TESTFOLD_FIXTURE_FEATURE_MODE = 'private-canary';
  const envPlan = cli(0, ['--plan']);
  assert.equal(envPlan[0].reason, 'Declared environment changed');
  assert.equal(envPlan[1].reused, 2);
  const changed = cli(1, ['--explain']);
  assert.equal(changed.log, 'a guard-b start');
  assert.deepEqual(changed.byName.a.results, cli(1, ['--full']).byName.a.results);
  delete process.env.TESTFOLD_FIXTURE_FEATURE_MODE;
  assert.equal(cli(0).log, 'a guard-b start');
  write('other.test.ts', '// unrelated');
  const plan = cli(0, ['--plan'], 'deny');
  assert(plan.length === 2 && plan.every((p) => p.beforeReuse && p.reused === 2));
  const hit = cli(0, ['--explain']);
  assert.equal(hit.log, cached);
  assert.deepEqual(
    hit.byName.a.reusedIds,
    cold.byName.a.results.map((t) => t.id),
  );
  write('a.txt', 'edit');
  assert.equal(cli(0).log, 'a guard-b start');
  for (const f of ['read.txt', 'leaf.json', 'rule.txt', 'unknown.dat', 'tsconfig.json']) {
    write(f, '{} ');
    assert.equal(cli(0).log, both, f);
  }
  for (const mode of ['deny', 'throw']) {
    const failed = cli(2, [], mode);
    assert.equal(failed.log, cached);
    assert(!failed.byName.a?.reusedIds?.length);
    assert.equal(cli(0, ['--failed']).log, both);
  }
  write('a.txt', 'mixed');
  const mixed = cli(2, [], 'deny');
  assert.equal(mixed.log, 'a guard-b start');
  assert.equal(mixed.byName.a.executed, 2);
  assert(!mixed.byName.b?.reusedIds?.length);
  assert.equal(cli(0, ['--failed']).log, both);
  cli(1, ['--full'], 'suite-failure');
  assert.equal(cli(1, ['--failed'], 'suite-failure').log, 'a guard-b start');
  assert.equal(cli(0, ['--failed']).log, 'a guard-b start');
  write('tsconfig.json', '{"compilerOptions":{"paths":{"@x/*":["src/*"]},},} // comment');
  cli(0, ['--full']);
  write('other.test.ts', '// independent');
  assert.equal(cli(0).log, cached);
  write('tsconfig.json', '{"compilerOptions":');
  cli(0, ['--full']);
  write('other.test.ts', '// invalid settings');
  assert.equal(cli(0).log, both);
  write('tsconfig.json', '{}');
  const red = cli(1, ['--full'], 'fail');
  assert.equal(red.byName.a.results[0].status, 'failed');
  assert.equal(cli(0, ['--failed']).log, 'a guard-b start');
  cli(1, ['--full'], 'fail');
  write('b.txt', 'also changed');
  assert.equal(cli(0, ['--failed']).log, both);
  const reference = cli(0, ['--full']);
  assert.deepEqual(reference.byName.a.results, cold.byName.a.results);
  for (const mode of ['partial', 'duplicate', 'skip']) {
    cli(0, ['--full'], mode);
    assert.equal(cli(0).log, both);
  }
  const unstable = cli(0, ['--full'], 'mutate');
  assert.match(unstable.byName.a.notCached, /changed during execution: a\.txt/);
  assert.equal(cli(0).log, both);
  cli(null, ['--full'], 'stop');
  assert.equal(cli(0, ['--failed']).log, both);
  process.env.TESTFOLD_COMMAND_PROFILE = 'private-canary';
  assert.equal(cli(0).log, cached);
  assert(!read('out/.incremental/v1.sqlite').includes('private-canary'));
  delete process.env.TESTFOLD_COMMAND_PROFILE;
  assert.equal(cli(0).log, cached);
  config.suites[0].command = 'node ./run.mjs a';
  configure();
  assert.equal(cli(0).log, both);
  config.suites[0].timeout = 2000;
  configure();
  cli(3, ['--full'], 'slow');
  assert.equal(cli(0, ['--failed']).log, both);
  delete config.suites[0].timeout;
  write('out/mode', '');
  const portable = { project: 'command', profile: 'test', environment: [] };
  write('out/mode', 'suite-failure');
  const unverified = await new TestRunner(config, cwd).run(undefined, { portable, full: true });
  assert.equal(unverified.exitCode, 1);
  assert(!existsSync(join(unverified.runDir, 'portable.json')));
  write('out/mode', '');
  const baseline = await new TestRunner(config, cwd).run(undefined, { portable });
  assert.equal(baseline.exitCode, 0);
  cpSync(cwd, copy, { recursive: true, filter: (file) => file !== join(cwd, 'out') });
  mkdirSync(join(copy, 'out'));
  for (const f of ['mode', 'log']) writeFileSync(join(copy, 'out', f), '');
  writeFileSync(
    join(copy, 'out/baseline.json'),
    readFileSync(join(baseline.runDir, 'portable.json')),
  );
  writeFileSync(join(copy, 'other.test.ts'), '// elsewhere');
  const moved = await new TestRunner(config, copy).run(undefined, { portable });
  assert.equal(moved.exitCode, 0);
  assert.equal(moved.suites.length, 2);
  assert(moved.suites.every((s) => s.selection.reused === 2));
  process.env.TESTFOLD_FIXTURE_FEATURE_MODE = 'private-canary';
  const migrated = await new TestRunner(config, copy).run(undefined, { portable });
  assert.equal(migrated.exitCode, 1);
  assert.equal(migrated.suites[0].selection.reason, 'Declared environment changed');
  assert.equal(migrated.suites[1].selection.reused, 2);
  assert(!readFileSync(join(migrated.runDir, 'portable.json'), 'utf8').includes('private-canary'));
  delete process.env.TESTFOLD_FIXTURE_FEATURE_MODE;
  // A preset remains shared even when an independent glob matches its name.
  write('tsconfig.json', '{"extends":"./mapping.json"}');
  write('mapping.json', '{"compilerOptions":{"paths":{"@x/*":["src/*"]}}}');
  cli(0, ['--full']);
  write('mapping.json', '{"compilerOptions":{"paths":{"@x/*":["new/*"]}}}');
  for (const plan of cli(0, ['--plan'])) {
    assert.equal(plan.cause.dependency, 'mapping.json');
    assert.equal(plan.reused, 0);
  }
  assert.equal(cli(0).log, both);

  // Exercise cross-suite effects in one generation, including a partial graph.
  write('vitest.config.ts', "export default {test:{include:['unit/*.test.ts']}}");
  mkdirSync(join(cwd, 'unit'));
  for (const id of ['left', 'right']) {
    write(id + '.txt', 'one');
    write(
      'unit/' + id + '.test.ts',
      `import {test} from 'vitest';import {readFileSync,appendFileSync} from 'node:fs';
     test('${id}',()=>{readFileSync('${id}.txt');appendFileSync('out/log','${id} ')})`,
    );
  }
  const commands = [suite('a'), suite('b')];
  const vitest = {
    name: 'unit',
    type: 'vitest',
    command:
      'node ../../node_modules/vitest/vitest.mjs run --reporter=json --outputFile="$TESTFOLD_RESULT_FILE"',
    resultFile: 'unit.json',
    incremental: { independent: ['other.test.ts', '*.txt'] },
  };
  const runner = new TestRunner(
    {
      ...config,
      suites: [...commands, vitest],
      hooks: {
        async beforeAll() {
          write('out/started', 'yes');
        },
      },
    },
    cwd,
  );
  async function combined(calls, full = false) {
    write('out/log', '');
    write('out/started', '');
    const r = await runner.run(undefined, { full });
    assert.equal(r.exitCode, 0);
    assert.equal(read('out/started'), calls ? 'yes' : '');
    assert.equal(read('out/log').trim().split(/\s+/).sort().join(' '), calls);
    return Object.fromEntries(r.suites.map((s) => [s.name, s.selection]));
  }
  const complete = await combined('a b left right', true);
  await combined('');
  write('other.test.ts', '// elsewhere');
  write('a.txt', 'own');
  write('left.txt', 'changed');
  const subset = await combined('a left');
  assert.deepEqual(
    subset.b.reusedIds,
    complete.b.results.map((t) => t.id),
  );
  assert.equal(subset.unit.reused, 1);
  const full = await combined('a b left right', true);
  assert.deepEqual(subset.a.results, full.a.results);
  assert.deepEqual(
    subset.unit.results,
    full.unit.results.filter((t) => t.file === 'unit/left.test.ts'),
  );

  // Delay draining stdout until the producer has filled the pipe.
  write(
    'parser.mjs',
    `export default {async parse(){const n=6000;return {passed:n,failed:0,skipped:0,success:true,failures:[],duration:1,
    testResults:Array.from({length:n},(_,i)=>({name:'long case '.repeat(10)+i,file:'run.mjs',duration:1,status:'passed'}))}}}`,
  );
  cli(0, ['--full']);
  const child = spawn(process.execPath, [resolve('dist/cli/index.js'), '--plan'], {
    cwd,
    env: { ...process.env, TESTFOLD_KEEP: '1' },
    timeout: 30000,
  });
  const done = once(child, 'close');
  child.stderr.resume();
  await delay(500);
  let output = '';
  for await (const chunk of child.stdout) output += chunk;
  assert.equal((await done)[0], 0);
  const plans = output
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    plans.map((p) => p.reusedIds.length),
    [6000, 6000],
  );
  for (const bad of [{ inputs: [] }, { external: true }, { retries: 1 }, { coverage: true }]) {
    const s = suite('bad');
    Object.assign(s.incremental, bad);
    assert.throws(() => new TestRunner({ ...config, suites: [s] }, cwd), /Command units/);
  }
} finally {
  for (const dir of [cwd, copy]) rmSync(dir, { recursive: true });
}
