import { inputsKey, type InputProcess } from './case-inputs.js';
import { expect, beforeEach, afterEach, afterAll } from 'vitest';
import { observeCalls } from './calls.js';
const dir = process.env.TESTFOLD_CALL_EVENTS;
const root = process.env.TESTFOLD_READ_ROOT;
const path = expect.getState().testPath;
const inputs = (process as InputProcess)[inputsKey]?.open(path, process, ' > ');
const trace = dir && root ? observeCalls(root, dir, path) : undefined;
if (trace || inputs) {
  beforeEach(({ task }) => {
    inputs?.begin(expect.getState().currentTestName);
    trace?.before(task.file?.filepath, task.name);
  });
  afterEach(() => {
    trace?.after();
    inputs?.end();
  });
  afterAll(() => {
    inputs?.finish();
    trace?.finish();
  });
}
