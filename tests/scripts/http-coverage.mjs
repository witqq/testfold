import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import { readFileSync, mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { parseEnv } from 'node:util';
import { join, resolve } from 'node:path';
import { URL, pathToFileURL } from 'node:url';
import { TestRunner } from 'testfold';
import { instrument } from 'testfold/server';
import { getBrowserEndpoints } from '../utils/test-config.ts';

const parent = resolve('agent_temp_files_local');
const { origin } = getBrowserEndpoints(
  parseEnv(readFileSync(join(parent, 'browser.env'), 'utf8')).TESTFOLD_BROWSER_PORT,
);
const cwd = mkdtempSync(join(parent, 'http-'));
const artifactsDir = join(cwd, 'results');
mkdirSync(artifactsDir);
const write = (name, data) => writeFileSync(join(cwd, name), data);
process.env.NODE_ENV = 'test';
process.env.TESTFOLD_COVERAGE_DIR = artifactsDir;
let build = 0;
let server;
let stale = false;
let requests;
let mount;

const handlers = new Map();
const runner = new TestRunner(
  {
    artifactsDir,
    reporters: ['json'],
    suites: [
      {
        name: 'api',
        type: 'jest',
        command:
          'node ../../node_modules/jest/bin/jest.js --runInBand --json --outputFile "$TESTFOLD_RESULT_FILE"',
        resultFile: 'report.json',
        incremental: { coverage: true, environment: 'auto' },
        env: { NODE_ENV: 'test', ORIGIN: origin },
      },
    ],
    hooks: {
      async beforeSuite(suite) {
        mount = suite.env.TESTFOLD_COVERAGE_DIR;
        server = new Worker(new URL('../fixtures/http-server.mjs', import.meta.url), {
          workerData: { handlers, port: Number(new URL(origin).port) },
          env: {
            ...process.env,
            NODE_ENV: 'production',
            TESTFOLD_RUN_ID: suite.env.TESTFOLD_RUN_ID,
            TESTFOLD_COVERAGE_DIR: suite.env.TESTFOLD_COVERAGE_DIR,
          },
        });
        await once(server, 'message');
      },
      async afterSuite() {
        const stopped = once(server, 'exit');
        const replies = once(server, 'message');
        server.postMessage('stop');
        [requests] = await replies;
        assert.deepEqual(await stopped, [0]);
      },
    },
  },
  cwd,
);
async function run(code, full = false) {
  requests = [];
  if (!stale)
    for (const name of ['startup', 'one', 'two']) {
      const file = name + '.ts';
      const output = join(artifactsDir, ++build + '.mjs');
      writeFileSync(output, instrument(readFileSync(join(cwd, file), 'utf8'), file));
      handlers.set('/' + name, pathToFileURL(output).href);
    }
  const result = await runner.run(undefined, { full });
  const suite = result.suites[0];
  assert.equal(result.exitCode, code, JSON.stringify(suite.failures));
  console.log(suite.selection.reason, requests, suite.selection.notCached);
  return suite.selection;
}
try {
  write('package.json', '{"private":true}');
  write('jest.config.cjs', "module.exports={transform:{},testMatch:['**/*.test.cjs']}");
  const init =
    'class Settings {constructor(){globalThis.mode=process.env.NODE_ENV}} new Settings()';
  write('startup.ts', init);
  const good = "export function answer(){return globalThis.mode==='production'?'ok':'wrong mode'}";
  for (const name of ['one', 'two']) write(name + '.ts', good);
  const cases = `const http=require('node:http');
 let client;
 beforeAll(()=>{client=()=>new Promise((ok,fail)=>http.get(process.env.ORIGIN+'/two',r=>{r.setEncoding('utf8'); r.once('data',ok)}).on('error',fail))});
 test('builtin',async()=>expect(await (await fetch(process.env.ORIGIN+'/one')).text()).toBe('ok'));
 test('shared client',async()=>expect(await client()).toBe('ok'))`;
  write('api.test.cjs', cases);
  const base = await run(0, true);
  assert.equal(base.executed, 2);
  const standalone = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', `await import(${JSON.stringify(handlers.get('/one'))})`],
    {
      encoding: 'utf8',
      env: { NODE_ENV: 'production', TESTFOLD_COVERAGE_DIR: mount, TESTFOLD_RUN_ID: 'stale' },
    },
  );
  assert.notEqual(standalone.status, 0);
  assert.match(standalone.stderr, /Test-only build/);
  assert.throws(() => readFileSync(join(mount, '.active.json')), { code: 'ENOENT' });
  const repeat = await run(0);
  assert.equal(repeat.reused, 2);
  assert.deepEqual(requests, []);
  for (const name of ['one', 'two']) {
    write(name + '.ts', "export function answer(){return 'wrong'}");
    const actual = await run(1);
    assert.deepEqual(requests, ['/' + name]);
    const ref = await run(1, true);
    assert.equal(actual.reused, 1);
    assert.equal(actual.executed, 1);
    const merged = new Map([...base.results, ...actual.results].map((t) => [t.id, t]));
    assert.deepEqual([...merged.values()], ref.results);
    assert.deepEqual({ ...base.attempts, ...actual.attempts }, { ...ref.attempts });
    write(name + '.ts', good);
    await run(0, true);
  }
  write('startup.ts', init.replace('process.env.NODE_ENV', "process.env.NODE_ENV+'-wrong'"));
  const shared = await run(1);
  assert.equal(shared.executed, 2);
  assert.deepEqual(shared.results, (await run(1, true)).results);
  write('startup.ts', init);
  await run(0, true);
  write('api.test.cjs', cases.replace('/one', '/redirect'));
  assert.equal((await run(0, true)).notCached, 'Incomplete coverage');
  write('api.test.cjs', cases + '\nbeforeAll(async()=>{await client()});');
  assert.equal((await run(0, true)).notCached, 'Incomplete coverage');
  write('api.test.cjs', cases);
  stale = true;
  write('one.ts', good + ' // different revision');
  await assert.rejects(run(0, true), /Server build differs from project input: one.ts/);
} finally {
  await server?.terminate();
  rmSync(cwd, { recursive: true, force: true });
}
