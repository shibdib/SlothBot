/*
 * Shared flat-name resolver: bare Screeps ids resolve to default/ recursively by basename,
 * and Node builtins / relative requires are unchanged.
 * Run: node test/screeps-resolve-harness.js
 */
'use strict';

const path = require('path');
const fs = require('fs');
const assert = require('assert');
const resolver = require('./screeps-resolve');

let failed = 0;
function check(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const persistPath = resolver.resolve('module.memoryPersist');
check(!!persistPath, 'module.memoryPersist maps to a default/ file');
check(persistPath && persistPath.endsWith('module.memoryPersist.js'),
    'module.memoryPersist maps to module.memoryPersist.js, got ' + persistPath);
check(persistPath && persistPath.indexOf(path.sep + 'default' + path.sep) !== -1,
    'mapped path is under default/');

const creepPath = require.resolve('prototype.creep');
check(creepPath.endsWith('prototype.creep.js'),
    'require.resolve(prototype.creep) finds prototype.creep.js, got ' + creepPath);

const fsResolved = require.resolve('fs');
check(fsResolved === 'fs' || !fsResolved.includes(path.sep + 'default' + path.sep),
    'require(fs) is not hijacked to default/, got ' + fsResolved);

const moduleResolved = require.resolve('module');
check(moduleResolved === 'module' || !moduleResolved.includes(path.sep + 'default' + path.sep),
    'require(module) is not hijacked to default/, got ' + moduleResolved);

const missing = resolver.resolve('thisModuleDoesNotExist' + Date.now());
check(missing == null, 'unknown ids return null from resolve()');

check(fs.existsSync(resolver.root), 'resolver.root exists');

if (failed) {
    console.log(failed + ' failed');
    process.exit(1);
}
console.log('ok');
