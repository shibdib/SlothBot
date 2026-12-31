'use strict';

/*
 * Regression harness for the threat and remote fields in segment 30 (module.grafana).
 *
 * Loads the real module.grafana, module.towerController and module.creepFault
 * with stubbed dependencies, then checks:
 *   - rooms.<room>.invaderCreeps / playerHostiles / keeperCreeps / towerActions
 *   - empire.hostiles totals (with roomsWithPlayers)
 *   - empire.creepFaults / creepFaultsParked
 *   - empire.remotesParked / remotesSkipped / remotesHeld / remoteHostileRooms
 *   - existing keys are unchanged
 *
 * Run: node test/telemetry-threat-harness.js
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const MODULES_DIR = path.join(__dirname, '..', 'default', 'modules');
// Only these files load for real. Every other require name is a stub or fails
// (grafana wraps optional requires in try/catch).
const REAL_MODULES = ['module.grafana', 'module.towerController', 'module.creepFault'];

const OK = 0;
const ERR_NOT_IN_RANGE = -9;

const EXISTING_TOP_KEYS = [
    'time', 'credits', 'pixels', 'cpu', 'gcl', 'gpl', 'market', 'empire', 'rooms',
    'remotes', 'combat', 'events', 'trade', 'allies', 'requests', 'pixelGen', 'spawnSkips',
];

const NEW_ROOM_KEYS = ['invaderCreeps', 'playerHostiles', 'keeperCreeps', 'towerActions'];
const NEW_EMPIRE_KEYS = [
    'creepFaults', 'creepFaultsParked', 'remotesParked', 'remotesSkipped',
    'remotesHeld', 'remoteHostileRooms',
];
const NEW_HOSTILE_KEYS = ['invader', 'player', 'keeper', 'roomsWithPlayers'];

function assertNumericKeys(record, keys, label) {
    assert.ok(record, `${label} missing`);
    for (const key of keys) {
        assert.strictEqual(typeof record[key], 'number', `${label}.${key} must be numeric`);
        assert.ok(isFinite(record[key]), `${label}.${key} must be finite`);
    }
}

const util = {
    num: (v) => (typeof v === 'number' && isFinite(v) ? v : 0),
    round1: (v) => Math.round((typeof v === 'number' && isFinite(v) ? v : 0) * 10) / 10,
    round4: (v) => Math.round((typeof v === 'number' && isFinite(v) ? v : 0) * 10000) / 10000,
    keyName: (k) => String(k).replace(/[^A-Za-z0-9_]/g, '_'),
    memG: () => ({}),
    segmentId: () => 30,
    countKeys: (o) => (o ? Object.keys(o).length : 0),
    segMiss: () => {},
};

function installGlobals(time) {
    Object.assign(global, {
        OK,
        ERR_NOT_IN_RANGE,
        RESOURCE_ENERGY: 'energy',
        RESOURCE_POWER: 'power',
        STRUCTURE_SPAWN: 'spawn',
        STRUCTURE_TOWER: 'tower',
        STRUCTURE_STORAGE: 'storage',
        STRUCTURE_TERMINAL: 'terminal',
        STRUCTURE_LAB: 'lab',
        STRUCTURE_NUKER: 'nuker',
        STRUCTURE_FACTORY: 'factory',
        STRUCTURE_POWER_SPAWN: 'powerSpawn',
        STRUCTURE_RAMPART: 'rampart',
        STRUCTURE_WALL: 'constructedWall',
        ATTACK: 'attack',
        RANGED_ATTACK: 'ranged_attack',
        WORK: 'work',
        CLAIM: 'claim',
        HEAL: 'heal',
        ATTACK_POWER: 30,
        RANGED_ATTACK_POWER: 10,
        HEAL_POWER: 12,
        RANGED_HEAL_POWER: 4,
        TOWER_ENERGY_COST: 10,
        TOWER_POWER_ATTACK: 600,
        TOWER_POWER_HEAL: 400,
        TOWER_POWER_FROM_RANGE: (range, base) => (range <= 5 ? base : base * Math.max(0.25, 1 - 0.75 * (range - 5) / 15)),
        PWR_OPERATE_TOWER: 'operateTower',
        POWER_INFO: {},
        BOOSTS: {},
        CREEP_LIFE_TIME: 1500,
    });
    // Module-level state that grafana keeps on global survives between cases.
    const keys = [
        '_grafanaWin', '_grafanaPrev', '_grafanaLastSpawn', '_grafanaPixelTicks', '_spawnSkips',
        '_memSer', '_memSample', '_memParse', '_errTotal', '_grafanaDisabledUntil', '_plannerYieldTotal',
    ];
    for (const key of keys) delete global[key];
    global.Game = {
        time,
        cpu: {limit: 20, tickLimit: 500, bucket: 5000, getUsed: () => 0},
        gcl: {level: 1, progress: 0, progressTotal: 1000},
        gpl: {level: 1, progress: 0, progressTotal: 1000},
        rooms: {},
        creeps: {},
    };
    global.Memory = {};
    global.RawMemory = {get: () => '{}', segments: {}};
    global.MY_ROOMS = [];
    global.INTEL = {};
    global.ROOM_REMOTE_TARGETS = {};
    global.MY_USERNAME = 'me';
}

function baseStubs() {
    return {
        'module.grafanaConstants': {
            ROLE_CODE: {}, MAX_SEGMENT: 99000, HEADROOM: 0, MAX_REMOTES: 10,
            TRANSFER_LOG_MAX: 200, TRANSFER_LOG_BYTES: 100000, BOOK_CAP: 50, HEAP_MB: 1048576,
            SPAWN_IDLE_TICKS: 100, PIXEL_HOUR: 3600, DOWNGRADE_WARN: 5000, SAFE_MODE_DURATION: 20000,
            EV_ATTACK: 1, EV_DESTROYED: 2, PHASE_SKIP: [], PHASE_RENAME: {}, MODULE_NAMES: [],
            COLONY_CPU: [], GRAFANA_DISABLE_TICKS: 100, POST_RESET_DEFAULT: 50,
            INFO_FIELDS: [], DIAG_FIELDS: [], EMPIRE_ENERGY_FIELDS: [],
        },
        'module.grafanaUtil': util,
        'module.grafanaTrade': {
            transferSegmentId: () => -1,
            getTransferLog: () => [],
            appendTransfer: () => {},
            writeTransferLog: () => {},
            emitTradeSide: () => ({}),
            processTrades: () => {},
        },
        'module.grafanaMarket': {
            collectMyOrders: () => ({buy: {}, sell: {}}),
            collectCachedPrices: () => ({}),
            collectDealsToday: () => ({}),
            collectAllies: () => ({}),
            collectRequestsOut: () => ({}),
            collectRequestsIn: () => ({}),
        },
        'module.grafanaCombat': {
            hostileCombatParts: (c) => (c && c.body ? c.body.length : 0),
            claimInProgress: () => null,
            claimEtaFor: () => 0,
            claimCandidateCount: () => 0,
            invaderCoreCount: () => 0,
            foldDenial: () => ({n: 0, rooms: {}}),
            collectCombat: () => ({
                ops: 0, auxOps: 0, campaignPhase: 'none', campaignRooms: 0, byType: {}, targets: [],
            }),
        },
        'module.grafanaLabs': {
            collectLabs: () => null,
            collectFactory: () => null,
            collectNuker: () => null,
            collectPowerSpawn: () => null,
            collectBoostGaps: () => ({missing: 0, short: 0}),
            collectBoostsReady: () => ({}),
            topCounts: () => ({}),
        },
        'module.grafanaDiet': {
            diet: (stats) => stats,
            shrink: (stats, json) => json,
        },
        'module.sliceBudget': {
            begin: () => ({
                over: () => false,
                spent: () => 0,
                enter() {},
                leave() {},
                end: () => 0,
                start: 0,
            }),
        },
        'tools.profiler': {registerFN: () => {}},
        'module.energyTracker': {
            snapshot: () => ({income: 0, expense: 0, harvestPot: 0, idleSources: 0, last: null}),
            roomEventLog: () => [],
        },
        hcReadiness: {getEmpireReadiness: () => ({})},
        hcState: {OPERATION_LIMIT: 0, SIEGE_LIMIT: 0, ALLOW_NEW_OPS: false},
        cpuPhases: {
            unlabeled: () => 0,
            phaseDeltas: () => ({deltas: {}}),
            topKeysBySize: () => [],
        },
        'module.memoryPersist': {statsPhase: () => 0},
        'module.cpuWatch': {},
        termState: {},
        remoteCpu: {
            statsFor: (name) => (name === 'W4N1'
                ? null
                : {cpu: 1, energy: 10, energyPerCpu: 10, delivered: 5, decay: 0, net: 5}),
            roleStatsFor: () => null,
            windowStats: () => null,
        },
        remoteBudget: {
            driftFor: () => null,
            skLifePublish: () => null,
            parkSampleFor: () => null,
            stats: () => ({budget: 0, used: 0, yieldPerCPU: 0}),
        },
        spawnFlow: {ENERGY_ACCRUAL_FLOOR: 0, markTowersEngaged: () => {}},
        'module.threatDecay': {readThreat: () => 0},
    };
}

// Loads allow-listed modules from default/modules, sharing one cache per loader.
function makeLoader(stubs) {
    const real = Object.create(null);
    function req(name) {
        if (Object.prototype.hasOwnProperty.call(stubs, name)) return stubs[name];
        if (real[name]) return real[name].exports;
        if (REAL_MODULES.indexOf(name) === -1) throw new Error(`Cannot find module '${name}'`);
        const mod = {exports: {}};
        real[name] = mod;
        const src = fs.readFileSync(path.join(MODULES_DIR, `${name}.js`), 'utf8');
        new Function('require', 'module', 'exports', src)(req, mod, mod.exports);
        return mod.exports;
    }
    return req;
}

function buildWorld(time) {
    installGlobals(time);
    const req = makeLoader(baseStubs());
    return {req, grafana: req('module.grafana')};
}

function makePos(x, y) {
    return {
        x,
        y,
        getRangeTo(target) {
            const p = target.pos || target;
            return Math.max(Math.abs(this.x - p.x), Math.abs(this.y - p.y));
        },
    };
}

function makeHostile(id, username, x, y, hits, body) {
    return {
        id,
        owner: {username},
        pos: makePos(x, y),
        hits,
        hitsMax: hits,
        body: body || [{type: 'move', hits: 100}],
    };
}

function makeTower(x, y, result) {
    return {
        id: `tower-${x}-${y}`,
        structureType: 'tower',
        pos: makePos(x, y),
        store: {energy: 1000},
        effects: [],
        attackCalls: 0,
        isActive() {
            return true;
        },
        attack() {
            this.attackCalls++;
            return result;
        },
        heal() {
            return OK;
        },
        repair() {
            return OK;
        },
    };
}

function makeRoom(name, opts) {
    const o = opts || {};
    const room = {
        name,
        memory: {},
        controller: {my: true, level: 3, progress: 100, progressTotal: 1000, safeMode: 0, ticksToDowngrade: 20000},
        hostileCreeps: o.hostiles || [],
        friendlyCreeps: [],
        myCreeps: [],
        towers: o.towers || [],
        spawns: [],
        labs: [],
        ramparts: [],
        containers: [],
        roads: [],
        structures: [],
        constructionSites: [],
        droppedEnergy: [],
        nukes: [],
        energyAvailable: 300,
        energyCapacityAvailable: 300,
        energyState: 2,
        getEventLog: () => [],
    };
    for (const t of room.towers) t.room = room;
    global.Game.rooms[name] = room;
    return room;
}

/** Owned rooms W1N1 and W5N5. Remotes W2N1 (held, threat), W3N1 (skipped), W4N1 (no stats). */
function testHostileSplitAndRemoteCounts() {
    const w = buildWorld(1001);
    global.MY_ROOMS = ['W1N1', 'W5N5'];
    global.ROOM_REMOTE_TARGETS = {
        W1N1: [{room: 'W2N1'}, {room: 'W3N1'}, {room: 'W4N1'}],
        W5N5: [],
    };
    global.INTEL = {W2N1: {threatLevel: 2}, W3N1: {threatLevel: 0}};
    global.Memory._remoteBudget = {skip: {W3N1: 'budget'}, rooms: ['W2N1']};

    makeRoom('W1N1', {
        hostiles: [
            makeHostile('h-invader', 'Invader', 25, 25, 500),
            makeHostile('h-bob-1', 'Bob', 10, 10, 300),
            makeHostile('h-bob-2', 'Bob', 11, 10, 300),
            makeHostile('h-keeper', 'Source Keeper', 30, 30, 5000),
        ],
    });
    makeRoom('W5N5', {hostiles: [makeHostile('h-invader-2', 'Invader', 20, 20, 500)]});

    const stats = w.grafana.collect();

    const w1 = stats.rooms.W1N1;
    assert.strictEqual(w1.invaderCreeps, 1);
    assert.strictEqual(w1.playerHostiles, 2);
    assert.strictEqual(w1.keeperCreeps, 1);
    assert.strictEqual(w1.towerActions, 0);
    assert.strictEqual(w1.hostileOwner, 1);

    const w5 = stats.rooms.W5N5;
    assert.strictEqual(w5.invaderCreeps, 1);
    assert.strictEqual(w5.playerHostiles, 0);
    assert.strictEqual(w5.keeperCreeps, 0);
    assert.strictEqual(w5.towerActions, 0);
    assert.strictEqual(w5.hostileOwner, 0);

    assertNumericKeys(w1, NEW_ROOM_KEYS, 'rooms.W1N1');
    assertNumericKeys(w5, NEW_ROOM_KEYS, 'rooms.W5N5');
    assertNumericKeys(stats.empire, NEW_EMPIRE_KEYS, 'empire');
    assert.deepStrictEqual(stats.empire.hostiles, {invader: 2, player: 2, keeper: 1, roomsWithPlayers: 1});
    assertNumericKeys(stats.empire.hostiles, NEW_HOSTILE_KEYS, 'empire.hostiles');

    assert.strictEqual(stats.empire.creepFaults, 0);
    assert.strictEqual(stats.empire.creepFaultsParked, 0);

    assert.strictEqual(stats.empire.remotesParked, 2);
    assert.strictEqual(stats.empire.remotesSkipped, 1);
    assert.strictEqual(stats.empire.remotesHeld, 1);
    assert.strictEqual(stats.empire.remoteHostileRooms, 1);
    assert.strictEqual(stats.remotes.W2N1.held, 1);
    assert.strictEqual(stats.remotes.W2N1.parked, undefined);
    assert.strictEqual(stats.remotes.W3N1.parked, 1);
    assert.strictEqual(stats.remotes.W4N1.parked, 1);

    // Existing keys are unchanged.
    for (const key of EXISTING_TOP_KEYS) {
        assert.ok(key in stats, `missing top-level key ${key}`);
    }
    assert.strictEqual(stats.empire.rooms, 2);
    assert.strictEqual(typeof w1.energyAvailable, 'number');
    assert.strictEqual(typeof w1.role, 'number');
}

