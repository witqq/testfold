/**
 * Test configuration utilities
 * NO hardcoded values - all from environment
 */

export function getTestArtifactsDir(): string {
  return process.env.TEST_ARTIFACTS_DIR || './test-results/artifacts';
}

export function getTestTimeout(): number {
  return parseInt(process.env.TEST_TIMEOUT || '30000', 10);
}

export function getFixturesDir(): string {
  return process.env.TEST_FIXTURES_DIR || './tests/fixtures';
}

export function getBrowserEndpoints(port: string | undefined) {
  if (!port || !/^[1-9]\d{3,4}$/.test(port) || Number(port) > 65535)
    throw Error('Set TESTFOLD_BROWSER_PORT to an available local port');
  return {
    origin: `http://127.0.0.1:${port}`,
    foreign: `http://localhost:${port}/foreign`,
    binding: `127.0.0.1:${port}:3017`,
  };
}
