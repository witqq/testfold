/**
 * Command Executor - runs test commands
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { existsSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { writeFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import type { Suite } from '../config/types.js';
import { framework } from '../incremental/engine.js';
import { processExists } from '../utils/files.js';
import { resolvePathPrefix } from '../utils/path-resolver.js';

export interface ExecuteOptions {
  signal?: AbortSignal;
  runDir?: string;
  cwd: string;
  env?: Record<string, string>;
  timeout?: number;
  /** Grace period (ms) before SIGKILL after SIGTERM (default: 5000) */
  killGracePeriod?: number;
  logFile: string;
  /** Pass-through arguments appended to command */
  passThrough?: string[];
  exactArgs?: string[];
  /** Base directory for resolving path prefixes (defaults to cwd) */
  testsDir?: string;
  /** Grep pattern to filter tests by name */
  grep?: string;
  /** Grep-invert pattern to exclude tests by name */
  grepInvert?: string;
  /** Filter by one or more test file paths */
  file?: string | string[];
  /** Callback for streaming stdout output chunks in real-time */
  onOutput?: (chunk: string) => void;
}

export interface ExecuteResult {
  exitCode: number;
  /** Signal that interrupted the process, when available. */
  signal?: NodeJS.Signals | null;
  /** True only when this executor enforced its deadline. */
  timedOut?: boolean;
  stdout: string;
  stderr: string;
  duration: number;
}

const MAX_BUFFER = 50 * 1024 * 1024; // 50MB

function resolvePassThroughPaths(args: string[], testsDir: string): string[] {
  // Only the framework knows which options take values and how many.
  if (args.some((arg) => arg.startsWith('-'))) return args;
  return args.map((arg) => {
    // Skip if already looks like a full path (contains / or \)
    if (arg.includes('/') || arg.includes('\\')) {
      return arg;
    }

    // Skip if it's clearly not a file prefix (no letters, just numbers, etc.)
    if (!/[a-zA-Z]/.test(arg)) {
      return arg;
    }

    // Try to resolve as a path prefix
    const matches = resolvePathPrefix(arg, { baseDir: testsDir });

    // If exactly one match, use it; otherwise keep original
    if (matches.length === 1 && matches[0]) {
      return matches[0];
    }

    return arg;
  });
}

/**
 * Build framework-specific filter arguments from grep/grepInvert/file options
 */
export function buildFilterArgs(
  suiteType: Suite['type'],
  options: Pick<ExecuteOptions, 'grep' | 'grepInvert' | 'file'>,
): string[] {
  const args: string[] = [];

  if (options.grep) {
    if (suiteType === 'node') args.push(`--test-name-pattern=${options.grep}`);
    else if (suiteType === 'jest' || suiteType === 'vitest') {
      args.push(`--testNamePattern=${options.grep}`);
    } else if (suiteType === 'playwright') {
      args.push(`--grep=${options.grep}`);
    } else {
      // Custom: pass as-is
      args.push(`--grep=${options.grep}`);
    }
  }

  if (options.grepInvert) {
    if (suiteType === 'node') args.push(`--test-skip-pattern=${options.grepInvert}`);
    else if (suiteType === 'playwright') {
      args.push(`--grep-invert=${options.grepInvert}`);
    } else {
      // Jest and custom: pass as-is (Jest doesn't have native grep-invert)
      args.push(`--grep-invert=${options.grepInvert}`);
    }
  }

  if (options.file) {
    // File filters are appended as separate arguments for both Jest and Playwright.
    args.push(...(Array.isArray(options.file) ? options.file : [options.file]));
  }

  return args;
}

/**
 * Build workers flag for the framework
 */
export function buildWorkersArg(suiteType: Suite['type'], workers: number): string | null {
  if (suiteType === 'jest' || suiteType === 'vitest') {
    return `--maxWorkers=${workers}`;
  } else if (suiteType === 'playwright') {
    return `--workers=${workers}`;
  }
  return null;
}

/**
 * Append dynamic arguments without allowing the shell to split or expand them.
 * The configured command remains a shell command so existing pipes, redirects,
 * and quoted expressions continue to work.
 */
