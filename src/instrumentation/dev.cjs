/* global module */
// Load just the observer from source without installing a loader for the user's tests.
module.require('tsx/cjs/api').require('./bootstrap.cts', __filename);
