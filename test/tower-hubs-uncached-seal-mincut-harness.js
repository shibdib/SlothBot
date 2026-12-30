'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const PLAN_ANCHORS = path.join(__dirname, '..', 'default', 'modules', 'roomPlanner', 'planAnchors.js');
const code = fs.readFileSync(PLAN_ANCHORS, 'utf8');

let failures = 0;
function check(name, fn) {
    try {
        fn();
        console.log('PASS ' + name);
    } catch (e) {
        failures++;
        console.log('FAIL ' + name + ' - ' + ((e && e.message) || e));
        if (e && e.stack) console.log(e.stack);
    }
}
function assert(cond, msg) {
    if (!cond) throw new Error(msg || 'assertion failed');
}
function assertEq(actual, expected, msg) {
    if (actual !== expected) {
        throw new Error((msg || 'not equal') + ': expected ' + expected + ', got ' + actual);
    }
}

function loadAnchors(state, room) {
    function RoomPosition(x, y, roomName) {
        this.x = x;
        this.y = y;
        this.roomName = roomName;
    }
    RoomPosition.prototype.lookFor = function () { return []; };
    RoomPosition.prototype.checkForRampart = function () { return true; };
    RoomPosition.prototype.checkForAllStructure = function () { return null; };
    RoomPosition.prototype.checkForConstructionSites = function () { return null; };

    const terrain = {
        get: function () { return state.terrainWall ? 1 : 0; }
    };
    const game = {
        time: 100,
        cpu: {
            getUsed: function () { return state.cpuUsed; },
            limit: state.cpuLimit,
            tickLimit: 500,
            bucket: 9000
        },
        rooms: {},
        map: {
            getRoomTerrain: function () { return terrain; },
            describeExits: function () { return {}; }
        },
        structures: {},
        constructionSites: {},
        creeps: {},
        spawns: {}
    };
    game.rooms[room.name] = room;

    const geomForStub = function () {
        return {towers: [], labs: [], roads: [], seats: [], squareLinks: [], hubLink: null, core: []};
    };
    const planTemplates = {
        coreTemplate: [],
        bunkerTemplate: [],
        fastfillTemplate: [],
        labTemplate: [],
        labRoadTemplate: [],
        hubLinkOffset: {x: 0, y: 0},
        reservedHubTileKeys: function () { return new Set(); },
        fastfillStampFits: function () { return false; },
        fastfillStampLeavesExits: function () { return false; },
        fastfillStampBlocksCorridor: function () { return false; },
        fastfillStampTrafficOk: function () { return false; },
        fastfillStampKeyPaths: function () { return null; },
        fastfillStampHarvestOk: function () { return false; },
        fastfillLabsFit: function () { return false; },
        fastfillCountOpenExtensions: function () { return 0; },
        fastfillCountHopExtensions: function () { return 0; },
        fastfillFitRotation: function () { return null; },
        fastfillFitStamp: function () { return null; },
        applyFastfillAnchors: function () {},
        geomFor: geomForStub,
        geomForRoom: geomForStub,
        FASTFILL_STANDOFF_CORE: 3,
        FASTFILL_SEAT_OFFSETS: [],
        FASTFILL_BUFFER_OFFSETS: [],
        FASTFILL_ROAD_OFFSETS: [],
        stampForRoom: function () { return []; },
        roomLayoutMode: function () { return 'bunker'; },
        fastfillRotationOf: function () { return 0; },
        fastfillVariantOf: function () { return 0; }
    };
    const planUtils = {
        determineTowerDamage: function () { return 0; },
        isNearAnyMineral: function () { return false; },
        roomMinerals: function () { return []; },
        isAttackRecoveryMode: function () { return false; },
        safeStructureOwner: function () { return 'me'; },
        countRoomConstructionSitesOfType: function () { return 0; },
        countLiveRoomConstructionSitesOfType: function () { return 0; },
        countRoomConstructionSites: function () { return 0; },
        canPlaceConstructionSite: function () { return true; },
        roomConstructionSiteBudget: function () { return 10; },
        globalConstructionSiteBudget: function () { return 10; },
        invalidateRoomConstructionSiteCache: function () {},
        markFreedSiteSlots: function () {}
    };
    const planGeomExtensions = {
        assessHubExtensionCapacity: function () { return {sufficient: true, placeable: 0}; },
        clearDynamicLayoutMemory: function () {},
        countPlaceableBunkerExtensionsAt: function () { return {placeable: 0}; },
        getDynamicSpecialAssignments: function () { return []; },
        provisionalLabCenter: function () { return null; },
        DYNAMIC_EXTENSION_FLOOR: 30,
        roomAccessSpec: function () { return {sources: [], minerals: [], controller: null, exits: {}}; }
    };
    const planDoc = {
        ensurePlan: function () { return null; },
        getPlan: function () { return null; },
        pushFailure: function () {},
        FailureCodes: {
            RCL_GATE: 'rcl-gate',
            PLAN_EMPTY: 'plan-empty',
            TILE_BLOCKED: 'tile-blocked',
            SITE_BUDGET_GLOBAL: 'site-budget-global',
            SITE_BUDGET_ROOM: 'site-budget-room',
            BUDGET_RESERVED_FOR_HIGHER: 'budget-reserved',
            NO_HUB: 'no-hub'
        },
        getHub: function () { return {x: 25, y: 25}; },
        getTowerHubs: function () {
            return state.existingHubs.map(function (h) { return {x: h.x, y: h.y}; });
        },
        getLabHub: function () { return null; },
        getPlanMode: function () { return 'bunker'; },
        isValidHub: function () { return true; },
        syncToLegacy: function () {},
        roomEligibleForFastfill: function () { return false; },
        roomForcedFastfill: function () { return false; },
        rebuildActive: function () { return false; },
        startRebuild: function () {},
        wipePackedLayoutLayers: function () {},
        applyFastfillConvert: function () { return null; },
        selectFreshPlanMode: function () { return {mode: 'bunker'}; },
        hasHub: function () { return true; }
    };
    const siteBudget = {
        request: function () { return {allowed: 1}; },
        tryPlace: function () { return {ok: true, result: 0}; }
    };
    const planState = {
        plannerShouldStop: function () { return state.plannerShouldStop; },
        canAffordMinCut: function () { return state.canAffordMinCut; },
        cpuBudgetExhausted: function () { return false; },
        noteHeavySolve: function () {},
        constructionLayoutRun: function () { return false; },
        plannerCpuSpent: function () { return 0; },
        PLANNER_TICK_BUDGET: 5,
        enterPlannerUnit: function () {}
    };
    const planLabs = {
        LAB_CPU_RESERVE: 60,
        variantsForBoost: function () { return []; },
        variantsForPair: function () { return []; },
        candFromTiles: function () { return null; },
        sortCandidates: function () {},
        unpackCand: function () { return []; },
        labClearPre: function () {},
        labSnapshotReady: function () { return false; },
        labLayersFinger: function () { return ''; },
        trialPack: function () { return {}; },
        trialFails: function () { return 0; },
        labBudgetAllow: function () { return true; },
        labBudgetNote: function () { return {attempts: 0}; },
        labPlanQuiet: function () { return true; },
        labFreezePre: function () { return true; },
        labPreFails: function () { return 0; },
        scoreFlood: function () { return {path: 0}; }
    };
    const planGeomRamparts = {
        templateStampRadius: function () { return 5; },
        PERIMETER_PLAN_REV: 1,
        roomAllowsBunkerPerimeter: function () { return true; },
        getPerimeterSpots: function () { return []; },
        countOpenStampRing: function () { return 0; },
        countOpenExitSectors: function () { return 1; },
        getDynamicExtensionProtectTiles: function () { return []; },
        invalidateRampartSpots: function () {},
        computeMinCutSpots: function () { return []; }
    };
    const planRamparts = {
        recalculateRampartsForRoom: function (roomArg, arg, opts) {
            state.recalcCalls++;
            state.recalcOpts.push(opts || {});
            return {spots: 0};
        }
    };
    function requireStub(name) {
        if (name === 'planTemplates') return planTemplates;
        if (name === 'planAccess') return {
            reservedKeysFromPackedCorridors: function () { return new Set(); },
            towerFillTiles: function () { return []; }
        };
        if (name === 'planUtils') return planUtils;
        if (name === 'planGeomExtensions') return planGeomExtensions;
        if (name === 'planDoc') return planDoc;
        if (name === 'planSiteBudget') return siteBudget;
        if (name === 'planFlag') return {isPlannerShadow: function () { return false; }};
        if (name === 'planState') return planState;
        if (name === 'planLabs') return planLabs;
        if (name === 'planAnchorsDoc') return {
            isValidXY: function (p) { return !!(p && p.x != null && p.y != null); },
            clearLabHubAnchor: function () {}
        };
        if (name === 'planLabSearchBudget') return {
            labSearchBegin: function () {},
            labSearchOver: function () { return true; }
        };
        if (name === 'planGeomRamparts') return planGeomRamparts;
        if (name === 'planRamparts') return planRamparts;
        if (name === 'planRoads') return {mayRemoveBuilt: function () { return true; }};
        if (name === 'planEconomy') return {placeLabs: function () {}};
        return {};
    }

    const sandbox = {
        console: console,
        Game: game,
        Memory: {},
        INTEL: {},
        RoomPosition: RoomPosition,
        require: requireStub,
        module: {exports: {}},
        exports: {},
        log: {a: function () {}, e: function () {}, d: function () {}, i: function () {}},
        STRUCTURE_TOWER: 'tower',
        STRUCTURE_ROAD: 'road',
        STRUCTURE_RAMPART: 'rampart',
        STRUCTURE_EXTENSION: 'extension',
        STRUCTURE_CONTAINER: 'container',
        STRUCTURE_WALL: 'constructedWall',
        STRUCTURE_SPAWN: 'spawn',
        STRUCTURE_LAB: 'lab',
        STRUCTURE_LINK: 'link',
        STRUCTURE_STORAGE: 'storage',
        STRUCTURE_TERMINAL: 'terminal',
        STRUCTURE_FACTORY: 'factory',
        STRUCTURE_NUKER: 'nuker',
        STRUCTURE_OBSERVER: 'observer',
        STRUCTURE_POWER_SPAWN: 'powerSpawn',
        STRUCTURE_POWER_BANK: 'powerBank',
        STRUCTURE_INVADER_CORE: 'invaderCore',
        STRUCTURE_EXTRACTOR: 'extractor',
        TERRAIN_MASK_WALL: 1,
        TERRAIN_MASK_SWAMP: 2,
        FIND_SOURCES: 1,
        FIND_STRUCTURES: 2,
        FIND_MY_STRUCTURES: 3,
        FIND_CONSTRUCTION_SITES: 4,
        FIND_MY_SPAWNS: 5,
        FIND_EXIT_TOP: 6,
        FIND_EXIT_RIGHT: 7,
        FIND_EXIT_BOTTOM: 8,
        FIND_EXIT_LEFT: 9,
        FIND_CREEPS: 10,
        LOOK_STRUCTURES: 'structure',
        LOOK_CONSTRUCTION_SITES: 'site',
        LOOK_RUINS: 'ruin',
        LOOK_CREEPS: 'creep',
        CONTROLLER_STRUCTURES: {tower: {1: 0, 2: 0, 3: 0, 4: 0, 5: 2, 6: 3, 7: 4, 8: 6}},
        OBSTACLE_OBJECT_TYPES: ['spawn', 'extension', 'link', 'constructedWall', 'storage', 'tower', 'observer', 'powerSpawn', 'powerBank', 'lab', 'terminal', 'nuker', 'factory', 'invaderCore'],
        MY_USERNAME: 'me',
        OK: 0,
        ROOM_RAMPART_SPOTS: {}
    };
    sandbox.exports = sandbox.module.exports;
    sandbox.global = sandbox;
    vm.runInNewContext(code, sandbox, {filename: 'planAnchors.js'});
    return sandbox.module.exports;
}

