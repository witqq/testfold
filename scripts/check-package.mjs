import { checkPackage } from './package-check-workspace.mjs';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const root = process.cwd();
const npmCli = requireString(process.env.npm_execpath, 'npm_execpath from the invoking npm CLI');
const sourcePackage = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
const version = requireString(sourcePackage.version, 'package version');
const evidenceRoot = path.join(root, 'test-results', 'package');
const evidence = await checkPackage(evidenceRoot, async (candidateRoot) => {
  const packCache = path.join(candidateRoot, '.npm-cache');

  const packResult = await execFileAsync(
    process.execPath,
    [npmCli, 'pack', '--json', '--ignore-scripts', '--pack-destination', candidateRoot],
    { cwd: root, env: npmEnvironment(packCache), maxBuffer: 10 * 1024 * 1024 },
  );
  const packRecords = JSON.parse(packResult.stdout);
  if (!Array.isArray(packRecords) || packRecords.length !== 1) {
    throw new Error('npm pack must return exactly one package record.');
  }
  const packRecord = packRecords[0];
  const filename = requireString(packRecord.filename, 'tarball filename');
  const expectedFilename = `testfold-${version}.tgz`;
  assert(filename === expectedFilename, `tarball must be named ${expectedFilename}`);
  const tarballPath = path.join(candidateRoot, filename);
  const tarballBytes = await readFile(tarballPath);
  const sha256 = digest('sha256', tarballBytes, 'hex');
  const shasum = digest('sha1', tarballBytes, 'hex');
  const integrity = `sha512-${digest('sha512', tarballBytes, 'base64')}`;
  const tarballStat = await lstat(tarballPath);
  assert(packRecord.shasum === shasum, 'npm pack SHA-1 must match candidate bytes');
  assert(packRecord.integrity === integrity, 'npm pack integrity must match candidate bytes');
  assert(packRecord.size === tarballStat.size, 'npm pack size must match candidate bytes');

  const listingResult = await execFileAsync('tar', ['-tf', tarballPath]);
  const archiveFiles = listingResult.stdout
    .trim()
    .split(/\r?\n/u)
    .filter((entry) => entry !== '' && !entry.endsWith('/'))
    .sort();
  const recordedFiles = requireArray(packRecord.files, 'npm pack files')
    .map((entry) => `package/${requireString(entry.path, 'npm pack file path')}`)
    .sort();
  assertEqual(archiveFiles, recordedFiles, 'tar inventory and npm pack inventory');
  const publicFiles = [
    'package/LICENSE',
    'package/README.md',
    'package/MIGRATION.md',
    'package/package.json',
  ];
  for (const required of publicFiles) {
    assert(archiveFiles.includes(required), `candidate includes ${required}`);
  }
  assert(archiveFiles.includes('package/dist/index.js'), 'candidate includes the ESM entry point');
  assert(archiveFiles.includes('package/dist/index.d.ts'), 'candidate includes declarations');
  assert(archiveFiles.includes('package/dist/cli/index.js'), 'candidate includes the CLI');
  for (const file of archiveFiles) {
    assert(
      publicFiles.includes(file) || file.startsWith('package/dist/'),
      `candidate contains only public allowlisted files; found ${file}`,
    );
  }

  const extractedRoot = path.join(candidateRoot, 'extracted');
  await mkdir(extractedRoot);
  await execFileAsync('tar', ['-xf', tarballPath, '-C', extractedRoot]);
  const packageRoot = path.join(extractedRoot, 'package');
  for (const file of archiveFiles) {
    const candidate = path.join(extractedRoot, ...file.split('/'));
    const stat = await lstat(candidate);
    assert(stat.isFile(), `candidate entry ${file} is a regular file`);
    assertPublishSafe(await readFile(candidate), file);
  }

  const manifest = JSON.parse(await readFile(path.join(packageRoot, 'package.json'), 'utf8'));
  assert(manifest.name === 'testfold', 'candidate package name is testfold');
  assert(manifest.version === version, 'candidate version matches source package');
  assert(manifest.license === 'MIT', 'candidate license metadata is MIT');
  assert(manifest.engines?.node === '>=22.18.0', 'candidate preserves the Node.js contract');
  assert(manifest.publishConfig?.access === 'public', 'candidate is explicitly public');
  assert(
    manifest.repository?.url === 'git+https://github.com/witqq/testfold.git',
    'candidate repository identity is canonical',
  );
  assert(manifest.bin?.testfold === 'dist/cli/index.js', 'candidate CLI target is npm-canonical');
  assert(
    manifest.exports?.['.']?.import === './dist/index.js',
    'candidate ESM export is canonical',
  );
  assert(
    manifest.exports?.['.']?.types === './dist/index.d.ts',
    'candidate type export is canonical',
  );
  for (const dependencies of [manifest.dependencies, manifest.devDependencies]) {
    for (const value of Object.values(dependencies ?? {})) {
      assert(
        !/^(?:file|link|workspace):/u.test(String(value)),
        'candidate has no local dependency',
      );
    }
  }
  for (const file of ['README.md', 'MIGRATION.md', 'LICENSE']) {
    assert(
      (await readFile(path.join(packageRoot, file))).equals(await readFile(path.join(root, file))),
      `candidate ${file} matches the repository`,
    );
  }
  const cliPath = path.join(packageRoot, 'dist', 'cli', 'index.js');
  assert(
    (await readFile(cliPath, 'utf8')).startsWith('#!/usr/bin/env node\n'),
    'candidate CLI has a shebang',
  );
  if (process.platform !== 'win32') {
    assert(((await lstat(cliPath)).mode & 0o111) !== 0, 'candidate CLI is executable');
  }

  const consumer = path.join(candidateRoot, 'consumer');
  await mkdir(consumer);
  const consumerCache = path.join(consumer, '.npm-cache');
  assert(
    !(await exists(path.join(consumer, 'node_modules'))),
    'consumer starts without node_modules',
  );
  await assertNoAmbientExecutable();
  await writeFile(
    path.join(consumer, 'package.json'),
    `${JSON.stringify({ name: 'testfold-candidate-consumer', private: true, type: 'module' }, null, 2)}\n`,
  );
  await execFileAsync(
    process.execPath,
    [
      npmCli,
      'install',
      '--ignore-scripts',
      '--package-lock=false',
      '--no-audit',
      '--no-fund',
      '--loglevel=error',
      '--cache',
      consumerCache,
      tarballPath,
    ],
    { cwd: consumer, env: npmEnvironment(consumerCache), timeout: 120_000 },
  );
  const installedRoot = path.join(consumer, 'node_modules', 'testfold');
  const installedManifest = JSON.parse(
    await readFile(path.join(installedRoot, 'package.json'), 'utf8'),
  );
  assert(installedManifest.name === 'testfold', 'installed package name is canonical');
  assert(installedManifest.version === version, 'installed package version matches the candidate');
  const shim = path.join(
    consumer,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'testfold.cmd' : 'testfold',
  );
  if (process.platform !== 'win32') {
    assert(
      (await realpath(shim)) === path.join(installedRoot, 'dist', 'cli', 'index.js'),
      'installed CLI shim resolves inside the candidate package',
    );
  }
  const versionResult = await execFileAsync(shim, ['--version'], { cwd: consumer });
  assert(
    versionResult.stdout.trim() === `testfold v${version}`,
    'installed CLI reports candidate version',
  );
  const helpResult = await execFileAsync(shim, ['--help'], { cwd: consumer });
  assert(helpResult.stdout.includes('Usage:'), 'installed CLI provides help');
  const guide = path.join(installedRoot, 'MIGRATION.md');
  assert(helpResult.stdout.includes(guide), 'installed CLI points to its migration guide');
  assert(
    (await readFile(guide)).equals(await readFile(path.join(root, 'MIGRATION.md'))),
    'the installed migration guide matches the repository',
  );
  for (const flag of [
    '--full',
    '--plan',
    '--base',
    '--failed',
    '--affected',
    '--explain',
    '--rebuild-index',
  ])
    assert(helpResult.stdout.includes(flag), 'Missing CLI option ' + flag);
  const importResult = await execFileAsync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      "import { TestRunner, defineConfig } from 'testfold'; const config=defineConfig({artifactsDir:'./results',suites:[{name:'unit',type:'jest',command:'echo',resultFile:'unit.json'}]}); console.log(JSON.stringify({runner:typeof TestRunner,configured:config.suites[0].name}));",
    ],
    { cwd: consumer },
  );
  assert(
    importResult.stdout.trim() === '{"runner":"function","configured":"unit"}',
    'installed ESM API executes from candidate bytes',
  );
  // The checkout provides the consumer's optional framework peers.
  await execFileAsync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import { coverageFixture, coverageTest } from 'testfold/playwright';
    import { instrument, serverCoverage } from 'testfold/server';
    import Attempts from 'testfold/vitest';
    import assert from 'node:assert/strict';
    for(const fn of [coverageFixture,coverageTest,instrument,serverCoverage,Attempts]) assert.equal(typeof fn,'function');
    assert.throws(()=>instrument('', 'x.ts'),/NODE_ENV/);
  `,
    ],
    { cwd: consumer, env: { ...process.env, NODE_ENV: 'production' } },
  );
  await writeFile(
    path.join(consumer, 'contract.ts'),
    [
      "import { TestRunner, defineConfig, parseArgs, selectSuites, type Config, type Reporter } from 'testfold';",
      "const config: Config = defineConfig({ artifactsDir: './results', suites: [{ name: 'unit', type: 'jest', command: 'echo', resultFile: 'unit.json' }] });",
      "const presets = defineConfig({suites:['node', {name:'unit', type:'vitest', files:['tests/a.test.ts']}], groups:{fast:['unit']}, hooks:{async beforeSnapshot({suites}){void suites}}});",
      "selectSuites(presets, parseArgs(['fast']).suites);",
      "import { coverageFixture, coverageTest } from 'testfold/playwright';",
      "import { instrument } from 'testfold/server';",
      "import Attempts from 'testfold/vitest';",
      "import { test } from '@playwright/test';",
      'const options={trustedOrigins:[],maps:{}};',
      "const extended=test.extend<{key:string}>({key:'b'}).extend<{testfoldCoverage:void}>(coverageFixture(options));",
      "extended('custom',async ({key,page})=>{await page.goto(key)});",
      "coverageTest(options)('normal',async ({page})=>{await page.close()});",
      'void new Attempts(); void instrument;',
      "const hooks: Config['hooks'] = {beforeReuse: async () => ({ok:true}), afterSuite:async (_,result)=>{",
      'const files: string[] | undefined = result.selection?.tests?.map(test=>test.file);',
      'const rediscover: string[] | undefined = result.selection?.rediscover;',
      'const ids: string[] | undefined = result.selection?.reusedIds;',
      'const observed: boolean[] | undefined = result.selection?.results?.map(test=>test.known);',
      'void [files,rediscover,ids,observed];}}; void hooks;',
      "const command:Config['suites'][number]['incremental']={unit:'command',inputs:['run.js'],independent:['other/**']}; void command;",
      'declare const reporter: Reporter;',
      'const runner = new TestRunner(config);',
      'void reporter;',
      'void runner;',
    ].join('\n'),
  );
  await writeFile(
    path.join(consumer, 'tsconfig.json'),
    `${JSON.stringify(
      {
        compilerOptions: {
          strict: true,
          noEmit: true,
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          target: 'ES2022',
          skipLibCheck: true,
        },
        include: ['contract.ts'],
      },
      null,
      2,
    )}\n`,
  );
  await execFileAsync(
    process.execPath,
    [path.join(root, 'node_modules', 'typescript', 'bin', 'tsc')],
    { cwd: consumer },
  );

  await checkIncrementalConsumer(consumer, shim);
  const example = path.join(consumer, 'node-example');
  await mkdir(example);
  await writeFile(
    path.join(example, 'package.json'),
    JSON.stringify({ private: true, scripts: { test: 'node --test' } }),
  );
  await writeFile(
    path.join(example, 'sample.test.cjs'),
    "require('node:test').test('works',()=>{});",
  );
  for (const expected of [1, 0]) {
    const { stderr } = await execFileAsync(shim, [], { cwd: example });
    const line = stderr.split('\n').find((l) => l.startsWith('TESTFOLD_RUN:'));
    assert(line, 'the installed CLI discovered node --test');
    const { runDir } = JSON.parse(line.slice(13));
    const { selection } = JSON.parse(await readFile(path.join(runDir, 'summary.json'), 'utf8'))
      .suites[0];
    assertEqual(
      [selection.executed, selection.reused],
      [expected, 1 - expected],
      'installed Node preset',
    );
  }
  const sourceRevision = (
    await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: root })
  ).stdout.trim();
  const sourceDirty =
    (await execFileAsync('git', ['status', '--porcelain'], { cwd: root })).stdout.trim() !== '';
  return {
    package: { name: 'testfold', version, repository: manifest.repository.url },
    sourceRevision,
    sourceDirty,
    tarball: {
      path: tarballPath,
      filename,
      sha256,
      shasum,
      integrity,
      size: tarballStat.size,
    },
    inventory: archiveFiles,
    consumer: {
      executableVerified: true,
      version: versionResult.stdout.trim(),
      esm: true,
      types: true,
    },
  };
});
const { path: candidate, sha256 } = evidence.tarball;
console.log(JSON.stringify({ candidate, sha256, version }));

function npmEnvironment(cache) {
  return {
    ...process.env,
    CI: 'true',
    NO_COLOR: '1',
    npm_config_cache: cache,
    npm_config_update_notifier: 'false',
  };
}

async function assertNoAmbientExecutable() {
  const names =
    process.platform === 'win32' ? ['testfold.cmd', 'testfold.exe', 'testfold.bat'] : ['testfold'];
  const directories = [path.dirname(process.execPath), '/usr/local/bin', '/usr/bin', '/bin'];
  for (const directory of new Set(directories)) {
    for (const name of names) {
      assert(
        !(await exists(path.join(directory, name))),
        `ambient executable is absent: ${path.join(directory, name)}`,
      );
    }
  }
}

function assertPublishSafe(bytes, file) {
  assert(!bytes.includes(0), `candidate text file ${file} has no NUL bytes`);
  const text = bytes.toString('utf8');
  const forbidden = [
    /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/u,
    /(?:^|\n)\s*(?:NPM_TOKEN|NODE_AUTH_TOKEN|_authToken)\s*[:=]/u,
    /\b(?:ghp|github_pat|npm)_[A-Za-z0-9_-]{20,}\b/u,
    /\/(?:Users|home)\/[A-Za-z0-9._-]+\//u,
    /(?:^|\/)moira-ws(?:\/|$)/u,
    /(?:^|\/)agent_temp_files_local(?:\/|$)/u,
  ];
  for (const pattern of forbidden) {
    assert(!pattern.test(text), `candidate file ${file} is free of ${pattern}`);
  }
}

function digest(algorithm, bytes, encoding) {
  return createHash(algorithm).update(bytes).digest(encoding);
}

async function exists(candidate) {
  try {
    await lstat(candidate);
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
    throw error;
  }
}

function requireString(value, label) {
  if (typeof value !== 'string' || value === '') throw new Error(`${label} must be a string.`);
  return value;
}

function requireArray(value, label) {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array.`);
  return value;
}

