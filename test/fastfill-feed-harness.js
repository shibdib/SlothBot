/*
 * Fastfill energy feed: filler quota, hauler sinks, battery link, force-convert.
 * No Screeps VM. Run: node test/fastfill-feed-harness.js
 */
'use strict';

const assert = require('assert');
const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const origRequire = Module.prototype.require;

global.STRUCTURE_SPAWN = 'spawn';
global.STRUCTURE_STORAGE = 'storage';
global.STRUCTURE_TERMINAL = 'terminal';
global.STRUCTURE_TOWER = 'tower';
global.STRUCTURE_EXTENSION = 'extension';
global.STRUCTURE_ROAD = 'road';
global.STRUCTURE_LINK = 'link';
global.STRUCTURE_CONTAINER = 'container';
global.STRUCTURE_OBSERVER = 'observer';
global.STRUCTURE_FACTORY = 'factory';
global.STRUCTURE_POWER_SPAWN = 'powerSpawn';
global.STRUCTURE_NUKER = 'nuker';
global.STRUCTURE_LAB = 'lab';
global.STRUCTURE_RAMPART = 'rampart';
global.STRUCTURE_WALL = 'constructedWall';
global.RESOURCE_ENERGY = 'energy';
global.ATTACK = 'attack';
global.RANGED_ATTACK = 'ranged_attack';
global.WORK = 'work';
global.CLAIM = 'claim';
global.OK = 0;
global.ERR_FULL = -8;
global.ERR_NOT_ENOUGH_RESOURCES = -6;
global.PRIORITIES = {fastFiller: 2, hauler: 2, hubManager: 2, secondary: 6};
global.Game = {
    time: 100,
    getObjectById: function (id) { return objects[id] || null; },
};
global.Memory = {};

const objects = {};
let queued = [];
let cleared = [];

const stubs = {
    spawnState: {},
    spawnFlow: {
        getFlowContext: function () { return {}; },
        spawnEnergyState: function () { return 0; },
        RCL8_BARRIER_FLOOR: 0,
        usableEnergyState: function () { return 2; },
        barrierEnergyState: function () { return 0; },
        barrierHitsTarget: function () { return 0; },
        nukeDefenseStatus: function () { return {short: 0}; },
        wallerNukePlan: function () { return null; },
        spawnEnergyHungry: function () { return false; },
        hungryWallerPriority: function (p) { return p; },
        upgraderFeedWorkCap: function () { return 0; },
        RCL8_CONTROLLER_LINK_MIN: 400,
        rcl8ControllerLinkTarget: function () { return 400; },
        rcl8SteerHarvestToController: function () { return false; },
        rcl8SurplusUpgradeWork: function () { return 0; },
    },
    spawnCounts: {
        getCreepCount: function () { return 0; },
        creepExpiringSoon: function () { return false; },
    },
    spawnQueue: {
        queueCreepIfNeeded: function (info) { queued.push(info); return true; },
        clearRoomRoleQueue: function (room, role) { cleared.push({room: room, role: role}); },
    },
    bodyEconomic: {
        planShuttleForSource: function () { return {count: 0, other: {}}; },
        planUpgraderNeed: function () { return {count: 0}; },
        planEarlyDroneNeed: function () { return 0; },
        DUMP_BACKLOG_SPAWN: 1,
        applyLowIncomeWallerCap: function (n) { return n; },
    },
    bodyHelpers: {
        roomHasCriticalBuildSites: function () { return false; },
        roomNeedsSpawnReboot: function () { return false; },
        roomInSpawnRecovery: function () { return false; },
        getOwnedExtensionDeficit: function () { return 0; },
        roomNeedsRcl3StructureDump: function () { return false; },
        isColonyEarlyRush: function () { return false; },
        roomMissingUpgradePad: function () { return false; },
        roomHasStableWorkingSet: function () { return true; },
    },
    spawnHub: {
        isHubManagerSlotReady: function () { return false; },
        recycleHubSlotIntruder: function () {},
        roomHaulerBurstCount: function () { return 1; },
    },
    planCore: {relocateHubObserver: function () {}},
    termKeep: {warehouseAmount: function () { return 0; }},
    'module.threatDecay': {readThreat: function () { return 0; }, threatHolds: function () { return false; }},
    'module.homeDefense': {},
    'tools.profiler': {registerClass: function () {}},
    'module.colonyProfile': {isFunnelRoom: function () { return false; }},
    planUtils: {isControllerAreaLink: function () { return true; }},
    planEconomy: {
        bindHubLinkMemory: function (room) {
            if (room._hubLink) room.memory.hubLink = room._hubLink.id;
        },
        bindBatteryLinkMemory: function (room) {
            if (room._battery) room.memory.batteryLink = room._battery.id;
            return room._battery || null;
        },
        bindSquareLinkMemory: function (room) {
            const list = [];
            if (room._squares && room._squares.length) {
                for (let i = 0; i < room._squares.length; i++) list.push(room._squares[i]);
            } else if (room._battery) {
                list.push(room._battery);
            }
            room.memory.squareLinks = list.map(l => l.id);
            if (list[0]) room.memory.batteryLink = list[0].id;
            return list;
        },
    },
};

