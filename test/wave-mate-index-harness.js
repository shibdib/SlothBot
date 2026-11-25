/*
 * Wave-mate index: the role-only candidate list must give the same mates as
 * a brute-force scan, be built once per tick, and still see live memory.
 * Run: node test/wave-mate-index-harness.js
 */

'use strict';

const path = require('path');
const shape = require(path.join(__dirname, '../default/modules/siegeSquad.js'));

let failed = 0;
let passed = 0;
function assert(cond, msg) {
    if (cond) passed++;
    else {
        failed++;
        console.error('FAIL ' + msg);
    }
}

// Deterministic PRNG so failures reproduce.
let seed = 12345;
function rnd() {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
}
function pick(list) {
    return list[Math.floor(rnd() * list.length)];
}

const ROLES = ['longbowSquad', 'longbow', 'harvester', 'hauler', 'waller', 'longbowSquad'];
const DESTS = ['W0N4', 'W1N1', 'W2N2', ''];
const OPS = ['roomDenial', 'stronghold', 'remoteDenial', ''];

function makeCreep(name) {
    const memory = {role: pick(ROLES), destination: pick(DESTS), operation: pick(OPS)};
    if (rnd() < 0.15) memory.oldRole = pick(['longbow', 'longbowSquad', 'harvester']);
    memory.misc = {waitFor: pick([0, 2, 4]), loadout: pick(['', 'melee', 'ranged'])};
    if (rnd() < 0.2) memory.initialFormUp = true;
    if (rnd() < 0.2) memory.misc.sealed = true;
    if (rnd() < 0.05) memory.recycling = true;
    return {name: name, my: rnd() < 0.95, memory: memory, spawning: rnd() < 0.05};
}

// Copy of the isSameWaveMate rule in role.longbowSquad.js, used as the reference.
function bruteSameWaveMate(creep, c) {
    if (!c || !c.my || !c.memory || c.spawning || c.memory.recycling) return false;
    if ((c.memory.destination || '') !== (creep.memory.destination || '')) return false;
    if ((c.memory.operation || '') !== (creep.memory.operation || '')) return false;
    if (c.memory.initialFormUp || (c.memory.misc && c.memory.misc.sealed)) return false;
    const waitFor = (creep.memory.misc && creep.memory.misc.waitFor) || 0;
    if (((c.memory.misc && c.memory.misc.waitFor) || 0) !== waitFor) return false;
    const loadout = (c.memory.misc && c.memory.misc.loadout) || '';
    const mine = (creep.memory.misc && creep.memory.misc.loadout) || '';
    if (loadout !== mine) return false;
    const role = c.memory.role || '';
    const old = c.memory.oldRole || '';
    return role === 'longbowSquad' || role === 'longbow' || old === 'longbowSquad' || old === 'longbow';
}

function bruteMates(creep, creeps) {
    const out = [];
    for (const name in creeps) {
        if (bruteSameWaveMate(creep, creeps[name])) out.push(creeps[name]);
    }
    return out;
}

// Same logic as sameWaveLive in role.longbowSquad.js.
function indexedMates(creep, creeps, cache, time) {
    let pool = shape.waveCandidates(creeps, time, cache);
    if (shape.isWaveRole(creep) && pool.indexOf(creep) < 0) {
        pool = shape.waveCandidates(creeps, time, cache, {force: true});
    }
    const out = [];
    for (let i = 0; i < pool.length; i++) {
        if (bruteSameWaveMate(creep, pool[i])) out.push(pool[i]);
    }
    return out;
}

function sameNames(a, b) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
        if (a[i].name !== b[i].name) return false;
    }
    return true;
}

function names(list) {
    return list.map(function (c) { return c.name; }).join(',');
}

// Fixture: 500 creeps with mixed state.
const creeps = {};
for (let i = 0; i < 500; i++) {
    const name = 'c' + i;
    creeps[name] = makeCreep(name);
}
const squadBodies = [];
for (const name in creeps) {
    const r = creeps[name].memory.role;
    if (r === 'longbowSquad' || r === 'longbow') squadBodies.push(creeps[name]);
}
assert(squadBodies.length > 0, 'fixture has squad bodies');

// 1. Index result equals brute-force full scan, same names and order.
{
    const cache = {};
    let nonEmpty = 0;
    for (let k = 0; k < 30; k++) {
        const body = pick(squadBodies);
        const brute = bruteMates(body, creeps);
        const fast = indexedMates(body, creeps, cache, 100);
        if (brute.length) nonEmpty++;
        assert(sameNames(brute, fast), 'index matches brute force for ' + body.name
            + ' brute=[' + names(brute) + '] fast=[' + names(fast) + ']');
    }
    assert(nonEmpty > 0, 'at least one lookup found mates, so the check is not trivial');
}

