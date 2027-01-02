'use strict';
// Regression: yieldPadToReplacement used to walk room.myCreeps every tick for
// healthy parked harvesters. The census must only run in the final 200 ticks.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROLE_FILE = path.join(__dirname, '..', 'default', 'roles', 'role.stationaryHarvester.js');
const ROOM_NAME = 'W1N1';

// Screeps constants used by the role (values match the game API).
const OK = 0;
const ERR_NOT_IN_RANGE = -9;
const ERR_FULL = -8;
const WORK = 'work';
const MOVE = 'move';
const CARRY = 'carry';
const RESOURCE_ENERGY = 'energy';
const LOOK_ENERGY = 'energy';
const STRUCTURE_CONTAINER = 'container';
const STRUCTURE_LINK = 'link';
const STRUCTURE_EXTENSION = 'extension';

function makePos(x, y, roomName) {
    const rn = roomName || ROOM_NAME;
    const pos = {
        x,
        y,
        roomName: rn,
        getRangeTo(o) {
            const p = o.pos || o;
            return Math.max(Math.abs(p.x - x), Math.abs(p.y - y));
        },
        isNearTo(o) {
            return pos.getRangeTo(o) <= 1;
        },
        isEqualTo(o) {
            const p = o.pos || o;
            return p.x === x && p.y === y && p.roomName === rn;
        },
        findInRange() { return []; },
        lookFor() { return []; },
        checkForCreep() { return null; },
    };
    return pos;
}

function makeCreep(id, room, o) {
    const memory = o.memory || {
        role: 'stationaryHarvester',
        other: {source: o.source},
        assignment: o.source,
        containerID: o.containerID,
        onContainer: o.onContainer,
        linkCheck: true,
        extensionsFound: true,
    };
    const creep = {
        id,
        name: id,
        spawning: false,
        ticksToLive: o.ttl,
        room,
        pos: makePos(o.x, o.y),
        memory,
        store: {energy: 0, getFreeCapacity: () => 50},
        getActiveBodyparts: (type) => (type === WORK ? o.work : 0),
        hasActiveBodyparts(type) { return this.getActiveBodyparts(type) > 0; },
        suicide() { this.suicided = true; return OK; },
        harvest() { this.harvests = (this.harvests || 0) + 1; return OK; },
        withdraw() { return OK; },
        transfer() { return OK; },
        drop() { return OK; },
        build() { return OK; },
        repair() { return OK; },
        pickup() { return OK; },
        idleFor() { return OK; },
        shibMove() { return OK; },
        opportunisticFill() { return false; },
    };
    return creep;
}

function runScenario({subject, peers = [], fillers = 0}) {
    const source = {id: 'source1', pos: makePos(11, 10), energy: 1000, ticksToRegeneration: 300, memory: {}};
    const container = {
        id: 'container1',
        pos: makePos(10, 10),
        hits: 1600,
        hitsMax: 250000,
        structureType: STRUCTURE_CONTAINER,
        store: {energy: 0, getFreeCapacity: () => 2000},
    };
    const objects = Object.create(null);
    objects[source.id] = source;
    objects[container.id] = container;

    const list = [];
    const room = {
        name: ROOM_NAME,
        sources: [source],
        memory: {},
        constructionSites: [],
        spawns: [],
        extensions: [],
        links: [],
        controller: null,
    };

    const subj = makeCreep('subject', room, subject);
    list.push(subj);
    peers.forEach((p, i) => list.push(makeCreep('peer' + i, room, p)));
    for (let i = 0; i < fillers; i++) {
        list.push(makeCreep('filler' + i, room, {
            ttl: 1000, x: 30, y: 30 + i, work: 0, memory: {role: 'upgrader'},
        }));
    }
    for (let i = 0; i < list.length; i++) objects[list[i].id] = list[i];

    // Counts numeric index reads on myCreeps, i.e. iterations over the room roster.
    const visits = {n: 0};
    room.myCreeps = new Proxy(list, {
        get(target, prop, receiver) {
            if (typeof prop === 'string' && /^\d+$/.test(prop)) visits.n++;
            return Reflect.get(target, prop, receiver);
        },
    });

    const game = {
        time: 1001,
        rooms: {[ROOM_NAME]: room},
        creeps: {},
        getObjectById: (id) => objects[id] || null,
    };

    const src = fs.readFileSync(ROLE_FILE, 'utf8');
    const mod = {exports: {}};
    const modules = {
        'tools.profiler': {registerClass() {}, registerObject() {}},
        planUtils: {harvestStandPos: () => null, sourceDumpLink: () => null},
        bodyEconomic: {bootstrapEconomy: () => false, bootstrapExtensionSitesQueued: () => false},
        bodyHelpers: {roomInSpawnRecovery: () => false},
    };
    const sandbox = {
        module: mod,
        exports: mod.exports,
        require(name) {
            if (!(name in modules)) throw new Error('unexpected require: ' + name);
            return modules[name];
        },
        console: {log() {}, error() {}},
        Game: game,
        Memory: {},
        OK, ERR_NOT_IN_RANGE, ERR_FULL,
        WORK, MOVE, CARRY, RESOURCE_ENERGY, LOOK_ENERGY,
        STRUCTURE_CONTAINER, STRUCTURE_LINK, STRUCTURE_EXTENSION,
        global: {
            resolveSourceContainer: () => null,
            resolveSourceContainerSite: () => null,
        },
    };
    vm.runInNewContext(src, sandbox, {filename: ROLE_FILE});

    const Role = mod.exports;
    new Role(subj);
    return {creep: subj, visits: visits.n};
}

function testHealthyParkedCreepSkipsCensus() {
    // 20 myCreeps, two stationary harvesters on the same source, subject TTL 800.
    const r = runScenario({
        subject: {ttl: 800, x: 10, y: 10, work: 2, onContainer: true, containerID: 'container1', source: 'source1'},
        peers: [{ttl: 400, x: 10, y: 11, work: 5, source: 'source1'}],
        fillers: 18,
    });
    assert.strictEqual(r.creep.harvests, 1, 'parked fast path still harvests');
    assert.ok(!r.creep.suicided, 'healthy parked creep does not suicide');
    assert.strictEqual(r.visits, 0, 'healthy parked creep does not walk myCreeps');
}

function testYieldStillSuicidesInFinalWindow() {
    // TTL 150 with a longer-lived in-range replacement holding enough WORK.
    const r = runScenario({
        subject: {ttl: 150, x: 9, y: 10, work: 2, source: 'source1', containerID: 'container1'},
        peers: [{ttl: 1000, x: 10, y: 11, work: 5, source: 'source1'}],
        fillers: 18,
    });
    assert.ok(r.creep.suicided, 'old creep yields the pad to the replacement in the final window');
}

function testSoleHarvesterDoesNotSuicide() {
    const r = runScenario({
        subject: {ttl: 80, x: 10, y: 9, work: 2, source: 'source1'},
    });
    assert.ok(!r.creep.suicided, 'sole harvester with TTL 80 does not suicide');
    assert.strictEqual(r.creep.harvests, 1, 'sole harvester keeps harvesting');
}

const tests = [
    ['healthy parked creep skips census', testHealthyParkedCreepSkipsCensus],
    ['yield still suicides in final window', testYieldStillSuicidesInFinalWindow],
    ['sole harvester does not suicide', testSoleHarvesterDoesNotSuicide],
];

let failed = 0;
for (const [name, fn] of tests) {
    try {
        fn();
        console.log('PASS', name);
    } catch (e) {
        failed++;
        console.log('FAIL', name, '-', e.message);
    }
}
process.exitCode = failed ? 1 : 0;