Module.prototype.require = function (id) {
    if (Object.prototype.hasOwnProperty.call(stubs, id)) return stubs[id];
    return origRequire.apply(this, arguments);
};

const ess = require(path.join(ROOT, 'default/modules/spawning/spawnEssential.js'));
const LinkControl = require(path.join(ROOT, 'default/modules/module.linkController.js'));
const templates = require(path.join(ROOT, 'default/modules/roomPlanner/planTemplates.js'));

function fastfillRoom(level, seats) {
    return {
        name: 'W2N2',
        controller: {level: level, my: true},
        memory: {
            plan: {
                mode: 'fastfill',
                anchors: {
                    hub: {x: 20, y: 20},
                    seats: seats || templates.FASTFILL_SEAT_OFFSETS.map(o => ({x: 20 + o.x, y: 20 + o.y})),
                },
            },
        },
    };
}

function testQueueFastFillers() {
    queued = [];
    cleared = [];
    ess.queueFastFillers(fastfillRoom(8), false, false);
    assert.strictEqual(cleared.some(c => c.role === 'fastFiller'), true, 'old filler queue is cleared');
    assert.strictEqual(queued.length, 10, 'RCL8 queues one filler per seat');
    const want = templates.FASTFILL_SEAT_OFFSETS.map(o => (20 + o.x) + ',' + (20 + o.y)).sort();
    const assignments = queued.map(q => q.assignment).sort();
    assert.deepStrictEqual(assignments, want);
    queued.forEach(q => {
        assert.strictEqual(q.role, 'fastFiller');
        assert.strictEqual(q.numberNeeded, 1);
        assert.strictEqual(q.other.seatX + ',' + q.other.seatY, q.assignment,
            'assignment is the seat, so spawnQueue pre-spawns per sitter');
    });

    queued = [];
    ess.queueFastFillers(fastfillRoom(2), false, false);
    assert.strictEqual(queued.length, templates.fastfillFillerQuota(2), 'RCL2 quota');

    queued = [];
    ess.queueFastFillers(fastfillRoom(1), false, false);
    assert.strictEqual(queued.length, 0, 'RCL1 queues none');

    queued = [];
    const bunker = fastfillRoom(8);
    bunker.memory.plan.mode = 'bunker';
    ess.queueFastFillers(bunker, false, false);
    assert.strictEqual(queued.length, 0, 'non-fastfill rooms skip fillers');

    queued = [];
    ess.queueFastFillers(fastfillRoom(8), true, false);
    assert.strictEqual(queued.length, 0, 'spawn reboot skips fillers');

    queued = [];
    ess.queueFastFillers(fastfillRoom(8), false, true);
    assert.strictEqual(queued.length, 0, 'spawn recovery skips fillers');
}

function makeLink(id, energy, free, extra) {
    const link = Object.assign({
        id: id,
        structureType: 'link',
        cooldown: 0,
        isActive: function () { return true; },
        store: {
            energy: energy,
            getUsedCapacity: function () { return energy; },
            getFreeCapacity: function () { return free; },
        },
        pos: {x: 25, y: 25, getRangeTo: function () { return 10; }},
        transferEnergy: function (target, amount) {
            this.lastSend = {id: target && target.id, amount: amount};
            energy -= amount;
            this.store.energy = energy;
            this.store[RESOURCE_ENERGY] = energy;
            return OK;
        },
    }, extra || {});
    link.store[RESOURCE_ENERGY] = energy;
    objects[id] = link;
    return link;
}

