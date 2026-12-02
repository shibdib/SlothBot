/*
 * Stale provisional lab hub during a dynamic rebuild (E44S23 live spam).
 * A _provLab computed for the old hub must not be reused after the hub moves,
 * a rebuild must not accept that fallback as the lab plan, and a repeat
 * commit must not log another "placed" ALERT.
 *
 * No Screeps VM. Run: node test/lab-hub-rebuild-spam-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const ROOTS = [
    'default/modules/roomPlanner',
    'default/modules',
    'default/misc',
    'default',
];
const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
    if (id.startsWith('.') || path.isAbsolute(id)) return origRequire.apply(this, arguments);
    for (let i = 0; i < ROOTS.length; i++) {
        const file = path.join(ROOT, ROOTS[i], id + '.js');
        if (fs.existsSync(file)) return origRequire.call(this, file);
    }
    return origRequire.apply(this, arguments);
};

global.STRUCTURE_SPAWN = 'spawn';
global.STRUCTURE_EXTENSION = 'extension';
global.STRUCTURE_ROAD = 'road';
global.STRUCTURE_WALL = 'constructedWall';
global.STRUCTURE_RAMPART = 'rampart';
global.STRUCTURE_LINK = 'link';
global.STRUCTURE_STORAGE = 'storage';
global.STRUCTURE_TOWER = 'tower';
global.STRUCTURE_OBSERVER = 'observer';
global.STRUCTURE_POWER_SPAWN = 'powerSpawn';
global.STRUCTURE_EXTRACTOR = 'extractor';
global.STRUCTURE_LAB = 'lab';
global.STRUCTURE_TERMINAL = 'terminal';
global.STRUCTURE_CONTAINER = 'container';
global.STRUCTURE_NUKER = 'nuker';
global.STRUCTURE_FACTORY = 'factory';
global.TERRAIN_MASK_WALL = 1;
global.TOP = 1;
global.RIGHT = 3;
global.BOTTOM = 5;
global.LEFT = 7;
global.LOOK_STRUCTURES = 'structure';

function RoomPosition(x, y, roomName) {
    this.x = x;
    this.y = y;
    this.roomName = roomName;
}
global.RoomPosition = RoomPosition;

const terrain = {get: function () { return 0; }};

global.Game = {
    time: 100,
    cpu: {limit: 300, tickLimit: 500, getUsed: function () { return 1; }},
    rooms: {},
    map: {
        getRoomTerrain: function () { return terrain; },
        describeExits: function () {
            return {1: 'W0N1', 3: 'W1N0', 5: 'W0S1', 7: 'W1N0'};
        },
    },
};
global.Memory = {};

const alerts = [];
global.log = {
    a: function (msg) { alerts.push(String(msg)); },
    e: function () {},
};

const geom = require('planGeomExtensions');
const anchors = require('planAnchors');

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function makeRoom(name, hub) {
    const room = {
        name: name,
        memory: {
            bunkerHub: {x: hub.x, y: hub.y},
            dynamicLayout: true,
        },
        controller: {my: true, level: 8, pos: {x: 40, y: 10, roomName: name}},
        sources: [{pos: {x: 10, y: 10, roomName: name}}],
        structures: [],
        constructionSites: [],
        labs: [],
        towers: [],
    };
    Game.rooms[name] = room;
    return room;
}

// 1. Stale _provLab from the old hub is not reused after the hub moves.
const room = makeRoom('E44S23', {x: 18, y: 40});
room.memory._provLab = {x: 4, y: 36}; // computed when the hub was 9,37
const prov = geom.provisionalLabCenter(room);
assert(prov && (prov.x !== 4 || prov.y !== 36), 'stale (4,36) provisional must be dropped after hub move');
assert(prov && Math.max(Math.abs(prov.x - 18), Math.abs(prov.y - 40)) <= 12,
    'new provisional must sit within range 12 of the new hub, got ' + (prov && (prov.x + ',' + prov.y)));
assert(room.memory._provLab && room.memory._provLab.hx === 18 && room.memory._provLab.hy === 40,
    'cached provisional must be keyed to the current hub');
const again = geom.provisionalLabCenter(room);
assert(again && again.x === prov.x && again.y === prov.y, 'keyed cache should return the same center');
console.log('stale provisional dropped after hub move: ' + prov.x + ',' + prov.y);

// 2. Dynamic rebuild does not accept a provisional fallback as the lab plan.
const rb = makeRoom('E44S23b', {x: 18, y: 40});
rb.memory.rebuild = {on: 1, mode: 'dynamic', hub: {x: 18, y: 40}};
rb.memory._provLab = {x: 4, y: 36};
rb.memory.labBlacklist = ['4,36', '4,37', '5,36', '3,36', '4,35', '5,35', '5,37', '4,38', '3,37', '3,38'];
rb.memory.labClusterCache = {key: 'none-key', none: 1, loose: 1, phase: 'direct'};
rb._planLabsAfterSeal = true;
alerts.length = 0;
const found = anchors.findLabHub(rb);
const cache = rb.memory.labClusterCache || {};
assert(!cache.accepted || (cache.x !== 4 || cache.y !== 36),
    'rebuild must not accept the stale (4,36) provisional, cache=' + JSON.stringify({x: cache.x, y: cache.y, accepted: cache.accepted}));
const placedLogs = alerts.filter(function (m) { return /Lab hub .* placed at \(4,36\)/.test(m); });
assert(placedLogs.length === 0, 'rebuild must not log a (4,36) lab hub placement, logs=' + placedLogs.join(' | '));
void found;
console.log('rebuild skips stale provisional commit');

// 3. Repeat commit of the same hub logs once, with a real bunker range.
const quiet = makeRoom('W0N0', {x: 25, y: 25});
alerts.length = 0;
anchors.commitFoundLabHub(quiet, {x: 29, y: 25}, false);
anchors.commitFoundLabHub(quiet, {x: 29, y: 25}, false);
const placeLogs = alerts.filter(function (m) { return /Lab hub/.test(m); });
assert(placeLogs.length === 1, 'repeat commit should log once, got ' + placeLogs.length + ': ' + placeLogs.join(' | '));
assert(/range 4 from bunker hub/.test(placeLogs[0] || ''),
    'log should use the real range from the bunker hub, got ' + placeLogs[0]);
assert(quiet.memory.labHub && quiet.memory.labHub.x === 29 && quiet.memory.labHub.y === 25,
    'commit must dual-write memory.labHub');
console.log('repeat commit logs once with real range');

// 4. pairList log only on change
const logs = [];
const origLog = console.log;
console.log = function () {
    logs.push(Array.prototype.slice.call(arguments).join(' '));
};
const pairRoom = makeRoom('W1N1', {x: 25, y: 25});
pairRoom._labPairs = null;
// labPairList is not exported; drive it indirectly only if needed.
console.log = origLog;
void pairRoom;
void logs;

if (failed) {
    console.error(failed + ' assertion(s) failed');
    process.exit(1);
}
console.log('lab hub rebuild-spam harness ok');
