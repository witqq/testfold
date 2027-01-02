import { performance } from 'node:perf_hooks';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import {
  existsSync,
  symlinkSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  mkdtempSync,
  cpSync,
} from 'node:fs';
import { resolve, join } from 'node:path';
import { TestRunner } from 'testfold';
import { ObservationPlan } from '../../dist/core/runner.js';
const parent = resolve('agent_temp_files_local');
mkdirSync(parent, { recursive: true });
const commands = {
  jest: 'jest/bin/jest.js --json --outputFile "$TESTFOLD_RESULT_FILE"',
  vitest: 'vitest/vitest.mjs run --reporter=json --outputFile "$TESTFOLD_RESULT_FILE"',
  playwright:
    '@playwright/test/cli.js test --reporter=json --output="$TESTFOLD_ARTIFACTS_DIR/pw" > "$TESTFOLD_RESULT_FILE"',
};
for (const [type, command] of Object.entries(commands)) {
  const a = mkdtempSync(join(parent, 'reads-')),
    b = mkdtempSync(join(parent, 'reads-'));
  const portable = { project: 'read-test', profile: type, environment: ['TESTFOLD_INPUT'] };
  let cwd = a;
  const write = (file, data) => writeFileSync(join(cwd, file), data);
  const config = {
    artifactsDir: 'out',
    reporters: ['json'],
    suites: [
      {
        name: 'checks',
        type,
        resultFile: 'tests.json',
        command: 'node ../../node_modules/' + command,
      },
    ],
  };
  mkdirSync(join(cwd, 'flows'));
  write('flows/a.json', '{"value":"secret-canary"}');
  write('package.json', '{"private":true}');
  if (type === 'jest') write('jest.config.cjs', 'module.exports={transform:{},maxWorkers:2}');
  if (type === 'playwright')
    write('playwright.config.cjs', 'module.exports={respectGitIgnore:false,workers:2}');
  const header =
    type === 'jest'
      ? ''
      : type === 'vitest'
        ? "import {test} from 'vitest';"
        : "import {test} from '@playwright/test';";
  write(
    'catalog.cjs',
    `const fs=require('node:fs');const names=fs.readdirSync('flows');module.exports=()=>names.map(name=>fs.readFileSync(require('node:path').join('flows',name)))`,
  );
  for (const [name, code] of Object.entries({
    direct: "require('./flows/a.json')",
    catalog: "require('./catalog.cjs')()",
    other: '',
  })) {
    write(
      name + '.test.js',
      header +
        `const fs=require('node:fs');test('${name}',async()=>{${code};fs.appendFileSync('out/calls','${name} ')})`,
    );
  }
  cpSync(a, b, { recursive: true });
  let baseline;
  async function run(expected, options = {}) {
    mkdirSync(join(cwd, 'out'), { recursive: true });
    write('out/calls', '');
    if (baseline) write('out/baseline.json', baseline);
    const start = performance.now();
    const result = await new TestRunner(config, cwd).run(undefined, { portable, ...options });
    const selection = result.suites[0].selection;
    const actual = readFileSync(join(cwd, 'out/calls'), 'utf8')
      .trim()
      .split(' ')
      .filter(Boolean)
      .sort()
      .join(' ');
    console.log(
      type,
      Math.round(performance.now() - start),
      'ms',
      result.exitCode,
      selection?.reason,
      actual,
    );
    assert.equal(result.exitCode, 0, JSON.stringify(result.suites[0].failures));
    assert.equal(actual, expected);
    baseline = readFileSync(join(result.runDir, 'portable.json'), 'utf8');
    assert(!baseline.includes('secret-canary') && !baseline.includes(cwd));
    const ids = Object.keys(selection.attempts).sort();
    const observed = (selection.results ?? []).filter((t) => t.status !== 'skipped');
    assert.deepEqual(observed.map((t) => t.id).sort(), ids);
    for (const test of observed) {
      assert.equal(test.status, 'passed');
      assert.equal(typeof test.known, 'boolean');
      assert.equal(test.file, test.titles.at(-1) + '.test.js');
      assert(!selection.reusedIds?.includes(test.id));
    }
    return ids;
  }
  const all = 'catalog direct other';
  const cold = await run(all);
  const start = performance.now();
  const raw = await new TestRunner(
    { ...config, suites: [{ ...config.suites[0], incremental: false }] },
    cwd,
  ).run(undefined, { full: true });
  assert.equal(raw.suites[0].passed, 3);
  console.log(type, 'unindexed', Math.round(performance.now() - start), 'ms');
  cwd = b;
  process.env.TESTFOLD_RANDOM_JOB = 'another-machine';
  await run('');
  write('flows/a.json', '{"value":2}');
  const pair = await run('catalog direct');
  assert(pair.every((id) => cold.includes(id)));
  assert.deepEqual(await run(all, { full: true }), cold);
  if (type === 'jest') {
    const alias = existsSync(join(cwd, 'flows/A.json'));
    if (!alias) write('flows/A.json', '{}');
    write('catalog.cjs', `module.exports=()=>require('node:fs').readFileSync('flows/'+'A.json')`);
    await run(all, { full: true });
    write('flows/a.json', '{"value":3}');
    await run(alias ? 'catalog direct' : 'direct');
    if (alias) {
      write(
        'catalog.cjs',
        `module.exports=()=>require('node:fs').readFileSync(require('node:path').join(process.cwd().toUpperCase(),'FLOWS','A.json'))`,
      );
      await run(all, { full: true });
      write('flows/a.json', '{"value":4}');
      await run('catalog direct');
    }
    write('flows/new.json', '{}');
    await run(all);
    rmSync(join(cwd, 'flows/new.json'));
    await run(all);
    write(
      'catalog.cjs',
      `const fs=require('node:fs/promises');module.exports=async()=>{for(const n of await fs.readdir('flows'))await fs.readFile('flows/'+n)}`,
    );
    write(
      'catalog.test.js',
      readFileSync(join(cwd, 'catalog.test.js'), 'utf8').replace(
        "require('./catalog.cjs')()",
        "await require('./catalog.cjs')()",
      ),
    );
    await run(all, { full: true });
    write('flows/a.json', '{}');
    await run('catalog direct');
    await run(all, { portable: { ...portable, project: 'other' } });
    await run(all);
    process.env.TESTFOLD_INPUT = 'secret-canary';
    await run(all);
    baseline = '{}';
    await run(all);
    delete process.env.TESTFOLD_INPUT;
  }
  for (const dir of [a, b]) rmSync(dir, { recursive: true });
}