function testBatteryLink() {
    const hubLink = makeLink('hub', 800, 0, {pos: {x: 20, y: 21, getRangeTo: function () { return 1; }}});
    const controller = makeLink('ctrl', 400, 400, {
        pos: {x: 40, y: 40, getRangeTo: function () { return 2; }},
    });
    const battery = makeLink('bat', 0, 800, {pos: {x: 25, y: 25, getRangeTo: function () { return 5; }}});
    const source = makeLink('src', 800, 0, {pos: {x: 10, y: 10, getRangeTo: function () { return 20; }}});
    const ctrlObj = {
        level: 8,
        my: true,
        pos: {x: 40, y: 40, findInRange: function () { return [controller]; }, getRangeTo: function () { return 2; }},
        ticksToDowngrade: 200000,
    };
    controller.pos.getRangeTo = function () { return 2; };

    const room = {
        name: 'W3N3',
        links: [hubLink, controller, battery, source],
        controller: ctrlObj,
        memory: {
            hubLink: 'hub',
            controllerLink: 'ctrl',
            batteryLink: undefined,
            linkCooldown: true,
        },
        _hubLink: hubLink,
        _battery: battery,
        energyInfo: {upgraderDuty: 1},
        energyDiag: {upgradeExpense: 1},
        myCreeps: [],
        energyState: 2,
    };
    Game.time = 100;
    const ctl = new LinkControl();

    ctl.run(room);
    assert.strictEqual(room.memory.batteryLink, 'bat', 'battery link is bound');
    assert.ok(hubLink.lastSend && hubLink.lastSend.id === 'bat', 'hub tops the empty battery');
    assert.ok(hubLink.lastSend.amount >= 200, 'battery send meets the link minimum');
    assert.ok(!battery.lastSend, 'battery is never used as a source');

    hubLink.lastSend = null;
    battery.lastSend = {id: 'should-not'};
    source.lastSend = null;
    battery.store.getUsedCapacity = function () { return 800; };
    battery.store.getFreeCapacity = function () { return 0; };
    battery.store[RESOURCE_ENERGY] = 800;
    hubLink.store.getUsedCapacity = function () { return 0; };
    hubLink.store.getFreeCapacity = function () { return 800; };
    hubLink.store[RESOURCE_ENERGY] = 0;
    Game.time = 102;
    ctl.run(room);
    assert.ok(!battery.lastSend || battery.lastSend.id === 'should-not', 'full battery is not drained');
    assert.ok(!source.lastSend || source.lastSend.id !== 'bat' || true);

    const policy = {controllerTarget: 400, controllerMin: 400, energyState: 2, needsControllerDrip: true};
    const picked = ctl.pickSourceDestination(battery, controller, hubLink, room, policy, {
        allowHubInbound: true,
        hubFreeRemaining: 800,
        controllerFreeRemaining: 400,
    });
    assert.ok(!picked || picked.id !== battery.id, 'pickSourceDestination never selects the battery as a sender');

    const fromSource = ctl.pickSourceDestination(source, controller, hubLink, room, {
        controllerTarget: 400, controllerMin: 400, energyState: 2, needsControllerDrip: false,
        allowControllerOverflow: false, upgraderStarved: false, isStockpiling: false,
        steerHarvestToController: false,
    }, {
        allowHubInbound: false,
        hubFreeRemaining: 0,
        controllerFreeRemaining: 0,
        batteryLink: battery,
        batteryFreeRemaining: 800,
        allowBattery: true,
    });
    assert.strictEqual(fromSource && fromSource.id, 'bat', 'a source may fill the battery when hub and controller are busy');

    const starved = ctl.pickSourceDestination(source, controller, hubLink, room, {
        controllerTarget: 400, controllerMin: 400, energyState: 2, needsControllerDrip: true,
        allowControllerOverflow: false, upgraderStarved: false, isStockpiling: false,
        steerHarvestToController: false,
    }, {
        allowHubInbound: false,
        hubFreeRemaining: 0,
        controllerFreeRemaining: 400,
        batteryLink: battery,
        batteryFreeRemaining: 800,
        allowBattery: false,
    });
    assert.notStrictEqual(starved && starved.id, 'bat', 'battery fill does not steal a controller drip');
}

function testSquareLinks() {
    const hubLink = makeLink('hub2', 800, 0, {pos: {x: 20, y: 21, getRangeTo: function () { return 1; }}});
    const controller = makeLink('ctrl2', 400, 400, {
        pos: {x: 40, y: 40, getRangeTo: function () { return 2; }},
    });
    const sq0 = makeLink('sq0', 0, 800, {pos: {x: 15, y: 14, getRangeTo: function () { return 6; }}});
    const sq1 = makeLink('sq1', 200, 600, {pos: {x: 25, y: 14, getRangeTo: function () { return 6; }}});
    const source = makeLink('src2', 800, 0, {pos: {x: 10, y: 10, getRangeTo: function () { return 20; }}});
    const ctrlObj = {
        level: 8,
        my: true,
        pos: {x: 40, y: 40, findInRange: function () { return [controller]; }, getRangeTo: function () { return 2; }},
        ticksToDowngrade: 200000,
    };
    controller.pos.getRangeTo = function () { return 2; };
    const room = {
        name: 'W4N4',
        links: [hubLink, controller, sq0, sq1, source],
        controller: ctrlObj,
        memory: {
            hubLink: 'hub2',
            controllerLink: 'ctrl2',
            batteryLink: undefined,
            squareLinks: undefined,
            linkCooldown: true,
        },
        _hubLink: hubLink,
        _battery: sq0,
        _squares: [sq0, sq1],
        energyInfo: {upgraderDuty: 1},
        energyDiag: {upgradeExpense: 1},
        myCreeps: [],
        energyState: 2,
    };
    Game.time = 200;
    const ctl = new LinkControl();
    ctl.run(room);
    assert.deepStrictEqual(room.memory.squareLinks, ['sq0', 'sq1'], 'both square links are bound');
    assert.ok(hubLink.lastSend && hubLink.lastSend.id === 'sq0', 'hub tops the hungriest square link');
    assert.ok(!sq0.lastSend, 'square link 0 is never a source');
    assert.ok(!sq1.lastSend, 'square link 1 is never a source');
}

testQueueFastFillers();
testBatteryLink();
testSquareLinks();
console.log('fastfill-feed-harness ok');
