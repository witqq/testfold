/**
 * Configuration Types
 */

/**
 * URL extraction function type
 * Receives env file content and returns extracted URL
 */
export type UrlExtractor = (envContent: string) => string | undefined;

export interface SuiteEnvironment {
  /** Base URL for tests (can be static or extracted) */
  baseUrl?: string;
  /** Path to .env file to load */
  envFile?: string;
  /** Additional environment variables */
  env?: Record<string, string>;
  /** Function to extract URL from env file content */
  urlExtractor?: UrlExtractor;
}

export interface Suite {
  /** Exact project-relative inventory for a partition of a test project. */
  files?: string[];
  /** Display name for the suite */
  name: string;

  /** Parser type: jest, playwright, or custom */
  type: 'jest' | 'vitest' | 'playwright' | 'node' | 'custom';
  incremental?: false | import('../incremental/engine.js').Policy;

  /** Command to run the tests */
  command: string;

  /** Filename under the suite directory. Commands write to TESTFOLD_RESULT_FILE. */
  resultFile: string;

  /** Log filename under the suite directory (auto-generated if not specified). */
  logFile?: string;

  /** Timeout in milliseconds */
  timeout?: number;

  /** Number of workers (for Jest) */
  workers?: number;

  /** Environment variables to set */
  env?: Record<string, string>;

  /** Multi-environment configuration */
  environments?: Record<string, SuiteEnvironment>;

  /** Custom parser function (for type: 'custom') */
  parser?: string;
}

/** Guard result returned by hooks to influence suite success */
export interface GuardResult {
  /** Verified build identity of a private coverage service, supplied by both guards. */
  serviceRevision?: string;
  /** Build manifest of individually instrumented handlers, as project paths and SHA-256 digests. */
  serviceSources?: readonly (readonly [string, string])[];
  /** afterSuite only. The guard repeats an existing assertion failure and reports no independent fault. */
  confirmsTestFailure?: boolean;
  ok: boolean;
  error?: string;
}

export interface RunContext {
  runId: string;
  runDir: string;
}

export interface HooksConfig {
  /** Generate inputs once before selection. Never called by previews. */
  beforeSnapshot?: (selection: {
    suites: string[];
    groups: string[];
    env?: string;
  }) => Promise<void>;
  beforeAll?: (run: RunContext) => Promise<void>;
  afterAll?: (results: AggregatedResults) => Promise<void>;
  beforeReuse?: (suite: Suite) => Promise<void | GuardResult>;
  beforeSuite?: (suite: Suite) => Promise<void | GuardResult>;
  afterSuite?: (suite: Suite, result: SuiteResult) => Promise<void | GuardResult>;
}

export interface Config {
  /** Directory for test artifacts */
  artifactsDir: string;

  /** Base directory for resolving path prefixes (defaults to './tests') */
  testsDir?: string;

  /** Test suites configuration */
  suites: Suite[];
  groups?: Record<string, string[]>;

  /** Run suites in parallel (default: true) */
  parallel?: boolean;

  /** Stop on first failure (default: false) */
  failFast?: boolean;

  /** Reporters to use */
  reporters?: Array<'console' | 'json' | 'markdown-failures' | string>;

  /** Lifecycle hooks */
  hooks?: HooksConfig;
}

export interface FailureDetail {
  testName: string;
  filePath: string;
  error: string;
  stack?: string;
  stdout?: string;
  stderr?: string;
  attachments?: Array<{ name: string; path: string }>;
  duration?: number;
}

/** Individual test result for timing analysis */
export interface TestResult {
  name: string;
  file: string;
  status: 'passed' | 'failed' | 'skipped';
  duration: number;
  error?: string;
}

interface Observation {
  id: string;
  file: string;
  titles: string[];
  project?: string;
  status: 'passed' | 'failed' | 'skipped';
  known: boolean;
}

export interface SelectionCause {
  /** Project-wide candidate without evidence linking it to this suite. */
  potential?: boolean;
  reason: string;
  source: 'environment' | 'import' | 'read' | 'process' | 'input' | 'history' | 'selection';
  scope: 'suite' | 'files' | 'unknown';
  file?: string;
  owners?: string[];
  sharedBy?: string[];
  setting?: string;
  dependency?: string;
  line?: number;
}

export interface SelectionWarning {
  code: 'broad-selection' | 'incomplete-tracking';
  message: string;
}

export interface SuiteResult {
  /** A group name filter excluded this entire suite. */
  filteredOut?: boolean;
  selection?: {
    reason: string;
    changedEnvironment?: string[];
    /** Why a completed run cannot supply reusable results. */
    notCached?: string;
    /** Project-relative cause of an expanded selection, when known. */
    cause?: { file: string; setting?: string; dependency?: string };
    causes?: SelectionCause[];
    warnings?: SelectionWarning[];
    /** Filesystem observations from the last verified inventory. Empty owners mean shared reads. */
    observedReads?: Record<string, string[]>;
    /** Recorded gaps by project-relative test file, independent of selection reasons. */
    observationGaps?: Record<string, string[]>;
    /** Planning snapshot shared by indexed suites in this invocation. */
    indexing?: { durationMs: number; entries: number };
    executed: number;
    reused: number;
    beforeReuse?: boolean;
    skipped: number;
    flaky: string[];
    attempts: Record<string, string[]>;
    attemptsFiles?: string[];
    selected?: string[];
    /** Prior identities retained without execution. */
    reusedIds?: string[];
    skippedIds?: string[];
    /** Actual engine observations, including cases discovered during this run. */
    results?: Observation[];
    /** Repeated identities. Each entry in a group is a distinct reported case. */
    ambiguous?: { id: string; observations: (Observation & { attempts: string[] })[] }[];
    /** Planned identities from the previous inventory, absent for a full run. */
    tests?: { id: string; file: string; project?: string; titles: string[] }[];
    /** Files selected for discovery. The current run may find different tests. */
    rediscover?: string[];
  };
  name: string;
  passed: number;
  failed: number;
  skipped: number;
  duration: number;
  success: boolean;
  failures: FailureDetail[];
  logFile: string;
  resultFile: string;
  /** Framework exits in execution order, including retries. */
  processes?: { exitCode: number | null; signal?: NodeJS.Signals | null; timedOut?: boolean }[];
  /** Individual test results for timing analysis */
  testResults?: TestResult[];
  /** Named assertions reported by a custom parser without a complete test inventory. */
  failedAssertions?: Pick<FailureDetail, 'testName' | 'filePath'>[];
  /** Test files the framework ran, when the parser could determine them */
  testFiles?: string[];
  /** Vitest discovery directory for each reported file. */
  fileDirectories?: Record<string, string[]>;
  /** Error category for semantic exit code determination */
  errorCategory?: ErrorCategory;
}

/** Semantic exit codes for agent-friendly error categorization */
export enum ExitCode {
  /** All tests passed */
  PASS = 0,
  /** One or more tests failed */
  TEST_FAILURE = 1,
  /** Infrastructure error (parse failure, spawn error, config error) */
  INFRA_ERROR = 2,
  /** Suite killed by timeout */
  TIMEOUT = 3,
}

/** Error category for a suite result */
export type ErrorCategory = 'none' | 'test_failure' | 'infra_error' | 'timeout';

export interface AggregatedResults {
  runId?: string;
  runDir?: string;
  suites: SuiteResult[];
  totals: {
    passed: number;
    failed: number;
    skipped: number;
    duration: number;
  };
  success: boolean;
  passRate: number;
  /** Semantic exit code for process exit */
  exitCode: ExitCode;
}