function makeRoom(memoryOverrides) {
    const memory = {
        towerLayoutVersion: 1,
        towerSealLocked: 1,
        towerSealKey: '5:25:25',
        towerSealRev: 1,
        perimeterPlanRev: 1
    };
    if (memoryOverrides) {
        Object.keys(memoryOverrides).forEach(function (k) { memory[k] = memoryOverrides[k]; });
    }
    return {
        name: 'W1N1',
        memory: memory,
        controller: {my: true, level: 5, pos: {x: 25, y: 25}},
        spawns: [{pos: {x: 25, y: 24}, my: true}],
        towers: [],
        structures: [],
        constructionSites: [],
        hostileCreeps: [],
        sources: [{pos: {x: 10, y: 10}}],
        mineral: null,
        labs: [],
        links: [],
        extensions: [],
        find: function () { return []; }
    };
}

check('healthy existing hubs do not trigger min-cut when seal spots are uncached', function () {
    const state = {
        existingHubs: [{x: 10, y: 10}, {x: 12, y: 12}, {x: 40, y: 40}],
        cpuUsed: 5, cpuLimit: 20,
        plannerShouldStop: false, canAffordMinCut: true,
        terrainWall: false, recalcCalls: 0, recalcOpts: []
    };
    const room = makeRoom({perimeterPlanRev: 1});
    const anchors = loadAnchors(state, room);
    const result = anchors.ensureTowerHubs(room, {});
    assertEq(state.recalcCalls, 0, 'recalculateRampartsForRoom (min-cut) calls');
    assert(result && result.ok, 'expected ok result, got ' + JSON.stringify(result));
    assertEq(result.reason, 'wait_seal_cache', 'reason');
    assertEq(result.hubs.length, 3, 'hub count preserved');
});

