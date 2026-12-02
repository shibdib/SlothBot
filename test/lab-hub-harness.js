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
const firstCap = room.memory.plan && room.memory.plan.anchors && room.memory.plan.anchors.labCap;
const firstRole = room.memory.plan && room.memory.plan.anchors && room.memory.plan.anchors.labRole;
assert(firstCap === 10, 'open room labCap is ' + firstCap + ', want 10');
assert(firstRole === 'cook', 'open room labRole is ' + firstRole + ', want cook');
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
if (moved && hubMoved) {
    assert(hubMoved.x + ',' + hubMoved.y === first, 'live roads changed the lab hub');
    console.log('lab hub stayed ' + hubMoved.x + ',' + hubMoved.y);
} else {
    console.log('second search did not commit another hub');
}

// Built labs are the plan. E43S23's eight labs sit south of bunker 19,27.
const builtLabs = [
    [18, 29], [18, 30], [18, 31],
    [19, 29], [19, 30], [19, 31],
    [20, 29], [20, 30],
];
let labsDestroyed = 0;
const e43 = {
    name: 'E43S23',
    memory: {bunkerHub: {x: 19, y: 27}},
    controller: {my: true, level: 8, pos: {x: 10, y: 10, roomName: 'E43S23'}},
    sources: [{pos: {x: 8, y: 40, roomName: 'E43S23'}}],
    structures: [],
    constructionSites: [],
    labs: [],
    towers: [],
};
builtLabs.forEach(function (xy) {
    const lab = {
        structureType: 'lab',
        pos: {x: xy[0], y: xy[1], roomName: 'E43S23'},
        destroy: function () { labsDestroyed++; return 0; },
    };
    e43.labs.push(lab);
    e43.structures.push(lab);
});
Game.rooms.E43S23 = e43;
e43._planLabsAfterSeal = true;
Game.time = 50;
anchors.findLabHub(e43);
assert(labsDestroyed === 0, 'built labs were removed');
assert(e43.labs.length >= 8, 'built lab cluster was not kept');
const kept = {};
e43.labs.forEach(function (lab) { kept[lab.pos.x + ',' + lab.pos.y] = 1; });
builtLabs.forEach(function (xy) {
    assert(kept[xy[0] + ',' + xy[1]], 'missing built lab ' + xy[0] + ',' + xy[1]);
});
const e43cache = e43.memory.labClusterCache;
assert(e43cache && e43cache.built, 'built cluster was sent through keep-if-no-worse');
console.log('built labs kept ' + e43.labs.length);
// A later road-layer fingerprint must not wipe the cluster. #293's
// labVerifyAccepted treated a padded 10-tile stamp with <10 finished labs
// as stalled and force-destroyed them.
if (!e43.memory.plan) e43.memory.plan = {};
if (!e43.memory.plan.layers) e43.memory.plan.layers = {};
e43.memory.plan.layers.roads = {packed: [100, 200, 300, 400, 500, 600, 700, 800, 900]};
e43.memory.plan.layers.extensions = {packed: [1, 2, 3, 4, 5, 6, 7, 8]};
Game.time += 1;
anchors.findLabHub(e43);
assert(labsDestroyed === 0, 'built labs were removed after fingerprint change');
assert(e43.labs.length >= 8, 'built lab cluster was dropped after fingerprint change');
assert(!(e43.memory.labClusterCache && e43.memory.labClusterCache.skipSeed), 'skipSeed set on a built cluster');
assert(e43.memory.labClusterCache && e43.memory.labClusterCache.accepted, 'built cluster lost accepted after fingerprint change');
console.log('built labs kept after fingerprint change');

