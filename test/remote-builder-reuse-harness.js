'use strict';

// Regression: idle reuse must not take a remote builder that is already
// working its assigned room with energy.

const assert = require('assert');
const idle = require('../default/modules/spawning/idleReuse.js');

const body = ['work', 'carry', 'move'];

function candidate(over) {
    return Object.assign({
        name: 'builder1',
        role: 'remoteBuilder',
        body,
        ticksToLive: 1500,
        roomName: 'E41S28',
        recycling: false,
        idleUntil: 1000,
        idleSince: 0,
        threat: false,
        colony: 'E41S27',
        destination: 'E41S28',
        assignment: '',
        operation: '',
        military: false,
        spawning: false,
        stationary: false,
        needsRenewal: false,
        trailer: false,
        squad: false,
        lowPower: false,
        workActive: false,
        now: 1000,
    }, over);
}

const request = {
    role: 'remoteBuilder',
    body,
    destination: 'E41S30',
    colony: 'E41S27',
    jobRoom: 'E41S30',
    assignment: '',
    operation: '',
    military: false,
    squad: false,
    now: 1000,
};

function testWorkingBuilderNotReused() {
    const working = candidate({workActive: true});
    assert.strictEqual(idle.pickIdleCreep([working], request), null,
        'a builder working its room with energy must not be reassigned');
}

function testIdleBuilderStillReused() {
    // A donor must be sustained-idle: idleUntil past now and idleSince old enough.
    const idleBuilder = candidate({workActive: false, idleUntil: 1100, idleSince: 900});
    assert.strictEqual(idle.pickIdleCreep([idleBuilder], request), idleBuilder,
        'an idle builder with no active work remains a valid donor');
}

testWorkingBuilderNotReused();
testIdleBuilderStillReused();
console.log('remote-builder-reuse-harness: ok');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');

function testIdleReusePreservesRoadJob() {
    const idleReuse = require(path.join(ROOT, 'default/modules/spawning/idleReuse.js'));
    const creep = {
        name: 'rb1',
        memory: {
            role: 'remoteBuilder',
            colony: 'E41S27',
            destination: 'E41S28',
            other: {roadRoom: 'E41S28'},
        },
        body: [{type: 'work'}, {type: 'carry'}, {type: 'move'}],
        ticksToLive: 1000,
        pos: {roomName: 'E41S28'},
        store: {energy: 50},
        room: {name: 'E41S28'},
    };
    const candidate = {
        ref: creep,
        name: 'rb1',
        role: 'remoteBuilder',
        body: creep.body,
        ticksToLive: 1000,
        roomName: 'E41S28',
        recycling: false,
        idleUntil: 200,
        idleSince: 50,
        threat: false,
        colony: 'E41S27',
        destination: 'E41S28',
        assignment: '',
        operation: '',
        military: false,
        spawning: false,
        stationary: false,
        needsRenewal: false,
        trailer: false,
        squad: false,
        lowPower: false,
        workActive: false,
        roadJobActive: true,
        now: 100,
    };
    const request = {
        role: 'remoteBuilder',
        body: [{type: 'work'}, {type: 'carry'}, {type: 'move'}],
        destination: 'E41S29',
        colony: 'E41S27',
        jobRoom: 'E41S29',
        assignment: '',
        operation: '',
        military: false,
        squad: false,
        neededBoosts: null,
        miscBoosts: null,
        now: 100,
    };
    const pick = idleReuse.pickIdleCreep([candidate], request);
    assert.strictEqual(pick, null, 'active road job must not be reassigned');
}

function loadRemoteBuilder(creep, gameOverrides) {
    const code = fs.readFileSync(path.join(ROOT, 'default/roles/role.remoteBuilder.js'), 'utf8');
    const noop = function () {};
    const stub = new Proxy(function () {}, {
        get() {
            return noop;
        },
    });
    const sandbox = {
        module: {exports: {}},
        exports: {},
        require: () => stub,
        console: {log: noop, error: noop},
        Game: Object.assign({
            time: 100,
            rooms: {E41S27: {name: 'E41S27', level: 5, memory: {}}, E41S28: creep.room},
            getObjectById: () => null,
            map: {getRoomLinearDistance: () => 1},
        }, gameOverrides || {}),
        Memory: {},
        INTEL: {},
        RESOURCE_ENERGY: 'energy',
        MY_ROOMS: ['E41S27'],
        MY_ROOM_SET: new Set(['E41S27']),
        log: {d: noop, a: noop, e: noop},
        RoomPosition: function () {},
        profiler: {registerClass: noop},
        COMBAT_ROLES: [],
        BOOST_USE: {},
        CREEP_LIFE_TIME: 1500,
        BUCKET_MAX: 10000,
        ROOM_CPU_ARRAY: {},
        average: () => 0,
        roomLink: () => '',
        loadRole: () => null,
        noteRoleCpu: noop,
        noteRemoteCreepCpu: noop,
    };
    sandbox.global = sandbox;
    vm.runInNewContext(code, sandbox);
    return sandbox.module.exports;
}

function makeCreep(overrides) {
    const noop = function () {};
    const creep = {
        name: 'rb1',
        memory: {
            role: 'remoteBuilder',
            colony: 'E41S27',
            destination: 'E41S28',
            other: {roadRoom: 'E41S28'},
        },
        body: [{type: 'work'}, {type: 'carry'}, {type: 'move'}],
        ticksToLive: 1000,
        pos: {roomName: 'E41S28', getRangeTo: () => 1},
        store: {energy: 50},
        room: {
            name: 'E41S28',
            memory: {},
            controller: {my: false},
            sources: [],
            roads: [],
            containers: [],
            droppedEnergy: [],
            myCreeps: [],
        },
        isFull: false,
        spawning: false,
        say: noop,
        shibMove: noop,
        idleFor: noop,
        withdrawResource: noop,
        locateEnergy: noop,
        harvest: noop,
        repair: noop,
        build: noop,
        recycleCreep: noop,
        fleeHome: noop,
        skThreatNear: () => false,
        skSafety: () => false,
        builderFunction: noop,
        constructionWork: noop,
        parkOffBunkerTraffic: () => false,
    };
    return Object.assign(creep, overrides || {});
}

function testPartialEnergySetsWorking() {
    const creep = makeCreep();
    const Role = loadRemoteBuilder(creep);
    new Role(creep);
    assert.strictEqual(creep.memory.working, true, 'partial energy in road room must set working');
}

function testPartialEnergyBuilds() {
    let built = 0;
    const creep = makeCreep({
        memory: {
            role: 'remoteBuilder',
            colony: 'E41S27',
            destination: 'E41S28',
            working: true,
            constructionSite: 'site1',
            other: {roadRoom: 'E41S28'},
        },
        builderFunction: function () { built++; },
    });
    const site = {id: 'site1', pos: {roomName: 'E41S28'}};
    const Role = loadRemoteBuilder(creep, {
        getObjectById: (id) => (id === 'site1' ? site : null),
    });
    new Role(creep);
    assert.strictEqual(built, 1, 'remote builder with energy must build an assigned site');
}

testIdleReusePreservesRoadJob();
testPartialEnergySetsWorking();
testPartialEnergyBuilds();
console.log('remote-builder-reuse-harness: ok');
