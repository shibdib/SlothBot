'use strict';
// Regression harness: scanNeighbors must visit only player-owner index entries
// and must agree with a filtered full walk over INTEL.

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
const HOSTILE_ROOM_COUNT = 7; // Enemy rooms above plus the Invader room below.

function buildFixture() {
    const intel = {};
    const byOwner = {};
    for (let x = 0; x < 60; x++) {
        for (let y = 0; y < 50; y++) {
            intel['W' + x + 'N' + y] = {owner: null};
        }
    }
    for (const owner in HOSTILE) {
        byOwner[owner] = {};
        for (const r of HOSTILE[owner]) {
            intel[r] = {owner};
            byOwner[owner][r] = true;
        }
    }
    byOwner.Invader = {W33N30: true};
    intel.W33N30 = {owner: 'Invader'};
    byOwner[ME] = {[ORIGIN]: true};
    intel[ORIGIN] = {owner: ME};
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

global.INTEL = fixture.intel;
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
global.getIntelIndexes = () => ({byOwner: fixture.byOwner});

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

// Full-range result must match the filtered full walk.
distanceCalls = 0;
let band = rt.rampartThreatLevelExcluding(room, null, 100);
assert.strictEqual(band, expectedBand(fixture.intel, []), 'band matches filtered full walk');
assert.ok(distanceCalls <= HOSTILE_ROOM_COUNT,
    'distance calls (' + distanceCalls + ') must stay within hostile room count');

// Excluding the border rooms must drop to the near band and still match the walk.
const excluded = ['W31N30', 'W31N31'];
distanceCalls = 0;
band = rt.rampartThreatLevelExcluding(room, excluded, 100);
assert.strictEqual(band, expectedBand(fixture.intel, excluded), 'excluded band matches filtered full walk');
assert.strictEqual(band, 1, 'excluding the border rooms leaves the near band');
assert.ok(distanceCalls <= HOSTILE_ROOM_COUNT,
    'excluded scan distance calls (' + distanceCalls + ') must stay within hostile room count');

console.log('PASS rampart threat scan visits only player-owner index entries');
/*
 * scanNeighbors cost: with 3000 INTEL rooms and 5 hostile owners, INTEL is
 * walked once to build the owner index, not once per origin room, and the bands
 * match a filtered full walk.
 * No Screeps VM. Run: node test/rampart-threat-owner-index-harness.js
 */

'use strict';

require('./screeps-globals');

const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const rampartThreat = require(path.join(ROOT, 'default/modules/module.rampartThreat.js'));

function coords(name) {
    const m = /^E(\d+)N(\d+)$/.exec(name);
    return {x: Number(m[1]), y: Number(m[2])};
}

function distance(a, b) {
    const p = coords(a);
    const q = coords(b);
    return Math.max(Math.abs(p.x - q.x), Math.abs(p.y - q.y));
}

let distCalls = 0;
global.Game = {
    time: 1000,
    map: {
        getRoomLinearDistance(a, b) {
            distCalls++;
            return distance(a, b);
        },
    },
};
global.Memory = {};
global.MY_USERNAME = 'Bob';
global.FRIENDLIES = ['Ally'];

const rooms = {};
for (let x = 0; x < 60; x++) {
    for (let y = 0; y < 50; y++) rooms['E' + x + 'N' + y] = {threatLevel: 0};
}
const hostile = {E10N10: 'H1', E30N30: 'H2', E50N40: 'H3', E5N45: 'H4', E45N5: 'H5'};
for (const name in hostile) rooms[name].owner = hostile[name];
rooms.E20N20.owner = 'Bob';
rooms.E40N20.owner = 'Ally';
rooms.E20N40.owner = 'Invader';

let walks = 0;
global.INTEL = new Proxy(rooms, {
    ownKeys(target) {
        walks++;
        return Reflect.ownKeys(target);
    },
});

let failed = 0;
function check(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    } else {
        console.log('ok   ' + msg);
    }
}

function makeRoom(name) {
    return {name, controller: {my: true, level: 8}};
}

function fullWalkBand(origin) {
    let band = 0;
    for (const name in hostile) {
        if (name === origin) continue;
        const d = distance(origin, name);
        if (d === 1) return 2;
        if (d <= rampartThreat.NEAR_RANGE) band = 1;
    }
    return band;
}

const origins = ['E10N11', 'E10N15', 'E10N16', 'E30N30', 'E49N39', 'E20N20', 'E40N20', 'E20N40', 'E0N0'];
let mismatches = 0;
let maxDistCalls = 0;
for (const origin of origins) {
    const before = distCalls;
    if (rampartThreat.rampartThreatLevelExcluding(makeRoom(origin)) !== fullWalkBand(origin)) mismatches++;
    maxDistCalls = Math.max(maxDistCalls, distCalls - before);
}
check(mismatches === 0, 'bands match a filtered full walk');
check(walks === 1, 'INTEL is walked once for all origins (got ' + walks + ')');
check(maxDistCalls <= Object.keys(hostile).length, 'only hostile player rooms are measured');

rooms.E0N1.owner = 'H1';
Game.time += rampartThreat.REFRESH_EVERY;
check(rampartThreat.rampartThreatLevelExcluding(makeRoom('E0N0')) === 2,
    'a new owner shows after the index is rebuilt');

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('rampart-threat-owner-index-harness: PASS');
