'use strict';

// Tower heal reservation: with hostiles in the room and a badly hurt combat
// friendly, one energized tower heals while the others attack. The reservation
// needs two energized towers, uses one targeting pass, and bait never fires the
// reserved tower.

const fs = require('fs');
const path = require('path');
const vm = require('vm');

let failed = 0;

function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const FILE = path.join(__dirname, '..', 'default', 'modules', 'module.towerController.js');
const CODE = fs.readFileSync(FILE, 'utf8');

function rangePos(x, y) {
    return {
        x,
        y,
        roomName: 'W1N1',
        getRangeTo(o) {
            const p = o.pos || o;
            return Math.max(Math.abs(x - p.x), Math.abs(y - p.y));
        },
    };
}

function load(seedFocus) {
    const counters = {passes: 0};
    const focus = new Proxy(Object.assign({}, seedFocus || {}), {
        set(target, prop, value) {
            if (prop === 'previous') counters.passes++;
            target[prop] = value;
            return true;
        },
    });
    const heap = {_focus: focus};
    const globalObj = {roomHeap: () => heap};
    const mod = {exports: {}};
    const sandbox = {
        module: mod,
        exports: mod.exports,
        require(name) {
            if (name === 'spawnFlow') return {ENERGY_ACCRUAL_FLOOR: 0, markTowersEngaged() {}};
            if (name === 'module.threatDecay') return {readThreat: () => 0};
            throw new Error('unexpected require: ' + name);
        },
        console: {log() {}, error() {}},
        global: globalObj,
        Game: {time: 100, getObjectById: () => null},
        Memory: {},
        INTEL: {},
        STRUCTURE_SPAWN: 'spawn',
        STRUCTURE_TOWER: 'tower',
        STRUCTURE_STORAGE: 'storage',
        STRUCTURE_TERMINAL: 'terminal',
        STRUCTURE_LAB: 'lab',
        STRUCTURE_NUKER: 'nuker',
        STRUCTURE_FACTORY: 'factory',
        STRUCTURE_POWER_SPAWN: 'powerSpawn',
        RESOURCE_ENERGY: 'energy',
        TOWER_ENERGY_COST: 10,
        TOWER_POWER_ATTACK: 600,
        TOWER_POWER_HEAL: 400,
        TOWER_POWER_FROM_RANGE(range, base) {
            if (range <= 5) return base;
            if (range >= 20) return base * 0.25;
            return base - base * 0.75 * (range - 5) / 15;
        },
        ATTACK: 'attack',
        RANGED_ATTACK: 'ranged_attack',
        WORK: 'work',
        CLAIM: 'claim',
        HEAL: 'heal',
        ATTACK_POWER: 30,
        RANGED_ATTACK_POWER: 10,
        HEAL_POWER: 12,
        RANGED_HEAL_POWER: 4,
        CREEP_LIFE_TIME: 1500,
        EVENT_HEAL: 6,
        EVENT_HEAL_TYPE_MELEE: 1,
    };
    vm.runInNewContext(CODE, sandbox, {filename: FILE});
    return {controller: mod.exports.towerController, counters};
}

function attackBody() {
    const body = [];
    for (let i = 0; i < 10; i++) body.push({type: 'attack', hits: 100});
    return body;
}

function makeRoom(log, towerSpecs, hostileSpecs, friendly) {
    const room = {
        name: 'W1N1',
        memory: {},
        energyState: 3,
        barriers: [],
        spawns: [],
        labs: [],
    };
    room.towers = towerSpecs.map(spec => ({
        id: spec.id,
        store: {energy: spec.energy},
        pos: rangePos(spec.x, spec.y),
        room,
        effects: [],
        isActive: () => true,
        attack() {
            log.push({kind: 'attack', id: spec.id});
            return 0;
        },
        heal() {
            log.push({kind: 'heal', id: spec.id});
            return 0;
        },
    }));
    room.hostileCreeps = hostileSpecs.map(spec => ({
        id: spec.id,
        pos: rangePos(spec.x, spec.y),
        hits: 5000,
        hitsMax: 5000,
        body: attackBody(),
        owner: {username: 'Enemy'},
    }));
    room.friendlyCreeps = [friendly];
    return room;
}

function injured(body) {
    return {
        id: 'f1',
        pos: rangePos(31, 31),
        hits: 100,
        hitsMax: 1000,
        body,
    };
}

function count(log, kind, id) {
    return log.filter(e => e.kind === kind && (!id || e.id === id)).length;
}

function testReserveOne() {
    const log = [];
    const {controller, counters} = load();
    const room = makeRoom(log,
        [{id: 't1', x: 5, y: 5, energy: 1000}, {id: 't2', x: 30, y: 30, energy: 1000}],
        [{id: 'h1', x: 20, y: 20}],
        injured(attackBody()));
    controller(room);
    assert(count(log, 'heal') === 1, 'exactly one heal fires');
    assert(count(log, 'heal', 't2') === 1, 'the tower nearest the friendly heals');
    assert(count(log, 'attack', 't1') === 1, 'the other tower attacks');
    assert(count(log, 'attack', 't2') === 0, 'the reserved tower does not attack');
    assert(counters.passes === 1, 'findBestTarget runs once, got ' + counters.passes);
}

function testBaitSkipsReserved() {
    const log = [];
    const {controller, counters} = load({baitUntil: 110});
    const room = makeRoom(log,
        [
            {id: 't1', x: 5, y: 5, energy: 1000},
            {id: 't2', x: 6, y: 6, energy: 1000},
            {id: 't3', x: 30, y: 30, energy: 1000},
        ],
        [{id: 'h1', x: 20, y: 20}, {id: 'h2', x: 22, y: 20}],
        injured(attackBody()));
    controller(room);
    assert(count(log, 'attack', 't3') === 0, 'bait never fires the reserved tower');
    assert(count(log, 'heal', 't3') === 1, 'the reserved tower heals during bait');
    assert(count(log, 'attack', 't1') === 1 && count(log, 'attack', 't2') === 1,
        'the other towers attack through bait');
    assert(counters.passes === 1, 'bait path runs findBestTarget once, got ' + counters.passes);
}

function testOneEnergized() {
    const log = [];
    const {controller, counters} = load();
    const room = makeRoom(log,
        [{id: 't1', x: 5, y: 5, energy: 1000}, {id: 't2', x: 30, y: 30, energy: 0}],
        [{id: 'h1', x: 20, y: 20}],
        injured(attackBody()));
    controller(room);
    assert(count(log, 'attack', 't1') === 1, 'the lone energized tower still attacks');
    assert(count(log, 'heal') === 0, 'no tower is reserved when only one is energized');
    assert(counters.passes === 1, 'findBestTarget runs once, got ' + counters.passes);
}

function testNonCombatInjured() {
    const log = [];
    const {controller} = load();
    const room = makeRoom(log,
        [{id: 't1', x: 5, y: 5, energy: 1000}, {id: 't2', x: 30, y: 30, energy: 1000}],
        [{id: 'h1', x: 20, y: 20}],
        injured([{type: 'carry', hits: 50}]));
    controller(room);
    assert(count(log, 'attack', 't1') === 1 && count(log, 'attack', 't2') === 1,
        'all towers attack when only a civilian is hurt');
    assert(count(log, 'heal') === 0, 'no reservation for a civilian');
}

testReserveOne();
testBaitSkipsReserved();
testOneEnergized();
testNonCombatInjured();

if (failed) {
    console.error(failed + ' assertion(s) failed');
    process.exit(1);
}
console.log('tower-heal-reserve-harness: ok');
