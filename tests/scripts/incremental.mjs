import { TestRunner } from 'testfold';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  readFileSync,
  writeFileSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  statSync,
  appendFileSync,
  existsSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
const parent = resolve('agent_temp_files_local');
mkdirSync(parent, { recursive: true });
const cwd = mkdtempSync(join(parent, 'map-'));
const path = (p) => join(cwd, p);
const write = (p, s) => writeFileSync(path(p), s);
const git = (...args) => execFileSync('git', args, { cwd, stdio: 'pipe' });
git('init', '-b', 'main');
write('package-lock.json', readFileSync('package-lock.json'));
write('words.js', "export const message='resolver and alias';");
write('.gitignore', 'results/\n');
write('package.json', '{"private":true,"type":"module"}');
const suite = {
  type: 'jest',
  name: 'unit',
  command:
    'node ../../node_modules/jest/bin/jest.js --runInBand --json --outputFile "$TESTFOLD_RESULT_FILE"',
  resultFile: 'tests.json',
  incremental: {
    environment: ['TESTFOLD_EXAMPLE'],
    retrySafe: true,
    rules: [{ input: 'rule.txt', tests: 'b.test.cjs' }],
  },
};
const config = { artifactsDir: 'results', reporters: ['json'], suites: [suite] };
write('test-runner.config.mjs', 'export default ' + JSON.stringify(config));
write('jest.config.cjs', "module.exports={transform:{},testMatch:['**/*.test.cjs']}");
for (const key of ['a', 'b']) {
  write(
    key + '.test.cjs',
    "const value=require('./" +
      key +
      "-middle.cjs');test('same',()=>{require('node:fs').appendFileSync('results/calls','" +
      key +
      "');expect(value).toBe(1)});",
  );
  write(key + '-middle.cjs', "module.exports=require('./" + key + "-leaf.cjs')");
  write(key + '-leaf.cjs', 'module.exports=1;');
}
write('rule.txt', 'first');
git('add', '.');
const commit = () =>
  git(
    '-c',
    'user.name=Testfold',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '-am',
    'fixture',
  );
commit();
let setups = 0,
  post = 0;
const runner = new TestRunner(
  {
    ...config,
    hooks: {
      async beforeAll() {
        setups++;
      },
      async beforeSuite() {
        setups++;
      },
      async afterSuite(s, r) {
        post++;
        assert.equal(r.testFiles.length, r.passed);
        if (r.selection?.selected) assert.equal(r.selection.selected.length, r.passed);
      },
    },
  },
  cwd,
);
const dbPath = path('results/.incremental/v1.sqlite');
async function check(expected, options = {}) {
  const start = Date.now(),
    prior = setups,
    done = post;
  if (existsSync(path('results'))) write('results/calls', '');
  const r = await runner.run(undefined, options);
  const u = r.suites[0];
  console.log(expected || 'cache', Date.now() - start, u.selection?.reason);
  assert.equal(r.exitCode, 0, JSON.stringify(u.failures));
  assert.equal(readFileSync(path('results/calls'), 'utf8').split('').sort().join(''), expected);
  assert.equal(u.passed, expected.length);
  if (u.selection) assert.equal(u.selection.reused, 2 - expected.length);
  assert.equal(setups - prior, expected ? 2 : 0);
  assert.equal(post - done, expected ? 1 : 0);
  return r;
}
const cli = (...args) =>
  spawnSync(process.execPath, [resolve('dist/cli/index.js'), ...args], { cwd, encoding: 'utf8' });
