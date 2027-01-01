'use strict';
/*
 * Regression harness: scanNeighbors must read the player-owner index from
 * getIntelIndexes().byOwner and must never enumerate INTEL. Fails on dev, where
 * the neighbor scan walks every INTEL room; passes with the owner index.
 * Run: node test/rampart-threat-owner-index-harness.js
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ORIGIN = 'W30N30';
const ME = 'Me';
const HOSTILE = {
    Enemy1: ['W31N30', 'W31N31'],
    Enemy2: ['W5N5'],
    Enemy3: ['W59N49'],
    Enemy4: ['W30N35'],
    Enemy5: ['W0N0'],
};
const HOSTILE_ROOM_COUNT = 6; // Hostile player rooms above; the Invader room is not scanned.

function buildFixture() {
    const intel = {};
    for (let x = 0; x < 60; x++) {
        for (let y = 0; y < 50; y++) {
            intel['W' + x + 'N' + y] = {owner: null};
        }
    }
    for (const owner in HOSTILE) {
        for (const r of HOSTILE[owner]) {
            intel[r] = {owner};
        }
    }
    intel.W33N30 = {owner: 'Invader'};
    intel[ORIGIN] = {owner: ME};
    // Same shape as getIntelIndexes().byOwner: owner -> {roomName: intel}.
    const byOwner = {};
    for (const name in intel) {
        const owner = intel[name].owner;
        if (!owner) continue;
        if (!byOwner[owner]) byOwner[owner] = {};
        byOwner[owner][name] = intel[name];
    }
    return {intel, byOwner};
}

function expectedScan(intel, name, skipList) {
    const skip = new Set(skipList || []);
    const out = {near: false, border: false};
    for (const other in intel) {
        if (other === name || skip.has(other)) continue;
        const owner = intel[other].owner;
        if (!owner || owner === ME || owner === 'Invader' || owner === 'Source Keeper') continue;
        const d = Math.max(
            Math.abs(parseInt(other.slice(1).split('N')[0], 10) - parseInt(name.slice(1).split('N')[0], 10)),
            Math.abs(parseInt(other.split('N')[1], 10) - parseInt(name.split('N')[1], 10))
        );
        if (d <= 5) out.near = true;
        if (d === 1) out.border = true;
    }
    return out;
}

function expectedBand(intel, exclude) {
    const scan = expectedScan(intel, ORIGIN, exclude);
    if (scan.border) return 2;
    if (scan.near) return 1;
    return 0;
}

const fixture = buildFixture();
let distanceCalls = 0;
let indexCalls = 0;
const intelReads = {ownKeys: 0};

global.INTEL = new Proxy(fixture.intel, {
    ownKeys(target) {
        intelReads.ownKeys++;
        return Reflect.ownKeys(target);
    },
});
global.MY_USERNAME = ME;
global.FRIENDLIES = [];
global.Game = {
    time: 100,
    map: {
        getRoomLinearDistance(a, b) {
            distanceCalls++;
            const ax = parseInt(a.slice(1).split('N')[0], 10);
            const ay = parseInt(a.split('N')[1], 10);
            const bx = parseInt(b.slice(1).split('N')[0], 10);
            const by = parseInt(b.split('N')[1], 10);
            return Math.max(Math.abs(ax - bx), Math.abs(ay - by));
        },
    },
};
global.getIntelIndexes = () => {
    indexCalls++;
    return {byOwner: fixture.byOwner};
};

const code = fs.readFileSync(
    path.join(__dirname, '..', 'default', 'modules', 'module.rampartThreat.js'), 'utf8');
const mod = {exports: {}};
const requireStub = (name) => {
    if (name === 'module.threatDecay') return {readThreat: () => 0};
    throw new Error('unexpected require: ' + name);
};
new Function('module', 'exports', 'require', code)(mod, mod.exports, requireStub);
const rt = mod.exports;

const room = {name: ORIGIN, controller: {my: true, level: 8}};

// Full-range result must match the filtered full walk, read from the owner index.
distanceCalls = 0;
indexCalls = 0;
intelReads.ownKeys = 0;
let band = rt.rampartThreatLevelExcluding(room, null, 100);
assert.strictEqual(band, expectedBand(fixture.intel, []), 'band matches filtered full walk');
assert.ok(indexCalls >= 1, 'the player-owner index is consulted');
assert.ok(distanceCalls <= HOSTILE_ROOM_COUNT,
    'distance calls (' + distanceCalls + ') must stay within hostile room count');
assert.strictEqual(intelReads.ownKeys, 0, 'INTEL is not enumerated (only the owner index is read)');

// Excluding the border rooms must drop to the near band and still match the walk.
const excluded = ['W31N30', 'W31N31'];
distanceCalls = 0;
intelReads.ownKeys = 0;
band = rt.rampartThreatLevelExcluding(room, excluded, 100);
assert.strictEqual(band, expectedBand(fixture.intel, excluded), 'excluded band matches filtered full walk');
assert.strictEqual(band, 1, 'excluding the border rooms leaves the near band');
assert.ok(distanceCalls <= HOSTILE_ROOM_COUNT,
    'excluded scan distance calls (' + distanceCalls + ') must stay within hostile room count');
assert.strictEqual(intelReads.ownKeys, 0, 'INTEL is not enumerated on the excluded scan');

console.log('PASS rampart threat scan visits only player-owner index entries');