check('min-cut refuses to start when CPU is beyond Game.cpu.limit', function () {
    const state = {
        existingHubs: [],
        cpuUsed: 25, cpuLimit: 20,
        plannerShouldStop: true, canAffordMinCut: true,
        terrainWall: true, recalcCalls: 0, recalcOpts: []
    };
    const room = makeRoom({perimeterPlanRev: 999, towerSealLocked: undefined, towerSealKey: undefined});
    const anchors = loadAnchors(state, room);
    const result = anchors.ensureTowerHubs(room, {});
    assertEq(state.recalcCalls, 0, 'recalculateRampartsForRoom calls over CPU limit');
    assert(result && result.hubs && result.hubs.length === 0, 'expected no hubs with walled terrain');
});

check('min-cut still runs when needed and CPU is under limit', function () {
    const state = {
        existingHubs: [],
        cpuUsed: 5, cpuLimit: 20,
        plannerShouldStop: true, canAffordMinCut: true,
        terrainWall: true, recalcCalls: 0, recalcOpts: []
    };
    const room = makeRoom({perimeterPlanRev: 999});
    const anchors = loadAnchors(state, room);
    anchors.ensureTowerHubs(room, {});
    assert(state.recalcCalls >= 1, 'expected min-cut to run when CPU under limit, got ' + state.recalcCalls);
});

