'use strict';
// Heap-reset survival for ColonyProfile. Loads module.colonyProfile.js fresh
// (simulating a cold heap) while keeping Memory and room.memory, and counts
// Game.map.describeExits calls (minHostileHops) to detect a full computeProfiles().

const path = require('path');
const Module = require('module');

const MOD_PATH = path.join(__dirname, '..', 'default', 'modules', 'module.colonyProfile.js');
const ROOM_NAMES = ['E1N1', 'E2N1', 'E3N1'];
const WORLD = {E1N1: {x: 1, y: 1}, E2N1: {x: 2, y: 1}, E3N1: {x: 3, y: 1}};

let failed = 0;
let describeCalls = 0;

function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const stubHc = {roomNameToWorld: (n) => (WORLD[n] ? {x: WORLD[n].x, y: WORLD[n].y} : null)};
const stubProfiler = {registerObject() {}, registerFN: (fn) => fn};

const origLoad = Module._load;
Module._load = function (request) {
    if (request === 'hcUtils') return stubHc;
    if (request === 'tools.profiler') return stubProfiler;
    return origLoad.apply(this, arguments);
};

global.CREEP_LIFE_TIME = 1500;
global.STORAGE_CAPACITY = 1000000;
global.RESOURCE_ENERGY = 'energy';
global.constructionCost = () => 1000;
global.Game = {
    time: 100,
    rooms: {},
    map: {
        describeExits: () => {
            describeCalls++;
            return {};
        },
    },
};
global.Memory = {};

function makeRoom(name, level) {
    return {
        name,
        level,
        controller: {my: true, level, progress: 0, progressTotal: 1},
        terminal: null,
        labs: [],
        memory: {},
        spawns: [],
    };
}

function setRooms(names) {
    global.Game.rooms = {};
    names.forEach((n) => {
        global.Game.rooms[n] = makeRoom(n, 6);
    });
}

function setup(time) {
    global.MY_ROOMS = ROOM_NAMES.slice();
    global.Game.time = time;
    setRooms(ROOM_NAMES);
    global.Memory = {};
    describeCalls = 0;
}

function loadFreshModule() {
    delete require.cache[require.resolve(MOD_PATH)];
    return require(MOD_PATH);
}

function roleMap(profiles) {
    const out = {};
    ROOM_NAMES.forEach((n) => {
        out[n] = profiles[n] && profiles[n].role;
    });
    return out;
}

function testColdBootComputesAndStamps() {
    setup(100);
    const mod = loadFreshModule();
    const profiles = mod.refreshColonyProfiles();
    assert(describeCalls > 0, 'first boot with no stamp runs the full compute');
    assert(!!Memory._colonyProfileStamp, 'full compute writes a Memory stamp');
    assert(Memory._colonyProfileStamp.computedAt === 100, 'stamp records computedAt');
    assert(Memory._colonyProfileStamp.roomKey === 'E1N1,E2N1,E3N1', 'stamp records the owned-room key');
    assert(profiles.E2N1 && profiles.E2N1.role === 'core', 'interior room is core');
    assert(profiles.E1N1 && profiles.E1N1.role === 'frontier', 'hull room is frontier');
}

function testHeapResetReusesStampAndPersistedRows() {
    setup(100);
    const before = roleMap(loadFreshModule().refreshColonyProfiles());
    Game.time = 110;
    describeCalls = 0;
    const mod = loadFreshModule();
    const after = mod.refreshColonyProfiles();
    assert(describeCalls === 0, 'heap reset with valid stamp does not run computeProfiles/describeExits');
    assert(JSON.stringify(roleMap(after)) === JSON.stringify(before), 'roles unchanged across heap reset');
    assert(mod.getColonyRole('E1N1') === 'frontier', 'rehydrated role is still served');
}

function testHeapResetSameTickNoRecompute() {
    setup(100);
    loadFreshModule().refreshColonyProfiles();
    Game.time = 110;
    describeCalls = 0;
    const mod = loadFreshModule();
    mod.refreshColonyProfiles();
    mod.refreshColonyProfiles();
    assert(describeCalls === 0, 'repeat call on the same tick after rehydrate stays cached');
}

function testExpiredTtlRecomputes() {
    setup(100);
    loadFreshModule().refreshColonyProfiles();
    Game.time = 150;
    describeCalls = 0;
    loadFreshModule().refreshColonyProfiles();
    assert(describeCalls > 0, 'expired 50-tick TTL after heap reset recomputes');
}

function testChangedRoomKeyRecomputes() {
    setup(100);
    loadFreshModule().refreshColonyProfiles();
    Game.time = 110;
    global.MY_ROOMS = ['E1N1', 'E2N1'];
    describeCalls = 0;
    loadFreshModule().refreshColonyProfiles();
    global.MY_ROOMS = ROOM_NAMES.slice();
    assert(describeCalls > 0, 'changed owned-room key after heap reset recomputes');
}

function testForceRecomputes() {
    setup(100);
    loadFreshModule().refreshColonyProfiles();
    Game.time = 110;
    describeCalls = 0;
    loadFreshModule().refreshColonyProfiles(true);
    assert(describeCalls > 0, 'force=true after heap reset recomputes');
}

function testMissingStampRecomputes() {
    setup(100);
    loadFreshModule().refreshColonyProfiles();
    delete Memory._colonyProfileStamp;
    Game.time = 110;
    describeCalls = 0;
    loadFreshModule().refreshColonyProfiles();
    assert(describeCalls > 0, 'missing stamp after heap reset recomputes');
}

function testMissingPersistedRowRecomputes() {
    setup(100);
    loadFreshModule().refreshColonyProfiles();
    delete Game.rooms.E2N1.memory.colonyProfile;
    Game.time = 110;
    describeCalls = 0;
    loadFreshModule().refreshColonyProfiles();
    assert(describeCalls > 0, 'missing persisted room row falls back to full compute');
}

function testIntactHeapSameTickPath() {
    setup(100);
    const mod = loadFreshModule();
    mod.refreshColonyProfiles();
    describeCalls = 0;
    mod.refreshColonyProfiles();
    assert(describeCalls === 0, 'intact heap same-tick path does not recompute');
}

function testIntactHeapTtlPath() {
    setup(100);
    const mod = loadFreshModule();
    mod.refreshColonyProfiles();
    Game.time = 120;
    describeCalls = 0;
    mod.refreshColonyProfiles();
    assert(describeCalls === 0, 'intact heap 50-tick TTL path does not recompute');
}

const tests = [
    testColdBootComputesAndStamps,
    testHeapResetReusesStampAndPersistedRows,
    testHeapResetSameTickNoRecompute,
    testExpiredTtlRecomputes,
    testChangedRoomKeyRecomputes,
    testForceRecomputes,
    testMissingStampRecomputes,
    testMissingPersistedRowRecomputes,
    testIntactHeapSameTickPath,
    testIntactHeapTtlPath,
];

for (const t of tests) {
    try {
        t();
    } catch (e) {
        failed++;
        console.error('FAIL ' + t.name + ': ' + e.message);
    }
}

Module._load = origLoad;

if (failed) {
    console.error(failed + ' assertion(s) failed');
    process.exitCode = 1;
} else {
    console.log('colprofile-survive-harness: all assertions passed');
}
