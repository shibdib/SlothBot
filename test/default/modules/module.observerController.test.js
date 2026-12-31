'use strict';
// Runner mapping for the named test default/modules/module.observerController.js:
// the pre-commit runner resolves named source tests to
// test/<source path>.test.js and executes that file with Node.
// This mirror runs the shared PWR_OPERATE_OBSERVER regression harness,
// which covers both the operator cast and the observer range lift.
require('../../operateObserver.test.js');