/** Only OK tower actions count toward towerActions. The counter resets on read. */
function testTowerOkActionsOnly() {
    const w = buildWorld(1001);
    global.MY_ROOMS = ['W1N1', 'W5N5'];
    global.ROOM_REMOTE_TARGETS = {W1N1: [], W5N5: []};

    const okTower = makeTower(25, 28, OK);
    const failTower = makeTower(25, 28, ERR_NOT_IN_RANGE);
    makeRoom('W1N1', {
        towers: [okTower],
        hostiles: [makeHostile('h-a', 'Invader', 25, 25, 500, [{type: 'attack', hits: 100}])],
    });
    makeRoom('W5N5', {
        towers: [failTower],
        hostiles: [makeHostile('h-b', 'Invader', 25, 25, 500, [{type: 'attack', hits: 100}])],
    });

    const tower = w.req('module.towerController');
    tower.towerController(global.Game.rooms.W1N1);
    tower.towerController(global.Game.rooms.W5N5);

    assert.strictEqual(okTower.attackCalls, 1);
    assert.strictEqual(failTower.attackCalls, 1);
    // A failed shot must not mark the room engaged: fireKillShots only
    // counts shots the engine accepted (OK), matching towerActions.
    assert.strictEqual(global.Game.rooms.W1N1._towersEngaged, true);
    assert.strictEqual(global.Game.rooms.W5N5._towersEngaged, undefined);

    const stats = w.grafana.collect();
    assert.strictEqual(stats.rooms.W1N1.towerActions, 1);
    assert.strictEqual(stats.rooms.W5N5.towerActions, 0);
    assert.strictEqual(stats.rooms.W1N1.invaderCreeps, 1);
    assert.strictEqual(stats.empire.hostiles.invader, 2);

    // Read-and-clear: the next write window starts at zero.
    const again = w.grafana.collect();
    assert.strictEqual(again.rooms.W1N1.towerActions, 0);
}