const coldPlan = cli('--plan');
assert.equal(coldPlan.status, 0, coldPlan.stderr);
const { indexing } = JSON.parse(coldPlan.stdout);
assert(indexing.entries >= 6 && indexing.durationMs > 0);
assert.equal(JSON.parse(cli('--plan', '--file', 'a.test.cjs').stdout).indexing, undefined);
assert(!existsSync(path('results')));
const cold = await check('ab', { keep: true });
await check('');
const db = new DatabaseSync(dbPath);
const count = () => db.prepare('select count(*) as n from runs').get().n;
const row = db.prepare('select * from runs order by seq desc limit 1').get();
const marker = join(cold.runDir, 'run.json');
const original = readFileSync(marker);
writeFileSync(marker, JSON.stringify({ runId: cold.runId, status: 'running', pid: process.pid }));
await check('ab');
writeFileSync(marker, original);
assert.equal(row.phase, 'prepared');
db.prepare("update runs set state='{}' where seq=(select max(seq) from runs)").run();
await check('ab');
db.prepare(
  "update runs set state=json_set(state,'$.version',99) where seq=(select max(seq) from runs)",
).run();
await check('ab');
const before = count();
await runner.run(undefined, { plan: true });
assert.equal(count(), before);
appendFileSync(path('a-leaf.cjs'), '\n// dirty');
await check('a');
git('switch', '-c', 'work');
commit();
await check('');
await check('a', { base: 'main' });
git('switch', 'main');
await check('a');
appendFileSync(path('b-leaf.cjs'), '\n// b');
await check('b');
write('rule.txt', 'second');
await check('b');
for (const name of ['other-lock.json', 'build.js', 'extra.test.cjs.disabled', '.env', 'new.ts']) {
  write(name, '// add');
  await check('ab');
  rmSync(path(name));
  await check('ab');
}
appendFileSync(path('a.test.cjs'), '\n// test');
await check('ab');
appendFileSync(path('jest.config.cjs'), '\n// config');
await check('ab');
write('third.test.cjs', "test('new',()=>require('node:fs').appendFileSync('results/calls','c'));");
const discovered = await runner.run();
assert.equal(discovered.totals.passed, 3);
rmSync(path('third.test.cjs'));
await check('ab');
appendFileSync(path('b-middle.cjs'), '\nif(false)require(process.env.DYNAMIC);');
await check('ab');
appendFileSync(path('a-leaf.cjs'), '\n// ambiguous');
await check('ab');
write('b-middle.cjs', "module.exports=require('./b-leaf.cjs')");
await check('ab');
process.env.TESTFOLD_EXAMPLE = 'private-sentinel';
await check('ab');
assert(!readFileSync(dbPath).includes('private-sentinel'));
delete process.env.TESTFOLD_EXAMPLE;
await check('ab');
await check('ab', { full: true });
await check('ab', { rebuildIndex: true });
assert(existsSync(marker));
console.log('index bytes', statSync(dbPath).size);
db.close();
for (const args of [
  ['--full'],
  ['--affected', '--explain'],
  ['--file', 'a.test.cjs'],
  ['--grep', 'same'],
  ['--', '--verbose'],
  ['--rebuild-index'],
]) {
  write('results/calls', '');
  const r = cli(...args);
  assert.equal(
    readFileSync(path('results/calls'), 'utf8').split('').sort().join(''),
    args.includes('--affected') ? '' : args.includes('--file') ? 'a' : 'ab',
    r.stderr,
  );
  assert.equal(r.status, 0, r.stderr);
}
assert.equal(cli('--file', 'missing', '--file', 'b.test.cjs').status, 2);