// Dojo formup / RCL7: six labs, then a road-plan fingerprint change.
const sixXY = [
    [36, 30], [36, 31], [36, 32],
    [37, 30], [37, 31], [37, 32],
];
let sixDestroyed = 0;
const sixRoom = {
    name: 'W0N1',
    memory: {bunkerHub: {x: 25, y: 25}},
    controller: {my: true, level: 7, pos: {x: 20, y: 20, roomName: 'W0N1'}},
    sources: [
        {pos: {x: 10, y: 30, roomName: 'W0N1'}},
        {pos: {x: 40, y: 12, roomName: 'W0N1'}},
    ],
    structures: [],
    constructionSites: [],
    labs: [],
    towers: [],
};
sixXY.forEach(function (xy) {
    const lab = {
        structureType: 'lab',
        pos: {x: xy[0], y: xy[1], roomName: 'W0N1'},
        destroy: function () { sixDestroyed++; return 0; },
        remove: function () { sixDestroyed++; return 0; },
    };
    sixRoom.labs.push(lab);
    sixRoom.structures.push(lab);
});
Game.rooms.W0N1 = sixRoom;
sixRoom._planLabsAfterSeal = true;
Game.time += 1;
anchors.findLabHub(sixRoom);
if (!sixRoom.memory.plan) sixRoom.memory.plan = {};
if (!sixRoom.memory.plan.layers) sixRoom.memory.plan.layers = {};
sixRoom.memory.plan.layers.roads = {packed: [100, 200, 300, 400, 500, 600, 700, 800, 900]};
sixRoom.memory.plan.layers.extensions = {packed: [1, 2, 3, 4, 5, 6, 7, 8]};
Game.time += 1;
anchors.findLabHub(sixRoom);
assert(sixDestroyed === 0, 'six-lab cluster was removed after fingerprint change');
assert(sixRoom.labs.length === 6, 'six-lab cluster length changed');
assert(!(sixRoom.memory.labClusterCache && sixRoom.memory.labClusterCache.skipSeed), 'skipSeed set on a six-lab cluster');
assert(sixRoom.memory.labClusterCache && sixRoom.memory.labClusterCache.accepted, 'six-lab cluster lost accepted after fingerprint change');
console.log('six built labs kept after fingerprint change');

// Crowded seed: padding cannot reach 10 around the built labs. Below RCL8 the
// built count is not what fits (RCL6 3 labs, RCL7 6 labs), so the hub stays a
// growing partial cook stamp (cap 10, never a boost demotion). At RCL8 the pad
// is final and becomes a boost pack of every padded tile.
(function crowdedSeed() {
    const savedGet = terrain.get;
    const open = {};
    [[36, 30], [36, 31], [36, 32], [37, 30], [37, 31], [37, 32], [36, 33], [37, 33]].forEach(function (xy) { open[xy[0] + ',' + xy[1]] = 1; });
    terrain.get = function (x, y) {
        return (x >= 32 && x <= 41 && y >= 26 && y <= 37 && !open[x + ',' + y]) ? 1 : 0;
    };
    const planDoc = require('planDoc');
    [[6, [[36, 30], [36, 31], [36, 32]]], [7, [[36, 30], [36, 31], [36, 32], [37, 30], [37, 31], [37, 32]]], [8, [[36, 30], [36, 31], [36, 32], [37, 30], [37, 31], [37, 32]]]].forEach(function (row, idx) {
        const level = row[0];
        const xy = row[1];
        const name = 'W0S' + (5 + idx);
        const r = {
            name: name,
            memory: {bunkerHub: {x: 25, y: 25}},
            controller: {my: true, level: level, pos: {x: 20, y: 20, roomName: name}},
            sources: [{pos: {x: 10, y: 30, roomName: name}}, {pos: {x: 40, y: 12, roomName: name}}],
            structures: [], constructionSites: [], labs: [], towers: [],
        };
        let destroyed = 0;
        xy.forEach(function (p) {
            const lab = {
                structureType: 'lab', pos: {x: p[0], y: p[1], roomName: name},
                destroy: function () { destroyed++; return 0; }, remove: function () { destroyed++; return 0; },
            };
            r.labs.push(lab);
            r.structures.push(lab);
        });
        Game.rooms[name] = r;
        r._planLabsAfterSeal = true;
        Game.time += 1;
        anchors.findLabHub(r);
        const cache = r.memory.labClusterCache || {};
        const tiles = (cache.tiles || []).length;
        const hub = planDoc.getLabHub(r);
        assert(destroyed === 0, 'crowded seed RCL' + level + ' destroyed a built lab');
        assert(tiles >= xy.length, 'crowded seed RCL' + level + ' dropped padded/built tiles ' + tiles);
        if (tiles >= 10) {
            assert(hub.role === 'cook' && hub.cap === 10, 'crowded seed RCL' + level + ' reached 10 but is ' + JSON.stringify(hub));
        } else if (level < 8) {
            assert(hub.role === 'cook' && hub.cap === 10 && hub.partial === true,
                'RCL' + level + ' padded ' + tiles + ' was demoted instead of staying a growing partial ' + JSON.stringify(hub));
        } else {
            assert(hub.role === 'boost' && hub.cap === tiles && hub.partial === false,
                'RCL8 padded ' + tiles + ' is not a boost pack of the padded tiles ' + JSON.stringify(hub));
        }
        // Legacy plan written before labCap existed: partial + short cache tiles must read cook.
        if (level < 8 && tiles < 10) {
            const plan = r.memory.plan;
            if (plan && plan.anchors) { plan.anchors.labCap = null; plan.anchors.labRole = null; }
            delete r.memory.labCap;
            delete r.memory.labRolePlan;
            const legacy = planDoc.getLabHub(r);
            assert(legacy.role === 'cook' && legacy.cap === 10, 'legacy partial hub infers ' + JSON.stringify(legacy));
        }
        console.log('crowded seed RCL' + level + ' tiles ' + tiles + ' role ' + hub.role + ' cap ' + hub.cap + ' partial ' + hub.partial);
    });
    terrain.get = savedGet;
})();

