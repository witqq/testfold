/**
 * Self-testing configuration for testfold
 * The module tests itself using its own TestRunner
 */

import type { Config } from './src/config/types.js';

const config: Config = {
  artifactsDir: './test-results',
  parallel: false,
  failFast: false,
  reporters: ['console', 'json', 'markdown-failures', 'timing'],
  suites: [
    {
      name: 'Unit',
      type: 'jest',
      command:
        'node --experimental-vm-modules node_modules/jest/bin/jest.js --config jest.config.js --testPathPatterns tests/unit --json --outputFile "$TESTFOLD_RESULT_FILE"',
      resultFile: 'unit.json',
      timeout: 120000,
      incremental: {
        environment: ['NODE_ENV', 'NODE_OPTIONS', 'TZ', 'LANG', 'LC_ALL', 'CI', 'PATH', 'HOME'],
        nativeRetriesDisabled: true,
        retrySafe: true,
        retries: 1,
      },
    },
  ],
};

export default config;
