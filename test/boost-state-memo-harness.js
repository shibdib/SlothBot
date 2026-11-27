/*
 * Boost state memo: same-tick memo for boost completion (module.boostMemo)
 * and lock memo (module.boostClaim isLocked). Mid-tick writes must be seen.
 * Run: node test/boost-state-memo-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const DIRS = [
    'default',
    'default/modules',
    'default/modules/pathFinder',
    'default/misc',
    'default/roles',
    'default/prototypes',
];

const resolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, parent, isMain, options) {
    if (!request.startsWith('.') && !path.isAbsolute(request)) {
        for (let i = 0; i < DIRS.length; i++) {
            const file = path.join(ROOT, DIRS[i], request + '.js');
            if (fs.existsSync(file)) return file;
        }
    }
    return resolveFilename.call(this, request, parent, isMain, options);
};

let failed = 0;
let passed = 0;
function assert(cond, msg) {
    if (cond) passed++;
    else {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const objects = {};
let lookups = 0;
global.Game = {
    time: 100,
    creeps: {},
    getObjectById(id) {
        lookups++;
        return objects[id] || null;
    },
};
global.Memory = {creeps: {}};

const memo = require(path.join(ROOT, 'default/modules/module.boostMemo.js'));
const claims = require(path.join(ROOT, 'default/modules/module.boostClaim.js'));

// Fake boostClaim: completion is "no pending neededBoosts". Records counts.
function fakeClaim() {
    const api = {
        calls: 0,
        lastCounts: null,
        boostComplete(mem, counts) {
            api.calls++;
            api.lastCounts = counts;
            return !mem.neededBoosts;
        },
    };
    return api;
}

// Body access is counted: each walk reads creep.body once.
function makeCreep(parts) {
    const c = {name: 'c', memory: {}};
    c.walks = 0;
    Object.defineProperty(c, 'body', {
        enumerable: true,
        get() {
            c.walks++;
            return parts;
        },
    });
    return c;
}

// 1. No boost request: first call walks once, same-tick repeat reuses memo.
{
    Game.time = 500;
    const claim = fakeClaim();
    const creep = makeCreep([{type: 'heal'}, {type: 'heal'}, {type: 'move'}]);
    assert(memo.boostComplete(creep, claim) === true, 'a creep with no boost request is complete');
    assert(claim.lastCounts && claim.lastCounts.heal === 2 && claim.lastCounts.move === 1,
        'counts are tallied per part, got ' + JSON.stringify(claim.lastCounts));
    assert(claim.calls === 1 && creep.walks === 1, 'first call walks the body once, walks=' + creep.walks);
    assert(memo.boostComplete(creep, claim) === true, 'a same-tick repeat returns the same result');
    assert(claim.calls === 1 && creep.walks === 1,
        'a same-tick repeat reuses the memo, calls=' + claim.calls + ' walks=' + creep.walks);
}

// 2. Mid-tick writes to neededBoosts / hasBoosted are visible on the next call.
{
    Game.time = 510;
    const claim = fakeClaim();
    const creep = makeCreep([{type: 'heal'}]);
    assert(memo.boostComplete(creep, claim) === true, 'before the write the creep is complete');
    creep.memory.neededBoosts = {boost: 'XLHO2', boostPart: 'heal'};
    assert(memo.boostComplete(creep, claim) === false, 'a mid-tick neededBoosts write is seen');
    assert(claim.calls === 2, 'the write forces a recompute, calls=' + claim.calls);
    assert(creep.walks === 1, 'the body is still walked once this tick, walks=' + creep.walks);
    creep.memory.hasBoosted = ['XLHO2'];
    assert(memo.boostComplete(creep, claim) === false, 'a mid-tick hasBoosted write recomputes');
    creep.memory.neededBoosts = undefined;
    assert(memo.boostComplete(creep, claim) === true, 'clearing neededBoosts mid-tick is visible');
}

// 3. A new tick walks the body again.
{
    Game.time = 520;
    const claim = fakeClaim();
    const creep = makeCreep([{type: 'move'}]);
    memo.boostComplete(creep, claim);
    Game.time = 521;
    memo.boostComplete(creep, claim);
    assert(creep.walks === 2 && claim.calls === 2,
        'a new tick walks and recomputes, walks=' + creep.walks + ' calls=' + claim.calls);
    Game.time = 500;
}

// 4. Lock memo: repeated same-tick isLocked resolves the requestor once.
{
    Game.time = 600;
    lookups = 0;
    const c1 = {id: 'c1', name: 'c1', room: {name: 'W0N1'}, memory: {}};
    objects.c1 = c1;
    Game.creeps.c1 = c1;
    const mem = {neededBoost: 'XLHO2', amount: 300, paused: true, requestors: ['c1'], requested: 1};
    assert(claims.isLocked(mem, 'W0N1') === true, 'a live requestor locks the lab');
    assert(claims.isLocked(mem, 'W0N1') === true, 'a repeat same-tick call agrees');
    assert(claims.isLocked(mem, 'W0N1') === true, 'a third same-tick call agrees');
    assert(lookups === 1, 'three same-tick calls resolve the requestor once, lookups=' + lookups);

    const cleared = claims.release(mem, 'c1', 'c1', 0, true);
    assert(cleared === true && mem.neededBoost === undefined, 'release in the same tick clears the claim');
    assert(claims.isLocked(mem, 'W0N1') === false, 'a same-tick release is visible to isLocked');
}

// 5. Lock memo: adoptClaim in the same tick is visible to isLocked.
{
    Game.time = 601;
    const w1 = {id: 'w1', name: 'w1', room: {name: 'W0N1'}, memory: {}};
    objects.w1 = w1;
    Game.creeps.w1 = w1;
    const mem2 = {neededBoost: 'XGHO2', amount: 30, paused: true};
    assert(claims.isLocked(mem2, 'W0N1') === false, 'a claim with no owners is not locked');
    claims.adoptClaim(mem2, 'w1', 'w1');
    assert(claims.isLocked(mem2, 'W0N1') === true, 'an owner adopted in the same tick locks the lab');
}

if (failed) {
    console.error(failed + ' failed, ' + passed + ' passed');
    process.exit(1);
}
console.log('boost state memo ok (' + passed + ' asserts)');
