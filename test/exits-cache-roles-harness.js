'use strict';

// Behavioral harness for exrole1: blockedLocations (role.cleaner.js) and
// findRemoteSource (role.drone.js) must route exit lookups through roomExits
// when it is provided, and must fall back to Game.map.describeExits otherwise.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');

const ROOT = path.join(__dirname, '..');

const EXITS = {
    W0N1: {1: 'W1N1', 3: 'E0N2'},
    W1N1: {1: 'W1N2'},
    E0N2: {5: 'W0N1'},
};

const INTEL_FIXTURE = {
    W1N1: {sources: 2},
    E0N2: {},
};

let describeCalls = [];
let roomExitCalls = [];
let findToCalls = [];

function installGlobals(withRoomExits) {
    describeCalls = [];
    roomExitCalls = [];
    findToCalls = [];

    global.Game = {
        time: 100,
        map: {
            describeExits(name) {
                describeCalls.push(name);
                return EXITS[name] || null;
            },
        },
    };
    global.MY_USERNAME = 'me';
    global.INTEL = JSON.parse(JSON.stringify(INTEL_FIXTURE));
    global.WORK = 'work';
    global.MOVE = 'move';
    global.ERR_NO_PATH = -2;
    global._ = {
        filter(collection, pred) {
            return Object.values(collection || {}).filter(pred);
        },
        sample(arr) {
            return arr[0];
        },
        min(arr, fn) {
            let best;
            let bestScore = Infinity;
            for (const item of arr) {
                const score = fn(item);
                if (score < bestScore) {
                    bestScore = score;
                    best = item;
                }
            }
            return best;
        },
    };

    if (withRoomExits) {
        global.roomExits = function (name) {
            roomExitCalls.push(name);
            return EXITS[name] || null;
        };
    } else {
        delete global.roomExits;
    }
}

// Loads a role file and exposes the named internals for direct testing.
function loadRole(relPath, stubs, internals) {
    const file = path.join(ROOT, relPath);
    const src = fs.readFileSync(file, 'utf8')
        + '\nmodule.exports.__test = {' + internals.join(', ') + '};\n';
    const mod = new Module(file, null);
    mod.filename = file;
    mod.paths = Module._nodeModulePaths(path.dirname(file));

    const origLoad = Module._load;
    Module._load = function (request) {
        if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
        return origLoad.apply(this, arguments);
    };
    try {
        mod._compile(src, file);
    } finally {
        Module._load = origLoad;
    }
    return mod.exports;
}

const profilerStub = {registerClass() {}, registerFN: (fn) => fn};

function loadCleaner() {
    return loadRole('default/roles/role.cleaner.js', {
        'tools.profiler': profilerStub,
        lootValue: {storeLootScore: () => 0},
    }, ['blockedLocations', 'RoleCleaner']);
}

function loadDrone() {
    return loadRole('default/roles/role.drone.js', {
        'tools.profiler': profilerStub,
        'module.expansion': {},
        bodyHelpers: {},
        spawnFlow: {},
        hcAuxiliaryOps: {rebuildIsSafe: () => true, rebuildWaitForGuard: () => false},
    }, ['findRemoteSource']);
}

function makeCleanerRoom() {
    return {
        name: 'W0N1',
        sources: [],
        controller: null,
        findExitTo(to) {
            findToCalls.push(to);
            return global.ERR_NO_PATH;
        },
        find() {
            return [];
        },
    };
}

function runBlockedLocations(withRoomExits) {
    installGlobals(withRoomExits);
    const mod = loadCleaner();
    const creep = {memory: {}, room: makeCleanerRoom()};
    const result = mod.__test.blockedLocations(creep);
    return {
        result,
        notBlocked: creep.memory.notBlocked,
        describeCalls: describeCalls.slice(),
        roomExitCalls: roomExitCalls.slice(),
        findToCalls: findToCalls.slice(),
    };
}

function runFindRemoteSource(withRoomExits) {
    installGlobals(withRoomExits);
    const mod = loadDrone();
    const creep = {pos: {roomName: 'W0N1'}, memory: {}};
    const ret = mod.__test.findRemoteSource(creep);
    return {
        ret,
        remoteMining: creep.memory.remoteMining,
        describeCalls: describeCalls.slice(),
        roomExitCalls: roomExitCalls.slice(),
    };
}

// blockedLocations: roomExits provided -> used, describeExits not called.
const cleanerCached = runBlockedLocations(true);
assert.strictEqual(cleanerCached.describeCalls.length, 0,
    'blockedLocations must not call Game.map.describeExits when roomExits is provided');
assert.ok(cleanerCached.roomExitCalls.includes('W0N1'),
    'blockedLocations must resolve the room exits through roomExits');

// blockedLocations: roomExits absent -> describeExits fallback still used.
const cleanerRaw = runBlockedLocations(false);
assert.ok(cleanerRaw.describeCalls.includes('W0N1'),
    'blockedLocations must fall back to Game.map.describeExits when roomExits is absent');
assert.strictEqual(cleanerRaw.roomExitCalls.length, 0,
    'blockedLocations must not touch roomExits when it is absent');

// blockedLocations: results unchanged across both lookup paths.
assert.deepStrictEqual(cleanerCached.findToCalls, cleanerRaw.findToCalls,
    'blockedLocations must scan the same exit rooms on both lookup paths');
assert.strictEqual(cleanerCached.result, undefined,
    'blockedLocations returns undefined when no blocked structures are found (cached path)');
assert.strictEqual(cleanerRaw.result, undefined,
    'blockedLocations returns undefined when no blocked structures are found (raw path)');
assert.strictEqual(cleanerCached.notBlocked, true,
    'blockedLocations marks the creep notBlocked after a clean scan (cached path)');
assert.strictEqual(cleanerRaw.notBlocked, true,
    'blockedLocations marks the creep notBlocked after a clean scan (raw path)');

// findRemoteSource: roomExits provided -> used, describeExits not called.
const droneCached = runFindRemoteSource(true);
assert.strictEqual(droneCached.describeCalls.length, 0,
    'findRemoteSource must not call Game.map.describeExits when roomExits is provided');
assert.ok(droneCached.roomExitCalls.includes('W0N1'),
    'findRemoteSource must resolve the room exits through roomExits');

// findRemoteSource: roomExits absent -> describeExits fallback still used.
const droneRaw = runFindRemoteSource(false);
assert.ok(droneRaw.describeCalls.includes('W0N1'),
    'findRemoteSource must fall back to Game.map.describeExits when roomExits is absent');

// findRemoteSource: results unchanged. Only W1N1 has sources and no owner.
assert.strictEqual(droneCached.ret, true, 'findRemoteSource returns true when an adjacent remote qualifies (cached path)');
assert.strictEqual(droneRaw.ret, true, 'findRemoteSource returns true when an adjacent remote qualifies (raw path)');
assert.strictEqual(droneCached.remoteMining, 'W1N1', 'findRemoteSource picks the qualifying adjacent room (cached path)');
assert.strictEqual(droneRaw.remoteMining, 'W1N1', 'findRemoteSource picks the qualifying adjacent room (raw path)');

delete global.roomExits;
console.log('exits-cache-roles-harness: all assertions passed');
