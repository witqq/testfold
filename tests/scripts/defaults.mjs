import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { defineConfig, parseArgs, selectSuites } from 'testfold';

import { ObservationPlan, TestRunner } from '../../dist/core/runner.js';

const parent = resolve('agent_temp_files_local');
mkdirSync(parent, { recursive: true });
const root = mkdtempSync(join(parent, 'defaults-'));
const cli = resolve('dist/cli/index.js');
const write = (file, data) => writeFileSync(join(root, file), data);
let env = {};
function run(code, ...args) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd: root,
    encoding: 'utf8',
    timeout: 45000,
    env: {
      ...process.env,
      PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter),
      TESTFOLD_KEEP: '1',
      TESTFOLD_CI_PROFILE: '',
      ...env,
    },
  });
  assert.equal(result.status, code, args.join(' ') + '\n' + result.stdout + result.stderr);
  assert(!result.stdout.includes('sensitive-value') && !result.stderr.includes('sensitive-value'));
  const run = result.stderr.split('\n').find((l) => l.startsWith('TESTFOLD_RUN:'));
  if (!run) return result;
  const { runDir } = JSON.parse(run.slice(13));
  const summary = JSON.parse(readFileSync(join(runDir, 'summary.json'), 'utf8'));
  assert.equal(summary.exitCode, code);
  return { ...result, runDir, suites: summary.suites, summary };
}
try {
  mkdirSync(join(root, 'node_modules'));
  symlinkSync(resolve('.'), join(root, 'node_modules/testfold'), 'dir');
  symlinkSync(resolve('node_modules/.bin'), join(root, 'node_modules/.bin'), 'dir');
  const manifest = (test) =>
    write(
      'package.json',
      JSON.stringify({
        scripts: { test },
        devDependencies: { vitest: '5', jest: '30', '@playwright/test': '1' },
      }),
    );
  manifest('npm run prepare && jest');
  assert.match(run(2, '--plan').stderr, /Cannot infer.*testfold\.config\.ts/);
  assert.match(run(0, '--help').stdout, /testfold\.config\.ts/);
  const legacy = 'test-runner.config.cts';
  const current = 'testfold.config.ts';
  write(legacy, "console.error('loaded legacy'); module.exports={suites:['jest']}");
  write(current, "console.error('loaded current'); export default {suites:['node']}");
  const automaticChoice = run(0, '--dry-run');
  assert.match(automaticChoice.stderr, /Using test-runner\.config\.cts to preserve/);
  assert.deepEqual(automaticChoice.stderr.match(/loaded (legacy|current)/g), ['loaded legacy']);
  const explicit = run(0, '-c', current, '--dry-run');
  assert.match(explicit.stderr, /Using testfold\.config\.ts because -c/);
  assert.deepEqual(explicit.stderr.match(/loaded (legacy|current)/g), ['loaded current']);
  rmSync(join(root, legacy));
  // Node also discovers test-*. No exception for empty files is needed.
  write('real.test.cjs', "require('node:test').test('real',()=>{})");
  assert.equal(run(0).suites[0].selection.executed, 1);
  assert.equal(run(0).suites[0].selection.reused, 1);
  write('empty.test.cjs', '');
  assert.match(run(2).stdout, /Empty test file/);
  for (const file of [current, 'real.test.cjs', 'empty.test.cjs', 'test-results'])
    rmSync(join(root, file), { recursive: true });
  manifest('jest --runInBand');
  write('rate.js', 'module.exports=1');
  write('tax.js', "module.exports=require('./rate')");
  write(
    'tax.test.js',
    "const n=require('./tax');describe('order',()=>test('tax',()=>expect(n).toBeGreaterThan(0)))",
  );
  write('other.test.js', "test('other',()=>{})");
  assert.match(run(0, '--plan').stdout, /Cold index/);
  assert(!existsSync(join(root, 'test-results')));
  const reference = run(0, '--full').suites[0].selection;
  assert.equal(reference.executed, 2);
  env.JOB_LABEL = 'unrelated';
  const hit = run(0);
  assert.equal(hit.suites[0].selection.reused, 2);
  assert.match(hit.stdout, /CACHE HIT/);
  assert.doesNotMatch(hit.stdout, /Total: 0|100.0%/);
  assert.equal(JSON.parse(hit.stdout.split('TESTFOLD_RESULT:')[1]).reused, 2);
  const cachedPlan = run(0, '--plan');
  assert.match(cachedPlan.stderr, /reuse tax.test.js › order › tax/);
  assert.deepEqual(
    JSON.parse(cachedPlan.stdout)
      .retained.map((t) => t.file)
      .sort(),
    ['other.test.js', 'tax.test.js'],
  );
  write('rate.js', 'module.exports=-1');
  const failure = run(1, '--explain');
  assert.match(failure.stderr, /run tax.test.js › order › tax/);
  const failed = failure.suites[0];
  assert.equal(failed.processes[0].exitCode, 1);
  assert.equal(failed.selection.results[0].file, 'tax.test.js');
  assert.equal(failed.selection.reused, 1);
  write('rate.js', 'module.exports=1');
  assert.equal(run(0, '--failed').suites[0].selection.executed, 1);
  write(
    'test-runner.config.ts',
    `import type {Config} from 'testfold';
 export default {artifactsDir:'./test-results',suites:[{name:'unit', type:'jest',command:'jest --runInBand --json --outputFile "$TESTFOLD_RESULT_FILE"',resultFile:'unit.json'}]} satisfies Config;`,
  );
  assert.match(run(0, '--dry-run').stdout, /unit \(jest\)/);
  rmSync(join(root, 'test-runner.config.ts'));
  rmSync(join(root, 'tax.test.js'));
  rmSync(join(root, 'other.test.js'));
  write('direct.mjs', "import process from 'node:process';export default process.env.DEMO_SCORE");
  write('check.test.js', "test('normal',()=>{})");
  const normal = run(0, '--full').suites[0].selection;
  assert.equal(run(0).suites[0].selection.reused, 1);
  write(
    'test-runner.config.mjs',
    "export default {suites:[{type:'jest',workers:1,incremental:false}]}",
  );
  const disabled = run(0).suites[0].selection;
  assert.equal(disabled.executed, 1);
  assert.equal(disabled.reused, 0);
  assert.deepEqual(disabled.results, normal.results);
  assert.deepEqual(disabled.attempts, normal.attempts);
  rmSync(join(root, 'test-runner.config.mjs'));
  for (const code of [0, 1]) {
    write(
      'check.test.js',
      `test('normal',()=>{});describe('nested',()=>{
      test('same',()=>{});test('same',()=>expect(${code}).toBe(0))})`,
    );
    const all = run(code, '--full').suites[0];
    const byFile = run(code, '--file', 'check.test.js');
    assert.match(
      byFile.stdout,
      /Duplicate test identity in check.test.js .*nested .*same .*2 occurrences/,
    );
    const filtered = byFile.suites[0];
    for (const suite of [all, filtered]) {
      assert.equal(suite.failed, code);
      assert.equal(suite.testResults.length, 3);
      const report = suite.selection;
      assert.equal(report.executed, 3);
      assert.deepEqual(report.results, normal.results);
      assert.deepEqual(report.attempts, normal.attempts);
      assert.equal(report.ambiguous.length, 1);
      const group = report.ambiguous[0];
      assert(!Object.hasOwn(report.attempts, group.id));
      const expected = ['passed', code ? 'failed' : 'passed'];
      assert.deepEqual(
        group.observations.map((t) => t.status),
        expected,
      );
      assert.deepEqual(
        group.observations.map((t) => t.attempts),
        expected.map((s) => [s]),
      );
    }
    assert.deepEqual(filtered.selection.ambiguous, all.selection.ambiguous);
  }
  rmSync(join(root, 'check.test.js'));
  rmSync(join(root, 'direct.mjs'));
  manifest('playwright test');
  const pw = "const {test,expect}=require('@playwright/test');";
  const captureCommit = (commit) =>
    write('playwright.config.mjs', `export default {captureGitInfo:{commit:${commit},diff:false}}`);
  // Playwright can collect Git metadata by default on CI. Keep the inputs
  // of this test identical across runners, then exercise the Git subprocess.
  captureCommit(false);
  const projectTest = pw + "test('project',async()=>{})";
  write('browser.spec.js', projectTest);
  assert.equal(run(0).suites[0].selection.executed, 1);
  const cachedBrowser = run(0).suites[0];
  assert.equal(cachedBrowser.selection.reused, 1);
  assert.equal(cachedBrowser.selection.executed, 0);
  assert(!cachedBrowser.processes?.length);
  write('browser.spec.js', pw + "test('project',async()=>expect(1).toBe(2))");
  const changedBrowser = run(1).suites[0].selection;
  assert.equal(changedBrowser.results[0].status, 'failed');
  assert.deepEqual(changedBrowser.results, run(1, '--full').suites[0].selection.results);
  write('browser.spec.js', projectTest);
  captureCommit(true);
  assert.equal(run(0).suites[0].selection.executed, 1);
  const withGit = run(0).suites[0].selection;
  assert.equal(withGit.reused, 0);
  assert.equal(withGit.executed, 1);
  assert(withGit.causes.some((cause) => cause.reason === 'Observed child process'));
  rmSync(join(root, 'browser.spec.js'));
  write(
    'playwright.config.mjs',
    `export default {captureGitInfo:{commit:false,diff:false},projects:[
    {name:'setup',testMatch:'**/setup.spec.js'},
    {name:'client',testMatch:'**/client.spec.js',dependencies:['setup'],retries:1}
  ]}`,
  );
  write(
    'test-runner.config.mjs',
    "export default {suites:[{type:'playwright',incremental:false}]}",
  );
  write('setup.spec.js', pw + "test('ready',()=>{})");
  write(
    'client.spec.js',
    pw +
      `test('ready',({},info)=>expect(info.retry).toBe(1));
    test.skip('later',()=>{})`,
  );
  function projects(code, ...flags) {
    const suite = run(code, ...flags).suites[0];
    const raw = JSON.parse(readFileSync(suite.resultFile, 'utf8'));
    const report = suite.selection;
    assert.equal(suite.processes.length, 1);
    assert.equal(suite.processes[0].exitCode, code);
    assert.equal(report.reused, 0);
    assert.equal(report.executed, code ? 1 : 2);
    assert.equal(new Set(report.results.map((t) => t.id)).size, 3);
    assert.deepEqual(
      report.results.map((t) => t.project),
      ['setup', 'client', 'client'],
    );
    assert.deepEqual(
      report.results.map((t) => [t.project, t.file, t.titles, t.status, report.attempts[t.id]]),
      raw.suites.flatMap((group) =>
        group.specs.flatMap((spec) =>
          spec.tests.map((t) => [
            t.projectName,
            spec.file,
            [spec.title],
            { expected: 'passed', unexpected: 'failed', flaky: 'passed', skipped: 'skipped' }[
              t.status
            ],
            t.results.map((r) => r.status),
          ]),
        ),
      ),
    );
    const client = report.results[1].id;
    assert.deepEqual(report.flaky, code ? [] : [client]);
    assert.deepEqual(report.attempts[client], code ? [] : ['failed', 'passed']);
    return report;
  }
  const fullProjects = projects(0, '--full');
  assert.deepEqual(projects(0, '--file', 'client.spec.js').results, fullProjects.results);
  write('setup.spec.js', pw + "test('ready',()=>{throw Error('setup failed')})");
  const blocked = projects(1, '--file', 'client.spec.js');
  assert.deepEqual(
    blocked.results.map((t) => t.status),
    ['failed', 'skipped', 'skipped'],
  );
  assert.deepEqual(
    blocked.results.map((t) => t.id),
    fullProjects.results.map((t) => t.id),
  );
  rmSync(join(root, 'test-runner.config.mjs'));
  write('setup.spec.js', pw + "test('ready',()=>{})");
  for (let i = 0; i < 2; i++) {
    const unverified = projects(0);
    assert.match(unverified.notCached, /independent/);
    assert.deepEqual(unverified.results, fullProjects.results);
  }
  // A complete multi-project run can only be reused together. Never
  // bypass dependency setup or split a failed invocation for a retry.
  write('client.spec.js', pw + "test('ready',()=>{})");
  const joint = run(0, '--full').suites[0].selection;
  assert.equal(joint.executed, 2);
  const observation = new ObservationPlan();
  const inspect = async (cwd) => {
    const runner = await TestRunner.fromConfigFile(join(cwd, 'package.json'), cwd);
    await runner.run(undefined, observation);
    return observation.suites.get('playwright');
  };
  const recorded = await inspect(root);
  assert.deepEqual(
    recorded.tests.map(({ id, project, attempts }) => [id, project, attempts]).sort(),
    joint.results.map(({ id, project }) => [id, project, ['passed']]).sort(),
  );
  // An identical manifest in a different root must not inherit the first inventory.
  const otherRoot = mkdtempSync(join(parent, 'empty-history-'));
  try {
    mkdirSync(join(otherRoot, 'node_modules'));
    symlinkSync(resolve('node_modules/.bin'), join(otherRoot, 'node_modules/.bin'), 'dir');
    for (const f of ['package.json', 'playwright.config.mjs', 'client.spec.js', 'setup.spec.js'])
      copyFileSync(join(root, f), join(otherRoot, f));
    assert.equal(await inspect(otherRoot), undefined);
  } finally {
    rmSync(otherRoot, { recursive: true, force: true });
  }
  assert.equal(run(0).suites[0].selection.reused, 2);
  write('client.spec.js', pw + "test('ready',()=>expect(1).toBe(2))");
  const failedClient = run(1).suites[0];
  assert.equal(failedClient.processes.length, 1);
  assert.equal(failedClient.selection.executed, 2);
  assert.deepEqual(failedClient.selection.results, run(1, '--full').suites[0].selection.results);
  write('client.spec.js', pw + "test('ready',()=>{})");
  assert.equal(run(0).suites[0].selection.executed, 2);
  write('setup.spec.js', pw + "test('ready',()=>{throw Error('setup failed')})");
  const stopped = run(1).suites[0].selection;
  assert.deepEqual(
    stopped.results.map((t) => t.status),
    ['failed', 'skipped'],
  );
  assert.deepEqual(stopped.results, run(1, '--full').suites[0].selection.results);
  for (const file of ['playwright.config.mjs', 'setup.spec.js', 'client.spec.js'])
    rmSync(join(root, file));
  mkdirSync(join(root, 'tests'));
  const matched = 'tests/mobile-navigation.spec.js';
  const other = 'tests/landing.spec.js';
  write(matched, pw + "test('mobile navigation',()=>{})");
  write(other, pw + "test('mobile landing',()=>{})");
  const grep = ['--', '--grep', 'mobile'];
  const both = run(0, ...grep).suites[0].selection.results;
  assert.deepEqual(both.map((t) => t.file).sort(), [other, matched]);
  assert.match(run(0, '--dry-run', ...grep).stdout, /--grep mobile/);
  assert.match(run(0, '--dry-run', '--', 'mobile').stdout, /tests\/mobile-navigation.spec.js/);
  assert.deepEqual(
    run(0, '--', 'mobile').suites[0].selection.results,
    both.filter((t) => t.file === matched),
  );
  write(other, pw + "test('mobile landing',()=>expect(1).toBe(2))");
  const rejectedMobile = run(1, ...grep).suites[0].selection.results;
  assert.deepEqual(rejectedMobile.map((t) => t.id).sort(), both.map((t) => t.id).sort());
  assert.equal(rejectedMobile.find((t) => t.file === other).status, 'failed');
  const mixed = run(1, '--', other, '-g', 'mobile').suites[0].selection.results;
  assert.deepEqual(
    mixed,
    rejectedMobile.filter((t) => t.file === other),
  );
  rmSync(join(root, matched));
  rmSync(join(root, other));
  manifest('node --test');
  write(
    'direct.mjs',
    `import runtime from 'node:process';
    import * as ns from 'process';
    import {env as vars} from 'node:process';
    export default runtime.env.DEMO_SCORE || ns['env'].DEMO_NS || vars.DEMO_NAMED`,
  );
  write(
    'score.test.mjs',
    `import {test} from 'node:test';import score from './direct.mjs';
    test('score',()=>{if(score)throw Error('unexpected score')})`,
  );
  run(0, '--full');
  assert.equal(run(0).suites[0].selection.reused, 1);
  for (const key of ['DEMO_SCORE', 'DEMO_NS', 'DEMO_NAMED']) {
    env[key] = 'sensitive-value';
    assert.match(run(0, '--plan').stdout, new RegExp(key));
    delete env[key];
  }
  env.DEMO_SCORE = 'sensitive-value';
  const rejected = run(1, '--explain').suites[0].selection;
  assert.deepEqual(rejected.changedEnvironment, ['DEMO_SCORE']);
  assert.equal(rejected.results[0].status, 'failed');
  assert.deepEqual(rejected.results, run(1, '--full').suites[0].selection.results);
  delete env.DEMO_SCORE;
  assert.equal(run(0).suites[0].selection.executed, 1);
  for (const expr of ['runtime.env[key]', 'consume(runtime)', 'consume(runtime.env)']) {
    write('direct.mjs', `import runtime from 'node:process';export default ${expr}`);
    assert.match(run(0, '--plan').stdout, /Dynamic environment access.*direct.mjs/);
  }
  rmSync(join(root, 'direct.mjs'));
  rmSync(join(root, 'score.test.mjs'));
  write('other.test.js', "const {test}=require('node:test');test('other',()=>{})");
  assert.equal(run(0).suites[0].selection.executed, 1);
  assert.equal(run(0).suites[0].selection.reused, 1);
  write('neighbor.test.js', "require('node:test').test('neighbor',()=>{})");
  const match = run(0, '-g', '^other$').suites[0];
  assert.equal(match.passed, 1);
  assert.deepEqual(
    match.selection.results.map((t) => t.file),
    ['other.test.js'],
  );
  run(2, '-g', 'nothing-matches');
  write('empty.test.js', 'void 0');
  run(2, '--full');
  rmSync(join(root, 'empty.test.js'));
  write(
    'other.test.js',
    "const {test}=require('node:test');test('other',()=>{throw Error('broken')})",
  );
  assert(run(1).suites[0].selection.results.some((t) => t.status === 'failed'));
  assert.equal(run(1, '-g', '^other$').suites[0].failed, 1);
  rmSync(join(root, 'neighbor.test.js'));
  manifest('vitest run');
  const source = "import {test,expect} from 'vitest';test('case',()=>expect(1).toBe(1))";
  write('other.test.js', source);
  assert.equal(run(0).suites[0].selection.executed, 1);
  assert.equal(run(0).suites[0].selection.reused, 1);
  // Vitest can exit 1 with success:true and every module passing.
  write(
    'orphan.test.js',
    `import {test} from 'vitest';
    test('orphan',async()=>{
      Promise.reject(Object.assign(Error('unhandled fixture error'),{privateData:'sensitive-value'}));
      await new Promise(r=>setTimeout(r,30));
    })`,
  );
  for (const flags of [['--full'], []]) {
    const unhandled = run(2, ...flags);
    const suite = unhandled.suites[0];
    const raw = JSON.parse(readFileSync(suite.resultFile, 'utf8'));
    assert.equal(suite.processes[0].exitCode, 1);
    assert(
      readFileSync(suite.logFile, 'utf8').includes(
        '--reporter=' + resolve('dist/incremental/vitest.js'),
      ),
    );
    assert.equal(suite.errorCategory, 'infra_error');
    assert.equal(suite.passed, 2);
    assert.equal(suite.failed, 0);
    assert.equal(suite.selection.reused, 0);
    assert.equal(suite.selection.executed, 2);
    assert.deepEqual(
      suite.selection.results.map((t) => t.status),
      ['passed', 'passed'],
    );
    assert(raw.testResults.every((f) => !f.assertionResults[0].meta.testfoldVitest.failed));
    assert.deepEqual(unhandled.summary.failedTests, ['Vitest Run Error']);
    assert.match(unhandled.summary.errors[0], /unhandled fixture error/);
    assert(!JSON.stringify(unhandled.summary).includes('sensitive-value'));
    assert.equal(unhandled.stdout.split('unhandled fixture error').length, 2);
    assert.doesNotMatch(unhandled.stdout, /100.0%|Test Suite Crash/);
    assert.match(unhandled.stdout, /Failures: 1/);
  }
  write(
    'other.test.js',
    source + ";import {afterAll} from 'vitest';afterAll(()=>{throw Error('teardown failure')})",
  );
  const mixedFailure = run(2);
  assert.deepEqual(mixedFailure.summary.failedTests, ['Vitest Run Error', 'Test Suite Crash']);
  assert.match(mixedFailure.summary.errors[0], /unhandled fixture error/);
  assert.match(mixedFailure.summary.errors[1], /teardown failure/);
  write('other.test.js', source);
  write(
    'test-runner.config.mjs',
    `export default {suites:[{type:'vitest',name:'plain',incremental:false,
    command:'vitest run --reporter=json --outputFile="$TESTFOLD_RESULT_FILE"',resultFile:'plain.json'}]}`,
  );
  const noReporter = run(2);
  assert.equal(noReporter.summary.errors.length, 1);
  assert.match(noReporter.summary.errors[0], /Vitest exited with code 1/);
  assert(noReporter.summary.errors[0].includes(noReporter.suites[0].logFile));
  rmSync(join(root, 'test-runner.config.mjs'));
  rmSync(join(root, 'orphan.test.js'));
  write('score.ts', 'export const score = Number(process.env.TESTFOLD_FIXTURE_SCORE ?? 1)');
  write(
    'other.test.js',
    "import {score} from './score';" + source.replace('expect(1)', 'expect(score)'),
  );
  run(0, '--full');
  env.JOB_LABEL = 'another-irrelevant-id';
  assert.equal(run(0).suites[0].selection.reused, 1);
  env.TESTFOLD_FIXTURE_SCORE = '2';
  assert.match(run(0, '--plan').stderr, /TESTFOLD_FIXTURE_SCORE/);
  const byEnv = run(1).suites[0].selection;
  assert.deepEqual(byEnv.results, run(1, '--full').suites[0].selection.results);
  delete env.TESTFOLD_FIXTURE_SCORE;
  assert.equal(run(0).suites[0].selection.executed, 1);
  write(
    'score.ts',
    "const key='TESTFOLD_FIXTURE_SCORE'; export const score=Number(process.env[key] ?? 1)",
  );
  run(0, '--full');
  assert.equal(JSON.parse(run(0, '--plan').stdout).reused, 1);
  env.TESTFOLD_FIXTURE_SCORE = '2';
  const computed = run(1).suites[0].selection;
  assert.equal(computed.reason, 'Observed environment changed');
  assert.deepEqual(computed.results, run(1, '--full').suites[0].selection.results);
  delete env.TESTFOLD_FIXTURE_SCORE;
  assert.equal(run(0).suites[0].selection.executed, 1);
  write(
    'score.ts',
    'const {env}=process; export const score=Number(env.TESTFOLD_FIXTURE_SCORE ?? 1)',
  );
  run(0, '--full');
  env.TESTFOLD_FIXTURE_SCORE = '2';
  assert.equal(run(1).suites[0].selection.reason, 'Dynamic environment access');
  delete env.TESTFOLD_FIXTURE_SCORE;
  rmSync(join(root, 'score.ts'));
  write('other.test.js', source.replace('toBe(1)', 'toBe(2)'));
  run(1);
  write('other.test.js', source);
  write('second.test.js', source.replace("'case'", "'other'"));
  const spec = {
    parallel: false,
    groups: { fast: ['one', 'two'] },
    suites: [
      {
        type: 'vitest',
        name: 'one',
        files: ['other.test.js'],
        incremental: { environment: ['MODE'] },
      },
      { type: 'vitest', name: 'two', files: ['second.test.js'] },
    ],
  };
  const args = parseArgs(['fast', '-f', 'second.test.js']);
  assert.deepEqual(
    selectSuites(defineConfig(spec), args.suites, args.file).map((s) => s.name),
    ['two'],
  );
  const configure = () =>
    write(
      'test-runner.config.mjs',
      `import {appendFileSync} from 'node:fs';
 export default {...${JSON.stringify(spec)},hooks:{
  async beforeSnapshot({suites,groups}){appendFileSync('../${root.split('/').pop()}.calls',JSON.stringify({suites,groups})+'\\n')}
 }}`,
    );
  configure();
  for (const flags of [
    ['fast', 'absent', '--plan'],
    ['absent', '--dry-run'],
    ['fast', '--file', ''],
    ['--bad-option'],
  ])
    run(2, ...flags);
  run(0, 'fast', '--dry-run');
  run(0, 'fast', '--plan');
  assert(!existsSync(root + '.calls'));
  let r = run(0, 'fast', '--full');
  assert.deepEqual(
    r.suites.map((s) => s.selection.executed),
    [1, 1],
  );
  assert.deepEqual(JSON.parse(readFileSync(root + '.calls', 'utf8')), {
    suites: ['one', 'two'],
    groups: ['fast'],
  });
  assert.deepEqual(
    run(0, 'fast').suites.map((s) => s.selection.reused),
    [1, 1],
  );
  assert.deepEqual(
    run(0, 'fast', '-f', 'other.test.js:1').suites.map((s) => s.name),
    ['one'],
  );
  assert.deepEqual(
    run(0, 'fast', '--', 'second.test.js').suites.map((s) => s.name),
    ['two'],
  );
  run(2, 'fast', '-f', 'other.test.js', '-f', 'absent');
  const grouped = run(0, 'fast', '-g', '^case$').suites;
  assert.equal(grouped[0].passed, 1);
  assert.equal(grouped[1].filteredOut, true);
  run(2, 'fast', '-g', 'no-matches');
  write('other.test.js', source.replace('toBe(1)', 'toBe(2)'));
  run(1, 'fast', '-g', '^case$');
  write('other.test.js', source);
  write('second.test.js', "throw Error('broken setup')");
  run(2, 'fast', '-g', '^case$');
  write('second.test.js', source.replace("'case'", "'other'"));
  env.MODE = 'sensitive-value';
  const plan = run(0, 'fast', '--plan');
  assert.match(plan.stderr, /Declared environment changed.*MODE/);
  assert.deepEqual(
    run(0, 'fast').suites.map((s) => s.selection.executed),
    [1, 0],
  );
  env.TESTFOLD_CI_PROJECT = 'fixture';
  env.TESTFOLD_CI_PROFILE = 'test';
  r = run(0, 'fast');
  const history = JSON.parse(
    r.stderr
      .split('\n')
      .find((l) => l.startsWith('TESTFOLD_HISTORY:'))
      .slice('TESTFOLD_HISTORY:'.length),
  );
  assert(!readFileSync(history.file, 'utf8').includes('sensitive-value'));
  copyFileSync(history.file, join(root, 'test-results/baseline.json'));
  assert.deepEqual(
    run(0, 'fast').suites.map((s) => s.selection.executed),
    [1, 1],
  );
  env.TESTFOLD_CI_RESTORED = 'true';
  assert.deepEqual(
    run(0, 'fast').suites.map((s) => s.selection.reused),
    [1, 1],
  );
  env = {};
  spec.suites[0].files.push('missing.test.js');
  configure();
  assert.match(run(2, 'one', '--full').stdout, /Missing files: missing.test.js/);
  write(
    'test-runner.config.mjs',
    "export default {suites:[{name:'missing',type:'jest',command:'missing-test-runner',resultFile:'results.json'}]}",
  );
  const missing = run(2, '--full');
  assert.match(missing.stdout, /Cannot find missing-test-runner/);
  assert.doesNotMatch(missing.stdout, /^testfold .*results\.json/m);
  rmSync(join(root, 'test-runner.config.mjs'));
  console.log('Direct engines, groups, inventory, CLI guards and trusted history passed');
} finally {
  rmSync(root, { recursive: true, force: true });
  rmSync(root + '.calls', { force: true });
}