// The source CLI must observe copies even when Node does the entire operation
// natively. The independent test reads a directory with a similar prefix.
{
  const cwd = mkdtempSync(join(parent, 'source copies-'));
  const write = (file, data) => writeFileSync(join(cwd, file), data);
  mkdirSync(join(cwd, 'flows/nested'), { recursive: true });
  mkdirSync(join(cwd, 'flows-other'));
  mkdirSync(join(cwd, 'async/nested'), { recursive: true });
  write('package.json', '{"private":true,"type":"module"}');
  write('jest.config.cjs', 'module.exports={transform:{}}');
  write(
    'test-runner.config.ts',
    `export default {artifactsDir:'out',reporters:['json'],suites:[
    {name:'checks',type:'jest',resultFile:'test.json',command:'node ../../node_modules/${commands.jest} --runInBand'}]}`,
  );
  write('flows/nested/a.json', '1');
  write('flows-other/a.json', '1');
  write('async/nested/a.json', '1');
  write(
    'direct.test.js',
    "test('direct',()=>{for(const n of [require('./flows/nested/a.json'),require('./async/nested/a.json')])expect(n).toBeGreaterThan(0)})",
  );
  const copies = {
    tree: "fs.cpSync('flows',dest,{recursive:true})",
    file: "fs.cpSync('flows/nested/a.json',dest)",
    callback: "await require('node:util').promisify(fs.cp)('async',dest,{recursive:true})",
    promise: "await fs.promises.cp('async',dest,{recursive:true})",
    other: "fs.cpSync('flows-other/a.json',dest)",
  };
  for (const [name, copy] of Object.entries(copies)) {
    const suffix = ['file', 'other'].includes(name) ? '' : '/nested/a.json';
    write(
      name + '.test.js',
      `test('${name}',async()=>{
      const fs=require('node:fs'), dest='out/${name}';
      ${copy};
      expect(Number(fs.readFileSync(dest+'${suffix}'))).toBe(1);
    })`,
    );
  }
  function run(args, status) {
    const result = spawnSync(
      process.execPath,
      ['--import', 'tsx', resolve('src/cli/index.ts'), ...args],
      { cwd, encoding: 'utf8' },
    );
    assert.equal(result.status, status, result.stderr + result.stdout);
    const { runDir } = JSON.parse(result.stderr.match(/TESTFOLD_RUN:(.+)/)[1]);
    const suite = JSON.parse(readFileSync(join(runDir, 'summary.json'))).suites[0];
    return suite.testResults.map((t) => [t.name, t.status]).sort();
  }
  const all = run(['--full'], 0);
  assert.equal(all.length, 6);
  write('flows/nested/a.json', '2');
  const sync = run([], 1);
  console.log('source CLI cpSync', sync);
  assert.deepEqual(
    sync,
    run(['--full'], 1).filter(([name]) => ['tree', 'file', 'direct'].includes(name)),
  );
  write('flows/nested/a.json', '1');
  run(['--full'], 0);
  write('async/nested/a.json', '2');
  // A callback can lose the caller stack during Node's internal copyFile.
  const failures = (tests) => tests.filter(([, status]) => status === 'failed');
  const asyncFailures = failures(run([], 1));
  assert.equal(asyncFailures.length, 2);
  assert.deepEqual(asyncFailures, failures(run(['--full'], 1)));
  rmSync(cwd, { recursive: true });
}

