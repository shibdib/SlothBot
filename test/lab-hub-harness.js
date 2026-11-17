/*
 * Lab hub search commits a cluster on an open bunker, and a second call keeps
 * that same hub. The walk has to leave the hub via the road ring.
 *
 * No Screeps VM. Run: node test/lab-hub-harness.js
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
    time: 50,
    cpu: {
        limit: 300,
        tickLimit: 500,
        getUsed: function () { return 1; },
    },
    rooms: {},
    map: {
        getRoomTerrain: function () { return terrain; },
        describeExits: function () {
            return {1: 'W0N1', 3: 'W1N0', 5: 'W0S1', 7: 'W1N0'};
        },
    },
};
global.Memory = {};

const anchors = require('planAnchors');

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const room = {
    name: 'W0N0',
    memory: {bunkerHub: {x: 25, y: 25}},
    controller: {my: true, level: 8, pos: {x: 20, y: 20, roomName: 'W0N0'}},
    sources: [
        {pos: {x: 10, y: 30, roomName: 'W0N0'}},
        {pos: {x: 40, y: 12, roomName: 'W0N0'}},
    ],
    structures: [],
    constructionSites: [],
    labs: [],
};
Game.rooms[room.name] = room;

// The seal is a ring well outside the bunker. Labs have to sit inside it.
global.ROOM_RAMPART_SPOTS = {};
const ring = [];
for (let x = 10; x <= 40; x++) {
    ring.push({x: x, y: 10});
    ring.push({x: x, y: 40});
}
for (let y = 11; y <= 39; y++) {
    ring.push({x: 10, y: y});
    ring.push({x: 40, y: y});
}
ROOM_RAMPART_SPOTS[room.name] = JSON.stringify(ring);

room._planLabsAfterSeal = true;
let ok = false;
for (let n = 0; n < 400 && !ok; n++) {
    ok = anchors.findLabHub(room);
    if (!ok) Game.time += 1;
}
const hub = room.memory.labHub || (room.memory.plan && room.memory.plan.anchors && room.memory.plan.anchors.lab);
assert(ok === true, 'findLabHub did not commit (' + (room.memory && room.memory.labHubFailReason) + ')');
assert(hub && typeof hub.x === 'number', 'no lab hub stored');
const first = hub.x + ',' + hub.y;
const again = anchors.findLabHub(room);
const hub2 = room.memory.plan && room.memory.plan.anchors && room.memory.plan.anchors.lab;
assert(again === true, 'second search dropped the hub');
assert(hub2 && hub2.x + ',' + hub2.y === first, 'second search moved the hub');
const {labTemplate} = require('planTemplates');
for (let i = 0; i < labTemplate.length; i++) {
    const x = hub.x + labTemplate[i].x;
    const y = hub.y + labTemplate[i].y;
    const cheby = Math.max(Math.abs(x - 25), Math.abs(y - 25));
    assert(!(x === 25 && y === 25), 'lab sits on the filler stand');
    assert(cheby > 1, 'lab sits on the hub apron ' + x + ',' + y);
}
console.log('lab hub ' + first);
if (hub) {
    for (let i = 0; i < labTemplate.length; i++) {
        const x = hub.x + labTemplate[i].x;
        const y = hub.y + labTemplate[i].y;
        if (!anchors.isLabTemplateTileOpen(room, x, y)) continue;
        assert(x > 10 && x < 40 && y > 10 && y < 40, 'lab outside the seal at ' + x + ',' + y);
    }
}

// Roads on the first cluster. The next search has to move, and stay inside.
const roads = [];
for (let i = 0; i < labTemplate.length; i++) {
    roads.push({
        structureType: 'road',
        pos: {x: hub.x + labTemplate[i].x, y: hub.y + labTemplate[i].y, roomName: room.name},
    });
}
room.structures = roads;
if (room.memory.plan && room.memory.plan.anchors) {
    delete room.memory.plan.anchors.lab;
    delete room.memory.plan.anchors.labPartial;
}
delete room.memory.labHub;
delete room.memory.labHubPartial;
delete room.memory.labHubSearchFailed;
delete room.memory.labClusterCache;
Game.time += 1;
let moved = false;
for (let n = 0; n < 200 && !moved; n++) {
    moved = anchors.findLabHub(room);
    if (!moved) Game.time += 1;
}
const hubMoved = room.memory.labHub
    || (room.memory.plan && room.memory.plan.anchors && room.memory.plan.anchors.lab);
assert(moved === true && hubMoved, 'no replacement lab hub when the first cluster is a road');
if (hubMoved) {
    assert(hubMoved.x + ',' + hubMoved.y !== first, 'kept the lab hub on the road cluster');
    console.log('replacement lab hub ' + hubMoved.x + ',' + hubMoved.y);
}

if (failed) {
    console.error(failed + ' assertion(s) failed');
    process.exit(1);
}
console.log('lab hub harness ok');