export function appendShellArgs(
  command: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
): string {
  return [command, ...args.map((arg) => quoteShellArg(arg, platform))].filter(Boolean).join(' ');
}

function quoteShellArg(value: string, platform: NodeJS.Platform): string {
  if (/^[a-zA-Z0-9_./:=@+,-]+$/.test(value)) return value;
  if (platform === 'win32') {
    return `"${value.replace(/(["^&|<>])/g, '^$1')}"`;
  }
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

// A direct invocation of node_modules/.bin/testfold does not receive npm's
// augmented PATH. Resolve only the bare framework executable, leaving the
// environment and arbitrary shell commands exactly as the project supplied them.
export function localCommand(suite: Suite, cwd: string) {
  let command = suite.command.trim();
  // Vitest may resolve a bare reporter from a parent workspace. Keep the
  // reporter paired with this runner without changing the portable config.
  if (
    (suite.type === 'vitest' || suite.type === 'jest') &&
    command.includes('--reporter=testfold/vitest') &&
    framework(command) === 'vitest'
  ) {
    const reporter = fileURLToPath(new URL('../incremental/vitest.js', import.meta.url));
    command = command.replace(/--reporter=testfold\/vitest(?=\s|$)/g, () =>
      quoteShellArg('--reporter=' + reporter, process.platform),
    );
  }
  const tool = /^(jest|vitest|playwright)(?=\s|$)/.exec(command)?.[1];
  if (!tool || suite.type === 'custom' || suite.type === 'node') return command;
  const bin = './node_modules/.bin/' + tool + (process.platform === 'win32' ? '.cmd' : '');
  return existsSync(resolve(cwd, bin)) ? bin + command.slice(tool.length) : command;
}

export function buildCommand(
  suite: Suite,
  options: Pick<
    ExecuteOptions,
    'cwd' | 'testsDir' | 'grep' | 'grepInvert' | 'file' | 'passThrough' | 'exactArgs'
  >,
) {
  const workers = suite.workers && buildWorkersArg(suite.type, suite.workers);
  return appendShellArgs(localCommand(suite, options.cwd), [
    ...buildFilterArgs(suite.type, options),
    ...(workers ? [workers] : []),
    ...resolvePassThroughPaths(options.passThrough ?? [], options.testsDir ?? options.cwd),
    ...(options.exactArgs ?? []),
  ]);
}

export async function executeCommand(
  suite: Suite,
  options: ExecuteOptions,
): Promise<ExecuteResult> {
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...options.env,
    FORCE_COLOR: '1',
  };
  delete childEnv.NO_COLOR;
  if (options.env?.TESTFOLD_READ_EVENTS) {
    const bootstrap = import.meta.url.endsWith('.ts') ? 'dev.cjs' : 'bootstrap.cjs';
    const preload = fileURLToPath(new URL('../instrumentation/' + bootstrap, import.meta.url));
    childEnv.NODE_OPTIONS = ['--require=' + JSON.stringify(preload), childEnv.NODE_OPTIONS]
      .filter(Boolean)
      .join(' ');
  }

  return executeShellCommand(buildCommand(suite, options), options, childEnv);
}

