import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
const parent = resolve('agent_temp_files_local');
mkdirSync(parent, { recursive: true });
const cwd = mkdtempSync(join(parent, 'environment-'));
const write = (file, text) => writeFileSync(join(cwd, file), text);
const variable = 'TESTFOLD_FIXTURE_ENVIRONMENT';
const bad = 'fixture-sensitive-value';
function run(code, args = [], env = {}) {
  const child = spawnSync(process.execPath, [resolve('dist/cli/index.js'), ...args], {
    cwd,
    env: {
      ...process.env,
      TESTFOLD_KEEP: '1',
      TESTFOLD_CI_PROFILE: '',
      [variable]: undefined,
      ...env,
    },
    encoding: 'utf8',
    timeout: 45000,
  });
  assert.equal(child.status, code, child.stderr + child.stdout);
  if (args.includes('--plan')) {
    assert(!(child.stderr + child.stdout).includes(bad));
    return child.stdout
      .trim()
      .split('\n')
      .map((row) => JSON.parse(row));
  }
  const line = child.stderr.split('\n').find((line) => line.startsWith('TESTFOLD_RUN:'));
  const { runDir } = JSON.parse(line.slice(13));
  const summary = JSON.parse(readFileSync(join(runDir, 'summary.json')));
  assert.equal(summary.exitCode, code);
  return summary.suites.map((s) => s.selection);
}
const plan = (env = {}) => run(0, ['--plan'], env)[0];
const full = () => run(0, ['--full'])[0];
function lastIndex(offset = 0) {
  const db = new DatabaseSync(join(cwd, 'test-results/.incremental/v1.sqlite'), { readOnly: true });
  try {
    return JSON.parse(
      db.prepare('SELECT state FROM runs ORDER BY seq DESC LIMIT 1 OFFSET ?').get(offset).state,
    ).index;
  } finally {
    db.close();
  }
}
function rejectsLikeFull(checkNeighbor = false) {
  const env = { [variable]: bad };
  const [actual, neighbor] = run(1, [], env);
  if (checkNeighbor) assert.equal(neighbor.reused, 1);
  assert.equal(actual.reused, 0);
  const reference = run(1, ['--full'], env)[0];
  assert.deepEqual(actual.results, reference.results);
  assert.deepEqual(actual.attempts, reference.attempts);
}
try {
  mkdirSync(join(cwd, 'node_modules'));
  symlinkSync(resolve('node_modules/.bin'), join(cwd, 'node_modules/.bin'), 'dir');
  symlinkSync(resolve('.'), join(cwd, 'node_modules/testfold'), 'dir');
  write(
    'package.json',
    JSON.stringify({ scripts: { test: 'jest --runInBand' }, devDependencies: { jest: '30' } }),
  );
  const fixture = `
   function count(process){ return process.blocks.length }
   const read=({process})=>process.blocks.length;
   const data={process:{blocks:[1]}};
   test('local',()=>{
     expect(typeof process).toBe('object');
     expect(typeof globalThis).toBe('object');
     expect(count(data.process)+read(data)).toBe(2)
   });`;
  write('case.test.js', fixture);
  full();
  assert(!lastIndex().reads['case.test.js']?.includes(''));
  assert.equal(run(0)[0].reused, 1);
  write(
    'case.test.js',
    fixture + "\ntest('read self',()=>void require('node:fs').readFileSync(__filename))",
  );
  full();
  assert.deepEqual(lastIndex().reads['case.test.js'], ['case.test.js']);
  write('case.test.js', fixture);
  write(
    'build.cjs',
    "const cp=require('node:child_process');module.exports=()=>cp.execFileSync(process.execPath,['-e','void 0'],{env:{}})",
  );
  for (const point of ['import', 'config', 'beforeSnapshot', 'beforeSuite']) {
    write(
      'test-runner.config.mjs',
      `import build from './build.cjs';
      ${point === 'config' ? 'build();' : ''}
      export default {suites:['jest'],hooks:{${point.startsWith('before') ? point + ':async()=>{build()}' : ''}}}`,
    );
    full();
    assert.equal(!!lastIndex().inputs.sharedChild, point !== 'import', point);
  }
  rmSync(join(cwd, 'test-runner.config.mjs'));
  // A second hook must not turn the inactive preparation branch into
  // a shared process. Running the branch must still block automatic reuse.
  for (const target of ['other', 'jest']) {
    write(
      'test-runner.config.mjs',
      `export default {suites:['jest'],hooks:{
      beforeSnapshot:async({suites})=>{if(suites.includes('${target}')) (await import('./build.cjs')).default()},
      afterSuite:async()=>{}
    }}`,
    );
    full();
    assert.equal(run(0)[0].reused, target === 'other' ? 1 : 0);
  }
  rmSync(join(cwd, 'test-runner.config.mjs'));
  rmSync(join(cwd, 'build.cjs'));
  write('other.js', `const name='${variable}';module.exports=process.env[name]`);
  write('unused.js', 'module.exports=process.env.TESTFOLD_UNRELATED');
  full();
  assert.equal(run(0, [], { TESTFOLD_UNRELATED: bad })[0].reused, 1);
  // Simulate a worker stopping between the event and its ledger entry.
  write(
    'case.test.js',
    fixture +
      `
    const fs=require('node:fs'), dir=process.env.TESTFOLD_READ_EVENTS;
    const journal=fs.readdirSync(dir).find(name=>name.endsWith('.jsonl'));
    fs.appendFileSync(dir+'/'+journal, JSON.stringify(['file','case.test.js'])+'\\n');
  `,
  );
  const damaged = full();
  assert.equal(damaged.notCached, 'Incomplete read journal');
  assert.equal(damaged.warnings[0].code, 'incomplete-tracking');
  assert.equal(plan().reason, 'Incomplete read journal');
  write('case.test.js', fixture);
  const recovered = run(0, ['--explain'])[0];
  assert.equal(recovered.reason, 'Incomplete read journal');
  assert.equal(recovered.executed, 1);
  assert.equal(plan().reused, 1);
  // A read with no test frame is still a dependency.
  write('jest.config.cjs', `module.exports={setupFiles:['<rootDir>/bootstrap.js']}`);
  write('bootstrap.js', "require('node:fs').readFileSync('other.js')");
  full();
  assert.equal(plan().cause.file, 'other.js');
  write('bootstrap.js', `global.value=process.env.${variable}`);
  write('case.test.js', fixture + `test('value',()=>expect(global.value).toBeUndefined())`);
  full();
  assert.equal(plan().reused, 2);
  assert.deepEqual(plan({ [variable]: bad }).changedEnvironment, [variable]);
  rejectsLikeFull();
  // An existing but previously unrelated input becomes reachable on a new edge.
  write('bootstrap.js', "global.value=require('./other')");
  assert.equal(plan().reused, 0);
  full();
  assert.equal(plan().cause.file, 'other.js');
  rejectsLikeFull();
  write('other.js', 'module.exports=1');
  for (const expr of [
    `((process)=>process.env.${variable})(process)`,
    `(({process})=>process.env.${variable})(globalThis)`,
    `eval('process.env.${variable}')`,
    `(0,eval)('process.env.${variable}')`,
    `globalThis['eval']('process.env.${variable}')`,
    `(new (Function)('return process.env.${variable}'))()`,
    `globalThis.global.process.env.${variable}`,
    `((process)=>process.env.${variable})(global.global.process)`,
    `require('node:child_process').execFileSync(process.execPath,['-p','process.env.${variable}||String(0)']).toString().trim()!=='0'||undefined`,
  ]) {
    write('bootstrap.js', 'global.value=' + expr);
    full();
    assert.equal(plan().cause.file, 'bootstrap.js');
    rejectsLikeFull();
  }
  write('bootstrap.js', 'global.value=undefined');
  write('other.js', `module.exports=process.env[global.name]`);
  write('case.test.js', fixture + `if(global.choose)require('./missing')`);
  full();
  const unresolved = plan();
  assert.equal(unresolved.reused, 0);
  assert.equal(unresolved.cause.dependency, 'case.test.js');
  write('case.test.js', fixture);
  full();
  assert.equal(plan().reused, 1);
  write('fresh.test.js', `test('fresh',()=>expect(process.env.${variable}).toBeUndefined())`);
  rejectsLikeFull();
  rmSync(join(cwd, 'fresh.test.js'));
  assert.equal(plan().reused, 0);
  rmSync(join(cwd, 'other.js'));
  if (process.platform !== 'win32') {
    write('dormant.js', "if (global.lazy) require('unseen'); process.env[global.key]");
    symlinkSync('unused.js', join(cwd, 'alias'));
    full();
    const unsupported = plan();
    assert.deepEqual(unsupported.cause, { file: 'alias', setting: 'current snapshot' });
    for (const source of ['environment', 'import'])
      assert(
        unsupported.causes.some(
          (c) => c.file === 'dormant.js' && c.source === source && c.potential,
        ),
      );
    rmSync(join(cwd, 'dormant.js'));
    rmSync(join(cwd, 'alias'));
    assert.deepEqual(plan().cause, { file: 'alias', setting: 'previous snapshot' });
    write(
      'case.test.js',
      fixture + "\ntest('link',()=>require('node:fs').symlinkSync('unused.js','late-link'))",
    );
    assert.match(full().notCached, /Project input changed during execution: late-link/);
    rmSync(join(cwd, 'late-link'));
    write('case.test.js', fixture);
  }
  // Separate file inventories in one CLI invocation must not share the environment scope.
  rmSync(join(cwd, 'jest.config.cjs'));
  write('data.json', '42');
  for (const [engine, load] of [
    ['jest', 'require(mod)'],
    ['jest', "require('node:module').createRequire(__filename)(mod)"],
    ['jest', '((load)=>load(mod))(require)'],
    ['jest', 'jest.requireActual(mod)'],
    ['jest', "jest.requireActual('node:child_process')"],
    ['jest', 'jest[method](mod)'],
    ['jest', '(jest)[method](mod)'],
    ['jest', '((api)=>api[method](mod))(jest)'],
    ['jest', "require('@jest/globals').jest[method](mod)"],
    ['jest', 'promisify'],
    ['jest', 'conditional'],
    ['jest', 'fluent'],
    ['vitest', 'fluent'],
    ['vitest', '(await vi.importActual(mod))'],
    ['vitest', '(await vi[method](mod))'],
    ['vitest', '(await ((api)=>api[method](mod))(vi))'],
    ['vitest', '(await V.vi[method](mod))'],
  ]) {
    const vitest = engine === 'vitest';
    const api = "require('@jest/globals').jest[method]";
    const args = `process.execPath,['-p','process.env.${variable} || String(0)']`;
    const body =
      load === 'fluent'
        ? `const api=${vitest ? 'vi.clearAllMocks()' : 'jest.resetModules()'};
           if((await api[method]('node:process')).env.${variable})
             expect((await api[method](mod)).execFileSync(${args}).toString().trim()).toBe('0')`
        : load === 'promisify'
          ? `const run=require('node:util').promisify(${api}(mod).execFile);
         expect((await run(${args})).stdout.trim()).toBe('0')`
          : load === 'conditional'
            ? `const api=require('@jest/globals').jest;
           if(api[method]('node:process').env.${variable})
             expect(api[method](mod).execFileSync(${args}).toString().trim()).toBe('0')`
            : `expect(${load}.execFileSync(${args}).toString().trim()).toBe('0')`;
    write('package.json', JSON.stringify({ type: vitest ? 'module' : 'commonjs' }));
    write(
      'static.test.js',
      vitest
        ? "import {test,expect} from 'vitest';import data from './data.json';test('json',()=>expect(data).toBe(42))"
        : "test('json',()=>expect(require('./data.json')).toBe(42))",
    );
    write(
      'test-runner.config.mjs',
      `export default {suites:['case','static'].map(name=>({name,type:'${engine}',files:[name+'.test.js']}))}`,
    );
    write(
      'case.test.js',
      `${vitest ? "import {vi,test,expect} from 'vitest';import * as V from 'vitest';" : ''}const mod='node:child_process';
      const method=${vitest ? "'importActual'" : "'requireActual'"};
      test('child',async()=>{${body}})`,
    );
    full();
    const recorded = [lastIndex(), lastIndex(1)].some((index) =>
      index.children?.['case.test.js']?.includes('case.test.js'),
    );
    assert.equal(recorded, load !== 'conditional' && load !== 'fluent', load);
    const [child, independent] = run(0, ['--plan']);
    assert.equal(child.cause.file, 'case.test.js');
    assert.equal(independent.reused, 1);
    rejectsLikeFull(true);
  }
  write(
    'test-runner.config.mjs',
    `export default {suites:['a','b'].map(name=>({name,type:'vitest',files:[name+'.test.js']}))}`,
  );
  write(
    'helper.js',
    `import runtime from 'node:process';
 export const local=(runtime)=>runtime.blocks;
 export const value=runtime.env.${variable}`,
  );
  write(
    'a.test.js',
    `import {test,expect} from 'vitest';import {local,value} from './helper.js';
 test('static',()=>{expect(local({blocks:2})).toBe(2);expect(value).toBeUndefined()})`,
  );
  write(
    'b.test.js',
    `import {test} from 'vitest';const key='${variable}';test('dynamic',()=>void process.env[key])`,
  );
  full();
  const [a, b] = run(0);
  assert.equal(a.reused, 1);
  assert.equal(b.reused, 1);
  const changedKey = run(1, [], { [variable]: bad })[1];
  assert.equal(changedKey.executed, 1);
  assert.equal(changedKey.reason, 'Observed environment changed');
  write('b.test.js', `import {test} from 'vitest';test('dynamic',()=>Object.keys(process.env))`);
  full();
  const opaque = run(0)[1];
  assert.equal(opaque.executed, 1);
  assert.equal(opaque.reason, 'Dynamic environment access');
  rejectsLikeFull();
  write(
    'helper.ts',
    `
    interface Job { process: string }
    export const local = (v: {blocks:number}) => v.blocks;
    export const utils = (global as any).TestUtils;
    export const value = (((global as any).process as NodeJS.Process).env!).${variable};
  `,
  );
  write(
    'a.test.js',
    readFileSync(join(cwd, 'a.test.js'), 'utf8').replace('./helper.js', './helper.ts'),
  );
  full();
  assert.equal(plan().reused, 1);
  assert.deepEqual(plan({ [variable]: bad }).changedEnvironment, [variable]);
  rejectsLikeFull();
  for (const [binding, expr] of [
    ["{getBuiltinModule as load} from 'node:process'", "load('process').env"],
    ["{getBuiltinModule} from 'process'", "getBuiltinModule('node:process').env"],
    ["{getBuiltinModule as load} from 'process'", "((process)=>process.env)(load('process'))"],
    [
      "{getBuiltinModule as load} from 'node:process'",
      `JSON.parse(load('node:child_process').execFileSync(process.execPath,['-p','JSON.stringify({${variable}:process.env.${variable}})']))`,
    ],
  ]) {
    write(
      'helper.ts',
      `import ${binding};
      export const local = (v) => v.blocks;
      export const value = ${expr}.${variable};`,
    );
    full();
    assert.equal(plan().cause.file, 'helper.ts');
    rejectsLikeFull();
  }
  console.log(
    'Environment scopes, setup, shadowing, dynamic code, new files and isolated suites passed',
  );
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