// A direct reader must never hide a failing process or a lost journal.
const scenarios = {
  bootstrap: 'const data=process.readData();',
  early: 'const data=process.value;',
  disabled: `const data=require('node:child_process').execFileSync(process.execPath,['--no-experimental-require-module','helper.cjs']);`,
  worker: `
 const {Worker}=require('jest-worker');
 const worker=new Worker(require('node:path').resolve('helper'+'.cjs'),{numWorkers:1,exposedMethods:['read']});
 let data;
 try{data=await worker.read()}finally{await worker.end()}`,
  child: `const data=require('node:child_process').execFileSync(process.execPath,['helper'+'.cjs']);`,
  loss: `
 const data=fs.readFileSync('a'+'.json');
 const dir=process.env.TESTFOLD_READ_EVENTS;
 for(const name of fs.readdirSync(dir)){
 if(name.endsWith('.jsonl')&&fs.readFileSync(dir+'/'+name,'utf8').includes('a.json","dynamic.test.js')){
 fs.truncateSync(dir+'/'+name,0);
 fs.writeFileSync('out/fault','yes');
 }}
 `,
};
for (const [mode, op] of Object.entries(scenarios)) {
  const cwd = mkdtempSync(join(parent, 'read-loss-'));
  const write = (f, data) => writeFileSync(join(cwd, f), data);
  write('package.json', '{"private":true}');
  write('jest.config.cjs', 'module.exports={transform:{},maxWorkers:2}');
  write('a.json', '1');
  write(
    'helper.cjs',
    `module.exports=Number(require('node:fs').readFileSync('a.json'));
 if(require.main===module)process.stdout.write(String(module.exports));`,
  );
  write('direct.test.js', `test('direct',()=>expect(require('./helper.cjs')).toBeGreaterThan(0))`);
  if (mode === 'worker') {
    write('helper.cjs', "exports.read=()=>Number(require('node:fs').readFileSync('a.json'));");
    write(
      'direct.test.js',
      "test('direct',()=>expect(require('./helper.cjs').read()).toBeGreaterThan(0))",
    );
  }
  const preload = ['bootstrap', 'early'].includes(mode);
  if (preload)
    write(
      'bootstrap.cjs',
      `const {readFileSync}=require('node:fs');
  process.readData=()=>Number(readFileSync('a'+'.json','utf8'));
  ${mode === 'early' ? 'process.value=process.readData();' : ''}`,
    );
  write(
    'dynamic.test.js',
    `const fs=require('node:fs'); test('dynamic',async()=>{${op}expect(Number(data)).toBe(1)})`,
  );
  const runner = new TestRunner(
    {
      artifactsDir: 'out',
      reporters: ['json'],
      suites: [
        {
          type: 'jest',
          name: 'checks',
          env: preload ? { NODE_OPTIONS: '--require=./bootstrap.cjs' } : {},
          resultFile: 'test.json',
          command: 'node ../../node_modules/' + commands.jest,
        },
      ],
    },
    cwd,
  );
  const portable = { project: 'reads', profile: mode, environment: [] };
  const cold = await runner.run(undefined, { portable });
  assert.equal(cold.exitCode, 0);
  const file = join(cold.runDir, 'portable.json');
  if (!['loss', 'disabled'].includes(mode)) write('out/baseline.json', readFileSync(file));
  else {
    if (mode === 'loss') assert.equal(readFileSync(join(cwd, 'out/fault'), 'utf8'), 'yes');
    assert.throws(() => readFileSync(file), { code: 'ENOENT' });
  }
  write('a.json', '2');
  for (const full of [false, true]) {
    const result = await runner.run(undefined, { portable, full });
    assert.equal(result.exitCode, 1);
    assert.equal(result.suites[0].failed, 1);
    assert.equal(result.suites[0].selection.executed, 2);
    console.log(mode, full, result.suites[0].selection.reason, result.exitCode);
  }
  rmSync(cwd, { recursive: true });
}

