import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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
const sources = new Map();
let revision = 'image-a';
let installed;
let reportBuild = true;
let omit = false;
let readiness = true;
let guardCalls = 0;
let stops = 0;
let cleanupFailure;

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
      async beforeReuse() {
        guardCalls++;
        if (!readiness) return { ok: false, error: 'Service unavailable' };
        return {
          ok: true,
          serviceSources: [...sources],
          serviceRevision: omit ? undefined : revision,
        };
      },
      async beforeSuite(suite) {
        if (installed) revision = installed;
        // A process launched by the service manager must not be mistaken
        // for a child launched from the test body.
        assert.equal(spawnSync(process.execPath, ['-v']).status, 0);
        mount = suite.env.TESTFOLD_COVERAGE_DIR;
        server = new Worker(new URL('../fixtures/http-server.mjs', import.meta.url), {
          workerData: {
            handlers,
            revision: reportBuild ? revision : undefined,
            broken: revision === 'image-b',
            port: Number(new URL(origin).port),
          },
          env: {
            ...process.env,
            NODE_ENV: 'production',
            TESTFOLD_RUN_ID: suite.env.TESTFOLD_RUN_ID,
            TESTFOLD_COVERAGE_DIR: suite.env.TESTFOLD_COVERAGE_DIR,
          },
        });
        await once(server, 'message');
        assert.equal(await (await globalThis.fetch(origin + '/health')).text(), 'ready');
        return { ok: true, serviceSources: [...sources], serviceRevision: revision };
      },
      async afterSuite() {
        const stopped = once(server, 'exit');
        const replies = once(server, 'message');
        server.postMessage('stop');
        [requests] = await replies;
        assert.deepEqual(await stopped, [0]);
        stops++;
        if (cleanupFailure === 'throw') throw Error('failed to drain');
        if (cleanupFailure === 'guard') return { ok: false, error: 'failed to drain' };
      },
    },
  },
  cwd,
);
async function run(code, full = false, file) {
  requests = [];
  if (!stale)
    for (const name of ['startup', 'one', 'two']) {
      const file = name + '.ts';
      const output = join(artifactsDir, ++build + '.mjs');
      const code = readFileSync(join(cwd, file), 'utf8');
      sources.set(file, createHash('sha256').update(code).digest('hex'));
      writeFileSync(output, instrument(code, file));
      handlers.set('/' + name, pathToFileURL(output).href);
    }
  const result = await runner.run(undefined, { full, file });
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
  // A static dependency supplied only by the service image.
  writeFileSync(join(artifactsDir, 'runtime.mjs'), "export const mode='production';");
  const good =
    "import {mode} from './runtime.mjs';export function stats(){return {memory:process.memoryUsage()}}export function answer(){return globalThis.mode===mode?'ok':'wrong mode'}";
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
    write(name + '.ts', good.replace("'ok'", "'wrong'"));
    const actual = await run(1);
    assert.deepEqual(requests, ['/health', '/' + name]);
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
  const lazy = good + "; export async function pending(){return import('external-package')}";
  write('one.ts', lazy);
  await run(0, true);
  write('one.ts', lazy.replace("'ok'", "'wrong'"));
  const local = await run(1);
  assert.deepEqual(local.causes.find((c) => c.file === 'one.ts' && c.source === 'input').owners, [
    'api.test.cjs',
  ]);
  assert.ok(
    local.causes.some(
      (c) => c.file === 'one.ts' && c.source === 'import' && c.potential && c.scope === 'files',
    ),
  );
  assert.equal(local.executed, 1);
  assert.equal(local.reused, 1);
  assert.deepEqual(
    local.results,
    (await run(1, true)).results.filter((t) => t.status === 'failed'),
  );
  write('one.ts', good);
  await run(0, true);
  // Removing the import also changes the resolution evidence.
  write('one.ts', "export function answer(){return 'wrong'}");
  const graphChange = await run(1);
  assert.equal(graphChange.executed, 2);
  assert.deepEqual(graphChange.results, (await run(1, true)).results);
  write('one.ts', good);
  await run(0, true);
  // A new common build must invalidate both an unchanged run and a
  // partial selection planned against the old build.
  revision = 'image-b';
  const changed = await run(1);
  assert.equal(changed.executed, 2);
  assert.deepEqual(changed.results, (await run(1, true)).results);
  revision = 'image-a';
  await run(0, true);
  reportBuild = false;
  write('one.ts', good + ' // local');
  const unverified = await run(0);
  assert.equal(unverified.executed, 2);
  assert.equal(unverified.notCached, 'Incomplete coverage');
  reportBuild = true;
  write('one.ts', good);
  await run(0, true);
  installed = 'image-b';
  write('one.ts', good + ' // local');
  const swapped = await run(1);
  assert.equal(swapped.executed, 2);
  assert.deepEqual(swapped.results, (await run(1, true)).results);
  installed = undefined;
  revision = 'image-a';
  write('one.ts', good);
  await run(0, true);
  omit = true;
  assert.equal((await run(0)).executed, 2);
  omit = false;
  const running = stops;
  sources.set('one.ts', 'incorrect');
  const rejected = await runner.run();
  assert.equal(rejected.exitCode, 2);
  assert.match(
    rejected.suites[0].failures[0].error,
    /Server build differs from project input: one.ts/,
  );
  assert.equal(stops, running);
  await run(0, true);
  readiness = false;
  assert.equal((await runner.run()).exitCode, 2);
  assert.ok(guardCalls > 0);
  readiness = true;
  write('api.test.cjs', cases.replace('/one', '/redirect'));
  assert.equal((await run(0, true)).notCached, 'Incomplete coverage');
  // A shared client can send its own initialization and teardown requests.
  // Neither operation belongs to the first or last test alone.
  write(
    'api.test.cjs',
    cases +
      `
    const events=async last=> (await fetch(process.env.ORIGIN+'/events',{
      method:'POST',body:'connect',headers:last?{'Last-Event-ID':last}:{}
    })).text();
    beforeAll(async()=>{await events()});
    afterAll(async()=>{await events('1')});
    test('resume',async()=>{
      expect(await events()).toContain('id: 1');
      expect(await events('1')).toContain('id: 2');
    })`,
  );
  assert.equal((await run(0, true)).notCached, undefined);
  assert.equal((await run(0)).reused, 3);
  write('two.ts', good.replace("'ok'", "'wrong'"));
  const withHooks = await run(1);
  assert.equal(withHooks.executed, 3);
  assert.deepEqual(withHooks.results, (await run(1, true)).results);
  write('two.ts', good);
  // Setup dispatches the request. The server completes it only when the
  // first test calls /one. Its handler must stay shared across the file.
  write(
    'api.test.cjs',
    cases +
      `
    let background;
    beforeAll(async()=>{background=await fetch(process.env.ORIGIN+'/background')});
    afterAll(async()=>{await background.text()})`,
  );
  assert.equal((await run(0, true)).notCached, undefined);
  assert.equal((await run(0)).reused, 2);
  write('two.ts', good.replace("'ok'", "'wrong'"));
  assert.equal((await run(1)).executed, 2);
  write('two.ts', good);
  // A client-side cancellation is not a completed response.
  write(
    'api.test.cjs',
    cases +
      `
    beforeAll(async()=>{
      const stream=await fetch(process.env.ORIGIN+'/pending');
      const reader=stream.body.getReader();
      expect((await reader.read()).done).toBe(false);
      await reader.cancel();
    })`,
  );
  const cancelled = await run(0, true);
  assert.equal(cancelled.notCached, 'Incomplete coverage');
  assert(cancelled.causes.some((c) => c.setting?.includes('incomplete events')));
  // A request with no confirmed handler still invalidates the run.
  write(
    'api.test.cjs',
    cases + "\nbeforeAll(async()=>{await (await fetch(process.env.ORIGIN+'/health')).text()});",
  );
  const uncovered = await run(0, true);
  assert.equal(uncovered.notCached, 'Incomplete coverage');
  assert(uncovered.causes.some((c) => c.setting?.includes('1 without handler coverage')));
  write('api.test.cjs', cases);
  write(
    'api.test.cjs',
    cases +
      `\ntest('both',async()=>{await (await fetch(process.env.ORIGIN+'/one')).text();await (await fetch(process.env.ORIGIN+'/health')).text()})`,
  );
  assert.equal((await run(0, true)).notCached, 'Incomplete coverage');
  write('api.test.cjs', cases);
  // Also check stale handler bytes independently of the build manifest.
  stale = true;
  const prior = stops;
  sources.set('one.ts', 'invalid');
  await assert.rejects(run(0, true), /Server build differs/);
  assert.equal(stops, prior + 1);
  async function doubleFailure(filtered) {
    for (cleanupFailure of ['throw', 'guard']) {
      let report;
      await assert.rejects(
        runner.run(undefined, {
          ...(filtered ? { file: 'api.test.cjs' } : { full: true }),
          onRunStart: ({ runDir }) => {
            report = join(runDir, 'summary.json');
          },
        }),
        /Server build differs[\s\S]*failed to drain/,
      );
      const summary = JSON.parse(readFileSync(report, 'utf8'));
      assert.equal(summary.exitCode, 2);
      if (filtered) assert.equal(summary.suites[0].selection.executed, 2);
      const errors = summary.errors;
      assert.match(errors[0], /Server build differs/);
      assert.equal(errors[1], 'failed to drain');
    }
  }
  await doubleFailure(false);
  cleanupFailure = undefined;
  assert.equal(stops, prior + 3);
  sources.clear();
  write('one.ts', good + ' // different revision');
  await assert.rejects(
    run(0, false, 'api.test.cjs'),
    /Server build differs from project input: one.ts/,
  );
  await assert.rejects(run(0, true), /Server build differs from project input: one.ts/);
  await doubleFailure(true);
  cleanupFailure = undefined;
  rmSync(join(cwd, 'one.ts'));
  await assert.rejects(
    run(0, false, 'api.test.cjs'),
    /Server build differs from project input: one.ts/,
  );
} finally {
  await server?.terminate();
  rmSync(cwd, { recursive: true, force: true });
}
