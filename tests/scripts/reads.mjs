import { performance } from 'node:perf_hooks';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  mkdtempSync,
  cpSync,
} from 'node:fs';
import { resolve, join } from 'node:path';
import { TestRunner } from 'testfold';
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
    return Object.keys(selection.attempts).sort();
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
