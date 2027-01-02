import { expect, beforeEach, afterEach, afterAll } from 'vitest';
import { observeCalls } from './calls.js';
const dir = process.env.TESTFOLD_CALL_EVENTS;
const root = process.env.TESTFOLD_READ_ROOT;
if (dir && root) {
  const trace = observeCalls(root, dir, expect.getState().testPath);
  if (trace) {
    beforeEach(({ task }) => trace.before(task.file?.filepath, task.name));
    afterEach(() => trace.after());
    afterAll(() => trace.finish());
  }
}