check('stale perimeterPlanRev still recalculates with healthy hubs under the CPU limit', function () {
    const state = {
        existingHubs: [{x: 10, y: 10}, {x: 12, y: 12}, {x: 40, y: 40}],
        cpuUsed: 5, cpuLimit: 20,
        plannerShouldStop: false, canAffordMinCut: true,
        terrainWall: false, recalcCalls: 0, recalcOpts: []
    };
    const room = makeRoom({perimeterPlanRev: 0});
    const anchors = loadAnchors(state, room);
    anchors.ensureTowerHubs(room, {});
    assertEq(state.recalcCalls, 1, 'recalculateRampartsForRoom calls for revision bump');
    assertEq(state.recalcOpts[0].destroyOffPlan, true, 'revision bump destroys off-plan');
    assertEq(room.memory.perimeterPlanRev, 1, 'perimeterPlanRev updated');
});

check('incomplete hub set with uncached seal spots still refills the cache', function () {
    const state = {
        existingHubs: [{x: 10, y: 10}],
        cpuUsed: 5, cpuLimit: 20,
        plannerShouldStop: false, canAffordMinCut: true,
        terrainWall: false, recalcCalls: 0, recalcOpts: []
    };
    const room = makeRoom({perimeterPlanRev: 1});
    const anchors = loadAnchors(state, room);
    anchors.ensureTowerHubs(room, {});
    assertEq(state.recalcCalls, 1, 'recalculateRampartsForRoom calls for incomplete hubs');
    assertEq(state.recalcOpts[0].destroyOffPlan, false, 'refill must not destroy off-plan');
});

if (failures) {
    console.log(failures + ' failure(s)');
    process.exit(1);
}
console.log('All tower hub min-cut checks passed');
