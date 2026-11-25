/*
 * Idle-creep reuse: body, boost, TTL, and duty rules.
 * Does not need the Screeps VM.
 * Run: node test/idle-reuse-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const idle = require('../default/modules/spawning/idleReuse');
const harvest = require('../default/modules/harvestCpu');

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function roomCoords(roomName) {
    const match = /^([WE])(\d+)([NS])(\d+)$/.exec(roomName);
    let x = parseInt(match[2], 10);
    let y = parseInt(match[4], 10);
    if (match[1] === 'W') x = -x - 1;
    if (match[3] === 'S') y = -y - 1;
    return {x, y};
}

function linear(a, b) {
    if (a === b) return 0;
    const ca = roomCoords(a);
    const cb = roomCoords(b);
    return Math.max(Math.abs(ca.x - cb.x), Math.abs(ca.y - cb.y));
}

const NOW = 20000;
global.Game = {
    time: NOW,
    creeps: {},
    map: {getRoomLinearDistance: linear},
};
global.BOOST_USE = {
    attack: ['XUH2O', 'UH2O', 'UH'],
    ranged_attack: ['XKHO2', 'KHO2', 'KO'],
    heal: ['XLHO2', 'LHO2', 'LO'],
    tough: ['XGHO2', 'GHO2', 'GO'],
    move: ['XZHO2', 'ZHO2', 'ZO'],
    build: ['XLH2O', 'LH2O', 'LH'],
    upgrade: ['XGH2O', 'GH2O', 'GH'],
    harvest: ['XUHO2', 'UHO2', 'UO'],
    dismantle: ['XZH2O', 'ZH2O', 'ZH'],
};

const HEAPS = Object.create(null);
global.creepHeap = function (name) {
    return HEAPS[name] || (HEAPS[name] = {});
};

function parts(spec) {
    const body = [];
    for (let i = 0; i < spec.length; i++) {
        const row = spec[i];
        const n = row[1];
        for (let k = 0; k < n; k++) {
            const part = {type: row[0], hits: row[2] == null ? 100 : row[2]};
            if (row[3]) part.boost = row[3];
            body.push(part);
        }
    }
    return body;
}

function haulerBody(carry, move) {
    const body = [];
    for (let i = 0; i < carry; i++) body.push('carry');
    for (let i = 0; i < move; i++) body.push('move');
    return body;
}

function candidate(over) {
    return Object.assign({
        name: 'h1',
        role: 'hauler',
        body: parts([['carry', 5], ['move', 5]]),
        ticksToLive: 1200,
        roomName: 'E10N10',
        recycling: false,
        idleUntil: NOW + 10,
        idleSince: NOW - idle.IDLE_SUSTAIN,
        threat: false,
        colony: 'E8N10',
        destination: '',
        assignment: '',
        operation: '',
        military: false,
        spawning: false,
        stationary: false,
        needsRenewal: false,
        trailer: false,
        squad: false,
    }, over);
}

function request(over) {
    return Object.assign({
        role: 'hauler',
        body: haulerBody(5, 5),
        destination: '',
        colony: 'E10N10',
        jobRoom: 'E10N10',
        assignment: '',
        operation: '',
        military: false,
        squad: false,
        now: NOW,
    }, over);
}

// --- part counts ---
assert(idle.bodyMatches(parts([['carry', 5], ['move', 5]]), haulerBody(5, 5)), 'exact carry/move matches');
assert(!idle.bodyMatches(parts([['carry', 4], ['move', 5]]), haulerBody(5, 5)), 'short a carry does not match');
assert(!idle.bodyMatches(parts([['carry', 6], ['move', 5]]), haulerBody(5, 5)), 'an extra carry does not match');
assert(!idle.bodyMatches(parts([['carry', 5], ['move', 5], ['work', 1]]), haulerBody(5, 5)), 'an extra work does not match');
assert(!idle.bodyMatches(
    parts([['carry', 4, 100], ['carry', 1, 0], ['move', 5]]),
    haulerBody(5, 5)
), 'a dead carry is not a live part');
assert(!idle.bodyMatches(parts([['carry', 5], ['move', 5]]), []), 'an empty request matches nothing');

// --- boosts ---
const healBody = ['heal', 'heal', 'move', 'move'];
const healed = parts([['heal', 2, 100, 'XLHO2'], ['move', 2]]);
const weakHeal = parts([['heal', 2, 100, 'LO'], ['move', 2]]);
const halfHeal = parts([['heal', 1, 100, 'XLHO2'], ['heal', 1], ['move', 2]]);
const healBoost = {boostPart: 'heal', boost: 'XLHO2', amount: 2};
assert(idle.bodyMatches(healed, healBody, healBoost), 'XLHO2 on every requested heal matches');
assert(!idle.bodyMatches(weakHeal, healBody, healBoost), 'a weaker heal tier does not match XLHO2');
assert(!idle.bodyMatches(halfHeal, healBody, healBoost), 'one boosted heal does not cover two');
assert(!idle.bodyMatches(parts([['heal', 2], ['move', 2]]), healBody, healBoost), 'an unboosted body does not match a boost request');
assert(idle.bodyMatches(
    parts([['heal', 2, 100, 'XLHO2'], ['move', 2]]),
    healBody,
    {boostPart: 'heal', boost: 'LO', amount: 2}
), 'a stronger heal tier covers a weaker request');
assert(!idle.bodyMatches(
    parts([['heal', 2, 100, 'XLHO2'], ['move', 2, 100, 'XZHO2']]),
    healBody,
    healBoost
), 'a boost on a part the request does not boost is not a match');
assert(!idle.bodyMatches(healed, healBody), 'a boosted body does not take an unboosted job');
assert(idle.bodyMatches(
    parts([['work', 1, 100, 'LH'], ['move', 1]]),
    ['work', 'move'],
    null,
    ['work']
), 'misc.boosts accepts any listed tier on that part');
assert(!idle.bodyMatches(
    parts([['work', 1], ['move', 1]]),
    ['work', 'move'],
    null,
    ['work']
), 'misc.boosts rejects an unboosted part');
assert(!idle.bodyMatches(
    parts([['work', 1, 100, 'XGH2O'], ['move', 1]]),
    ['work', 'move'],
    {boostPart: 'work', boost: 'XLH2O', amount: 1}
), 'an upgrade boost does not cover a build request');
assert(idle.bodyMatches(
    parts([['work', 1, 100, 'XLH2O'], ['move', 1]]),
    ['work', 'move'],
    {boostPart: 'work', boost: 'LH', amount: 1}
), 'build T3 covers a build T1 request');

delete global.BOOST_USE;
assert(!idle.bodyMatches(weakHeal, healBody, healBoost), 'fallback tiers still reject a weaker heal');
global.BOOST_USE = {
    heal: ['CUSTOM_T3', 'XLHO2', 'LO'],
    move: ['XZHO2', 'ZHO2', 'ZO'],
    work: ['XLH2O', 'LH2O', 'LH'],
    tough: ['XGHO2', 'GHO2', 'GO'],
};
assert(idle.bodyMatches(
    parts([['heal', 2, 100, 'CUSTOM_T3'], ['move', 2]]),
    healBody,
    {boostPart: 'heal', boost: 'XLHO2', amount: 2}
), 'BOOST_USE order is what "better tier" means');

// --- travel and TTL ---
const even = parts([['carry', 5], ['move', 5]]);
const slow = parts([['carry', 5], ['move', 1]]);
const fast = parts([['carry', 5], ['move', 1, 100, 'XZHO2']]);
assert(idle.roomDistance('E10N10', 'E10N10') === 0, 'same room is no trip');
assert(idle.travelTicks('E10N10', 'E10N10', even) === 0, 'same room travel is 0');
assert(idle.ticksNeeded('E10N10', 'E10N10', even) === idle.MIN_JOB_TICKS, 'same room still needs work ticks');
assert(idle.travelTicks('E10N10', 'E11N10', even) === 50, 'a 1:1 body spends 50 ticks on one room');
assert(idle.ticksNeeded('E10N10', 'E11N10', even) === 150, 'one room plus the work floor');
assert(idle.travelTicks('E10N10', 'E11N10', slow) === 250, 'five carry on one move take 5 ticks a tile');
assert(idle.ticksNeeded('E10N10', 'E11N10', slow) === 350, 'slow travel is part of the TTL bill');
assert(idle.travelTicks('E10N10', 'E11N10', fast) === 100, 'XZHO2 move cuts the plains trip');
assert(idle.travelTicks('E10N10', 'E11N10', parts([['carry', 2]])) === Infinity, 'no MOVE cannot leave the room');

const map = global.Game.map;
global.Game.map = null;
assert(idle.roomDistance('W1N1', 'E1N1') === 3, 'fallback distance crosses the meridian');
assert(idle.roomDistance('E10N10', 'E12N11') === 2, 'fallback distance is chebyshev');
global.Game.map = map;

function pick(overCreep, overReq) {
    return idle.pickIdleCreep([candidate(overCreep)], request(overReq));
}

assert(pick(), 'a sustained idle hauler in range is reused');
assert(!pick({ticksToLive: idle.ticksNeeded('E10N10', 'E10N10', even) - 1}), 'one tick short of the job is a spawn');
assert(pick({ticksToLive: idle.ticksNeeded('E10N10', 'E10N10', even)}), 'TTL equal to travel plus work is enough');
assert(!pick({roomName: 'E12N10', ticksToLive: 199}), 'two rooms away needs 200 ticks');
assert(pick({roomName: 'E12N10', ticksToLive: 200}), 'two rooms at 200 ticks covers plains plus work');
assert(pick({roomName: 'E11N10', ticksToLive: 150}), 'one room away at 150 ticks covers the trip');
assert(!pick({roomName: 'E48S21', ticksToLive: 5000}, {jobRoom: 'E35S17', colony: 'E35S17'}), 'a creep 13 rooms away is not reused even with plenty of TTL');
assert(pick({roomName: 'E38S17', ticksToLive: 1200}, {jobRoom: 'E35S17', colony: 'E35S17'}), 'a creep 3 rooms away is reused');
assert(!pick({
    body: parts([['carry', 2]]),
    roomName: 'E11N10',
    ticksToLive: 1400,
}, {body: ['carry', 'carry']}), 'a 0-MOVE body is not walked to another room');
assert(pick({
    body: parts([['carry', 2]]),
    roomName: 'E10N10',
    ticksToLive: 100,
}, {body: ['carry', 'carry']}), 'a 0-MOVE body already in the job room can work');
const boostedMove = parts([['carry', 5], ['move', 1, 100, 'XZHO2']]);
const slowRequest = {body: haulerBody(5, 1), neededBoosts: {moveBoost: 'XZHO2'}};
assert(pick({
    body: boostedMove,
    roomName: 'E11N10',
    ticksToLive: 200,
}, slowRequest), 'a boosted MOVE is credited in the travel bill');
assert(!pick({
    body: boostedMove,
    roomName: 'E11N10',
    ticksToLive: 199,
}, slowRequest), 'one tick under the boosted trip is not enough');

// --- duty: defense and operations stay put ---
assert(!pick({role: 'defender'}), 'a defender is never reused');
assert(!pick({operation: 'guard'}), 'an operation creep is never reused');
assert(!pick({military: true}), 'a military creep is never reused');
assert(!pick({squad: true}), 'a squad body is never reused');
assert(!pick({threat: true}), 'a creep in a threatened room stays there');
assert(!pick({role: 'stationaryHarvester'}), 'a stationary harvester is not a donor');
assert(!pick({needsRenewal: true}), 'a creep renewing at the spawn stays there');
assert(!pick({trailer: true}), 'a truck that is towing is not pulled');
assert(!pick({spawning: true}), 'a spawning creep is not reused');
assert(!pick({idleSince: NOW - (idle.IDLE_SUSTAIN - 1)}), 'a short idle is the gap between loads');
assert(pick({idleSince: NOW - idle.IDLE_SUSTAIN}), 'idle for the sustain window can be reused');
assert(!pick({recycling: false, idleUntil: NOW}), 'an expired idle timer is not idle');
assert(pick({
    recycling: true,
    idleUntil: 0,
    idleSince: 0,
    colony: 'E10N10',
}), 'a recycling creep is free even without an idle timer');
assert(!pick({colony: 'E10N10', role: 'hauler'}), 'the creep that already holds this slot is not its own replacement');
assert(pick({colony: 'E10N10', recycling: true, idleUntil: 0, idleSince: 0}), 'recycling drops the slot, so the same colony can reuse it');
assert(!pick(null, {military: true}), 'a military spawn does not take an idle hauler');
assert(!pick(null, {operation: 'roomDenial'}), 'an operation spawn does not take an idle hauler');
assert(!pick(null, {squad: true}), 'a waitFor wave is spawned, not filled from the idle list');
assert(!pick({role: 'drone'}), 'a drone is not a hauler');
assert(!pick({lowPower: true}), 'a hauler sitting in a full room stays there');
assert(pick({
    lowPower: true,
    recycling: true,
    idleUntil: 0,
    idleSince: 0,
    colony: 'E8N10',
}), 'a recycling creep from a full room can still take another colony\'s job');
assert(!pick(
    {role: 'hauler'},
    {role: 'remoteHauler', destination: 'E11N10', jobRoom: 'E11N10'}
), 'a colony hauler is not the yield-sized remote haul body');
assert(!pick(
    {role: 'remoteHauler', body: parts([['carry', 2], ['move', 2]])},
    {role: 'remoteHauler', destination: 'E11N10', jobRoom: 'E11N10', body: haulerBody(5, 5), assignment: ''}
), 'a remote hauler still needs the same part counts');

// yieldPerCPU sizes the miner and the haul carry. The continuous floor is
// not that body, and a creep still assigned to a source is in its burst sleep.
const burstWork = harvest.burstWorkParts({
    yieldPerCpu: 15,
    sourceEnergy: 3000,
    costPerWork: 100,
    floor: 6,
    harvestPower: 2,
    regenTime: 300,
    life: 1500,
});
const haulCarry = harvest.transferCarryParts({
    yieldPerCpu: 15,
    sourceEnergy: 3000,
    moveRatio: 1,
    life: 1500,
    maxCarry: 32,
});
assert(burstWork === 15, 'the harness sizes the same 15 WORK miner yield 15 spawns');
assert(haulCarry > 1, 'yield 15 grows haul carry past one part, got ' + haulCarry);

function repeatPart(type, n) {
    const body = [];
    for (let i = 0; i < n; i++) body.push(type);
    return body;
}
const burstMiner = repeatPart('work', burstWork).concat(['carry'], repeatPart('move', burstWork));
const floorMiner = repeatPart('work', 6).concat(['carry'], repeatPart('move', 6));
const minerJob = {
    role: 'remoteHarvester',
    body: burstMiner,
    destination: 'E12N10',
    jobRoom: 'E12N10',
    assignment: 'src-new',
    colony: 'E10N10',
};
assert(!pick({
    role: 'remoteHarvester',
    body: parts([['work', 6], ['carry', 1], ['move', 6]]),
    recycling: true,
    idleUntil: 0,
    idleSince: 0,
    assignment: 'src-old',
    ticksToLive: 1200,
}, minerJob), 'a continuous-floor miner does not fill a yield-sized miner job');
assert(parts([['work', 6], ['carry', 1], ['move', 6]]).length === floorMiner.length, 'floor body is 6 WORK');
assert(pick({
    role: 'remoteHarvester',
    body: parts([['work', burstWork], ['carry', 1], ['move', burstWork]]),
    recycling: true,
    idleUntil: 0,
    idleSince: 0,
    assignment: 'src-dropped',
    roomName: 'E11N10',
    ticksToLive: 800,
}, minerJob), 'a recycling miner with the yield body takes the new source');
assert(!pick({
    role: 'remoteHarvester',
    body: parts([['work', burstWork], ['carry', 1], ['move', burstWork]]),
    recycling: false,
    assignment: 'src-live',
    roomName: 'E11N10',
    ticksToLive: 1200,
}, minerJob), 'a miner sleeping on its source is not reused');

const haulBody = repeatPart('carry', haulCarry).concat(repeatPart('move', haulCarry));
const haulJob = {
    role: 'remoteHauler',
    body: haulBody,
    destination: 'E12N10',
    jobRoom: 'E12N10',
    assignment: 'src-new',
    colony: 'E10N10',
};
assert(!pick({
    role: 'remoteHauler',
    body: parts([['carry', 1], ['move', 1]]),
    recycling: true,
    idleUntil: 0,
    idleSince: 0,
    ticksToLive: 1200,
    roomName: 'E11N10',
}, haulJob), 'one CARRY does not fill the yield-sized haul');
assert(pick({
    role: 'remoteHauler',
    body: parts([['carry', haulCarry], ['move', haulCarry]]),
    recycling: true,
    idleUntil: 0,
    idleSince: 0,
    assignment: 'src-dropped',
    roomName: 'E11N10',
    ticksToLive: 900,
}, haulJob), 'a recycling hauler with the yield carry takes the new source');
assert(!pick({
    role: 'remoteHauler',
    body: parts([['carry', haulCarry], ['move', haulCarry]]),
    recycling: false,
    assignment: 'src-live',
    roomName: 'E11N10',
    ticksToLive: 1200,
}, haulJob), 'a remote hauler waiting on its pad stays with that source');

// Closest body wins. Same distance prefers one that is already recycling.
const near = candidate({name: 'near', roomName: 'E10N10', ticksToLive: 400});
const far = candidate({name: 'far', roomName: 'E14N10', ticksToLive: 1400});
assert(idle.pickIdleCreep([far, near], request()).name === 'near', 'the closer idle creep gets the job');
const recycle = candidate({name: 'recycle', recycling: true, idleUntil: 0, idleSince: 0, ticksToLive: 400});
const sitting = candidate({name: 'sitting', ticksToLive: 900});
assert(idle.pickIdleCreep([sitting, recycle], request()).name === 'recycle', 'recycling wins a tie so the donor keeps its counted creep');

// --- registry: claim looks up names, it does not walk Game.creeps ---
idle.resetIdleRegistry();
const registered = {
    name: 'regHaul',
    spawning: false,
    ticksToLive: 900,
    body: parts([['carry', 5], ['move', 5]]),
    memory: {role: 'hauler', colony: 'E8N10', recycling: true},
    room: {name: 'E11N10'},
    pos: {roomName: 'E11N10'},
};
const decoy = {
    name: 'decoyHaul',
    spawning: false,
    ticksToLive: 1400,
    body: parts([['carry', 5], ['move', 5]]),
    memory: {role: 'hauler', colony: 'E10N10', recycling: true},
    room: {name: 'E10N10'},
    pos: {roomName: 'E10N10'},
};
let scanned = false;
const bag = {regHaul: registered, decoyHaul: decoy};
global.Game.creeps = new Proxy(bag, {
    get(target, prop) {
        return target[prop];
    },
    ownKeys() {
        scanned = true;
        throw new Error('scanned Game.creeps');
    },
    getOwnPropertyDescriptor(target, prop) {
        if (Object.prototype.hasOwnProperty.call(target, prop)) {
            return {configurable: true, enumerable: true, value: target[prop]};
        }
        return undefined;
    },
});
idle.noteRecycling(registered);
let threw = false;
let reused = false;
try {
    reused = idle.tryReassignIdle(
        {name: 'E10N10'},
        {role: 'hauler', other: {source: 'src', tag: 1}, misc: {}},
        haulerBody(5, 5)
    );
} catch (e) {
    threw = true;
}
assert(!threw && !scanned, 'claim does not enumerate Game.creeps');
assert(reused === true, 'the registered recycling hauler is reassigned');
assert(registered.memory.role === 'hauler', 'role is the requested hauler');
assert(registered.memory.colony === 'E10N10', 'colony becomes the spawning room');
assert(registered.memory._reuseTo === 'E10N10', 'a creep in another room is sent to the job');
assert(registered.memory.recycling === undefined, 'recycling clears once the creep has a job');
assert(registered.memory.other.tag === 1, 'job memory is copied onto the creep');
assert(decoy.memory.recycling === true, 'a closer creep that was never registered stays put');
const queuedOther = {source: 'keep'};
idle.resetIdleRegistry();
const home = {
    name: 'homeHaul',
    spawning: false,
    ticksToLive: 800,
    body: parts([['carry', 5], ['move', 5]]),
    memory: {role: 'hauler', colony: 'E2N2', recycling: true, destination: 'E9N9', storageDestination: 'old'},
    room: {name: 'E10N10'},
    pos: {roomName: 'E10N10'},
};
global.Game.creeps = {homeHaul: home};
idle.noteRecycling(home);
assert(idle.tryReassignIdle({name: 'E10N10'}, {role: 'hauler', other: queuedOther, misc: {boosts: []}}, haulerBody(5, 5)), 'in-room recycling hauler is reused');
queuedOther.source = 'mutated';
assert(home.memory.other.source === 'keep', 'the creep does not share the queue other object');
assert(home.memory._reuseTo === undefined, 'a creep already in the job room is not given a trip');
assert(home.memory.destination === undefined, 'the old destination is cleared for a local haul');
assert(home.memory.storageDestination === undefined, 'the old drop target is cleared');
assert(!global._idleReg.hauler || global._idleReg.hauler.indexOf('homeHaul') === -1, 'the reassigned creep leaves the idle list');

// Defender never enters the list, even if something marks it recycling.
idle.resetIdleRegistry();
const guard = {
    name: 'guard1',
    memory: {role: 'defender', recycling: true, colony: 'E10N10'},
    room: {name: 'E10N10'},
    pos: {roomName: 'E10N10'},
    body: parts([['attack', 1], ['move', 1]]),
    ticksToLive: 1000,
};
global.Game.creeps = {guard1: guard};
idle.noteRecycling(guard);
idle.noteIdle(guard);
assert(!global._idleReg.defender, 'defense creeps are not registered');

// --- Creep.idle getter: named, cheap source range, same parking rules ---
const idleProtoPath = path.join(__dirname, '..', 'default', 'prototypes', 'prototype.creep.js');
const idleProtoSource = fs.readFileSync(idleProtoPath, 'utf8');
assert(/get:\s*function\s+idle\s*\(\)/.test(idleProtoSource), 'Creep.idle getter is named idle');
assert(!/lookForNearby\(LOOK_SOURCES/.test(idleProtoSource), 'Creep.idle does not scan LOOK_SOURCES');
assert(/const sources = this\.room && this\.room\.sources;/.test(idleProtoSource), 'Creep.idle checks room.sources directly');
assert(/heap\.idleReadTick === Game\.time/.test(idleProtoSource), 'idleg1: Creep.idle memoizes one read per creep per tick');
assert(/set: function \(val\) \{\s*const heap = creepIdleState\(this\);\s*heap\.idleReadTick = undefined;/.test(idleProtoSource), 'idleg1: Creep.idle setter invalidates the per-tick memo');

const getterMatch = /get:\s*function\s+idle\s*\(\)\s*\{([\s\S]*?)\n    \},\n    set: function \(val\)/.exec(idleProtoSource);
assert(getterMatch, 'Creep.idle getter body can be loaded for behavior checks');
if (getterMatch) {
    const idleCalls = {expire: 0, clear: 0, note: 0, yield: 0, mark: 0, move: 0, look: 0};
    const fakeIntel = Object.create(null);
    const fakeRequire = function (name) {
        if (name === 'siegeSquad') {
            return {squadOwnsBody: () => false, boostsPending: () => false};
        }
        return {};
    };
    const fakeCreepIdleState = function (creep) {
        const heap = global.creepHeap(creep.name);
        if (creep.memory) {
            if (creep.memory.idle !== undefined) {
                heap.idle = creep.memory.idle;
                delete creep.memory.idle;
                heap.idleReadTick = undefined;
            }
            if (creep.memory.idleSet !== undefined) {
                heap.idleSet = creep.memory.idleSet;
                delete creep.memory.idleSet;
                heap.idleReadTick = undefined;
            }
        }
        return heap;
    };
    const fakeIsIdleParked = function (creep) {
        const mem = creep.memory;
        if (!mem) return false;
        const role = mem.role;
        if ((role === 'remoteHarvester' || role === 'remoteBuilder' || role === 'roadBuilder' || role === 'reserver')
            && creep.room && creep.room.controller && creep.room.controller.my) {
            return false;
        }
        if (role === 'remoteHarvester' && mem.destination
            && creep.room && creep.room.name !== mem.destination) {
            return false;
        }
        return !!(mem.onContainer || mem.inPosition || mem.inPlace || mem.role === 'hubManager');
    };
    const fakeParkOffBunkerTraffic = function () { return false; };
    const fakeFindYieldDirection = function () { idleCalls.yield++; return 2; };
    const fakeMarkMoveBlocked = function () { idleCalls.mark++; };
    const fakeNearIdleBlockingStructure = function () { return false; };
    const fakeIcons = new Proxy({}, {get: (target, key) => String(key)});
    const fakeUnderscore = {sample: (list) => list[0]};
    const idleGetter = new Function(
        'creepIdleState', 'require', 'Game', 'INTEL', 'MOVE', 'CLAIM', 'ATTACK', 'RANGED_ATTACK',
        'ICONS', '_', 'expireIdle', 'clearIdle', 'noteIdle', 'isIdleParked', 'parkOffBunkerTraffic',
        'findYieldDirection', 'markMoveBlocked', 'nearIdleBlockingStructure',
        'return function idleUnderTest() {' + getterMatch[1] + '\n};'
    )(
        fakeCreepIdleState,
        fakeRequire,
        global.Game,
        fakeIntel,
        'move',
        'claim',
        'attack',
        'ranged_attack',
        fakeIcons,
        fakeUnderscore,
        () => { idleCalls.expire++; },
        () => { idleCalls.clear++; },
        () => { idleCalls.note++; },
        fakeIsIdleParked,
        fakeParkOffBunkerTraffic,
        fakeFindYieldDirection,
        fakeMarkMoveBlocked,
        fakeNearIdleBlockingStructure
    );

    function resetIdleCalls() {
        idleCalls.expire = 0;
        idleCalls.clear = 0;
        idleCalls.note = 0;
        idleCalls.yield = 0;
        idleCalls.mark = 0;
        idleCalls.move = 0;
        idleCalls.look = 0;
        for (const key in fakeIntel) delete fakeIntel[key];
    }

    function makeIdleCreep(over) {
        over = over || {};
        const name = over.name || 'idleProbe';
        const roomName = over.roomName || 'E10N10';
        const source = {id: 'src1', range: over.sourceRange == null ? 2 : over.sourceRange};
        HEAPS[name] = Object.assign({idle: NOW + 100}, over.heap || {});
        const room = Object.assign({
            name: roomName,
            sources: over.sources || [source],
            hostileCreeps: over.hostiles || [],
            controller: over.controller === undefined ? {my: true} : over.controller,
        }, over.room || {});
        const pos = {
            x: over.x == null ? 25 : over.x,
            y: over.y == null ? 25 : over.y,
            roomName,
            isExit: () => !!over.exit,
            checkForRoad: () => !!over.road,
            checkForContainer: () => !!over.container,
            getRangeTo: (target) => (target && target.range != null ? target.range : 99),
            lookForNearby: () => {
                idleCalls.look++;
                throw new Error('Creep.idle should not call lookForNearby');
            },
        };
        return {
            name,
            id: over.id || name,
            room,
            pos,
            parkOffBunkerTraffic: fakeParkOffBunkerTraffic,
            memory: Object.assign({role: 'hauler', colony: 'E10N10'}, over.memory || {}),
            ticksToLive: over.ticksToLive == null ? 1000 : over.ticksToLive,
            className: over.className,
            hasActiveBodyparts: (type) => {
                if (type === 'move') return !over.noMove;
                if (type === 'claim') return !!over.claim;
                return false;
            },
            say: () => {},
            move: () => {
                idleCalls.move++;
                return 0;
            },
        };
    }

    resetIdleCalls();
    const harvestPad = makeIdleCreep({
        name: 'harvestPad',
        memory: {role: 'stationaryHarvester', onContainer: true},
        sourceRange: 2,
        road: true,
    });
    assert(idleGetter.call(harvestPad) === NOW + 100, 'harvest-pad idle still holds near a room source');
    assert(idleCalls.look === 0, 'harvest-pad idle does not call lookForNearby');
    assert(idleCalls.yield === 0 && idleCalls.move === 0, 'harvest-pad idle does not step off its pad');

    resetIdleCalls();
    const fledRemote = makeIdleCreep({
        name: 'fledRemote',
        memory: {role: 'remoteHarvester', destination: 'E9N9', onContainer: true},
        sourceRange: 1,
        road: true,
    });
    assert(idleGetter.call(fledRemote) === NOW + 100, 'fled remote keeps its timer after stepping clear');
    assert(idleCalls.yield > 0 && idleCalls.move > 0, 'fled remote next to a colony source steps off the road');

    resetIdleCalls();
    const exitCreep = makeIdleCreep({name: 'exitCreep', exit: true});
    assert(idleGetter.call(exitCreep) === 0, 'exit tiles still refuse idle');
    assert(HEAPS.exitCreep.idleSet === undefined, 'exit idle clears the idle-set marker');

    resetIdleCalls();
    const noMove = makeIdleCreep({name: 'noMove', noMove: true, sourceRange: 99});
    assert(idleGetter.call(noMove) === 0, '0-MOVE off a work tile still runs so it can request a tow');
    assert(idleCalls.clear > 0, '0-MOVE off a work tile clears the idle registry');
    assert(HEAPS.noMove.idle === undefined, '0-MOVE off a work tile drops its idle timer');

    resetIdleCalls();
    const underAttack = makeIdleCreep({name: 'underAttack', hostiles: [{id: 'invader'}]});
    assert(idleGetter.call(underAttack) === 0, 'hostiles clear idle');
    assert(idleCalls.clear > 0 && idleCalls.expire === 0, 'hostiles use clearIdle, not expireIdle');
    assert(HEAPS.underAttack.idle === undefined, 'hostiles drop the idle timer');

    resetIdleCalls();
    fakeIntel.E10N10 = {threatLevel: 2};
    const threatened = makeIdleCreep({name: 'threatened'});
    assert(idleGetter.call(threatened) === 0, 'threatLevel clears idle');
    assert(idleCalls.clear > 0 && idleCalls.expire === 0, 'threatLevel uses clearIdle, not expireIdle');

    resetIdleCalls();
    const repeat = makeIdleCreep({name: 'repeat', road: true, sourceRange: 99});
    assert(idleGetter.call(repeat) === NOW + 100, 'first idle read returns the timer');
    const yieldsAfterFirst = idleCalls.yield;
    assert(idleGetter.call(repeat) === NOW + 100, 'repeat idle read returns the cached timer');
    assert(idleCalls.yield === yieldsAfterFirst, 'repeat idle read does not repeat side effects');
}

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('idle reuse harness ok');
