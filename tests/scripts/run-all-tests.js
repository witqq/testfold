#!/usr/bin/env node

/**
 * Self-testing script
 * Uses the module's own TestRunner to run its tests
 */

import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { TestRunner } from '../../dist/core/runner.js';

async function main() {
  try {
    const runner = await TestRunner.fromConfigFile();
    const portable = process.env.TESTFOLD_CI_PROFILE
      ? {
          project: process.env.GITHUB_REPOSITORY_ID,
          restore: process.env.TESTFOLD_CI_RESTORED !== 'false',
          profile: process.env.TESTFOLD_CI_PROFILE,
          environment: ['RUNNER_OS', 'RUNNER_ARCH'],
          isolatedTests: 'tests/unit/**/*.test.ts',
        }
      : undefined;
    const results = await runner.run(undefined, {
      portable,
      full: process.argv.includes('--full') || process.env.TESTFOLD_CI_FULL === 'true',
    });
    if (portable) {
      const selection = results.suites[0]?.selection;
      const history = join(results.runDir, 'portable.json');
      console.log(
        'Unit history',
        results.runDir,
        selection?.reason,
        selection?.executed,
        'executed',
        selection?.reused,
        'reused',
        selection?.flaky,
      );
      if (existsSync(history)) {
        const [job] = Object.values(JSON.parse(readFileSync(history)).jobs);
        const ids = job.tests.map((t) => t.id).sort();
        console.log(
          'Inventory',
          ids.length,
          createHash('sha256').update(JSON.stringify(ids)).digest('hex'),
        );
        console.log('Executed IDs', Object.keys(selection.attempts).sort().join(','));
        if (process.env.GITHUB_OUTPUT)
          appendFileSync(
            process.env.GITHUB_OUTPUT,
            'history=' + history + '\nfull=' + !selection.selected + '\n',
          );
      } else if (process.env.GITHUB_OUTPUT)
        appendFileSync(process.env.GITHUB_OUTPUT, 'full=true\n');
    }
    process.exit(results.success ? 0 : 1);
  } catch (error) {
    console.error('Test runner failed:', error instanceof Error ? error.message : error);
    process.exit(1);
  }
}

main();
