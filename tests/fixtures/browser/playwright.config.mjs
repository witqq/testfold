export default {
  respectGitIgnore: false,
  fullyParallel: true,
  workers: 2,
  retries: process.env.FLAKE ? 1 : 0,
  reporter: [['json', { outputFile: process.env.TESTFOLD_RESULT_FILE }]],
  outputDir: process.env.TESTFOLD_ARTIFACTS_DIR + '/pw',
  use: { serviceWorkers: 'block' },
};
