import type { GuardResult } from '../config/types.js';

// A TS loader or a nested workspace may load a second copy of this module.
// Only compatible runners in this process can recognize the returned object.
const protocol = Symbol.for('testfold:readiness:v1');
const scope = globalThis as typeof globalThis & { [protocol]?: WeakMap<GuardResult, string> };
const commands = (scope[protocol] ??= new WeakMap<GuardResult, string>());

/** Return from both beforeSuite and beforeReuse to require a successful check. */
export function readiness(command: string): GuardResult {
  if (typeof command !== 'string' || !command.trim())
    return { ok: false, error: 'Expected a nonempty readiness command.' };

  // Older runners must reject the check, even with a warm index.
  const guard = Object.freeze({
    ok: false,
    error:
      'This Testfold CLI cannot run the readiness check requested by your config. Install compatible versions of Testfold in the project and workspace, then run npm test.',
  });
  commands.set(guard, command);
  return guard;
}

export function readinessCommand(result: GuardResult | void) {
  return result ? commands.get(result) : undefined;
}