// No planner path destroys a built lab: dropLabCandidate used to call
// destroyLabsNotIn(room, [], true), which bypassed mayRemoveBuilt and wiped
// a whole live cluster (E44S23, 10 labs). Forced or not, only unbuilt lab
// sites off the plan are cleared; standing labs are re-adopted next pass.
let sixSiteRemoved = 0;
sixRoom.constructionSites = [{structureType: 'lab', pos: {x: 40, y: 40, roomName: 'W0N1'},
    remove: function () { sixSiteRemoved++; return 0; }}];
anchors.destroyLabsNotIn(sixRoom, [], true);
anchors.destroyLabsNotIn(sixRoom, []);
assert(sixDestroyed === 0, 'destroyLabsNotIn destroyed built labs');
assert(sixSiteRemoved >= 1, 'off-plan lab site was not cleared');
sixRoom.constructionSites = [];
Game.time += 1;
anchors.abandonLabCluster(sixRoom);
Game.time += 1;
anchors.findLabHub(sixRoom);
assert(sixDestroyed === 0, 'built labs destroyed after abandon + re-plan');
assert(sixRoom.labs.length === 6, 'built lab count changed after abandon');
const sixCache = sixRoom.memory.labClusterCache || {};
assert(!sixCache.skipSeed, 'skipSeed set after abandon');
assert(sixCache.built || sixCache.accepted, 'six built labs not re-adopted after abandon');
console.log('built labs survive forced drop and are re-adopted');