const planned = cli('--plan', '--explain');
assert.equal(JSON.parse(planned.stdout).reused, 2);
const lastCalls = readFileSync(path('results/calls'), 'utf8');
write(
  'tsconfig.json',
  JSON.stringify({ compilerOptions: { paths: { private: ['secret-canary'] } } }),
);
const explained = cli('--plan');
assert.equal(explained.status, 0, explained.stderr);
assert.deepEqual(JSON.parse(explained.stdout).cause, { file: 'tsconfig.json', setting: 'paths' });
assert(!explained.stdout.includes('secret-canary') && !explained.stdout.includes(cwd));
assert.equal(readFileSync(path('results/calls'), 'utf8'), lastCalls);
rmSync(path('tsconfig.json'));
const kill = spawnSync(
  process.execPath,
  [
    '--input-type=module',
    '-e',
    `
 import fs from 'node:fs/promises';import {syncBuiltinESMExports} from 'node:module';
 const original=fs.rename;
 fs.rename=async (a,b)=>{if(b.endsWith('/run.json')&&JSON.parse(await fs.readFile(a)).status==='passed')process.kill(process.pid,'SIGKILL');return original(a,b)};
 syncBuiltinESMExports();
 process.argv=['node','testfold','--full'];
 await import(${JSON.stringify(resolve('dist/cli/index.js'))});
`,
  ],
  { cwd, encoding: 'utf8' },
);
assert.equal(kill.signal, 'SIGKILL', kill.stderr);
assert.equal(JSON.parse(cli('--plan').stdout).reason, 'Cold index');
write('.env.plan', 'TESTFOLD_PLAN_LEAK=no');
await runner.run(undefined, { env: 'plan', plan: true });
assert.equal(process.env.TESTFOLD_PLAN_LEAK, undefined);

// A public configPath is not proof that the functions came from that file.
const apiOptions = { configPath: path('test-runner.config.mjs'), env: 'plan' };
const apiFor = (url, ok = true) =>
  new TestRunner(
    {
      ...config,
      suites: [
        { ...suite, environments: { plan: { envFile: '.env.plan', urlExtractor: () => url } } },
      ],
      hooks: { afterSuite: async () => ({ ok }) },
    },
    cwd,
  );
write(
  'a.test.cjs',
  "test('address',()=>require('node:fs').writeFileSync('results/address',process.env.TEST_BASE_URL))",
);
const old = apiFor('old');
assert.equal((await old.run(undefined, apiOptions)).exitCode, 0);
assert.equal((await old.run(undefined, apiOptions)).suites[0].selection.reused, 2);
assert.equal((await apiFor('new').run(undefined, apiOptions)).exitCode, 0);
assert.equal(readFileSync(path('results/address'), 'utf8'), 'new');
const guardedApi = (ok) =>
  new TestRunner({ ...config, hooks: { afterSuite: async () => ({ ok }) } }, cwd);
write('a.test.cjs', "test('a',()=>{})");
assert.equal((await guardedApi(true).run(undefined, apiOptions)).exitCode, 0);
assert.equal((await guardedApi(false).run(undefined, apiOptions)).exitCode, 2);

