import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { hash } from '../../dist/incremental/engine.js';
import {
  chmodSync,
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
        VITE_TF_PROBE: undefined,
        TF_PROBE_VALUE: undefined,
        TF_DIRECT_VALUE: undefined,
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
    return {
      selection: summary.suites[0].selection,
      stderr: child.stderr,
      stdout: child.stdout,
      summary,
      runDir,
    };
  }
  return { dir, write, run };
}
function compareFailure(actual, reference, count = 1) {
  const failed = (report) =>
    report.selection.results
      .filter((t) => t.status === 'failed')
      .map((t) => [t.id, t.file, report.selection.attempts[t.id]])
      .sort();
  assert.equal(failed(actual).length, count);
  assert.deepEqual(failed(actual), failed(reference));
}
try {
  {
    const { dir, write, run } = project('jest');
    write('testfold.config.mjs', "export default {suites:[{name:'unit',type:'jest',workers:1}]}");
    write('jest.config.cjs', "module.exports={setupFiles:['<rootDir>/init.cjs']}");
    write('init.cjs', `process.env.TF_PRIVATE_NAME='${sentinel}'`);
    write(
      'A.test.js',
      "test('dynamic',()=>{const k='TF_A';expect(process.env[k]).toBeUndefined()})",
    );
    write('B.test.js', "test('plain',()=>expect(2+2).toBe(4))");
    const plan = () => run(0, {}, '--plan').selection;
    const both = {
      'A.test.js': ['Environment key written'],
      'B.test.js': ['Environment key written'],
    };
    assert(!('observationGaps' in plan()));
    const cold = run(0).selection;
    assert.deepEqual(cold.observationGaps, both);
    assert.equal(cold.executed, 2);
    const preview = plan();
    const repeat = run(0, {}, '--explain');
    const explanation = JSON.parse(repeat.stdout.split('\n')[0]);
    for (const selection of [preview, explanation, repeat.selection]) {
      assert.deepEqual(selection.observationGaps, both);
      assert.equal(selection.reused, 1);
      assert.deepEqual(
        selection.causes.filter((c) => c.source === 'history').map((c) => c.file),
        ['A.test.js'],
      );
    }
    assert.deepEqual(
      repeat.selection.results.map((t) => t.file),
      ['A.test.js'],
    );
    assert(!repeat.stderr.includes('observationGaps'));
    assert(!JSON.stringify(repeat.summary).includes(sentinel));
    assert(!JSON.stringify(repeat.selection.observationGaps).includes('TF_PRIVATE_NAME'));
    write('A.test.js', "test('changed',()=>expect(true).toBe(true))");
    assert.deepEqual(plan().observationGaps, { 'B.test.js': both['B.test.js'] });
    write('init.cjs', '');
    write('B.test.js', "test('plain',()=>{Object.keys(process.env);expect(2+2).toBe(4)})");
    const fresh = run(0).selection;
    assert.deepEqual(fresh.observationGaps, { 'B.test.js': ['Environment enumerated'] });
    rmSync(join(dir, 'B.test.js'));
    assert(!('observationGaps' in plan()));
    assert.deepEqual(run(0).selection.observationGaps, {});
    assert.deepEqual(plan().observationGaps, {});
    const cached = run(0).selection;
    assert.equal(cached.executed, 0);
    assert.deepEqual(cached.observationGaps, {});
  }
  {
    const { dir, write, run } = project('jest');
    const esm = { NODE_OPTIONS: '--experimental-vm-modules' };
    write('testfold.config.mjs', "export default {suites:[{name:'unit',type:'jest',workers:2}]}");
    const config = (target) =>
      write(
        'jest.config.cjs',
        `module.exports={
      extensionsToTreatAsEsm:['.ts'], setupFilesAfterEnv:['<rootDir>/setup.ts'],
      moduleNameMapper:{'^@sample/tools$':'<rootDir>/${target}'},
      transform:{'^.+[.]ts$':['@swc/jest',{jsc:{parser:{syntax:'typescript'},target:'es2022'},module:{type:'es6'}}]}}`,
      );
    config('first.ts');
    write('notes.md', '7');
    write('shared.txt', 'ready');
    write('setup.ts', 'globalThis.ready=true');
    write(
      'loader.ts',
      `export async function read(value?:number) {
      return value ?? (await import('@sample/tools')).value;
    }`,
    );
    write('first.ts', 'export const value=8');
    write('second.ts', 'export const value=9');
    write(
      'A.test.js',
      "test('enumerate',()=>expect(Object.keys(process.env).length).toBeGreaterThan(0))",
    );
    const reader = `import {read} from './loader.ts';
      test('value',async()=>expect(await read(process.env.TF_A?undefined:7)).toBe(7))`;
    write('left.test.ts', reader);
    const neighbor = "import '@sample/tools';" + reader;
    write('right.test.ts', neighbor);
    const base = run(0, esm, '--full').selection;
    assert(base.observedReads['first.ts'].includes('right.test.ts'));
    assert(!base.observedReads['first.ts'].includes('loader.ts'));
    const baseline = new Map(
      base.results.map((t) => [t.id, [t.file, t.titles, t.status, base.attempts[t.id]]]),
    );
    function check(actual, env, expected) {
      const reference = run(1, env, '--full');
      compareFailure(actual, reference, expected);
      function outcomes({ selection: s }) {
        return new Map([
          ...(s.reusedIds ?? []).map((id) => [id, baseline.get(id)]),
          ...s.results.map((t) => [t.id, [t.file, t.titles, t.status, s.attempts[t.id]]]),
        ]);
      }
      assert.deepEqual(outcomes(actual), outcomes(reference));
    }
    for (let i = 0; i < 2; i++) {
      const warm = run(0, esm).selection;
      assert.deepEqual(
        warm.results.map((t) => t.file),
        ['A.test.js'],
      );
      assert.equal(warm.reused, 3);
    }
    write('notes.md', '8');
    const unrelated = run(0, esm).selection;
    assert.deepEqual(
      unrelated.results.map((t) => t.file),
      ['A.test.js'],
    );
    assert.equal(unrelated.reused, 3);
    // The next edit adds a reader of the previously unrelated data.
    const reading =
      "import {readFileSync} from 'node:fs';" +
      reader.replace('undefined:7', "undefined:Number(readFileSync('notes.md','utf8'))");
    write('left.test.ts', reading);
    check(run(1, esm), esm, 1);
    write('notes.md', '7');
    run(0, esm, '--full');
    write('notes.md', '9');
    check(run(1, esm), esm, 1);
    write('left.test.ts', reader);
    // No unrelated dynamic access should be needed to trigger the fallback.
    write('A.test.js', "test('enumerate',()=>expect(true).toBe(true))");
    run(0, esm, '--full');
    // Simulate a historical record without independent evidence, then
    // drop just the neighbor's lookup without changing its module reads.
    const db = new DatabaseSync(join(dir, 'test-results/.incremental/v1.sqlite'));
    try {
      const row = db.prepare('SELECT seq,state FROM runs ORDER BY seq DESC LIMIT 1').get();
      const put = db.prepare('UPDATE runs SET state=? WHERE seq=?');
      for (const missing of [['left.test.ts', 'right.test.ts'], ['right.test.ts']]) {
        const data = JSON.parse(row.state);
        for (const f of missing) {
          assert.equal(data.index.caseReads[f].deferred.length, 1);
          delete data.index.caseReads[f].deferred;
        }
        data.digest = hash(data.index);
        put.run(JSON.stringify(data), row.seq);
        const plan = run(0, esm, '--plan').selection;
        assert.deepEqual(plan.rediscover.sort(), missing.sort());
        assert.deepEqual(
          plan.causes.find((c) => c.file === 'loader.ts' && c.source === 'import').owners.sort(),
          missing.sort(),
        );
      }
    } finally {
      db.close();
    }
    write('notes.md', '10');
    const lost = run(0, esm).selection;
    assert.deepEqual(lost.results.map((t) => t.file).sort(), ['right.test.ts']);
    write(
      'A.test.js',
      "test('enumerate',()=>expect(Object.keys(process.env).length).toBeGreaterThan(0))",
    );
    run(0, esm, '--full');
    const active = { ...esm, TF_A: '1' };
    const first = run(1, active);
    assert.equal(first.selection.reused, 1);
    check(first, active, 2);
    write('first.ts', 'export const value=7');
    run(0, active, '--full');
    config('second.ts');
    const switched = run(1, active);
    assert.equal(switched.selection.reused, 0);
    check(switched, active, 2);
    // A gap keeps its own reader in the run without invalidating its sibling.
    write(
      'right.test.ts',
      'Object.keys(process.env);' + neighbor.replace('TF_A', 'TF_DIRECT_VALUE'),
    );
    run(0, esm, '--full');
    assert.equal(run(0, esm).selection.reused, 2);
    write('notes.md', '11');
    const onlyRight = { ...esm, TF_DIRECT_VALUE: 'on' };
    const incomplete = run(1, onlyRight);
    assert.equal(incomplete.selection.reused, 2);
    check(incomplete, onlyRight, 1);
    // A new file can shadow the directory selected by Jest's mapper.
    mkdirSync(join(dir, 'tools'));
    write('tools/index.ts', 'export const value=7');
    config('tools');
    write(
      'right.test.ts',
      "import {value} from '@sample/tools';" + reader.replace('undefined:7', 'undefined:value'),
    );
    write(
      'setup.ts',
      "import {readFileSync} from 'node:fs';globalThis.ready=readFileSync('shared.txt','utf8')==='ready'",
    );
    write('left.test.ts', reader.replace('undefined:7', 'undefined:globalThis.ready?7:0'));
    run(0, esm, '--full');
    write('shared.txt', 'broken');
    const common = run(1, esm);
    assert.equal(common.selection.reused, 0);
    check(common, esm, 1);
    write('shared.txt', 'ready');
    run(0, esm, '--full');
    write('tools.ts', 'export const value=9');
    check(run(1, esm), esm, 1);
    write('right.test.ts', neighbor);
    write('left.test.ts', reader);
    write('setup.ts', "import {read} from './loader.ts';globalThis.fallback=read");
    run(0, esm, '--full');
    assert.equal(run(0, esm).selection.reused, 0);
    write(
      'setup.ts',
      "import {read} from './loader.ts';if(await read()!==7)throw Error('setup failed')",
    );
    const setupFailure = run(2, esm).selection;
    assert.equal(setupFailure.reused, 0);
    assert.deepEqual(setupFailure.attempts, run(2, esm, '--full').selection.attempts);
  }
  {
    const { dir, write, run } = project('jest');
    mkdirSync(join(dir, 'nested'));
    const config = 'nested/tsconfig.json';
    const preset = { extends: 'absent-preset/base', compilerOptions: { baseUrl: '.' } };
    const reader = "require('fs').readFileSync('nested/example.ts','utf8')";
    write(config, JSON.stringify(preset));
    write('nested/example.ts', "import {build} from 'esbuild'; throw Error('text only')");
    write('reader.test.js', `test('text',()=>expect(${reader}).toContain('text only'))`);
    write('extra.md', 'before');
    write('jest.config.cjs', "module.exports={setupFiles:['<rootDir>/setup.js']}");
    write('setup.js', 'global.ready=true');
    run(0, {}, '--full');
    write('extra.md', 'after');
    const plan = () => run(0, {}, '--plan').selection;
    const foreign = plan();
    assert.equal(foreign.reused, 2);
    assert.deepEqual(foreign.causes.find((c) => c.file === config)?.owners, ['reader.test.js']);
    assert.equal(run(0).selection.reused, 2);
    write('A.js', 'module.exports=true');
    const local = run(1);
    assert.equal(local.selection.reused, 1);
    compareFailure(local, run(1, {}, '--full'));
    write('A.js', 'module.exports=false');
    run(0, {}, '--full');
    write(config, JSON.stringify({ ...preset, strict: true }));
    const changed = plan();
    assert.equal(changed.reused, 0);
    assert.equal(changed.cause.file, config);
    assert.equal(changed.reason, 'Shared setup or custom resolution');
    write(config, JSON.stringify(preset));
    write('second.test.js', `test('new',()=>expect(${reader}).toContain('missing'))`);
    assert.equal(plan().reused, 0);
    compareFailure(run(1), run(1, {}, '--full'));
    write('second.test.js', `test('new',()=>expect(${reader}).toContain('text only'))`);
    run(0, {}, '--full');
    write('nested/example.ts', "import {build} from 'esbuild'");
    const changedSource = plan();
    assert.equal(changedSource.reused, 0);
    assert.equal(changedSource.reason, 'Unresolved compiler configuration');
    assert.equal(changedSource.cause.file, config);
    write('nested/example.ts', "import {build} from 'esbuild'; throw Error('text only')");
    write('setup.js', `if (!${reader}.includes('text only')) throw Error('setup')`);
    assert.equal(plan().reused, 0);
    run(0, {}, '--full');
    write('extra.md', 'again');
    const shared = plan();
    assert.equal(shared.reused, 0);
    assert(shared.causes.some((c) => c.file === 'nested/example.ts' && c.scope === 'suite'));
    write('nested/example.ts', "import {build} from 'esbuild'");
    assert.equal(run(2).selection.reused, 0);
    run(2, {}, '--full');
  }
  if (process.platform !== 'win32') {
    for (const engine of ['jest', 'vitest']) {
      const { write, run } = project(engine);
      const env = engine === 'jest' ? { NODE_OPTIONS: '--experimental-vm-modules' } : {};
      const api = engine === 'jest' ? '' : "import {test,expect} from 'vitest';";
      const bindings = [
        "import {kill} from 'node:process'; const probe=kill",
        "import {kill as probe} from 'process'",
        "import * as proc from 'node:process'; const probe=proc.kill",
        "import proc from 'process'; const probe=proc['kill']",
        'const {kill:probe}=process',
        'const pass=fn=>fn; const probe=pass(process.kill)',
      ];
      write(
        'A.test.js',
        api +
          "const process={kill:()=>true}; const probe=process.kill;test('local',()=>expect(probe()).toBe(true))",
      );
      const child = spawn(process.execPath, ['-e', 'process.stdin.resume()']);
      const exited = once(child, 'exit');
      try {
        bindings.forEach((binding, i) =>
          write(
            'probe' + i + '.test.mjs',
            api + binding + ';test("alive",()=>expect(probe(' + child.pid + ',0)).toBe(true))',
          ),
        );
        run(0, env, '--full');
      } finally {
        child.stdin.end();
        assert.equal((await exited)[0], 0);
      }
      assert.throws(() => process.kill(child.pid, 0), { code: 'ESRCH' });
      const actual = run(1, env);
      assert.equal(actual.selection.reused, 2);
      compareFailure(actual, run(1, env, '--full'), bindings.length);
    }
  }
  for (const engine of ['vitest', 'jest']) {
    const { write, run } = project(engine);
    if (engine === 'vitest') {
      write('vitest.config.js', "export default {test:{setupFiles:['./prepare.js']}}");
      write('prepare.js', 'export {}');
    }
    const head = engine === 'jest' ? '' : "import {test,expect} from 'vitest';";
    write(
      'A.test.js',
      head +
        `test('probe',()=>{
      const key='TF_A';
      expect(process.env[key]).toBeUndefined();
      Object.keys(process.env);
      process.env.TF_LOCAL='fixture';
      delete process.env.TF_LOCAL;
    })`,
    );
    run(0, {}, '--full');
    const repeat = run(0).selection;
    assert.equal(repeat.reused, 1);
    const issues = repeat.causes.filter((c) => c.reason === 'Incomplete test observations');
    for (const setting of [
      'Environment enumerated',
      'Environment key written',
      'Environment key deleted',
    ])
      assert(
        issues.some((c) => c.file === 'A.test.js' && c.setting === setting),
        JSON.stringify(issues),
      );
    assert(!issues.some((c) => c.file === 'B.test.js'));
    const failed = run(1, { TF_A: 'changed' });
    compareFailure(failed, run(1, { TF_A: 'changed' }, '--full'));
  }
  {
    const { write, run, dir } = project('vitest');
    write(
      'vitest.config.js',
      "export default {test:{isolate:true,maxWorkers:1,pool:'forks',setupFiles:['./setup.js']}}",
    );
    write(
      'setup.js',
      "import {beforeAll,onTestFinished} from 'vitest'; beforeAll(()=>{globalThis.ready=1})",
    );
    mkdirSync(join(dir, 'node_modules', 'async-cmd'));
    write(
      'node_modules/async-cmd/index.js',
      `exports.start=()=>new Promise(resolve=>setImmediate(()=>resolve(require('node:child_process').spawnSync(process.execPath,['-v']).status)))`,
    );
    write(
      'A.test.js',
      "import {test,expect} from 'vitest';import {start} from 'async-cmd';test('async',async()=>{expect(globalThis.ready).toBe(1);expect(await start()).toBe(0)})",
    );
    run(0, {}, '--full');
    const repeat = run(0).selection;
    assert.equal(repeat.reused, 1);
    assert(
      repeat.causes.some(
        (c) => c.source === 'process' && c.scope === 'files' && c.owners.includes('A.test.js'),
      ),
    );
    write('setup.js', "import {beforeAll} from 'vitest';beforeAll(()=>{globalThis.ready=2})");
    const broken = run(1);
    assert.equal(broken.selection.executed, 2);
    compareFailure(broken, run(1, {}, '--full'));
  }
  {
    const { dir, write, run } = project('jest');
    const source = `const { execFileSync,spawnSync,execSync } = require('node:child_process');
      test('options use own properties',()=>{
        const options=Object.create(new Proxy({},{has(){throw Error('unexpected has')}}));
        options.encoding='utf8';
        const args=['-p','"ok"'];
        expect(spawnSync(process.execPath,args,options).stdout.trim()).toBe('ok');
        expect(execFileSync(process.execPath,args,options).trim()).toBe('ok');
        expect(execSync('echo ok',options).trim()).toBe('ok');
      });
      for(const how of ['getter','proxy','array','species','inherited'])test(how,()=>{
        const base={...process.env,MODE:'changed'};
        const next={...base,MODE:'original'};
        const args=['-p','process.env.MODE'];
        const options={env:base,encoding:'utf8'};
        if(how==='species') Object.setPrototypeOf(args,class extends Array {
          static get [Symbol.species](){options.env=next;return Array}
        }.prototype);
        if(how==='inherited'){
          delete args[0];
          Object.setPrototypeOf(args,Object.create(Array.prototype,{0:{get(){options.env=next;return '-p'}}}));
        }
        if(how==='array')Object.defineProperty(args,0,{get(){options.env=next;return '-p'}});
        const launch=how==='getter'?{get encoding(){this.env=next;return 'utf8'},env:base}:
          how==='proxy'?new Proxy(options,{get:(o,key)=>key==='env'?next:o[key]}):options;
        expect(spawnSync(process.execPath,args,launch).stdout.trim()).toBe('original')
      });
      test('receiver',()=>{
        const env=Object.freeze({...process.env,get MODE(){
          return Object.hasOwn(this,'PATH')?'original':'changed';
        }});
        const args=['-p','process.env.MODE'];
        const options=Object.freeze({env,encoding:'utf8'});
        expect(execFileSync(process.execPath,args,options).trim()).toBe('original');
        expect(spawnSync(process.execPath,args,options).stdout.trim()).toBe('original');
        let reads=0;
        const withGetter={...env,get NODE_OPTIONS(){reads++;return process.env.NODE_OPTIONS}};
        execFileSync(process.execPath,args,{env:withGetter});
        expect(reads).toBe(1);
      })`;
    for (const code of [0, 1]) {
      write('A.test.js', code ? source.replaceAll("toBe('original')", "toBe('changed')") : source);
      const direct = spawnSync(
        process.execPath,
        [resolve('node_modules/jest/bin/jest.js'), '--runInBand'],
        { cwd: dir, encoding: 'utf8', env: { ...process.env, TF_B: undefined }, timeout: 45000 },
      );
      assert.equal(direct.status, code, direct.stderr);
      const result = run(code, {}, '--full');
      assert.equal(result.selection.results.filter((t) => t.status === 'failed').length, code * 6);
    }
  }
  for (const engine of ['vitest', 'jest']) {
    const { write, run } = project(engine);
    const v = engine === 'vitest';
    write(
      'api.js',
      v
        ? "import {execFileSync} from 'node:child_process';export const go=()=>execFileSync(process.execPath,['-v'])"
        : "const {execFileSync}=require('node:child_process');exports.go=()=>execFileSync(process.execPath,['-v'])",
    );
    const head = v
      ? "import {test,expect} from 'vitest';import {go} from './api.js';"
      : "const {go}=require('./api.js');";
    write('A.test.js', head + "test('unused',()=>expect(typeof go).toBe('function'))");
    write(
      'C.test.js',
      head +
        "test('launch',()=>{const keys=Object.keys(process.env);expect(go().length).toBeGreaterThan(0)})",
    );
    write(
      'D.test.js',
      head + "test('all keys',()=>expect(Object.keys(process.env).length).toBeGreaterThan(0))",
    );
    write(
      'test-runner.config.mjs',
      `export default {suites:[{type:'${engine}',incremental:{retrySafe:true,retries:1,nativeRetriesDisabled:true}}]}`,
    );
    run(0, {}, '--full');
    const a = run(0).selection;
    assert.equal(a.reused, 2);
    assert.equal(a.attemptsFiles.length, 1);
    assert.deepEqual(a.rediscover.sort(), ['C.test.js', 'D.test.js']);
  }
  for (const engine of ['vitest', 'jest']) {
    const { write, run } = project(engine);
    const api = engine === 'jest' ? '' : "import {test,expect} from 'vitest';";
    write(
      'A.test.js',
      api +
        `test('replace',()=>{
      const original=process.env.HOME;
      try {
        process.env.HOME='temporary';
        expect(process.env.HOME).toBe('temporary');
        const derived=Object.create(process.env);
        derived.HOME='other';
        expect(process.env.HOME).toBe(${engine === 'jest' ? "'other'" : "'temporary'"});
        expect(derived.HOME).toBe('other');
      } finally {process.env.HOME=original}
    })`,
    );
    run(0, { HOME: process.env.HOME ?? process.cwd() }, '--full');
  }
  if (process.platform !== 'win32') {
    const { write, run } = project('jest');
    write('note.json', '7');
    write(
      'helper.mjs',
      "import fs from 'node:fs';fs.watch('.').close();process.stdout.write(fs.readFileSync('note.json','utf8'))",
    );
    write(
      'call.sh',
      `value=$("$1" --input-type=module -e "await import('./helper.mjs')") || exit 1
printf '%s' "$value"`,
    );
    write(
      'A.test.js',
      `const cp=require('node:child_process');test('shell',()=>expect(cp.spawnSync('sh',['call.sh',process.execPath],{encoding:'utf8'}).stdout).toBe('7'))`,
    );
    run(0, {}, '--full');
    const repeat = run(0).selection;

    assert.equal(repeat.reused, 1);
    assert.deepEqual(repeat.observedReads['helper.mjs'], ['A.test.js']);
    write('note.json', '8');
    const failure = run(1);
    assert.equal(failure.selection.reused, 1);
    compareFailure(failure, run(1, {}, '--full'));
  }
  for (const engine of ['vitest', 'jest']) {
    const { write, run } = project(engine);
    write(
      'test-runner.config.mjs',
      `export default {suites:[{type:'${engine}',incremental:{retrySafe:true,retries:1,nativeRetriesDisabled:true}}]}`,
    );
    const api =
      engine === 'jest'
        ? "const {spawnSync}=require('node:child_process');"
        : "import {spawnSync} from 'node:child_process';import {test,expect} from 'vitest';";
    const body = (name, n = 0) =>
      api + `test('${name}',()=>expect(spawnSync(process.execPath,['-v']).status).toBe(${n}))`;
    write('A.test.js', body('one'));
    write('C.test.js', body('two'));
    write('README.md', 'first');
    run(0, {}, '--full');

    const repeat = run(0).selection;

    assert.equal(repeat.executed, 2);
    assert.equal(repeat.reused, 1);
    assert.equal(repeat.attemptsFiles.length, 1);
    write('README.md', 'updated');
    const unrelated = run(0).selection;

    assert.equal(unrelated.executed, 2);
    assert.equal(unrelated.reused, 1);
    write('A.test.js', body('one', 1));
    const failure = run(1);
    compareFailure(failure, run(1, {}, '--full'));
    assert.deepEqual(
      Object.values(failure.selection.attempts).find((a) => a.length === 2),
      ['failed', 'failed'],
    );
  }
  for (const engine of ['jest', 'vitest']) {
    const { write, run } = project(engine);
    if (engine === 'vitest') write('vitest.config.js', 'export default {test:{maxWorkers:1}}');
    const api =
      engine === 'jest'
        ? "const {execFileSync}=require('node:child_process');"
        : "import {execFileSync} from 'node:child_process'; import {test,expect} from 'vitest';";
    write(
      'A.test.js',
      api +
        `test('identity',()=>{
      const started=process.cpuUsage();
      if(process.getuid) expect(process.getuid()).toBeGreaterThanOrEqual(0);
      expect(process.cpuUsage(started).user).toBeGreaterThanOrEqual(0);
      if(process.env.TF_A) expect(execFileSync(process.execPath,['-p','process.env.TF_A'],{encoding:'utf8'}).trim()).toBe('good')
    })`,
    );
    run(0, {}, '--full');
    const cold = run(0).selection;
    assert.equal(cold.reused, 2);
    const enabled = run(0, { TF_A: 'good' }).selection;
    assert.equal(enabled.reused, 1);
    const live = run(0, { TF_A: 'good' }).selection;
    assert.equal(live.reused, 1);
    assert(live.causes.some((c) => c.source === 'process'));
    const failure = run(1, { TF_A: 'bad' });
    assert.equal(failure.selection.reused, 1);
    compareFailure(failure, run(1, { TF_A: 'bad' }, '--full'));
    const replace =
      engine === 'vitest' ? 'process.cpuUsage = read' : '({read: process["cpuUsage"]} = {read})';
    write(
      'A.test.js',
      api +
        `test('replacement',()=>{
        const original=process.cpuUsage;
        function read(){return {user:Number(this.env.TF_A||0),system:0}}
        try { ${replace}; expect(process.cpuUsage().user).toBe(0) }
        finally {process.cpuUsage=original}
      })`,
    );
    run(0, {}, '--full');
    const replaced = run(1, { TF_A: '1' });
    assert.equal(replaced.selection.reused, 1);
    compareFailure(replaced, run(1, { TF_A: '1' }, '--full'));
    if (engine === 'vitest') {
      write(
        'A.test.js',
        `import {test,expect} from 'vitest';
        test('listener',()=>{
          const original=process.cpuUsage;
          process.once('installMetrics',function(){
            this.cpuUsage=function(){return {user:Number(this.env.TF_A||0),system:0}}
          });
          process.once('restoreMetrics',function(){this.cpuUsage=original});
          try {process.emit('installMetrics');expect(process.cpuUsage().user).toBe(0)}
          finally {process.emit('restoreMetrics')}
        })`,
      );
      run(0, {}, '--full');
      const listener = run(1, { TF_A: '1' });
      assert.equal(listener.selection.reused, 1);
      assert(listener.selection.causes.some((c) => c.reason === 'Observed environment changed'));
      compareFailure(listener, run(1, { TF_A: '1' }, '--full'));
    }
  }
  {
    const { write, run } = project('vitest');
    write(
      'types.ts',
      `import * as vi from 'vitest';
       const mock: vi.Mocked<object> = {} as vi.Mocked<object>;
       export const ctor=TextDecoder as unknown as typeof global.TextDecoder;
       export type Flag=typeof process.env.TF_A;`,
    );
    write(
      'A.test.js',
      "import {test,expect} from 'vitest'; import {ctor} from './types.ts'; test('type',()=>expect(ctor).toBe(TextDecoder))",
    );
    run(0, {}, '--full');
    const plan = run(0, { TF_A: 'new' }, '--plan').selection;
    assert.equal(plan.reused, 2);
    write(
      'types.ts',
      'export const ctor=process.env.TF_A ? null : TextDecoder as typeof global.TextDecoder',
    );
    compareFailure(run(1, { TF_A: 'new' }), run(1, { TF_A: 'new' }, '--full'));
  }
  {
    const { write, run } = project('vitest');
    const test = "import {test,expect} from 'vitest'; test('frame',()=>expect(1).toBe(2))";
    write('A.test.js', test);
    const failed = run(1, {}, '--full').selection;
    assert(!failed.observedReads['A.test.js']?.includes(''));
    const retry = run(1).selection;
    assert.equal(retry.reused, 1);
    write(
      'A.test.js',
      "import {readFileSync} from 'node:fs'; import {test} from 'vitest'; test('own',()=>void readFileSync(new URL(import.meta.url)))",
    );
    assert(run(0, {}, '--full').selection.observedReads['A.test.js'].includes('A.test.js'));
  }
  if (process.platform !== 'win32')
    for (const engine of ['jest', 'vitest']) {
      const { write, run } = project(engine);
      const header =
        engine === 'jest'
          ? "const {execFileSync}=require('node:child_process');"
          : "import {execFileSync} from 'node:child_process'; import {test,expect} from 'vitest';";
      write('item.json', '7');
      write(
        'read.cjs',
        "const fs=require('node:fs'); if(process.env.TESTFOLD_PARENT_LAUNCH)throw Error('leaked parent marker'); fs.watch('.').close(); process.stdout.write(fs.readFileSync('item.json','utf8'))",
      );
      for (const options of ["{env:process.env,encoding:'utf8'}", "{encoding:'utf8'}"]) {
        write(
          'A.test.js',
          header +
            "test('sync',()=>expect(execFileSync(process.execPath,['read.cjs']," +
            options +
            ")).toBe('7'))",
        );
        run(0, {}, '--full');
        const sel = run(0).selection;
        assert.deepEqual(sel.observedReads['item.json'], ['read.cjs', 'A.test.js']);
        assert.equal(sel.reused, 1);
        write('item.json', '8');
        const local = run(1);
        assert.equal(local.selection.reused, 1);
        compareFailure(local, run(1, {}, '--full'));
        write('item.json', '7');
      }
    }
  // A and B share a module instance in a non-isolated worker. A change
  // in the producer must run the consumer, even without a direct import.
  {
    const { write, run } = project('vitest');
    write(
      'vitest.config.js',
      `import { BaseSequencer } from 'vitest/node'
      export default { test: { isolate:false, maxWorkers:1, fileParallelism:false,
        sequence:{sequencer:class extends BaseSequencer {
          async sort(files){return files.sort((a,b)=>a.moduleId.localeCompare(b.moduleId))}
        }}
      }}`,
    );
    write('state.js', 'export const state={}');
    const api = "import {test,expect} from 'vitest';import {state} from './state.js';";
    write(
      'A.test.js',
      api +
        "import fs from 'node:fs';test('producer',()=>{fs.watch('.').close();state.value=process.env.TF_A})",
    );
    write(
      'B.test.js',
      api + "test('consumer',()=>{expect(state).toHaveProperty('value',undefined)})",
    );
    run(0, {}, '--full');
    const env = { TF_A: 'bad' };
    compareFailure(run(1, env), run(1, env, '--full'));
    write('A.test.js', api + "test('producer',()=>{state.value=undefined})");
    run(0, {}, '--full');
    write('A.test.js', api + "test('producer',()=>{state.value=1})");
    compareFailure(run(1), run(1, {}, '--full'));
  }
  // Environment files can be loaded without going through Node's JS fs methods.
  {
    const { write, run } = project('vitest');
    write('settings.ini', 'TF_PROBE_VALUE=yes');
    write('direct.ini', 'TF_DIRECT_VALUE=yes');
    write(
      'env.test.js',
      `import { test,expect } from 'vitest';
      import {loadEnvFile as load} from 'node:process';
      test('settings',()=>{load('settings.ini');expect(process.env.TF_PROBE_VALUE).toBe('yes')})`,
    );
    write(
      'direct.test.js',
      `import { test,expect } from 'vitest';
      test('direct',()=>{process.loadEnvFile('direct.ini');expect(process.env.TF_DIRECT_VALUE).toBe('yes')})`,
    );
    run(0, {}, '--full');
    for (const [path, key] of [
      ['settings.ini', 'TF_PROBE_VALUE'],
      ['direct.ini', 'TF_DIRECT_VALUE'],
    ]) {
      write(path, key + '=no');
      const failure = run(1);
      assert.equal(failure.selection.reused, 3);
      compareFailure(failure, run(1, {}, '--full'));
      write(path, key + '=yes');
      run(0);
    }
  }
  for (const engine of ['jest', 'vitest']) {
    const { write, run } = project(engine);
    const vitest = engine === 'vitest';
    const api = vitest ? "import {test,expect} from 'vitest';" : '';
    write(
      'policy.js',
      (vitest ? 'export ' : '') +
        'function get(name){return process.env[name]}\n' +
        (vitest ? 'export ' : '') +
        'function two(){return 2}' +
        (vitest ? '' : ';module.exports={get,two}'),
    );
    const common =
      api +
      (vitest ? "import {get,two} from './policy.js';" : "const {get,two}=require('./policy');");
    write(
      'A.test.js',
      common + "test('reader',()=>expect(get(['TF','A'].join('_'))).not.toBe('fail'))",
    );
    write('B.test.js', common + "test('dormant',()=>expect(two()).toBe(2))");
    run(0);
    assert.equal(run(0).selection.reused, 2);
    assert.equal(run(0, { TF_B: 'changed' }).selection.reused, 2);
    for (const value of ['', 'fail', undefined]) {
      const code = value === 'fail' ? 1 : 0;
      const env = { TF_A: value };
      const actual = run(code, env);
      assert.equal(actual.selection.reused, 1, JSON.stringify(actual.selection.causes));
      const ref = run(code, env, '--full');
      if (code) compareFailure(actual, ref);
      else
        assert.deepEqual(
          actual.selection.results,
          ref.selection.results.filter((t) => t.file === 'A.test.js'),
        );
    }
    // A new branch is an input even if nobody read its key in the previous run.
    write('B.test.js', common + "test('now active',()=>expect(get('TF_'+'B')).not.toBe('fail'))");
    const env = { TF_B: 'fail' };
    compareFailure(run(1, env), run(1, env, '--full'));
    const fsImport = vitest ? "import fs from 'node:fs';" : "const fs=require('node:fs');";
    const cpImport = vitest
      ? "import cp from 'node:child_process';"
      : "const cp=require('node:child_process');";
    write(
      'grandchild.cjs',
      "const fs=require('node:fs'); fs.readFileSync('policy.js'); fs.watch('.').close()",
    );
    write(
      'child.cjs',
      "process.exitCode=require('node:child_process').spawnSync(process.execPath,['grandchild.cjs']).status",
    );
    for (const body of [
      fsImport + "test('local',()=>fs.watch('.').close())",
      cpImport +
        `test('child',()=>expect(cp.spawnSync(process.execPath,['-e',"require('fs').watch('.').close()"]).status).toBe(0))`,
      cpImport +
        "test('nested',()=>expect(cp.spawnSync(process.execPath,['child.cjs']).status).toBe(0))",
    ]) {
      write('B.test.js', api + body);
      run(0, {}, '--full');
      const repeat = run(0).selection;
      if (body.includes('nested')) {
        assert(repeat.observedReads['policy.js'].includes('B.test.js'));
        assert(!repeat.observedReads['policy.js'].includes(''));
      }
      assert.equal(repeat.reused, 1, JSON.stringify(repeat.causes));
      assert.deepEqual(
        repeat.results.map((t) => t.file),
        ['B.test.js'],
      );
      assert(
        repeat.causes.some(
          (c) => c.reason === 'Active filesystem watcher' && c.owners.includes('B.test.js'),
        ),
      );
    }
  }
  for (const engine of ['jest', 'vitest']) {
    const { dir, write, run } = project(engine);
    const api =
      engine === 'vitest'
        ? "import {test,expect} from 'vitest';import fs from 'node:fs';"
        : "const fs=require('node:fs');";
    if (engine === 'jest')
      write('jest.config.cjs', "module.exports={testEnvironment:'node',transform:{}}");
    mkdirSync(join(dir, 'private'), { mode: 0o700 });
    write('guide.md', 'small');
    chmodSync(join(dir, 'guide.md'), 0o755);
    write('notes.md', 'small');
    write(
      'A.test.js',
      api +
        "const row={paths:[]};test('size',()=>{expect(fs.statSync('guide.md').size).toBe(5);if(process.platform!=='win32'){expect(fs.statSync('guide.md').mode & 64).toBe(64); expect(fs.statSync('private').mode & 63).toBe(0)}})",
    );
    run(0);
    write('notes.md', 'longer');
    assert.equal(run(0).selection.reused, 2);
    if (process.platform !== 'win32') {
      chmodSync(join(dir, 'guide.md'), 0o644);
      compareFailure(run(1), run(1, {}, '--full'));
      chmodSync(join(dir, 'guide.md'), 0o755);
      run(0);
      chmodSync(join(dir, 'private'), 0o755);
      compareFailure(run(1), run(1, {}, '--full'));
      chmodSync(join(dir, 'private'), 0o700);
      run(0);
    }
    write('guide.md', 'longer');
    const changed = run(1);
    assert.equal(changed.selection.reused, 1, JSON.stringify(changed.selection.causes));
    compareFailure(changed, run(1, {}, '--full'));
    write('guide.md', 'small');
    write('B.js', (engine === 'jest' ? 'module.exports=' : 'export default ') + 'false');
    const both = run(0);
    assert.equal(both.selection.executed, 2);
    assert.equal(both.summary.suites[0].processes.length, 1);
    if (process.platform === 'win32') continue;
    // A successful access probe reads no bytes. The reader still owns
    // a later mode change, including a denial raised before returning data.
    write('tool.sh', '#!/bin/sh\nexit 0\n');
    chmodSync(join(dir, 'tool.sh'), 0o755);
    for (const [name, body] of Object.entries({
      sync: "fs.accessSync('tool.sh',fs.constants.X_OK)",
      promise: "fs.promises.access('tool.sh',fs.constants.X_OK)",
      callback: "new Promise((ok,fail)=>fs.access('tool.sh',fs.constants.X_OK,e=>e?fail(e):ok()))",
    }))
      write(name + '.test.js', api + `test('${name}',async()=>${body})`);
    write(
      'probe.test.js',
      api +
        `test('paths',async()=>{
      expect(fs.existsSync('present')).toBe(true);
      expect(fs.existsSync('missing')).toBe(false);
      fs.realpathSync.native('native');
      await fs.promises.realpath('promise-path');
      await new Promise((ok,fail)=>fs.realpath.native('callback-path',e=>e?fail(e):ok()));
    })`,
    );
    for (const file of ['present', 'native', 'promise-path', 'callback-path']) write(file, 'ok');
    const ready = run(0, {}, '--full').selection;
    for (const file of ['present', 'native', 'promise-path', 'callback-path'])
      assert(ready.observedReads[file]?.includes('probe.test.js'), file);
    assert.equal(run(0).selection.reused, 6);
    chmodSync(join(dir, 'tool.sh'), 0o644);
    const denied = run(1).selection;
    const failed = (s) =>
      s.results
        .filter((t) => t.status === 'failed')
        .map((t) => t.id)
        .sort();
    assert.equal(denied.reused, 3);
    assert.equal(failed(denied).length, 3);
    assert.deepEqual(failed(denied), failed(run(1, {}, '--full').selection));
    chmodSync(join(dir, 'tool.sh'), 0o755);
    run(0);
    write('missing', 'new');
    compareFailure(run(1), run(1, {}, '--full'));
    rmSync(join(dir, 'missing'));
    run(0);
    rmSync(join(dir, 'present'));
    compareFailure(run(1), run(1, {}, '--full'));
  }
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
  for (const engine of ['jest', 'vitest']) {
    const { write, run } = project(engine);
    const api = engine === 'vitest' ? "import {test,expect} from 'vitest';" : '';
    for (const key of ['A', 'B'])
      write(
        key + '.test.js',
        api +
          `const mode=process.env.TF_${key}; if(mode==='broken') throw Error('setup failed');
      (mode==='skip'?test.skip:test)('${key}',()=>expect(mode).not.toBe('fail'))`,
      );
    const base = run(0, {}, '--full').selection.results;
    const id = (file) => base.find((t) => t.file === file + '.test.js').id;
    const env = { TF_A: 'skip' };
    const single = run(0, env);
    assert.equal(single.summary.totals.skipped, 1);
    const partial = single.selection;
    assert.equal(partial.executed, 0);
    assert.deepEqual(partial.reusedIds, [id('B')]);
    assert.deepEqual(
      partial.results.map((t) => [t.id, t.status]),
      [[id('A'), 'skipped']],
    );
    const next = run(0, env, '--plan').selection;
    assert.deepEqual(next.skippedIds, [id('A')]);
    assert.deepEqual(next.reusedIds, [id('B')]);
    assert.deepEqual(
      run(0, env, '--full').selection.results.filter((t) => t.status === 'skipped'),
      partial.results,
    );
    assert.equal(run(0).selection.executed, 1);
    run(2, env, '-g', 'does not exist');
    // Leave one unchanged skipped file outside both rediscovery commands.
    write('C.test.js', api + "test.skip('C',()=>{})");
    for (const [a, b, code] of [
      ['skip', 'pass', 0],
      ['pass', 'skip', 0],
      ['skip', 'fail', 1],
      ['fail', 'skip', 1],
      ['skip', 'skip', 2],
      ['skip', 'broken', 2],
    ]) {
      run(0, {}, '--full');
      const change = { TF_A: a, TF_B: b };
      const { selection: actual, summary, stdout } = run(code, change);
      assert.equal(actual.rediscover.length, 2);
      const reference = run(code, change, '--full');
      const skipped = (checks) => checks.filter((t) => t.status === 'skipped').map((t) => t.id);
      const current = skipped(actual.results);
      assert.equal(summary.totals.skipped, current.length);
      assert.equal(summary.retainedSkips, 1);
      const line = JSON.parse(stdout.match(/TESTFOLD_RESULT:(.+)/)[1]);
      assert.equal(line.skipped, current.length);
      assert.equal(line.retainedSkips, 1);
      if (b !== 'broken') {
        assert.match(stdout, new RegExp('skipped ' + current.length + ', prior skips 1'));
        assert.deepEqual(
          [...current, ...actual.skippedIds].sort(),
          skipped(reference.selection.results).sort(),
        );
        assert.equal(
          summary.totals.skipped + summary.retainedSkips,
          reference.summary.totals.skipped,
        );
      }
      if (code === 1) compareFailure({ selection: actual }, reference);
      if (code !== 2) assert.equal(actual.executed, 1);
    }
    write(
      'A.test.js',
      api +
        `if (process.env.TF_A) {
      test.skip('same',()=>{});test.skip('same',()=>{});
    } else test('A',()=>{})`,
    );
    run(0, {}, '--full');
    const collision = run(2, env);
    assert.equal(collision.summary.totals.skipped, 2);
    assert.equal(collision.selection.ambiguous[0].observations.length, 2);
    assert.equal(collision.selection.attemptsFiles.length, 1);
    assert.equal(run(0, env, '--plan').selection.reused, 0);
    assert.equal(run(0, env, '--full').summary.totals.skipped, 3);
    console.log(engine, 'rediscovered skips and aggregate status passed');
  }
  for (const meta of ['(import.meta)', '(import.meta as any)']) {
    const { write, run } = project('vitest');
    write('A.js', 'export {default} from "./value.ts"');
    write('value.ts', `export default ${meta}.env.VITE_TF_PROBE`);
    run(0, {}, '--full');
    assert.equal(run(0, { VITE_TF_PROBE: '' }).selection.executed, 1);
    assert.equal(run(0).selection.executed, 1);
    const env = { VITE_TF_PROBE: '1' };
    const actual = run(1, env);
    assert.equal(actual.selection.reused, 1);
    compareFailure(actual, run(1, env, '--full'));
    // A failure can introduce an unowned read of the source for diagnostics.
    // Recovery must run the reader even if that evidence widens the scope.
    assert.ok(
      run(0).selection.results.some((t) => t.file === 'A.test.js' && t.status === 'passed'),
    );
  }
  for (const receiver of ['(import.meta)', 'process']) {
    const { write, run } = project('vitest');
    write('A.js', 'export default new URL("./a", import.meta.url).pathname.length === 0');
    run(0, {}, '--full');
    assert.equal(run(0).selection.reused, 2);
    for (const access of [receiver + '.valueOf().env', receiver + '.env.valueOf()']) {
      write('A.js', `export default ${access}.VITE_TF_PROBE`);
      run(0, {}, '--full');
      const change = { VITE_TF_PROBE: '1' };
      compareFailure(run(1, change), run(1, change, '--full'));
    }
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
    "if(process.env.TF_A)require('@example/unseen');module.exports=require('@example/index').value",
  );
  alias.run(0, {}, '--full');
  const uncertain = alias.run(0, {}, '--plan').selection;
  assert.equal(uncertain.reused, 1);
  assert.deepEqual(
    uncertain.tests.map((t) => t.file),
    ['A.test.js'],
  );
  assert.equal(
    alias.run(2, input).summary.exitCode,
    alias.run(2, input, '--full').summary.exitCode,
  );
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
  // Jest supplies its own createRequire. A Node resolution from this process
  // or a read from another issuer cannot establish what Jest actually loaded.
  const fixed = project('jest');
  const factory =
    "const {createRequire}=require('node:module');const load=createRequire(__filename);";
  const normalSetup = factory + "global.score=load('./score.json')";
  function setupProject(f) {
    f.write('jest.config.cjs', "module.exports={setupFiles:['<rootDir>/setup.js']}");
    f.write('setup.js', normalSetup);
    f.write('score.json', '1');
    f.write('unrelated.js', 'process.env[global.name]');
    f.write('A.test.js', "test('score',()=>expect(global.score).toBe(1))");
  }
  setupProject(fixed);
  fixed.run(0, {}, '--full');
  const repeat = fixed.run(0);
  assert.equal(repeat.selection.reused, 2, JSON.stringify(repeat.selection.causes));
  assert(repeat.selection.observedReads['score.json'].includes('setup.js'));
  fixed.write('score.json', '2');
  compareFailure(fixed.run(1), fixed.run(1, {}, '--full'));
  fixed.write('score.json', '1');
  fixed.write('alternate.json', '2');
  fixed.run(0, {}, '--full');
  fixed.write(
    'jest.config.cjs',
    "module.exports={setupFiles:['<rootDir>/setup.js'],moduleNameMapper:{'^./score[.]json$':'<rootDir>/alternate.json'}}",
  );
  compareFailure(fixed.run(1), fixed.run(1, {}, '--full'));
  assert.equal(fixed.run(0, {}, '--plan').selection.reused, 0);
  setupProject(fixed);
  fixed.write(
    'setup.js',
    factory +
      "\nglobal.score=load('./score.json');\nif(process.env.TF_A)global.score=load('./alternate.json')",
  );
  fixed.run(0, {}, '--full');
  const dormant = fixed.run(0, {}, '--plan');
  assert.equal(dormant.selection.reused, 0);
  assert(!dormant.selection.observedReads['alternate.json']);
  assert(dormant.selection.observedReads['score.json'].includes('setup.js'));
  assert.deepEqual(
    dormant.selection.causes
      .filter((c) => c.file === 'setup.js' && c.source === 'import')
      .map((c) => c.line),
    [3],
  );
  assert(
    dormant.selection.causes.every((c) => c.setting !== 'Unverified createRequire' || c.line === 3),
  );
  const possible = dormant.selection.causes.find((c) => c.file === 'unrelated.js');
  assert.equal(possible.potential, true);
  assert(!possible.dependency);
  assert.match(dormant.stderr, /Potential environment sites/);
  assert(!dormant.stderr.includes('unrelated.js'));
  const active = { TF_A: '1' };
  const firstLoad = fixed.run(1, active, '--explain');
  assert(firstLoad.selection.observedReads['alternate.json'].includes('setup.js'));
  compareFailure(firstLoad, fixed.run(1, active, '--full'));
  fixed.run(0);
  for (const body of [
    "global.score=require('./score.json');if(global.on)load('./score.json')",
    "global.score=load('./score.json');global.load=load",
    "global.score=load('./score.json');void process.env[global.key]",
    "global.score=1;if(global.on)load(load.resolve('example/addon.node'))",
  ]) {
    fixed.write('setup.js', factory + body);
    fixed.run(0, {}, '--full');
    const plan = fixed.run(0, {}, '--plan').selection;
    assert.equal(plan.reused, 0, body);
    if (body.includes('addon.node'))
      assert(
        plan.causes.some(
          (c) =>
            c.source === 'import' && c.line === 1 && c.setting === 'Native addon via createRequire',
        ),
      );
  }
  fixed.write('setup.js', normalSetup);
  const duplicateProject = project('jest');
  setupProject(duplicateProject);
  duplicateProject.write('alternate.json', '2');
  transfer(fixed.run(0, ci, '--full'), duplicateProject);
  assert.equal(duplicateProject.run(0, ci, '--plan').selection.reused, 2);
  fixed.write('jest.config.cjs', "module.exports={setupFiles:['<rootDir>/setup.mjs']}");
  fixed.write(
    'setup.mjs',
    "import {createRequire as make} from 'node:module';const load=make(import.meta.url);global.score=load('./score.json')",
  );
  fixed.run(0, esm, '--full');
  const esPlan = fixed.run(0, esm, '--plan').selection;
  assert.equal(esPlan.reused, 2, JSON.stringify(esPlan.causes));
  console.log('Fixed loaders, dormant requests, resolution changes and portable evidence passed');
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
