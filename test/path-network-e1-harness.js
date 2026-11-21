/*
 * Node checks for the road-map network, stage e1 (build and store only).
 * No Screeps VM.
 * Run: node test/path-network-e1-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const DIRS = [
    path.join(ROOT, 'default/modules/pathFinder'),
    path.join(ROOT, 'default/misc'),
    path.join(ROOT, 'default/modules'),
    path.join(ROOT, 'default/prototypes'),
];

function CostMatrix() {
    this._bits = new Uint8Array(2500);
}
CostMatrix.prototype.get = function (x, y) {
    return this._bits[y * 50 + x];
};
CostMatrix.prototype.set = function (x, y, cost) {
    this._bits[y * 50 + x] = cost;
    return this;
};
CostMatrix.prototype.clone = function () {
    const copy = new CostMatrix();
    copy._bits = new Uint8Array(this._bits);
    return copy;
};
CostMatrix.prototype.serialize = function () {
    return 'ok';
};

global.TOP = 1;
global.TOP_RIGHT = 2;
global.RIGHT = 3;
global.BOTTOM_RIGHT = 4;
global.BOTTOM = 5;
global.BOTTOM_LEFT = 6;
global.LEFT = 7;
global.TOP_LEFT = 8;
global.TERRAIN_MASK_WALL = 1;
global.STRUCTURE_ROAD = 'road';
global.STRUCTURE_RAMPART = 'rampart';
global.STRUCTURE_WALL = 'constructedWall';
global.OBSTACLE_OBJECT_TYPES = ['constructedWall', 'spawn'];
global.FIND_SOURCES = 105;
global.FIND_MINERALS = 116;
global.FIND_MY_SPAWNS = 112;
global.MY_USERNAME = 'me';
global.PATHING_DEBUG = false;
global.MOVE = 'move';
global.CARRY = 'carry';
global.WORK = 'work';
global.ATTACK = 'attack';
global.OK = 0;
global.ERR_TIRED = -11;
global.ERR_BUSY = -4;
global.COMBAT_ROLES = ['attacker'];
global.CREEP_LIFE_TIME = 1500;

function RoomPosition(x, y, roomName) {
    this.x = x;
    this.y = y;
    this.roomName = roomName;
}
global.RoomPosition = RoomPosition;
RoomPosition.prototype.getDirectionTo = function (t) {
    const dx = Math.sign(t.x - this.x);
    const dy = Math.sign(t.y - this.y);
    const DIRS = {'0,-1': 1, '1,-1': 2, '1,0': 3, '1,1': 4, '0,1': 5, '-1,1': 6, '-1,0': 7, '-1,-1': 8};
    return DIRS[dx + ',' + dy] || 0;
};
global.PathFinder = {
    CostMatrix: CostMatrix,
    // Walks a straight line from the origin and stops at range 1 of the goal.
    search: function (origin, goal, opts) {
        if (opts && opts.roomCallback) opts.roomCallback(origin.roomName);
        const out = [];
        let x = origin.x;
        let y = origin.y;
        const gx = goal.pos.x;
        const gy = goal.pos.y;
        while (Math.max(Math.abs(gx - x), Math.abs(gy - y)) > 1) {
            x += Math.sign(gx - x);
            y += Math.sign(gy - y);
            out.push(new RoomPosition(x, y, origin.roomName));
        }
        return {path: out, incomplete: false};
    },
};
global.RawMemory = {segments: {50: '{}', 51: '{}'}};
global.Memory = {};
global.INTEL = {};
global.MY_ROOMS = [];
[
    'ConstructionSite', 'Creep', 'Deposit', 'Flag', 'Mineral', 'Nuke', 'OwnedStructure',
    'PowerCreep', 'Resource', 'Room', 'RoomObject', 'RoomVisual', 'Ruin', 'Source', 'Store',
    'Structure', 'StructureContainer', 'StructureController', 'StructureExtension',
    'StructureExtractor', 'StructureFactory', 'StructureInvaderCore', 'StructureKeeperLair',
    'StructureLab', 'StructureLink', 'StructureNuker', 'StructureObserver', 'StructurePowerBank',
    'StructurePowerSpawn', 'StructurePortal', 'StructureRampart', 'StructureRoad',
    'StructureSpawn', 'StructureStorage', 'StructureTerminal', 'StructureTower',
    'StructureWall', 'Tombstone',
].forEach((name) => {
    if (global[name] == null) global[name] = function () {};
});
global.Room.Terrain = function Terrain() {};
global.Game = {
    time: 20000,
    cpu: {getUsed() { return 1; }, tickLimit: 500, limit: 292, bucket: 10000},
    map: {
        describeExits(name) { return name === 'W1N1' ? {3: 'W0N1'} : {}; },
        getRoomTerrain() {
            return {
                get(x, y) {
                    if (x === 49 && y >= 20 && y <= 24) return 0;
                    return 1;
                },
            };
        },
    },
    rooms: {},
    getObjectById() { return null; },
};
global.CACHE = {PATH_CACHE: {}};

let written = null;
const segStub = {
    request() { return true; },
    isLoaded() { return true; },
    writeMany(m) { written = m; return true; },
    PRIORITY: {UNREAD: 100, ROTATE: 20},
};

const cache = Object.create(null);
function resolve(name) {
    for (let i = 0; i < DIRS.length; i++) {
        const file = path.join(DIRS[i], name + '.js');
        if (fs.existsSync(file)) return file;
    }
    throw new Error('missing module ' + name);
}
function localRequire(name) {
    if (name === 'module.segmentManager') return segStub;
    if (cache[name]) return cache[name].exports;
    const file = resolve(name);
    const module = {exports: {}};
    cache[name] = module;
    const src = fs.readFileSync(file, 'utf8');
    const wrapper = vm.runInThisContext(
        '(function (exports, require, module, __filename, __dirname) {\n' + src + '\n})',
        {filename: file}
    );
    wrapper(module.exports, localRequire, module, file, path.dirname(file));
    return module.exports;
}

let failed = 0;
function check(cond, msg) {
    if (cond) {
        console.log('PASS ' + msg);
    } else {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const pathState = localRequire('pathState');
const net = localRequire('pathNetwork');
const PATH_TICKS = pathState.PATH_TICKS;

function makeRoom(name, extra) {
    const room = {
        name: name,
        controller: {my: true, pos: {x: 25, y: 40}},
        storage: {pos: {x: 25, y: 25}},
        structures: [],
        constructionSites: [],
        find(type) {
            if (type === FIND_SOURCES) return [{pos: {x: 10, y: 10}}];
            return [];
        },
    };
    return Object.assign(room, extra || {});
}

function ticked(key) {
    return PATH_TICKS.tick === global.Game.time ? (PATH_TICKS[key] || 0) : 0;
}

function testNodesAndBuild() {
    const room = makeRoom('W1N1');
    const nodes = net.networkNodes(room);
    check(nodes.hub && nodes.hub.x === 25 && nodes.hub.y === 25, 'the hub is the storage tile');
    check(nodes.c && nodes.c.x === 25 && nodes.c.y === 40, 'the controller node is present');
    check(nodes.s0 && nodes.s0.x === 10 && nodes.s0.y === 10, 'the source node is present');
    const exits = Object.keys(nodes).filter((id) => id.charAt(0) === 'e');
    check(exits.length === 1 && nodes[exits[0]].x === 49 && nodes[exits[0]].y === 22,
        'one exit node sits mid-run on x=49 at y=22, got ' + exits.join(','));

    global.Game.time = 20000;
    const rec = net.buildRoom(room);
    check(!!rec, 'buildRoom returns a record');
    const digits = (s) => typeof s === 'string' && /^[1-8]+$/.test(s);
    check(digits(rec.edges.c), 'the controller edge is a digit string');
    check(digits(rec.edges.s0), 'the source edge is a digit string');
    check(exits.length === 1 && digits(rec.edges[exits[0]]), 'the exit edge is a digit string');
    check(rec.edges.hub === undefined, 'the hub has no edge to itself');

    const back = net.unpackRoom(net.packRoom(rec));
    check(!!back && back.sig === rec.sig && back.t === rec.t, 'pack/unpack keeps sig and tick');
    check(!!back && JSON.stringify(back.nodes) === JSON.stringify(rec.nodes), 'pack/unpack keeps nodes');
    check(!!back && JSON.stringify(back.edges) === JSON.stringify(rec.edges), 'pack/unpack keeps edges');
    check(net.unpackRoom('garbage') === null, 'bad input unpacks to null');

    check(net.buildRoom(makeRoom('W9N9', {
        storage: undefined, controller: undefined,
    })) === null, 'a room with no hub builds nothing');
}

function testRun() {
    const room = makeRoom('W1N1');
    global.Game.rooms = {W1N1: room};
    const NET = global._pathNet;

    global.Game.time = 21000;
    net.run();
    check(NET.loaded === true, 'the first run loads the segments');
    check(!NET.rooms.W1N1, 'the loading run builds nothing');

    global.Game.time = 21010;
    net.run();
    check(ticked('netBuilds') === 1, 'a later run builds the room once, got ' + ticked('netBuilds'));
    check(!!NET.rooms.W1N1 && NET.dirty === true, 'the record is stored and marked dirty');
    check(ticked('netRooms') === 1, 'netRooms counts the stored room');

    global.Game.time = 21020;
    net.run();
    check(ticked('netBuilds') === 0, 'an unchanged room is not rebuilt');

    global.Game.time = 21030;
    room.structures.push({structureType: 'constructedWall', pos: {x: 30, y: 30}});
    net.run();
    check(ticked('netBuilds') === 1, 'a new obstacle triggers a rebuild');
    check(NET.rooms.W1N1.sig === '1:0', 'the rebuilt record has the new signature');

    global.Game.time = 21040;
    net.run();
    check(ticked('netBuilds') === 0, 'the rebuilt room settles');

    // flush: nothing has been flushed yet, so the first flush writes at once
    written = null;
    global.Game.time = 21005;
    net.flush();
    check(written && NET.flushedAt === 21005 && NET.dirty === false, 'the first flush writes at once');

    // dirty again, but still inside the flush interval
    NET.dirty = true;
    written = null;
    global.Game.time = 21100;
    net.flush();
    check(written === null && NET.dirty === true, 'flush respects the interval');

    global.Game.time = 21700;
    net.flush();
    check(written && typeof written[50] === 'string' && written[50].indexOf('W1N1') >= 0,
        'flush writes segment 50 with the room');
    check(NET.dirty === false && NET.flushedAt === 21700, 'a successful flush clears the dirty flag');
    check(!!global._pathNetStore && global._pathNetStore.rooms === 1, 'the store stats are published');
}

function testEligible() {
    global.INTEL = {W2N2: {threatLevel: 1}};
    global.Game.rooms = {
        W1N1: makeRoom('W1N1'),
        W2N2: makeRoom('W2N2'),
        W3N3: makeRoom('W3N3', {controller: {my: false, reservation: {username: 'other'}, pos: {x: 5, y: 5}}}),
        W4N4: makeRoom('W4N4', {structures: [{structureType: 'keeperLair', pos: {x: 3, y: 3}}]}),
        W5N5: makeRoom('W5N5', {controller: {my: false, reservation: {username: 'me'}, pos: {x: 5, y: 5}}}),
        W6N6: makeRoom('W6N6', {controller: {my: false, pos: {x: 5, y: 5}}}),
    };
    const names = net.eligibleRooms();
    check(names.indexOf('W1N1') >= 0, 'an owned room is eligible');
    check(names.indexOf('W5N5') >= 0, 'a room reserved by me is eligible');
    check(names.indexOf('W2N2') < 0, 'a room with threat is not eligible');
    check(names.indexOf('W3N3') < 0, 'a room reserved by someone else is not eligible');
    check(names.indexOf('W4N4') < 0, 'a keeper room is not eligible');
    check(names.indexOf('W6N6') < 0, 'an unowned unreserved room is not eligible');
    check(JSON.stringify(names) === JSON.stringify(names.slice().sort()), 'eligible rooms are sorted');
}

function testSource() {
    const main = fs.readFileSync(path.join(ROOT, 'default/main.js'), 'utf8');
    check(main.indexOf("require('pathNetwork')") >= 0, "main.js requires pathNetwork");
}

testNodesAndBuild();
testRun();
testEligible();
testSource();

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('path-network-e1-harness ok');