write('approval.mjs', 'export default true');
write(
  'test-runner.config.mjs',
  `import ok from './approval.mjs';export default {...${JSON.stringify(config)},hooks:{afterSuite:async()=>({ok})}}`,
);
const stale = await TestRunner.fromConfigFile(path('test-runner.config.mjs'), cwd);
write('approval.mjs', 'export default false');
assert.equal((await stale.run()).exitCode, 0);
assert.equal(cli().status, 2);
write('approval.mjs', 'export default true');
appendFileSync(
  path('test-runner.config.mjs'),
  "\nimport fs from 'node:fs';fs.writeFileSync('approval.mjs','export default false');",
);
const racing = cli();
assert.equal(racing.status, 2);
assert.match(racing.stderr, /inputs changed while loading configuration/);
write('test-runner.config.mjs', 'export default ' + JSON.stringify(config));
for (const [timeout, code] of [
  [false, 2],
  [true, 3],
]) {
  write('a.test.cjs', "test('failure',()=>{throw Error('assertion failed')})");
  const mixed = await new TestRunner(
    {
      ...config,
      suites: [
        {
          ...suite,
          ...(timeout ? { command: 'node -e "setTimeout(()=>{},10000)"', timeout: 200 } : {}),
        },
      ],
      hooks: { afterSuite: async () => ({ ok: false, error: 'shutdown failed' }) },
    },
    cwd,
  ).run();
  assert.equal(mixed.exitCode, code);
  const errors = mixed.suites[0].failures.map((f) => f.error).join(' ');
  assert.match(errors, /shutdown failed/);
  assert.match(errors, timeout ? /timeout/i : /assertion failed/);
}
write('cases.cjs', 'module.exports=[1]');
write('a.test.cjs', "test.each(require('./cases.cjs'))('row %i',n=>expect(n).toBe(1));");
const plain = new TestRunner(config, cwd);
assert.equal((await plain.run()).totals.passed, 2);
write('cases.cjs', 'module.exports=[1,2]');
const added = await plain.run();
assert.equal(added.exitCode, 1);
assert.equal(added.totals.passed, 1);
assert.equal((await plain.run(undefined, { full: true })).totals.failed, 1);
write('cases.cjs', 'module.exports=[1]');
write('bootstrap.cjs', "global.shared=require('./a-leaf.cjs')");
write(
  'jest.config.cjs',
  "module.exports={transform:{},setupFilesAfterEnv:['<rootDir>/bootstrap.cjs']}",
);
write('a.test.cjs', "test('a',()=>{require('./a-leaf.cjs')})");
write('b.test.cjs', "test('b',()=>expect(global.shared).toBe(1))");
assert.equal((await plain.run()).totals.passed, 2);
write('a-leaf.cjs', 'module.exports=2');
const setup = await plain.run();
assert.equal(setup.exitCode, 1);
assert.deepEqual(setup.suites[0].selection.cause, {
  file: 'jest.config.cjs',
  setting: 'setupFilesAfterEnv',
});
assert.ok(setup.suites[0].selection.causes.some((c) => c.file === 'a-leaf.cjs'));
assert.equal(setup.totals.passed, 1);
assert.equal((await plain.run(undefined, { full: true })).exitCode, 1);
rmSync(path('jest.config.cjs'));
write(
  'package.json',
  JSON.stringify({
    type: 'module',
    jest: { transform: {}, setupFilesAfterEnv: ['<rootDir>/bootstrap.cjs'] },
  }),
);
write('a.test.cjs', "require('./bootstrap.cjs');test('a',()=>{})");
write('a-leaf.cjs', 'module.exports=1');
assert.equal((await plain.run()).totals.passed, 2);
write('a-leaf.cjs', 'module.exports=2');
const sharedJson = await plain.run();
assert.equal(sharedJson.exitCode, 1);
assert.equal(sharedJson.totals.passed, 1);
assert.equal((await plain.run(undefined, { full: true })).exitCode, 1);
write('package.json', '{"private":true,"type":"module"}');
const missing = new TestRunner(
  {
    ...config,
    suites: [
      { ...suite, command: 'node ../../node_modules/jest/bin/jest.js --config missing.cjs --json' },
    ],
  },
  cwd,
);
const diagnostic = await missing.run();
assert.equal(diagnostic.exitCode, 2);
assert.equal(diagnostic.suites[0].selection.executed, 0);
write('bootstrap.js', "global.shared=require('./a-leaf.cjs')");
write('package.json', '{"private":true}');
write(
  'jest.config.cjs',
  "const setupFilesAfterEnv=[require.resolve('./bootstrap')];module.exports={setupFilesAfterEnv,transform:{}}",
);
write('a.test.cjs', "require('./bootstrap');test('a',()=>{})");
write('a-leaf.cjs', 'module.exports=1');
assert.equal((await plain.run()).totals.passed, 2);
write('a-leaf.cjs', 'module.exports=2');
const short = await plain.run();
assert.equal(short.exitCode, 1);
assert.equal(short.totals.passed, 1);
assert.equal((await plain.run(undefined, { full: true })).exitCode, 1);
rmSync(path('bootstrap.js'));
write('package.json', '{"private":true,"type":"module"}');
rmSync(path('bootstrap.cjs'));
write('a.test.cjs', "test('a',()=>{})");
write('jest.config.cjs', 'module.exports={transform:{}}');
for (const key of ['a', 'b']) rmSync(path(key + '-middle.cjs'));
// Exercise a custom engine including hooks and a parser. A lying wrapper loses the assigned ID.
write(
  'custom.mjs',
  `import {writeFileSync} from 'node:fs';const ids=process.argv.slice(2);
writeFileSync(process.env.TESTFOLD_RESULT_FILE,JSON.stringify(ids.length?ids:process.env.SUBSET?['a']:['a','b']))`,
);
write(
  'parser.mjs',
  `import {readFileSync} from 'node:fs';export default {async parse(file){
 const ids=JSON.parse(readFileSync(file));return {passed:ids.length,skipped:0,failed:0,success:true,failures:[],duration:1,testResults:ids.map(id=>({name:id,file:id+'.check.js',status:'passed',duration:1}))}}}`,
);
for (const name of ['a', 'b']) write(name + '.check.js', "import './" + name + "-leaf.cjs'");
let refuse = false,
  wrong = false,
  guarded = false,
  rejected = false;