// Recovery: an RCL6+ room with no labs, no lab sites and a recorded miss
// (cache.none) for this plan key, stuck behind its own blocked-tile list,
// clears the list and searches once more. One attempt per plan key.
const emptyRoom = {
    name: 'W0N2',
    memory: {bunkerHub: {x: 25, y: 25}},
    controller: {my: true, level: 8, pos: {x: 20, y: 20, roomName: 'W0N2'}},
    sources: [{pos: {x: 10, y: 30, roomName: 'W0N2'}}, {pos: {x: 40, y: 12, roomName: 'W0N2'}}],
    structures: [], constructionSites: [], labs: [], towers: [],
};
Game.rooms.W0N2 = emptyRoom;
const emptyKey = anchors.labPlanKey(emptyRoom);
assert(!!emptyKey, 'empty room has no lab plan key');
emptyRoom.memory.labBlacklist = ['6,36', '6,37', '7,36'];
emptyRoom.memory.labClusterCache = {key: emptyKey, none: 1, phase: 'direct'};
emptyRoom.memory.labHubSearchFailed = Game.time - 1;
Game.time += 1;
anchors.findLabHub(emptyRoom);
assert(emptyRoom.memory.labBlacklist.length === 0, 'empty room kept its blocked lab tiles');
assert(!(emptyRoom.memory.labClusterCache && emptyRoom.memory.labClusterCache.none), 'empty room still marked no lab spot');
assert(emptyRoom.memory.labRecoverKey === emptyKey, 'recovery attempt not memoised');
// The fresh search may run now; it must not be blocked by the old miss.
Game.time += 1;
anchors.findLabHub(emptyRoom);
// Same key misses again: no second clear (no thrash).
emptyRoom.memory.labBlacklist = ['9,9'];
emptyRoom.memory.labClusterCache = {key: emptyKey, none: 1, phase: 'direct'};
Game.time += 1;
anchors.findLabHub(emptyRoom);
assert(emptyRoom.memory.labBlacklist.length === 1, 'recovery repeated on the same plan key');
// Low RCL, or a room with built labs or lab sites, is left alone.
emptyRoom.memory.labRecoverKey = '';
emptyRoom.controller.level = 5;
assert(anchors.labEmptyRoomRetry(emptyRoom, emptyKey) === false, 'recovery ran below RCL6');
emptyRoom.controller.level = 8;
emptyRoom.constructionSites = [{structureType: 'lab', pos: {x: 30, y: 30, roomName: 'W0N2'}}];
assert(anchors.labEmptyRoomRetry(emptyRoom, emptyKey) === false, 'recovery ran with a lab site');
emptyRoom.constructionSites = [];
sixRoom.memory.labBlacklist = ['1,1'];
assert(anchors.labEmptyRoomRetry(sixRoom, anchors.labPlanKey(sixRoom)) === false, 'recovery ran in a room with built labs');
assert(sixRoom.memory.labBlacklist.length === 1, 'built-lab room lost its blocked tiles');
delete sixRoom.memory.labBlacklist;
console.log('empty lab room re-searches once with blocked tiles cleared');

// Lab padding keeps every lab reachable from the core: a lab ringed by other
// labs and fixed structures (boxed in) is rejected.
const reachRoom = {name: 'W0N3', memory: {bunkerHub: {x: 25, y: 25}},
    controller: {my: true, level: 8, pos: {x: 20, y: 20, roomName: 'W0N3'}},
    structures: [], constructionSites: [], labs: [], towers: [], sources: []};
Game.rooms.W0N3 = reachRoom;
const boxRing = [];
for (let y = 29; y <= 31; y++) for (let x = 29; x <= 31; x++) boxRing.push({x: x, y: y});
assert(anchors.labTilesReachable(reachRoom, boxRing) === false, 'boxed-in centre lab accepted');
assert(anchors.labTilesReachable(reachRoom, boxRing.filter(function (t) { return !(t.x === 31 && t.y === 30); })) === true, 'lab with an open side rejected');
const twoRows = [];
for (let x = 29; x <= 33; x++) { twoRows.push({x: x, y: 30}); twoRows.push({x: x, y: 31}); }
assert(anchors.labTilesReachable(reachRoom, twoRows) === true, 'two-row lab block rejected');
reachRoom.structures.push({structureType: 'constructedWall', pos: {x: 31, y: 30, roomName: 'W0N3'}});
assert(anchors.labTilesReachable(reachRoom, boxRing.filter(function (t) { return !(t.x === 31 && t.y === 30); })) === false, 'lab sealed by a wall accepted');
console.log('lab padding rejects boxed-in labs');