// 2. One full iteration per tick, rebuilt when the tick changes.
{
    let ownKeysCalls = 0;
    const proxied = new Proxy(creeps, {
        ownKeys(target) {
            ownKeysCalls++;
            return Reflect.ownKeys(target);
        },
    });
    const cache = {};
    for (let i = 0; i < 100; i++) indexedMates(pick(squadBodies), proxied, cache, 200);
    assert(ownKeysCalls === 1, 'a tick iterates the creep list once, got ' + ownKeysCalls);
    indexedMates(squadBodies[0], proxied, cache, 201);
    assert(ownKeysCalls === 2, 'a new tick iterates the creep list again, got ' + ownKeysCalls);
}

// 3. A creep converted to longbow after the first build is found via the rebuild rule.
{
    const fresh = {};
    const conv = {
        name: 'z', my: true, spawning: false,
        memory: {role: 'harvester', destination: 'W0N4', operation: 'roomDenial', misc: {waitFor: 4, loadout: ''}},
    };
    fresh.z = conv;
    const cache = {};
    let list = shape.waveCandidates(fresh, 300, cache);
    assert(list.length === 0, 'harvester is not a wave candidate');
    conv.memory.role = 'longbowSquad';
    list = shape.waveCandidates(fresh, 300, cache);
    assert(list.length === 0, 'the cached list is not rebuilt without force');
    const mates = indexedMates(conv, fresh, cache, 300);
    assert(mates.length === 1 && mates[0] === conv, 'a converted self is found once the rebuild rule fires');
    list = shape.waveCandidates(fresh, 300, cache, {force: true});
    assert(list.length === 1 && list[0] === conv, 'force rebuild lists the converted creep');
}

// 4. Recycling set mid-tick excludes the creep on the next call in that tick.
{
    const live = {
        r: {name: 'r', my: true, spawning: false, memory: {role: 'longbowSquad', destination: 'W0N4', operation: 'roomDenial', misc: {waitFor: 0, loadout: ''}}},
        s: {name: 's', my: true, spawning: false, memory: {role: 'longbowSquad', destination: 'W0N4', operation: 'roomDenial', misc: {waitFor: 0, loadout: ''}}},
    };
    const cache = {};
    let m = indexedMates(live.s, live, cache, 400);
    assert(m.length === 2, 'both bodies are mates before recycling, got ' + names(m));
    live.r.memory.recycling = true;
    m = indexedMates(live.s, live, cache, 400);
    assert(m.length === 1 && m[0].name === 's', 'a recycling mate drops out in the same tick, got ' + names(m));
    assert(shape.isWaveCandidate(live.r) === false, 'isWaveCandidate rejects a recycling creep');
}

// 5. isWaveCandidate creep-only checks.
{
    const base = {my: true, spawning: false, memory: {role: 'longbow'}};
    assert(shape.isWaveCandidate(base) === true, 'a live longbow is a candidate');
    assert(shape.isWaveCandidate(Object.assign({}, base, {my: false})) === false, 'a foreign creep is not a candidate');
    assert(shape.isWaveCandidate(Object.assign({}, base, {spawning: true})) === false, 'a spawning creep is not a candidate');
    assert(shape.isWaveCandidate({my: true, memory: {role: 'hauler'}}) === false, 'a hauler is not a candidate');
}

// 6. waveKey defaults and sensitivity.
{
    const a = shape.waveKey({destination: 'W0N4', operation: 'roomDenial', misc: {waitFor: 0}});
    const b = shape.waveKey({destination: 'W0N4', operation: 'roomDenial'});
    assert(a === b, 'missing waitFor and loadout default to 0 and empty');
    assert(a !== shape.waveKey({destination: 'W1N1', operation: 'roomDenial'}), 'destination changes the key');
    assert(a !== shape.waveKey({destination: 'W0N4', operation: 'roomDenial', misc: {waitFor: 4}}), 'waitFor changes the key');
    assert(a !== shape.waveKey({destination: 'W0N4', operation: 'roomDenial', misc: {loadout: 'melee'}}), 'loadout changes the key');
}

if (failed) {
    console.error(failed + ' failed, ' + passed + ' passed');
    process.exit(1);
}
console.log('wave-mate index ok (' + passed + ' asserts)');
