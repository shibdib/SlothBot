'use strict';
// Regression: energyTracker.tickRoom read room.droppedEnergy and ran sourceAudit on every
// visit, even for quiet rooms with empty event logs. Diagnostics now sample on a cadence
// (or when harvest/repair events need them), while harvest accounting stays exact.

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const FILE = path.join(__dirname, '..', 'default', 'modules', 'module.energyTracker.js');
const SRC = fs.readFileSync(FILE, 'utf8');

function loadTracker(game) {
    const sandbox = {
        module: {exports: {}},
        exports: {},
        require(name) {
            if (name === 'tools.profiler') return {registerObject() {}, registerClass() {}};
            throw new Error('unexpected require: ' + name);
        },
        console: {log() {}, error() {}},
        log: {e() {}, d() {}, a() {}},
        Game: game,
        Memory: {},
        MY_ROOMS: [],
        EVENT_HARVEST: 1,
        EVENT_UPGRADE_CONTROLLER: 2,
        EVENT_BUILD: 3,
        EVENT_REPAIR: 4,
        EVENT_ATTACK: 5,
        EVENT_HEAL: 6,
        EVENT_TRANSFER: 7,
        RESOURCE_ENERGY: 'energy',
        TOWER_ENERGY_COST: 10,
        LINK_LOSS_RATIO: 0.03,
    };
    sandbox.global = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(SRC, sandbox, {filename: FILE});
    return sandbox.module.exports;
}

function makeRoom(name) {
    const room = {
        name: name,
        controller: {my: false},
        sources: [{id: 'src1', energy: 0, energyCapacity: 3000, memory: {}}],
        towers: [],
        links: [],
        containers: [],
        barriers: [],
        roads: [],
        reads: 0,
        events: [],
        getEventLog() {
            return room.events;
        },
    };
    Object.defineProperty(room, 'droppedEnergy', {
        get() {
            room.reads++;
            return [];
        },
    });
    return room;
}

function testQuietRoomReadsAndHarvest() {
    const game = {time: 101, getObjectById() { return null; }};
    const tracker = loadTracker(game);
    const room = makeRoom('W1N1');
    const harvestTick = 110;
    let totalReads = 0;
    let harvestDelta = -1;
    let harvestInc = -1;

    for (let t = 101; t <= 120; t++) {
        game.time = t;
        room.events = t === harvestTick
            ? [{event: 1, objectId: 'creep1', data: {targetId: 'src1', amount: 10}}]
            : [];
        const before = room.reads;
        const flow = tracker.tickRoom(room, null);
        const delta = room.reads - before;
        totalReads += delta;
        if (t === harvestTick) {
            harvestDelta = delta;
            harvestInc = flow.inc;
        } else {
            assert.strictEqual(flow.inc, 0, 'quiet tick ' + t + ' has no harvest income');
        }
    }

    assert.strictEqual(harvestInc, 10, 'harvest event is counted on its tick');
    assert.strictEqual(harvestDelta, 1, 'harvest tick samples diagnostics immediately');
    assert(totalReads >= 1, 'diagnostics still sample on some ticks');
    assert(totalReads < 20, 'quiet rooms do not read droppedEnergy on every tick (reads=' + totalReads + ')');
}

testQuietRoomReadsAndHarvest();
console.log('PASS energy tracker diagnostics cadence');