const custom = {
  name: 'custom',
  type: 'custom',
  command: 'node custom.mjs',
  resultFile: 'output.json',
  parser: './parser.mjs',
  incremental: {
    adapter: {
      fixedInventory: true,
      read: (r) =>
        r.testResults.map((t) => ({
          ...t,
          id: t.name,
          titles: [t.name],
          known: true,
          attempts: ['passed'],
        })),
      select: (ts) =>
        refuse && ts[0].id === 'b' ? undefined : wrong ? ['b'] : ts.map((t) => t.id),
    },
  },
};
const c = new TestRunner(
  {
    ...config,
    suites: [custom],
    hooks: {
      async afterSuite(s, r) {
        if (r.selection?.selected) {
          guarded = true;
          if (!r.success) {
            rejected = true;
            return;
          }
          assert.equal(r.selection.executed, 1);
          assert.equal(r.selection.reused, 1);
          assert.equal(r.selection.skipped, 0);
          assert.equal(r.testFiles.length, 1);
          assert(!r.testFiles.some((f) => f.endsWith('b.check.js')));
        }
      },
    },
  },
  cwd,
);
assert.equal((await c.run()).totals.passed, 2);
appendFileSync(path('a-leaf.cjs'), '\n// custom');
assert.equal((await c.run()).totals.passed, 1);
assert(guarded);
appendFileSync(path('a-leaf.cjs'), '\n// lost');
wrong = true;
assert.equal((await c.run()).exitCode, 2);
assert(rejected);
wrong = false;
assert.equal((await c.run()).totals.passed, 2);
refuse = true;
for (const key of ['a', 'b']) appendFileSync(path(key + '-leaf.cjs'), '\n// both');
const expanded = await c.run(undefined, { explain: true });
assert.equal(expanded.totals.passed, 2);
assert.equal(expanded.suites[0].selection.reason, 'Cannot isolate identities');
assert.equal(JSON.parse(readFileSync(join(expanded.runDir, 'run.json'))).selection, null);
refuse = false;
// A competing generation must never combine partial reports, even in reverse completion order.
for (const order of [
  [0, 1],
  [1, 0],
]) {
  const waits = [Promise.withResolvers(), Promise.withResolvers()];
  const entered = [Promise.withResolvers(), Promise.withResolvers()];
  const clients = [0, 1].map(
    (i) =>
      new TestRunner(
        {
          ...config,
          suites: [custom],
          hooks: {
            async beforeSuite(s) {
              if (i === 0) s.env.SUBSET = '1';
              entered[i].resolve();
              await waits[i].promise;
            },
          },
        },
        cwd,
      ),
  );
  const launch = (i, force = true) => clients[i].run(undefined, { full: force, keep: i === 1 });
  const runs = [launch(0)];
  await entered[0].promise;
  runs.push(launch(1));
  await entered[1].promise;
  for (const i of order) {
    waits[i].resolve();
    assert.equal((await runs[i]).totals.passed, i === 0 ? 1 : 2);
  }
  const data = new DatabaseSync(dbPath);
  const latest = data.prepare('select run,state from runs order by seq desc limit 1').get();
  assert.equal(latest.run, (await runs[1]).runId);
  assert(latest.state);
  assert.equal((await launch(1, false)).suites[0].selection.reused, 2);
  data.close();
}
write(
  'custom.mjs',
  `import {writeFileSync} from 'node:fs';const ids=process.argv.slice(2);
writeFileSync(process.env.TESTFOLD_RESULT_FILE,JSON.stringify(ids.length?ids:['a','b']));
if(ids[0]==='b')process.exitCode=9;`,
);
const badExit = new TestRunner({ ...config, suites: [custom] }, cwd);
assert.equal((await badExit.run()).totals.passed, 2);
for (const key of ['a', 'b']) appendFileSync(path(key + '-leaf.cjs'), '\n// bad exit');
const partial = await badExit.run();
assert.equal(partial.exitCode, 2);
assert.equal(partial.totals.passed, 2);
assert.equal(partial.suites[0].selection.executed, 2);
write(
  'bare.mjs',
  `import {readFileSync} from 'node:fs';export default {async parse(file){
const passed=JSON.parse(readFileSync(file)).length;return {passed,failed:0,skipped:0,success:true,duration:1,failures:[]}}}`,
);
const bare = new TestRunner(
  {
    ...config,
    suites: [
      {
        ...custom,
        parser: './bare.mjs',
        incremental: {
          adapter: {
            ...custom.incremental.adapter,
            read: (r) =>
              JSON.parse(readFileSync(r.resultFile)).map((id) => ({
                id,
                file: id + '.check.js',
                titles: [id],
                status: 'passed',
                known: true,
                attempts: ['passed'],
                duration: 1,
              })),
          },
        },
      },
    ],
  },
  cwd,
);
assert.equal((await bare.run()).suites[0].selection.executed, 2);
assert.equal((await bare.run()).suites[0].selection.reused, 2);
for (const code of [2, 3]) {
  const mix = {
    ...custom,
    parser: './parser' + code + '.mjs',
    timeout: 1000,
    incremental: {
      ...custom.incremental,
      adapter: {
        ...custom.incremental.adapter,
        read: (r) =>
          custom.incremental.adapter.read(r).map((t) => ({ ...t, attempts: [t.status] })),
      },
    },
  };
  write(
    'custom.mjs',
    `import {writeFileSync} from 'node:fs';const ids=process.argv.slice(2);
 if(ids[0]==='b'){${code === 2 ? 'process.exit(2)' : 'setTimeout(()=>{},10000)'}}else{
 writeFileSync(process.env.TESTFOLD_RESULT_FILE,JSON.stringify(ids.length?ids:['a','b']))}`,
  );
  write(
    'parser' + code + '.mjs',
    `import {readFileSync} from 'node:fs';export default {async parse(f){
 const ids=JSON.parse(readFileSync(f));const fail=ids.length===1;
 return {passed:fail?0:2,failed:fail?1:0,skipped:0,success:!fail,failures:fail?[{testName:'a',filePath:'a.check.js',error:'failure'}]:[],duration:1,testResults:ids.map(id=>({name:id,file:id+'.check.js',status:fail?'failed':'passed',duration:1}))}}}`,
  );
  let observed;
  const mixed = new TestRunner(
    {
      ...config,
      suites: [mix],
      hooks: {
        async afterSuite(s, r) {
          observed = r;
        },
      },
    },
    cwd,
  );
  assert.equal((await mixed.run()).totals.passed, 2);
  for (const key of ['a', 'b']) appendFileSync(path(key + '-leaf.cjs'), '\n// changed');
  const failed = await mixed.run();
  assert.equal(failed.exitCode, code);
  assert(observed.failures.some((f) => f.testName === 'a'));
  assert(JSON.parse(readFileSync(join(failed.runDir, 'summary.json'))).failedTests.includes('a'));
  assert(Object.keys(JSON.parse(readFileSync(join(failed.runDir, 'run.json'))).failedTests).length);
  await mixed.run(undefined, { full: true });
  assert(existsSync(failed.runDir));
}
rmSync(cwd, { recursive: true });