// A private search is disposable. Crossing a link or leaving the search
// root must keep the ordinary fallback, even with the same patterns.
{
  const cwd = mkdtempSync(join(parent, 'glob-'));
  const write = (name, contents) => writeFileSync(join(cwd, name), contents);
  write('package.json', '{"type":"module"}');
  const runner = new TestRunner(
    {
      artifactsDir: 'out',
      reporters: ['json'],
      suites: [
        {
          type: 'vitest',
          name: 'glob',
          command: 'node ../../node_modules/' + commands.vitest,
          resultFile: 'results.json',
        },
      ],
    },
    cwd,
  );
  for (const mode of ['private', 'link', 'escape', 'recursive']) {
    write(
      'search.test.js',
      `import {test,expect} from 'vitest';import fs from 'node:fs';import path from 'node:path';
      test('search',()=>{
        const cwd=fs.mkdtempSync(path.resolve('out/home-'));
        fs.mkdirSync(cwd+'/records/2026/01',{recursive:true});
        fs.writeFileSync(cwd+'/records/2026/01/file-7','');
        ${mode === 'link' ? "fs.symlinkSync(process.cwd(),cwd+'/archive','dir')" : ''}
        const names=fs.globSync(['records/????/??/file-*','archive/file-*'],{cwd});
        expect(names).toContain('records/2026/01/file-7');
        ${mode === 'escape' ? "fs.globSync('../../*.js',{cwd})" : mode === 'recursive' ? "fs.globSync('**/file-*',{cwd})" : ''}
      })`,
    );
    const cold = await runner.run(undefined, { full: true });
    assert.equal(cold.exitCode, 0, JSON.stringify(cold.suites[0].failures));
    const repeat = await runner.run();
    assert.equal(repeat.exitCode, 0);
    assert.equal(
      repeat.suites[0].selection.reused,
      mode === 'private' ? 1 : 0,
      mode + ' ' + repeat.suites[0].selection.reason,
    );
  }
  rmSync(cwd, { recursive: true });
}

// A direct Vite edge must not hide either entry form resolved in Go.
{
  const cwd = mkdtempSync(join(parent, 'bundle-'));
  const write = (f, s) => writeFileSync(join(cwd, f), s);
  write('package.json', '{"type":"module"}');
  write('score.ts', 'export const score=7');
  write('app.ts', "export {score} from './score'");
  const imports = "import {test,expect} from 'vitest';";
  write(
    'direct.test.ts',
    imports + "import {score} from './score';test('direct',()=>expect(score).toBe(7))",
  );
  write('other.test.ts', imports + "test('other',()=>expect(true).toBe(true))");
  write(
    'build.ts',
    `import {build} from 'esbuild';
    export async function score(entry) {
      const r=await build({bundle:true,write:false,format:'iife',globalName:'Game',...entry});
      return Function(r.outputFiles[0].text+';return Game.score')();
    }`,
  );
  for (const [name, entry] of Object.entries({
    stdin: `stdin:{contents:"export {score} from './app'",resolveDir:process.cwd(),loader:'ts'}`,
    entry: "entryPoints:['app.ts']",
  }))
    write(
      name + '.test.ts',
      imports +
        `import {score} from './build';test('${name}',async()=>expect(await score({${entry}})).toBe(7))`,
    );
  const runner = new TestRunner(
    {
      artifactsDir: 'out',
      reporters: ['json'],
      suites: [
        {
          type: 'vitest',
          name: 'bundle',
          command:
            'node ../../node_modules/' +
            commands.vitest.replace(
              '--reporter=json',
              '--reporter=testfold/vitest --reporter=json',
            ),
          resultFile: 'results.json',
          incremental: { environment: [] },
        },
      ],
    },
    cwd,
  );
  assert.equal((await runner.run()).exitCode, 0);
  const audit = new ObservationPlan();
  await runner.run(undefined, audit);
  const evidence = audit.suites.get('bundle');
  assert.equal(evidence?.complete.graph, false);
  assert(evidence.graphGaps.includes('build.ts'));
  write('score.ts', 'export const score=8');
  const failures = async (full, count = 3) => {
    const result = await runner.run(undefined, { full });
    assert.equal(result.exitCode, 1);
    assert.equal(result.suites[0].failed, count);
    return result.suites[0].selection.results
      .filter((t) => t.status === 'failed')
      .map((t) => t.id)
      .sort();
  };
  assert.deepEqual(await failures(false), await failures(true));
  // A passing direct consumer used to turn a missed stdin failure into success.
  const originalBuild = readFileSync(join(cwd, 'build.ts'), 'utf8');
  mkdirSync(join(cwd, 'node_modules'), { recursive: true });
  symlinkSync(resolve('node_modules/esbuild'), join(cwd, 'node_modules/builder'), 'dir');
  write(
    'direct.test.ts',
    imports + "import {score} from './score';test('direct',()=>expect(score).toBeGreaterThan(0))",
  );
  rmSync(join(cwd, 'entry.test.ts'));
  for (const request of ['esbuild/lib/main.js', 'builder']) {
    write('build.ts', originalBuild.replace("'esbuild'", "'" + request + "'"));
    write('score.ts', 'export const score=7');
    assert.equal((await runner.run()).exitCode, 0);
    write('score.ts', 'export const score=8');
    assert.deepEqual(await failures(false, 1), await failures(true, 1));
  }
  rmSync(cwd, { recursive: true });
}