function assertEqual(actual, expected, label) {
  assert(JSON.stringify(actual) === JSON.stringify(expected), `${label} must match exactly`);
}

function assert(condition, message) {
  if (!condition) throw new Error(`Package check failed: ${message}.`);
}

async function checkIncrementalConsumer(consumer, shim) {
  const write = (name, body) => writeFile(path.join(consumer, name), body);
  await write(
    'test-runner.config.ts',
    `
 import {defineConfig, type Config} from 'testfold';
 import {writeFileSync} from 'node:fs';
 export default defineConfig({artifactsDir:'./out',reporters:['json'],
 hooks:{afterSuite:async (_,result)=>{
   const plan=result.selection;
   if(plan?.selected?.length) writeFileSync('out/selected.json',JSON.stringify({
     tests:plan.tests, rediscover:plan.rediscover
   }));
 }}, suites:[
 {name:'components',type:'vitest',command:'vitest run',resultFile:'components.json'}
 ]} satisfies Config);
 `,
  );
  await write(
    'vitest.config.ts',
    `
 import {defineConfig} from 'vitest/config';
 import Attempts from 'testfold/vitest';
 import {resolve} from 'node:path';
 export default defineConfig({resolve:{alias:{'@leaf':resolve('a.ts')}},test:{setupFiles:['./bootstrap.ts'],dir:'tests',reporters:[new Attempts(),['json',{outputFile:process.env.TESTFOLD_RESULT_FILE}]]}});
 `,
  );
  await write('bootstrap.ts', 'export {};');
  await mkdir(path.join(consumer, 'tests'));
  for (const key of ['a', 'b']) {
    await write(key + '.ts', 'export const value=1;');
    await write(key + '-middle.ts', `export {value} from '${key === 'a' ? '@leaf' : './b'}';`);
    await write(
      'tests/' + key + '.test.ts',
      `
 import {test,expect} from 'vitest';
 import {appendFileSync} from 'node:fs';
 import {value} from '../${key}-middle';
 test('value',()=>{appendFileSync('out/calls','${key}');expect(value).toBeGreaterThan(0)});
 `,
    );
  }
  await mkdir(path.join(consumer, 'out'));
  async function run(expected, ...flags) {
    await write('out/calls', '');
    const { stderr } = await execFileAsync(shim, flags, { cwd: consumer, timeout: 60000 });
    const run = stderr.split('\n').find((line) => line.startsWith('TESTFOLD_RUN:'));
    assert(run, 'installed CLI identifies run');
    const { runDir } = JSON.parse(run.slice(13));
    const result = JSON.parse(await readFile(path.join(runDir, 'summary.json'), 'utf8')).suites[0];
    const calls = await readFile(path.join(consumer, 'out/calls'), 'utf8');
    assertEqual(
      [...calls].sort(),
      [...expected],
      'installed suite calls (' + result.selection?.reason + ')',
    );
    assertEqual(result.selection.executed, expected.length, 'executed');
    assertEqual(result.selection.reused, 2 - expected.length, 'reused');
    const ids = Object.keys(result.selection.attempts).sort();
    assertEqual(ids.length, expected.length, 'actual identities');
    return ids;
  }
  async function filtered(flags, code, expected = 'a') {
    await write('out/calls', '');
    const result = await execFileAsync(shim, flags, { cwd: consumer, timeout: 60000 }).catch(
      (error) => error,
    );
    assertEqual(result.code ?? 0, code, 'Vitest filter exit ' + result.stderr);
    assertEqual(
      await readFile(path.join(consumer, 'out/calls'), 'utf8'),
      expected,
      'Vitest literal match',
    );
    if (code === 2) assert(result.stderr.includes('TESTFOLD_RUN:'), 'filtered run started');
  }
  await filtered(['--file', 'A.TEST.TS'], 0);
  await filtered(['--file', 'a.test.ts', '--file', 'a.test.ts$'], 2);
  await filtered(['--file', 'a.test.ts', '--file', 'ests/'], 2);
  const cold = await run('ab');
  await run('');
  await write('a.ts', 'export const value=2;');
  const [changed] = await run('a');
  assert(cold.includes(changed), 'changed test belongs to full inventory');
  const plan = JSON.parse(await readFile(path.join(consumer, 'out/selected.json'), 'utf8'));
  assertEqual(
    plan.tests.map((t) => [t.id, t.file, t.titles]),
    [[changed, 'tests/a.test.ts', ['value']]],
    'afterSuite planned identities',
  );
  assertEqual(plan.rediscover, ['tests/a.test.ts'], 'afterSuite discovery files');
  assertEqual(await run('ab', '--full'), cold, 'installed full reference');
  await write('bootstrap.ts', 'export const shared = true;');
  assertEqual(await run('ab'), cold, 'installed shared setup');
  await write('a-middle.ts', "export {value} from './a';");
  const original = await readFile(path.join(consumer, 'vitest.config.ts'), 'utf8');
  await write(
    'vitest.config.ts',
    original.replace("dir:'tests'", "dir:'tests',includeTaskLocation:true"),
  );
  const file = 'tests/lines.test.ts';
  await write(
    file,
    [
      "import {test} from 'vitest'; import {appendFileSync} from 'node:fs';",
      "test('chosen',()=>appendFileSync('out/calls','x'));",
      "test('neighbor',()=>{appendFileSync('out/calls','y'); throw Error('assertion')});",
      "test('also chosen',()=>appendFileSync('out/calls','z'));",
    ].join('\n'),
  );
  await filtered(['--file', file + ':2'], 0, 'x');
  await filtered(['--file', path.resolve(consumer, file) + ':2'], 0, 'x');
  await filtered(['--file', file + ':2', '--file', file + ':4'], 0, 'xz');
  await filtered(['--file', file + ':3'], 1, 'y');
  await filtered(['--file', file + ':2', '--file', 'missing.test.ts'], 2, 'x');
  await filtered(['--file', file + ':2-3'], 2, '');
  await write('out/calls', '');
  await execFileAsync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import { TestRunner } from 'testfold';
    import assert from 'node:assert/strict';
    const runner=await TestRunner.fromConfigFile();
    const result=await runner.run(undefined,{file:'tests/lines.test.ts:2'});
    assert.equal(result.exitCode,0);
    assert.equal(result.totals.passed,1);
  `,
    ],
    { cwd: consumer, timeout: 60000 },
  );
  assertEqual(await readFile(path.join(consumer, 'out/calls'), 'utf8'), 'x', 'API line selection');

  await write(
    'vitest.config.ts',
    original
      .replace('defineConfig({', "defineConfig({root:'tests',")
      .replace("setupFiles:['./bootstrap.ts']", "setupFiles:['../bootstrap.ts']"),
  );
  await filtered(['--file', 'a.test.ts', '--file', '../'], 2);
  await write(
    'vitest.config.ts',
    `export default {test:{dir:'tests',reporters:[['json',{outputFile:process.env.TESTFOLD_RESULT_FILE}]]}}`,
  );
  await filtered(['--file', 'a.test.ts'], 2);
  await write(
    'run.mjs',
    `import {appendFileSync,writeFileSync} from 'node:fs';
    appendFileSync('out/calls','ab');
    writeFileSync(process.env.TESTFOLD_RESULT_FILE,JSON.stringify(['a','b']))`,
  );
  await write(
    'parser.mjs',
    `import {readFileSync} from 'node:fs';
    export default {async parse(file){
      const names=JSON.parse(readFileSync(file));
      return {duration:1,success:true,passed:names.length,failed:0,skipped:0,failures:[],
        testResults:names.map(name=>({name,file:'run.mjs',duration:1,status:'passed'}))}
    }}`,
  );
  await write(
    'test-runner.config.ts',
    `export default {artifactsDir:'out',reporters:['json'],
    hooks:{async beforeReuse(){return {ok:true}}},
    suites:[{name:'all',type:'custom',command:'node run.mjs',parser:'./parser.mjs',
    resultFile:'commands.json',incremental:{unit:'command',inputs:['run.mjs','parser.mjs'],
    independent:['tests/**']}}]}`,
  );
  const reference = await run('ab', '--full');
  await write('tests/a.test.ts', '// outside this command');
  await run('');
  assertEqual(await run('ab', '--full'), reference, 'installed command identities');
}