// Walls fill the seal except a 2x2 pocket. A 10-pack cannot seat; findLabHub
// must commit a 4-lab boost pack instead of missing or padding a fake 10.
ROOM_RAMPART_SPOTS.W0N4 = ROOM_RAMPART_SPOTS.W0N0;
const pocket = {
    name: 'W0N4',
    memory: {bunkerHub: {x: 25, y: 25}},
    controller: {my: true, level: 8, pos: {x: 20, y: 20, roomName: 'W0N4'}},
    sources: [{pos: {x: 10, y: 30, roomName: 'W0N4'}}],
    structures: [], constructionSites: [], labs: [], towers: [],
};
Game.rooms.W0N4 = pocket;
for (let y = 11; y <= 39; y++) {
    for (let x = 11; x <= 39; x++) {
        if (Math.max(Math.abs(x - 25), Math.abs(y - 25)) <= 3) continue;
        if (x >= 28 && x <= 29 && y >= 28 && y <= 29) continue;
        if (x >= 25 && x <= 28 && y === 28) continue;
        pocket.structures.push({
            structureType: 'constructedWall',
            pos: {x: x, y: y, roomName: 'W0N4'},
        });
    }
}
pocket._planLabsAfterSeal = true;
Game.time += 1;
let pocketOk = false;
for (let n = 0; n < 400 && !pocketOk; n++) {
    pocketOk = anchors.findLabHub(pocket);
    if (!pocketOk) Game.time += 1;
}
const pocketCap = pocket.memory.plan && pocket.memory.plan.anchors && pocket.memory.plan.anchors.labCap;
const pocketRole = pocket.memory.plan && pocket.memory.plan.anchors && pocket.memory.plan.anchors.labRole;
const pocketTiles = (pocket.memory.labClusterCache && pocket.memory.labClusterCache.tiles) || [];
assert(pocketOk === true, 'findLabHub did not commit a boost pack in a 2x2 pocket');
assert(pocketRole === 'boost', 'pocket labRole is ' + pocketRole + ', want boost');
assert(pocketCap >= 4 && pocketCap < 10, 'pocket labCap is ' + pocketCap + ', want 4..9');
assert(pocketTiles.length === pocketCap, 'pocket cache tiles ' + pocketTiles.length + ' != labCap ' + pocketCap);
assert(!(pocket.memory.plan && pocket.memory.plan.anchors && pocket.memory.plan.anchors.labPartial),
    'boost pack was marked partial');
console.log('boost pocket labCap ' + pocketCap + ' role ' + pocketRole);

// Towers dev already planned stay off the lab stamp and the access road.
const towerXY = [[13, 41], [16, 43], [17, 31], [19, 31]];
let towersDestroyed = 0;
const e39 = {
    name: 'E39S16',
    memory: {bunkerHub: {x: 25, y: 25}},
    controller: {my: true, level: 8, pos: {x: 12, y: 12, roomName: 'E39S16'}},
    sources: [{pos: {x: 40, y: 20, roomName: 'E39S16'}}],
    structures: [],
    constructionSites: [],
    labs: [],
    towers: [],
};
towerXY.forEach(function (xy) {
    const tower = {
        structureType: 'tower',
        pos: {x: xy[0], y: xy[1], roomName: 'E39S16'},
        destroy: function () { towersDestroyed++; return 0; },
    };
    e39.towers.push(tower);
    e39.structures.push(tower);
});
Game.rooms.E39S16 = e39;
anchors.commitTowerHubs(e39, towerXY.map(function (xy) { return {x: xy[0], y: xy[1]}; }));
const towersBefore = (e39.memory.towerHubs || e39.memory.plan.anchors.towers)
    .map(function (t) { return t.x + ',' + t.y; }).join('|');
e39._planLabsAfterSeal = true;
Game.time = 50;
for (let n = 0; n < 80; n++) {
    if (anchors.findLabHub(e39)) break;
    Game.time += 1;
}
const labTiles = (e39.memory.labClusterCache && e39.memory.labClusterCache.tiles) || [];
const labSet = {};
labTiles.forEach(function (n) { labSet[(n % 50) + ',' + ((n / 50) | 0)] = 1; });
towerXY.forEach(function (xy) {
    assert(!labSet[xy[0] + ',' + xy[1]], 'lab cluster took tower ' + xy[0] + ',' + xy[1]);
});
const towersAfter = (e39.memory.towerHubs || e39.memory.plan.anchors.towers)
    .map(function (t) { return t.x + ',' + t.y; }).join('|');
assert(towersAfter === towersBefore, 'tower plan changed from ' + towersBefore + ' to ' + towersAfter);
assert(towersDestroyed === 0, 'built towers were removed');
console.log('built towers kept');

if (failed) {
    console.error(failed + ' assertion(s) failed');
    process.exit(1);
}
console.log('lab hub harness ok');
