'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

Object.assign(global, require('./screeps-constants.js'));

const roleFile = path.join(__dirname, '..', 'default', 'roles', 'role.stationaryHarvester.js');

function loadRole() {
    const stubs = {
        'tools.profiler': {registerClass() {}, registerObject() {}},
        planUtils: {harvestStandPos: () => null, sourceDumpLink: () => null},
        bodyEconomic: {bootstrapEconomy: () => false, bootstrapExtensionSitesQueued: () => false},
    };
    const module = {exports: {}};
    const requireStub = (name) => {
        if (!(name in stubs)) throw new Error('unexpected require: ' + name);
        return stubs[name];
    };
    new Function('module', 'exports', 'require', fs.readFileSync(roleFile, 'utf8'))(module, module.exports, requireStub);
    return module.exports;
}

function makePos(x, y) {
    const range = (target) => {
        const o = target.pos || target;
        return Math.max(Math.abs(x - o.x), Math.abs(y - o.y));
    };
    return {
        x, y, roomName: 'W1N1',
        getRangeTo: range,
        isNearTo: (target) => range(target) <= 1,
        isEqualTo: (target) => range(target) === 0,
    };
}

const objects = {};

function addSource(n, x) {
    objects['source' + n] = {id: 'source' + n, pos: makePos(x, 10), energy: 3000, memory: {}};
    objects['pad' + n] = {id: 'pad' + n, pos: makePos(x - 1, 10), hits: 1000, store: {energy: 0}};
}

addSource(1, 11);
addSource(2, 31);

function harvester(id, sourceNumber, ttl, pos) {
    const creep = {
        id,
        ticksToLive: ttl,
        pos,
        store: {energy: 0, getFreeCapacity: () => 50},
        memory: {
            role: 'stationaryHarvester',
            onContainer: true,
            containerID: 'pad' + sourceNumber,
            assignment: 'source' + sourceNumber,
            extensionsFound: true,
            other: {source: 'source' + sourceNumber, stationary: true, linkCheck: true},
        },
        harvests: 0,
        suicides: 0,
        getActiveBodyparts: () => 5,
        harvest() { this.harvests++; return OK; },
        suicide() { this.suicides++; return OK; },
    };
    return creep;
}

function makeRoom(harvesters) {
    const creeps = harvesters.slice();
    while (creeps.length < 20) creeps.push({id: 'filler' + creeps.length, memory: {role: 'hauler'}});
    const counter = {walks: 0};
    const myCreeps = new Proxy(creeps, {
        get(target, prop) {
            if (prop === '0') counter.walks++;
            return target[prop];
        },
    });
    const room = {name: 'W1N1', memory: {}, myCreeps};
    harvesters.forEach((c) => { c.room = room; });
    return {room, counter};
}

global.Game = {time: 100, getObjectById: (id) => objects[id] || null};
const Role = loadRole();

function tick(creep) {
    const role = Object.create(Role.prototype);
    role.creep = creep;
    role.room = creep.room;
    return role.tryParkedFastPath();
}

// Healthy harvesters share one census per room per tick.
for (const ttl of [800, 400]) {
    Game.time++;
    const subject = harvester('subject', 1, ttl, makePos(10, 10));
    const peer = harvester('peer', 1, 300, makePos(20, 20));
    const other = harvester('other', 2, ttl, makePos(30, 10));
    const {counter} = makeRoom([subject, peer, other]);
    assert.strictEqual(tick(subject), true);
    assert.strictEqual(tick(other), true);
    assert.strictEqual(subject.harvests, 1);
    assert.strictEqual(other.harvests, 1);
    assert.strictEqual(subject.suicides, 0);
    assert.strictEqual(counter.walks, 1, 'myCreeps walked more than once at TTL ' + ttl);
}

// A longer-lived replacement in position still takes the pad.
for (const ttl of [800, 150]) {
    Game.time++;
    const subject = harvester('subject', 1, ttl, makePos(10, 10));
    const replacement = harvester('replacement', 1, 1400, makePos(9, 10));
    makeRoom([subject, replacement]);
    assert.strictEqual(tick(subject), true);
    assert.strictEqual(subject.suicides, 1, 'did not yield at TTL ' + ttl);
}

// A sole harvester never yields.
Game.time++;
const sole = harvester('sole', 1, 80, makePos(10, 10));
makeRoom([sole]);
assert.strictEqual(tick(sole), true);
assert.strictEqual(sole.suicides, 0);
assert.strictEqual(sole.harvests, 1);

console.log('PASS stationary-harvester-ttl-census-harness');