export async function executeShellCommand(
  actualCommand: string,
  options: ExecuteOptions,
  childEnv: NodeJS.ProcessEnv = process.env,
): Promise<ExecuteResult> {
  if (options.signal?.aborted)
    return { exitCode: 1, stdout: '', stderr: 'Run cancelled before spawn', duration: 0 };
  const startTime = Date.now();

  return new Promise((resolve, reject) => {
    if (!actualCommand) {
      resolve({
        exitCode: 1,
        stdout: '',
        stderr: 'Empty command',
        duration: 0,
      });
      return;
    }

    // If the runner dies inside spawn, cleanup must assume a writer may exist.
    const pending = options.runDir && join(options.runDir, 'child-pending-' + randomUUID());
    if (pending) writeFileSync(pending, '', { flag: 'wx' });
    let proc: ChildProcess;
    try {
      proc = spawn(actualCommand, {
        cwd: options.cwd,
        shell: true,
        detached: true,
        env: childEnv,
      });
    } catch (error) {
      if (pending) unlinkSync(pending);
      throw error;
    }
    let stdout = '';
    let stderr = '';
    let killed = false;
    let stopping: Promise<void> | undefined;

    // detached creates a process group on POSIX.
    const killProcessGroup = (signal: NodeJS.Signals) => {
      if (proc.pid) {
        try {
          if (process.platform === 'win32') proc.kill(signal);
          else process.kill(-proc.pid, signal);
        } catch {
          // Process group may not exist or already exited
        }
      }
    };

    let spawnError: Error | undefined;
    proc.on('error', (error) => {
      spawnError = error;
    });
    if (pending && proc.pid) {
      const pid = proc.pid;
      try {
        renameSync(pending, join(dirname(pending), 'child-' + pid));
      } catch (error) {
        // Keep the marker if shutdown is interrupted or the group outlives its leader.
        proc.once('close', () => {
          try {
            if (process.platform === 'win32' || !processExists(-pid)) unlinkSync(pending);
            reject(error);
          } catch (cleanupError) {
            reject(new AggregateError([error, cleanupError], 'Could not register or clear writer'));
          }
        });
        if (process.platform === 'win32') proc.kill('SIGKILL');
        else killProcessGroup('SIGKILL');
        return;
      }
    }

    // The shell can exit and close its pipes while grandchildren still clean up.
    // Keep ownership of the detached group until it drains or escalation completes.
    async function stop(signal: NodeJS.Signals) {
      killProcessGroup(signal);
      const pid = proc.pid;
      if (!pid || process.platform === 'win32') return;
      const deadline = performance.now() + (options.killGracePeriod ?? 5000);
      while (processExists(-pid)) {
        if (performance.now() >= deadline) {
          killProcessGroup('SIGKILL');
          // Allow the OS to reap the last writers, but never wait forever on zombies.
          for (let i = 0; i < 40 && processExists(-pid); i++) await delay(25);
          return;
        }
        await delay(25);
      }
    }
    const cancel = () => {
      stopping ??= stop(options.signal?.reason === 'SIGINT' ? 'SIGINT' : 'SIGTERM');
    };
    options.signal?.addEventListener('abort', cancel, { once: true });
    const timeoutId = options.timeout
      ? setTimeout(() => {
          if (stopping) return;
          killed = true;
          stopping = stop('SIGTERM');
        }, options.timeout)
      : null;

    proc.stdout?.on('data', (data: Buffer) => {
      const chunk = data.toString();
      stdout += chunk;

      // Stream output to callback if provided
      if (options.onOutput) {
        try {
          options.onOutput(chunk);
        } catch {
          // Don't let a faulty callback break stdout capture
        }
      }

      // Prevent unbounded memory growth
      if (stdout.length > MAX_BUFFER) {
        stdout = stdout.slice(-MAX_BUFFER);
      }
    });

    proc.stderr?.on('data', (data: Buffer) => {
      const chunk = data.toString();
      stderr += chunk;

      if (stderr.length > MAX_BUFFER) {
        stderr = stderr.slice(-MAX_BUFFER);
      }
    });

    proc.on('close', async (code, signal) => {
      if (timeoutId) clearTimeout(timeoutId);
      options.signal?.removeEventListener('abort', cancel);
      if (stopping) await stopping;

      const duration = Date.now() - startTime;

      const logContent = [
        `Command: ${actualCommand}`,
        `Exit Code: ${code}`,
        `Duration: ${duration}ms`,
        killed ? 'Status: KILLED (timeout)' : stopping ? 'Status: CANCELLED' : '',
        '',
        '=== STDOUT ===',
        stdout,
        '',
        '=== STDERR ===',
        stderr,
      ]
        .filter(Boolean)
        .join('\n');

      try {
        if (pending && !proc.pid) unlinkSync(pending);
        await mkdir(dirname(options.logFile), { recursive: true });
        const log = spawnError
          ? `Error: ${spawnError.message}\n\n${stdout}\n${stderr}`
          : logContent;
        await writeFile(options.logFile, log);
      } catch (error) {
        reject(error);
        return;
      }

      resolve({
        exitCode: killed ? 124 : spawnError ? 1 : (code ?? 1),
        signal,
        timedOut: killed,
        stdout,
        stderr: spawnError?.message ?? stderr,
        duration,
      });
    });
  });
}
