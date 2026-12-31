import { getBrowserEndpoints } from '../utils/test-config.ts';
import { parseEnv } from 'node:util';
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  writeFileSync,
  appendFileSync,
  rmSync,
  readdirSync,
  readFileSync,
} from 'node:fs';
import { relative, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import ts from 'typescript';
import { TestRunner } from 'testfold';
import { instrument } from 'testfold/server';
const root = resolve('agent_temp_files_local');
let settings;
try {
  settings = parseEnv(readFileSync(join(root, 'browser.env'), 'utf8'));
} catch {
  throw Error(
    'Copy tests/fixtures/browser.env.example to agent_temp_files_local/browser.env and choose a free port',
  );
}
const { origin, foreign, binding } = getBrowserEndpoints(settings.TESTFOLD_BROWSER_PORT);
const cwd = mkdtempSync(join(root, 'docker-'));
const path = (name) => join(cwd, name);
const dir = path('results');

const docker = (...args) =>
  execFileSync('docker', args, { encoding: 'utf8', stdio: 'pipe' }).trim();
let container,
  starts = 0,
  fault = '',
  mount,
  overlap;
async function stop() {
  if (container) {
    docker('stop', container);
    container = undefined;
  }
}
try {
  writeFileSync(path('package.json'), '{"private":true,"type":"module"}');
  const pkg = path('node_modules/testfold');
  mkdirSync(pkg, { recursive: true });
  copyFileSync('package.json', join(pkg, 'package.json'));
  cpSync('dist/instrumentation', join(pkg, 'dist/instrumentation'), { recursive: true });
  for (const f of readdirSync('tests/fixtures/browser'))
    copyFileSync('tests/fixtures/browser/' + f, path(f));
  for (const f of ['events.js', 'server.js', 'reads.js'])
    copyFileSync('dist/instrumentation/' + f, path(f));
  mkdirSync(path('data'));
  mkdirSync(path('data/copied'));
  writeFileSync(path('data/copied/b.json'), '{"id":"b"}');
  for (const k of ['a', 'b']) {
    writeFileSync(path('data/' + k + '.json'), JSON.stringify({ id: k }));
    const code =
      'fetch("/' +
      k +
      '/api",{headers:{"x-canary":"secret-canary"}}).then(r=>r.text()).then(t=>document.body.textContent=t);';
    writeFileSync(path(k + '.ts'), code);
    writeFileSync(path(k + '-server.ts'), 'export const answer=(s:string)=>s;');
  }
  process.env.NODE_ENV = 'production';
  process.env.TESTFOLD_COVERAGE_DIR = dir;
  assert.throws(() => instrument('', 'x.ts'), /NODE_ENV/);
  delete process.env.TESTFOLD_COVERAGE_DIR;
  process.env.NODE_ENV = 'test';
  const env = { APP_ORIGIN: origin, FOREIGN_URL: foreign, NODE_ENV: 'test' };
  writeFileSync(path('shared.ts'), 'export function shared(){return true}');
  const createRunner = (policy = {}) =>
    new TestRunner(
      {
        artifactsDir: dir,
        reporters: ['json'],
        suites: [
          {
            name: 'browser',
            type: 'playwright',
            resultFile: 'report.json',
            command: 'node ../../node_modules/@playwright/test/cli.js test',
            env,
            incremental: { coverage: true, retrySafe: true, ...policy },
          },
        ],
        hooks: {
          async beforeSuite(s) {
            starts++;
            mount = s.env.TESTFOLD_COVERAGE_DIR;
            const build = join(s.env.TESTFOLD_ARTIFACTS_DIR, 'build');
            mkdirSync(build);
            cpSync(path('data'), join(build, 'data'), { recursive: true });
            s.env.MAPS = build;
            s.env.RETRY = fault === 'retry' ? '1' : '';
            s.env.FLAKE = fault === 'flake' ? '1' : '';
            s.env.REDIRECT = fault === 'redirect' ? '1' : '';
            process.env.TESTFOLD_COVERAGE_DIR = mount;
            for (const k of ['a', 'b']) {
              const file = k + '-server.ts';
              writeFileSync(
                join(build, k + '.mjs'),
                instrument(readFileSync(path(file), 'utf8'), file),
              );
              const out = ts.transpileModule(readFileSync(path(k + '.ts'), 'utf8'), {
                fileName: k + '.ts',
                compilerOptions: {
                  sourceMap: true,
                  inlineSources: true,
                  target: ts.ScriptTarget.ES2022,
                },
              });
              writeFileSync(join(build, k + '.js'), out.outputText);
              const map = JSON.parse(out.sourceMapText);
              map.sourceRoot = relative(build, cwd);
              if (fault !== 'map' || k !== 'a')
                writeFileSync(join(build, k + '.js.map'), JSON.stringify(map));
            }
            writeFileSync(
              join(build, 'shared.mjs'),
              instrument(readFileSync(path('shared.ts'), 'utf8'), 'shared.ts'),
            );
            delete process.env.TESTFOLD_COVERAGE_DIR;
            for (const f of ['server.mjs', 'server.js', 'events.js', 'reads.js'])
              copyFileSync(path(f), join(build, f));
            const port = binding;
            container = docker(
              'run',
              '--rm',
              '-d',
              // The host reads private (0600) event files from the bind mount.
              ...(process.getuid ? ['--user', `${process.getuid()}:${process.getgid()}`] : []),
              '-p',
              port,
              '-v',
              build + ':/app:ro',
              '-v',
              mount + ':/events',
              '-w',
              '/app',
              '-e',
              'NODE_ENV=test',
              '-e',
              'TESTFOLD_COVERAGE_DIR=/events',
              '-e',
              'FOREIGN_URL=' + foreign,
              '-e',
              'FAULT=' + fault,
              'node:24-alpine',
              'node',
              'server.mjs',
            );
            if (starts === 1) {
              assert.throws(
                () =>
                  execFileSync(process.execPath, [join(build, 'a.mjs')], {
                    env: { NODE_ENV: 'production', TESTFOLD_COVERAGE_DIR: mount },
                    stdio: 'pipe',
                  }),
                /Test-only build/,
              );
              assert.throws(
                () => docker('run', '--rm', '-p', port, 'node:24-alpine', 'true'),
                /already allocated|address already in use|port is already/i,
              );
            }
            for (let i = 0; i < 100; i++) {
              try {
                if ((await globalThis.fetch(origin + '/ready')).ok) return;
              } catch {
                /* waiting for Docker */
              }
              await delay(100);
            }
            throw Error('Server failed to start');
          },
          async afterSuite() {
            overlap = await (await globalThis.fetch(origin + '/overlap')).text();
            if (fault === 'kill') {
              docker('kill', container);
              container = undefined;
            } else await stop();
            for (const file of readdirSync(mount))
              assert.doesNotMatch(readFileSync(join(mount, file), 'utf8'), /secret-canary|https?:/);
            if (fault === 'mount') rmSync(mount, { recursive: true });
            if (fault === 'hit') {
              const event = readdirSync(mount).find((f) =>
                JSON.parse(readFileSync(join(mount, f))).files.includes('shared.ts'),
              );
              assert(event);
              rmSync(join(mount, event));
            }
          },
        },
      },
      cwd,
    );
  let runner = createRunner();
  async function run(expected, full = false, options = {}) {
    const start = Date.now(),
      res = await runner.run(undefined, { full, ...options });
    const suite = res.suites[0];
    console.log({
      ms: Date.now() - start,
      starts,
      reason: suite.selection?.reason,
      files: suite.testResults?.map((t) => t.name),
      fault,
      overlap,
    });
    assert.equal(res.exitCode, 0, JSON.stringify(suite.failures));
    assert.equal(suite.passed, expected.length);
    for (const name of expected) assert(suite.testResults.some((t) => t.name.includes(name)));
    return suite;
  }
  const both = ['alpha', 'beta'];
  const ids = (suite) => Object.keys(suite.selection.attempts).sort();
  const cold = ids(await run(both));
  assert.equal(cold.length, 2);
  assert.equal(overlap, 'true');
  await run([]);
  assert.equal(starts, 1);
  appendFileSync(path('a-server.ts'), '\n// changed');
  const alpha = ids(await run(['alpha']));
  appendFileSync(path('b.ts'), '\n// changed');
  const beta = ids(await run(['beta']));
  assert.deepEqual([...alpha, ...beta].sort(), cold);
  assert.deepEqual(ids(await run(both, true)), cold);
  const portable = { project: 'docker', profile: 'browser', environment: [] };
  const seed = await runner.run(undefined, { portable, full: true });
  copyFileSync(join(seed.runDir, 'portable.json'), join(dir, 'baseline.json'));
  runner = createRunner();
  const original = readFileSync(path('data/a.json'));
  appendFileSync(path('data/a.json'), ' ');
  assert.deepEqual(ids(await run(['alpha'], false, { portable })), alpha);
  writeFileSync(path('data/a.json'), original);
  appendFileSync(path('data/copied/b.json'), ' ');
  assert.deepEqual(ids(await run(['beta'], false, { portable })), beta);
  await run(both, true);
  fault = 'flake';
  const flaky = await run(both, true);
  assert.deepEqual(flaky.selection.flaky, alpha);
  assert.deepEqual(flaky.selection.attempts[alpha[0]], ['failed', 'passed']);
  appendFileSync(path('b.ts'), '\n// after retry');
  assert.deepEqual(ids(await run(['beta'])), beta);
  fault = '';
  // Keep the full map's publication record alive across two filtered runs.
  await run(['alpha'], false, { grep: 'alpha', keep: true });
  await run(both, false, { file: 'parallel.spec.mjs' });
  await run([]);
  runner = createRunner({ retries: 1, nativeRetriesDisabled: true });
  fault = 'retry';
  const retried = await run(both, true);
  assert.deepEqual(retried.selection.flaky, alpha);
  appendFileSync(path('b.ts'), '\n// after Testfold retry');
  assert.deepEqual(ids(await run(['beta'])), beta);
  runner = createRunner();
  for (fault of ['write', 'marker', 'late', 'lost', 'kill', 'hit', 'mount', 'map', 'redirect']) {
    await run(both, true);
    appendFileSync(
      path(['write', 'hit'].includes(fault) ? 'shared.ts' : 'a-server.ts'),
      '\n// ' + fault,
    );
    const fallback = await run(both);
    assert.match(fallback.selection.reason, /Incomplete coverage/);
  }
  rmSync(cwd, { recursive: true });
} finally {
  await stop();
}