/** Ten thrown ticks park the creep. Grafana reports the thrown count and the parked count. */
function testCreepFaultsAndParkedCount() {
    const w = buildWorld(100);
    global.MY_ROOMS = ['W1N1'];
    makeRoom('W1N1');

    const creep = {name: 'builder-1', room: {name: 'W1N1'}, memory: {role: 'builder'}};
    const faults = w.req('module.creepFault');
    let last = null;
    for (let i = 0; i < 10; i++) {
        last = faults.handleCreepFault(creep, new Error('boom'));
    }
    assert.strictEqual(last.skip, true);
    assert.strictEqual(last.parks, 1);

    const first = w.grafana.collect();
    assert.strictEqual(first.empire.creepFaults, 10);
    assert.strictEqual(first.empire.creepFaultsParked, 1);

    const second = w.grafana.collect();
    assert.strictEqual(second.empire.creepFaults, 0);
    assert.strictEqual(second.empire.creepFaultsParked, 1);
    // countParked() with no tick defaults to Game.time (still 100 here).
    assert.strictEqual(faults.countParked(), 1);

    global.Game.time = 200;
    const later = w.grafana.collect();
    assert.strictEqual(later.empire.creepFaultsParked, 0);
}

function testEmptyTelemetryKeys() {
    const w = buildWorld(2000);
    global.MY_ROOMS = ['W1N1'];
    makeRoom('W1N1');

    const stats = w.grafana.collect();
    assertNumericKeys(stats.rooms.W1N1, NEW_ROOM_KEYS, 'rooms.W1N1');
    assertNumericKeys(stats.empire, NEW_EMPIRE_KEYS, 'empire');
    assertNumericKeys(stats.empire.hostiles, NEW_HOSTILE_KEYS, 'empire.hostiles');
    assert.deepStrictEqual(stats.empire.hostiles, {
        invader: 0, player: 0, keeper: 0, roomsWithPlayers: 0,
    });
    assert.strictEqual(stats.empire.remotesParked, 0);
    assert.strictEqual(stats.empire.remotesSkipped, 0);
    assert.strictEqual(stats.empire.remotesHeld, 0);
    assert.strictEqual(stats.empire.remoteHostileRooms, 0);
    assert.ok(JSON.stringify(stats).length < 99000);
}

const cases = [
    ['hostile split, remote counts, and existing keys', testHostileSplitAndRemoteCounts],
    ['tower OK actions only', testTowerOkActionsOnly],
    ['creep faults and parked count', testCreepFaultsAndParkedCount],
    ['empty telemetry keeps numeric zero keys', testEmptyTelemetryKeys],
];

let failures = 0;
for (const [title, run] of cases) {
    try {
        run();
        console.log(`ok - ${title}`);
    } catch (e) {
        failures++;
        console.error(`not ok - ${title}`);
        console.error((e && e.stack) || e);
    }
}

if (failures) {
    console.error(`${failures} telemetry threat case(s) failed`);
    process.exitCode = 1;
} else {
    console.log('telemetry threat harness: all passed');
}
