import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync, readFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
const env = process.env;
const branch = env.GITHUB_BASE_REF || env.GITHUB_REF_NAME;
const repo = 'repos/' + env.GITHUB_REPOSITORY;
const api = (endpoint) =>
  execFileSync('gh', ['api', repo + endpoint], {
    maxBuffer: 16 * 1024 * 1024,
    timeout: 30000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
const json = (endpoint) => JSON.parse(api(endpoint));
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' });
const events = new Set(['push', 'schedule', 'workflow_dispatch']);
function restore() {
  const pr = env.GITHUB_EVENT_NAME === 'pull_request';
  const base = pr
    ? JSON.parse(readFileSync(env.GITHUB_EVENT_PATH)).pull_request.base.sha
    : env.GITHUB_SHA;
  const runs = json(
    '/actions/workflows/ci.yml/runs?branch=' + encodeURIComponent(branch) + '&per_page=100',
  ).workflow_runs;
  const run = runs
    .filter(
      (r) => events.has(r.event) && r.head_branch === branch && r.id !== Number(env.GITHUB_RUN_ID),
    )
    .sort((a, b) => b.run_number - a.run_number)[0];
  if (
    !run ||
    run.run_number >= Number(env.GITHUB_RUN_NUMBER) ||
    run.status !== 'completed' ||
    !['success', 'failure'].includes(run.conclusion) ||
    run.path !== '.github/workflows/ci.yml' ||
    String(run.head_repository?.id) !== env.GITHUB_REPOSITORY_ID ||
    String(run.repository?.id) !== env.GITHUB_REPOSITORY_ID ||
    (pr && base !== run.head_sha)
  )
    return;
  git('merge-base', '--is-ancestor', run.head_sha, base);
  const name = 'unit-' + env.NODE_LINE + '-' + run.run_attempt;
  const matches = json('/actions/runs/' + run.id + '/artifacts?per_page=100').artifacts.filter(
    (a) => a.name === name,
  );
  if (matches.length !== 1) return;
  const [asset] = matches;
  if (
    asset.expired ||
    asset.workflow_run?.id !== run.id ||
    asset.workflow_run.head_sha !== run.head_sha
  )
    return;
  const zip = api('/actions/artifacts/' + asset.id + '/zip');
  if ('sha256:' + createHash('sha256').update(zip).digest('hex') !== asset.digest) return;
  const path = join(env.RUNNER_TEMP, 'history.zip');
  writeFileSync(path, zip, { flag: 'wx' });
  const data = execFileSync('unzip', ['-p', path, 'portable.json'], {
    maxBuffer: 16 * 1024 * 1024,
  });
  mkdirSync('test-results', { recursive: true });
  writeFileSync('test-results/baseline.json', data, { flag: 'wx' });
  appendFileSync(env.GITHUB_OUTPUT, 'restored=true\n');
  console.log('Restored', name, run.id, run.head_sha, zip.length, 'bytes');
  if (
    run.conclusion === 'success' &&
    git(
      'diff',
      '--quiet',
      run.head_sha,
      'HEAD',
      '--',
      '.',
      ':(exclude,glob)tests/unit/**/*.test.ts',
    ) === ''
  ) {
    appendFileSync(env.GITHUB_OUTPUT, 'docker=unchanged\n');
  }
  return true;
}
try {
  if (!restore()) console.log('No eligible producer. Running full tests.');
} catch {
  console.log('History or comparison unavailable. Running unconfirmed checks.');
}
