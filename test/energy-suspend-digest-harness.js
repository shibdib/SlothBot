'use strict';
/*
 * Behavioral harness for expected-suspension tokens in the energy digest.
 * Loads module.energyTracker.js with stubbed dependencies and asserts on remoteLeakReason().
 */
const path = require('path');
const Module = require('module');

let failed = 0;
let passed = 0;

function assert(cond, msg) {
    if (cond) {
        passed++;
    } else {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const ledgerDrops = Object.create(null);
const suspendedRooms = Object.create(null);
const invaderRooms = Object.create(null);

const stubs = {
    'tools.profiler': {registerObject: function () {}},
    'module.remoteLedger': {
        isDropped: function (n) { return ledgerDrops[n] === true; },
    },
    'remoteMining': {
        remoteEconomySuspended: function (n) { return suspendedRooms[n] === true; },
        invaderOwnsController: function (n) { return invaderRooms[n] === true; },
        remoteCombatBlocksMining: function () { return false; },
    },
};

const origLoad = Module._load;
Module._load = function (request) {
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
    return origLoad.apply(this, arguments);
};

const tracker = require(path.join(__dirname, '..', 'default', 'modules', 'module.energyTracker.js'));
const remoteLeakReason = tracker.remoteLeakReason;

function setup(time, memory) {
    global.Game = {time: time, rooms: {}};
    global.Memory = memory || {};
    global.INTEL = {};
    global.MY_USERNAME = 'Bob';
    global.MY_ROOMS = [];
    for (const k in ledgerDrops) delete ledgerDrops[k];
    for (const k in suspendedRooms) delete suspendedRooms[k];
    for (const k in invaderRooms) delete invaderRooms[k];
}

function tokensOf(reason) {
    return reason.length ? reason.split(' ') : [];
}

// 1. Quiet room with only rm0 rh0 and no income: no expected-suspension tokens.
setup(8590944, {});
const quiet = remoteLeakReason('E35S14', {});
const quietTokens = tokensOf(quiet);
assert(quietTokens.indexOf('rm0') !== -1, 'quiet room keeps rm0 token: ' + quiet);
assert(quietTokens.indexOf('cd') === -1, 'quiet room does not gain cd: ' + quiet);
assert(quietTokens.indexOf('ld') === -1, 'quiet room does not gain ld: ' + quiet);
assert(quietTokens.indexOf('nss') === -1, 'quiet room does not gain nss: ' + quiet);

// 2. Active _cpuDrop emits cd.
setup(8590944, {_cpuDrop: {E35S14: 8592261}});
const cdActive = tokensOf(remoteLeakReason('E35S14', {}));
assert(cdActive.indexOf('cd') !== -1, 'active _cpuDrop emits cd');

// 2b. Expired _cpuDrop does not emit cd.
setup(8593000, {_cpuDrop: {E35S14: 8592261}});
const cdExpired = tokensOf(remoteLeakReason('E35S14', {}));
assert(cdExpired.indexOf('cd') === -1, 'expired _cpuDrop does not emit cd');

// 3. Ledger-dropped room emits ld and not nss.
setup(8590944, {});
ledgerDrops.E54S16 = true;
suspendedRooms.E54S16 = true;
const ldTokens = tokensOf(remoteLeakReason('E54S16', {}));
assert(ldTokens.indexOf('ld') !== -1, 'ledger-dropped room emits ld');
assert(ldTokens.indexOf('nss') === -1, 'ledger-dropped room does not also emit nss');

// 4. Neighbor-stronghold room emits nss and not ld.
setup(8590944, {});
suspendedRooms.E35S16 = true;
const nssTokens = tokensOf(remoteLeakReason('E35S16', {}));
assert(nssTokens.indexOf('nss') !== -1, 'neighbor-stronghold room emits nss');
assert(nssTokens.indexOf('ld') === -1, 'neighbor-stronghold room does not emit ld');

// 5. Invader-owned controller is not an expected neighbor suspension.
setup(8590944, {});
suspendedRooms.E36S16 = true;
invaderRooms.E36S16 = true;
const invaderTokens = tokensOf(remoteLeakReason('E36S16', {}));
assert(invaderTokens.indexOf('nss') === -1, 'Invader-owned room does not emit nss');

// 6. cd beside dropped energy d3.6k: the reason alone carries no dropped-energy token,
//    and the composed digest line still shows d3.6k as its own word.
setup(8590944, {_cpuDrop: {E35S14: 8592261}});
const cdReason = remoteLeakReason('E35S14', {});
assert(!/(^|\s)d\d/.test(cdReason), 'suspension reason never matches dropped-energy pattern: ' + cdReason);
const composed = 'E35S14 3.6k/4 ' + cdReason + ' d3.6k';
assert(/(^|\s)d\d/.test(composed), 'dropped-energy d3.6k still present beside cd');
assert(tokensOf(composed).indexOf('cd') !== -1, 'cd still a separate token beside d3.6k');

// 7. Tokens are space-separated words with no empty entries.
setup(8590944, {_cpuDrop: {E54S16: 8592261}});
ledgerDrops.E54S16 = true;
suspendedRooms.E54S16 = true;
const multi = remoteLeakReason('E54S16', {});
assert(multi.indexOf('  ') === -1, 'no double spaces in reason: "' + multi + '"');
assert(multi === multi.trim(), 'no leading/trailing space in reason');
assert(tokensOf(multi).every(function (t) { return t.length > 0; }), 'all tokens non-empty');
assert(tokensOf(multi).indexOf('cd') !== -1 && tokensOf(multi).indexOf('ld') !== -1,
    'cd and ld both emitted for a cpu-dropped, ledger-dropped room');

Module._load = origLoad;

console.log('energy-suspend-digest-harness: ' + passed + ' passed, ' + failed + ' failed');
process.exitCode = failed ? 1 : 0;
