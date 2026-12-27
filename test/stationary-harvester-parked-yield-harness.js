'use strict';

// Regression harness: a parked stationaryHarvester with a healthy TTL and no
// longer-lived same-source peer must not run the yield/homeHarvesters map or
// live link/stand lookups on a normal tick, but must still yield the pad when
// a longer-lived replacement is in position.

const fs = require('fs');
const path = require('path');
const vm = require('vm');

let failed = 0;

function check(name, fn) {
    try {
        fn();
        console.log('PASS ' + name);
    } catch (e) {
        failed++;
        console.log('FAIL ' + name + ' - ' + e.message);
    }
}

function assert(cond, msg) {
    if (!cond) throw new Error(msg);
}

function makePos(x, y, roomName) {
    return {
        x: x,
        y: y,
        roomName: roomName,
        isEqualTo(p) { return !!p && p.x === this.x && p.y === this.y; },
        getRangeTo(p) { return Math.max(Math.abs(p.x - this.x), Math.abs(p.y - this.y)); },
        isNearTo(p) { return this.getRangeTo(p) <= 1; },
        checkForCreep() { return null; },
        lookFor() { return []; },
    };
}

function loadRole(counters) {
    const src = fs.readFileSync(
        path.join(__dirname, '..', 'default', 'roles', 'role.stationaryHarvester.js'), 'utf8');
    const planUtils = {
        harvestStandPos(source, link) {
            counters.harvestStandPos++;
            return null;
        },
        sourceDumpLink(room, source, container) {
            counters.sourceDumpLink++;
            return null;
        },
    };
    const requireStub = (name) => {
        if (name === 'tools.profiler') return { registerClass() {}, registerFN: (fn) => fn };
        if (name === 'planUtils') return planUtils;
        if (name === 'bodyEconomic') {
            return {
                bootstrapEconomy: () => false,
                bootstrapExtensionSitesQueued: () => false,
            };
        }
        if (name === 'bodyHelpers') return { roomInSpawnRecovery: () => false };
        throw new Error('unexpected require: ' + name);
    };
    const sandbox = {
        require: requireStub,
        module: { exports: {} },
        exports: {},
        console: console,
        STRUCTURE_EXTENSION: 'extension',
        STRUCTURE_CONTAINER: 'container',
        STRUCTURE_LINK: 'link',
        RESOURCE_ENERGY: 'energy',
        WORK: 'work',
        MOVE: 'move',
        LOOK_ENERGY: 'energy',
        OK: 0,
        ERR_NOT_IN_RANGE: -9,
        Game: { time: 1001, getObjectById: () => null },
    };
    vm.createContext(sandbox);
    vm.runInContext(src, sandbox);
    return { Role: sandbox.module.exports, game: sandbox.Game };
}

function buildScenario(counters, opts) {
    const { Role, game } = loadRole(counters);
    const sourcePos = makePos(20, 20, 'W1N1');
    const source = {
        id: 'src1',
        energy: 3000,
        pos: sourcePos,
        memory: {},
    };
    const container = {
        id: 'pad1',
        hits: 250000,
        hitsMax: 250000,
        structureType: 'container',
        pos: makePos(10, 10, 'W1N1'),
        store: { energy: 0, getFreeCapacity() { return 2000; } },
    };
    const creep = {
        id: 'me',
        name: 'me',
        spawning: false,
        ticksToLive: opts.ttl,
        pos: makePos(10, 10, 'W1N1'),
        store: { energy: 0, getFreeCapacity() { return 50; } },
        memory: {
            role: 'stationaryHarvester',
            onContainer: true,
            containerID: 'pad1',
            assignment: 'src1',
            extensionsFound: true,
            other: { source: 'src1', stationary: true, linkCheck: true },
        },
        suicided: false,
        getActiveBodyparts() { return 1; },
        hasActiveBodyparts() { return true; },
        harvest() { return 0; },
        suicide() { this.suicided = true; return 0; },
        transfer() { return 0; },
        withdraw() { return 0; },
        drop() { return 0; },
        build() { return 0; },
        idleFor() {},
        opportunisticFill() { return false; },
    };
    const myCreeps = [creep];
    const room = {
        name: 'W1N1',
        memory: {},
        myCreeps: myCreeps,
        sources: [source],
        constructionSites: [],
        links: [],
        spawns: [],
        extensions: [],
        controller: null,
    };
    creep.room = room;
    source.room = room;

    const objects = { src1: source, pad1: container, me: creep };
    game.getObjectById = (id) => objects[id] || null;

    if (opts.peerTtl != null) {
        const peer = {
            id: 'peer',
            name: 'peer',
            spawning: false,
            ticksToLive: opts.peerTtl,
            pos: makePos(10, 11, 'W1N1'),
            memory: {
                role: 'stationaryHarvester',
                other: { source: 'src1' },
            },
            getActiveBodyparts(t) { return t === 'work' ? 5 : 0; },
        };
        myCreeps.push(peer);
        objects.peer = peer;
    }
    return { Role, creep, room };
}

check('normal parked tick with sole harvester skips yield map and live lookups', () => {
    const counters = { harvestStandPos: 0, sourceDumpLink: 0 };
    const s = buildScenario(counters, { ttl: 500 });
    new s.Role(s.creep);
    assert(s.room._shBySourceTick === undefined,
        'homeHarvestersBySource ran on a normal tick');
    assert(counters.harvestStandPos === 0, 'harvestStandPos called on a normal tick');
    assert(counters.sourceDumpLink === 0, 'sourceDumpLink called on a normal tick');
    assert(s.creep.suicided === false, 'healthy sole harvester suicided');
});

check('parked harvester still yields pad to longer-lived replacement in position', () => {
    const counters = { harvestStandPos: 0, sourceDumpLink: 0 };
    const s = buildScenario(counters, { ttl: 500, peerTtl: 1400 });
    new s.Role(s.creep);
    assert(s.creep.suicided === true, 'did not yield pad to longer-lived replacement');
});

if (failed) {
    console.log(failed + ' check(s) failed');
    process.exitCode = 1;
}
