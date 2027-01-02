import { performance } from 'node:perf_hooks';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  symlinkSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  rmSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { keyDigest } from '../../dist/instrumentation/case-inputs.js';
import { callKey } from '../../dist/instrumentation/calls.js';
import { ObservationPlan, TestRunner } from '../../dist/core/runner.js';
const parent = resolve('agent_temp_files_local');
mkdirSync(parent, { recursive: true });
for (const engine of ['jest', 'vitest'])
  for (const layout of ['module', 'separate', 'inline']) {
    const vite = engine === 'vitest',
      cwd = mkdtempSync(join(parent, 'calls-'));
    const at = (f) => join(cwd, f);
    const write = (f, v) => writeFileSync(at(f), v);
    mkdirSync(at('node_modules/.bin'), { recursive: true });
    for (const f of [engine, '.bin/' + engine])
      symlinkSync(resolve('node_modules', f), at('node_modules/' + f));
    symlinkSync(resolve('dist/cli/index.js'), at('node_modules/.bin/testfold'));
    symlinkSync(resolve('.'), at('node_modules/testfold'), 'dir');
    write(
      'package.json',
      JSON.stringify({
        private: true,
        type: vite ? 'module' : 'commonjs',
        scripts: { test: 'testfold' },
        devDependencies: { [engine]: vite ? '5' : '30' },
      }),
    );
    const ids = [1, 2, 3, 4],
      file = 'math.test.js';
    const module = (i) =>
      layout === 'inline' ? file : layout === 'module' ? 'math.js' : 'lib' + i + '.js';
    function fixture(change = 0, offset = 0, init = 0) {
      let code = vite ? "import {test,expect} from 'vitest';\n" : '';
      for (const path of new Set(ids.map(module))) {
        const members = ids.filter((i) => module(i) === path);
        const names = members.map((i) => 'score' + i).join(',');
        const source =
          'function seed(){return ' +
          init +
          '}\nconst base=seed();\nfunction shared(x){return x+' +
          offset +
          '}\n' +
          members
            .map(
              (i) =>
                'function score' +
                i +
                '(){return shared(' +
                i +
                ')+base+' +
                (i === 2 ? change : 0) +
                '}',
            )
            .join('\n');
        if (layout === 'inline') code += source + '\n';
        else {
          write(path, source + '\n' + (vite ? 'export ' : 'module.exports=') + '{' + names + '}');
          code +=
            (vite
              ? 'import {' + names + '} from "./' + path + '";'
              : 'const {' + names + '}=require("./' + path + '");') + '\n';
        }
      }
      write(
        file,
        code +
          ids
            .map((i) => "test('case " + i + "',()=>expect(score" + i + '()).toBe(' + i + '))')
            .join('\n'),
      );
    }
    function run(expected, ...flags) {
      const start = performance.now();
      const child = spawnSync('npm', ['test', ...(flags.length ? ['--', ...flags] : [])], {
        cwd,
        encoding: 'utf8',
        timeout: 45000,
        env: {
          ...process.env,
          TESTFOLD_KEEP: '1',
          TESTFOLD_CI_PROFILE: '',
          TESTFOLD_CASE_MISSING: undefined,
        },
      });
      assert.equal(child.status, expected, child.stderr + child.stdout);
      const result = JSON.parse(child.stdout.split('TESTFOLD_RESULT:').at(-1));
      const suite = JSON.parse(readFileSync(join(result.runDir, 'summary.json'))).suites[0];
      console.log(
        engine,
        layout,
        Math.round(performance.now() - start),
        suite.selection.executed,
        result.reused,
        result.runDir,
      );
      return {
        dir: join(result.runDir, 'artifacts/suites', suite.name, 'calls'),
        ...suite.selection,
      };
    }
    fixture();
    const start = run(0);
    const traces = readdirSync(start.dir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => JSON.parse(readFileSync(join(start.dir, f))));
    assert.equal(traces.length, 1);
    const [trace] = traces;
    console.log('counter ms', trace.elapsed);
    for (const i of ids) {
      const id = start.results.find((t) => t.titles[0] === 'case ' + i).id;
      const calls = trace.tests[id];
      assert(calls?.includes(callKey(module(i), 'score' + i)), JSON.stringify(trace).slice(0, 280));
      assert(calls.includes(callKey(module(i), 'shared')));
      assert(trace.outside.includes(callKey(module(i), 'seed')));
      for (const j of ids) if (i !== j) assert(!calls.includes(callKey(module(j), 'score' + j)));
    }
    assert.equal(run(0).reused, 4);
    const outcome = (r) => r.results.map((t) => [t.id, t.status, r.attempts[t.id]]).sort();
    const update = (i, from, to) =>
      write(module(i), readFileSync(at(module(i)), 'utf8').replace(from, to));
    if (layout === 'module') {
      const runner = await TestRunner.fromConfigFile(at('package.json'), cwd);
      const history = new ObservationPlan();
      const runs = () => readdirSync(at('test-results/runs'));
      const prior = runs();
      await runner.run(undefined, history);
      const [evidence] = history.suites.values();
      assert.deepEqual(evidence?.complete, { graph: true, calls: true, readsById: true });
      for (const test of evidence.tests) {
        assert.equal(test.status, 'passed');
        assert.deepEqual(test.attempts, ['passed']);
        assert(test.duration >= 0);
        assert.deepEqual(test.calls, trace.tests[test.id]);
      }
      assert.deepEqual(runs(), prior);
      // Preserve observations for the untouched cases between partial runs.
      for (const i of [1, 3]) {
        update(i, 'shared(' + i + ')', 'shared(' + i + ' + 0)');
        const beforePlan = runs();
        await runner.run(undefined, history);
        assert.deepEqual([...history.suites.values()], [undefined]);
        assert.deepEqual(runs(), beforePlan);
        const edit = run(0);
        assert.equal(edit.executed, 1);
        assert.equal(edit.results[0].id, start.results.find((t) => t.titles[0] === 'case ' + i).id);
      }
      fixture();
      run(0);
    }
    {
      fixture(1);
      const failure = run(1);
      assert.equal(
        failure.executed,
        1,
        JSON.stringify({ reason: failure.reason, causes: failure.causes }),
      );
      assert.equal(failure.reused, 3);
      const full = run(1, '--full');
      const failures = (r) => r.results.filter((t) => t.status === 'failed').map((t) => t.id);
      assert.deepEqual(failures(failure), [start.results.find((t) => t.titles[0] === 'case 2').id]);
      assert.deepEqual(failures(full), failures(failure));
      fixture();
      run(0);
    }
    for (const args of [
      [0, 1, 0],
      [0, 0, 1],
    ]) {
      fixture(...args);
      const wide = run(1);
      assert.equal(wide.executed, 4);
      assert.deepEqual(outcome(wide), outcome(run(1, '--full')));
      fixture();
      run(0);
    }
    if (layout === 'module') {
      // An active coverage collector owns V8. Absence of our evidence
      // must expand the next edit, even if all four assertions passed.
      const saved = process.env.NODE_V8_COVERAGE;
      try {
        process.env.NODE_V8_COVERAGE = at('test-results/coverage');
        run(0, '--full');
      } finally {
        if (saved === undefined) delete process.env.NODE_V8_COVERAGE;
        else process.env.NODE_V8_COVERAGE = saved;
      }
      fixture(1);
      assert.equal(run(1).executed, 4);
      fixture();
      run(0);
      // Even a local edit may start mutating shared state.
      update(1, 'return shared(1)', 'globalThis.changed=true;return shared(1)');
      assert.equal(run(0).executed, 4);
      fixture();
      write(file, readFileSync(at(file), 'utf8') + "\ntest('added',()=>expect(score1()).toBe(2))");
      const added = run(1);
      assert.equal(added.executed, 5);
      assert.deepEqual(outcome(added), outcome(run(1, '--full')));
      fixture();
      write(
        file,
        readFileSync(at(file), 'utf8').replaceAll("test('case ", "test.concurrent('case "),
      );
      const concurrent = run(0, '--full');
      assert.equal(concurrent.executed, 4);
      assert(!existsSync(concurrent.dir));
      if (!vite) {
        fixture();
        write(
          file,
          readFileSync(at(file), 'utf8') +
            '\nfunction cleanup(){return 1}afterAll(()=>{cleanup()});',
        );
        const hooks = run(0, '--full');
        const records = readdirSync(hooks.dir).filter((f) => f.endsWith('.json'));
        assert.equal(records.length, 1);
        assert(
          JSON.parse(readFileSync(join(hooks.dir, records[0]))).outside.includes(
            callKey(file, 'cleanup'),
          ),
        );
      }
    }
    if (layout === 'module') {
      const regex = (input) =>
        "function first(){return /(.)/.test('" +
        input +
        "')} function second(){return /x/.constructor.$1} " +
        (vite ? 'export ' : 'module.exports=') +
        '{first,second}';
      write('math.js', regex('a'));
      write(
        file,
        (vite
          ? "import {test,expect} from 'vitest';import {first,second} from './math.js';"
          : "const {first,second}=require('./math.js');") +
          "test('first',()=>expect(first()).toBe(true));test('second',()=>expect(second()).toBe('a'))",
      );
      run(0);
      write('math.js', regex('b'));
      const indirect = run(1);
      assert.equal(indirect.executed, 2);
      assert.deepEqual(outcome(indirect), outcome(run(1, '--full')));
      // A transform can change an untouched function in response to a
      // different body. The old trace alone cannot certify locality.
      fixture();
      const mod = module(2);
      update(1, 'return shared(1)+base+0', 'return 9999');
      const size = readFileSync(at(mod), 'utf8').length;
      write(
        file,
        readFileSync(at(file), 'utf8').replace('score1()).toBe(1)', 'score1()).toBe(' + size + ')'),
      );
      if (vite)
        write(
          'vitest.config.js',
          "export default {plugins:[{name:'size',enforce:'pre',transform(c,id){if(id.endsWith('/math.js'))return c.replace('9999',String(c.length))}}]}",
        );
      else {
        write('jest.config.cjs', "module.exports={transform:{'js$':'<rootDir>/transform.cjs'}}");
        write(
          'transform.cjs',
          "module.exports={process(c,id){return {code:id.endsWith('/math.js')?c.replace('9999',String(c.length)):c}}}",
        );
      }
      run(0);
      update(2, 'shared(2)', 'shared(2+0)');
      const transformed = run(1);
      assert.equal(transformed.executed, 4);
      assert.deepEqual(outcome(transformed), outcome(run(1, '--full')));
    }
    if (layout === 'separate') {
      const header = vite
        ? "import {test,expect,describe,beforeAll} from 'vitest';import fs from 'node:fs';"
        : "const fs=require('node:fs');";
      write('input.txt', 'yes');
      const runner = await TestRunner.fromConfigFile(at('package.json'), cwd);
      const inspect = async () => {
        const observation = new ObservationPlan();
        await runner.run(undefined, observation);
        return [...observation.suites.values()][0];
      };
      for (const reverse of [false, true]) {
        const tests = [
          "test('one',()=>expect(cached()).toBe('yes'))",
          "test('two',()=>expect(cached()).toBe('yes'))",
        ];
        if (reverse) tests.reverse();
        write(
          file,
          header +
            `
          const shared=process.env.TESTFOLD_CASE_SHARED;
          let value;
          function cached(){
            if (value===undefined) {
              if (process.env.TESTFOLD_CASE_MISSING !== undefined) throw Error('unexpected key');
              value=fs.readFileSync('input.txt','utf8');
            }
            return value;
          }
          describe('pair',()=>{${tests.join(';')}});
        `,
        );
        run(0, '--full');
        const result = await inspect();
        assert(result?.complete.readsById);
        assert(result.sharedInputs[file].keys.includes(keyDigest('TESTFOLD_CASE_SHARED')));
        const first = result.tests.find((t) => t.titles.at(-1) === (reverse ? 'two' : 'one'));
        assert(first.inputs.files.includes('input.txt'));
        assert(first.inputs.keys.includes(keyDigest('TESTFOLD_CASE_MISSING')));
        assert(!result.tests.find((t) => t.id !== first.id).inputs.files.includes('input.txt'));
        write('input.txt', 'bad');
        const changed = run(1);
        assert.equal(changed.executed, 2);
        assert.deepEqual(outcome(changed), outcome(run(1, '--full')));
        write('input.txt', 'yes');
      }
      // Run the callback after the second case has started. Neither a late
      // file read nor an environment lookup belongs to the waiting case.
      write(
        file,
        header +
          `
        let ready;
        const gate = new Promise(resolve=>{ready=resolve});
        let finished;
        const done = new Promise(resolve=>{finished=resolve});
        test('origin',()=>{
          setTimeout(async()=>{
            await gate;
            void process.env.TESTFOLD_CASE_LATE;
            fs.readFileSync('input.txt');
            finished();
          },0);
        });
        test('waiter',async()=>{ready();await done});
      `,
      );
      run(0, '--full');
      const late = await inspect();
      assert.equal(late.complete.readsById, false);
      assert(late.observationGaps[file].includes('Late callback'));
      write(
        file,
        header +
          `
        let ready,finished;
        const gate=new Promise(r=>{ready=r});
        const done=new Promise(r=>{finished=r});
        beforeAll(()=>{setTimeout(async()=>{
          await gate;
          void process.env.TESTFOLD_SHARED_LATE;
          fs.readFileSync('input.txt');
          finished();
        },0)});
        test('waiter',async()=>{ready();await done});
      `,
      );
      run(0, '--full');
      const delayed = await inspect();
      assert(delayed.sharedInputs[file].keys.includes(keyDigest('TESTFOLD_SHARED_LATE')));
      assert(delayed.sharedInputs[file].files.includes('input.txt'));
      assert(!delayed.tests[0].inputs.keys.includes(keyDigest('TESTFOLD_SHARED_LATE')));
      assert(!delayed.tests[0].inputs.files.includes('input.txt'));
    }
    rmSync(cwd, { recursive: true });
  }
