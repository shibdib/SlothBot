/*
 * Rebuild order (lc/rebuild-order-fix): the E44S23 rebuild stalled because stale
 * old-layout sites held the per-room site cap, wallers kept respawning, the
 * transient empty seal flagged ramparts as strays, and specials/terminal/storage
 * competed with the extensions. Covers:
 *  1. stray barriers: an empty seal set never makes anything a stray; strays of
 *     a planned seal retire at the start (no seal-held wait)
 *  2. off-plan construction sites: swept at the start, never counted as planned,
 *     freed by freeSiteSlotsForExtensions
 *  3. phase order: extensions, terminal, storage last, then the seal, then
 *     specials and labs (rebuildPhaseHold, rebuildGate, specialsHeldForCore)
 *  4. extension share of the 5-site cap while a rebuild runs
 *  5. labInBuild ignores off-plan lab sites
 * No Screeps VM. Run: node -r ./test/screeps-resolve.js test/rebuild-order-harness.js
 */
'use strict';
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
require('./screeps-resolve');

Object.assign(global, {
    STRUCTURE_SPAWN: 'spawn', STRUCTURE_STORAGE: 'storage', STRUCTURE_TERMINAL: 'terminal',
    STRUCTURE_TOWER: 'tower', STRUCTURE_EXTENSION: 'extension', STRUCTURE_ROAD: 'road',
    STRUCTURE_LINK: 'link', STRUCTURE_CONTAINER: 'container', STRUCTURE_OBSERVER: 'observer',
    STRUCTURE_FACTORY: 'factory', STRUCTURE_POWER_SPAWN: 'powerSpawn', STRUCTURE_NUKER: 'nuker',
    STRUCTURE_LAB: 'lab', STRUCTURE_RAMPART: 'rampart', STRUCTURE_WALL: 'constructedWall',
    STRUCTURE_EXTRACTOR: 'extractor', RESOURCE_ENERGY: 'energy', OK: 0,
    FIND_SOURCES: 105, FIND_MINERALS: 116, FIND_STRUCTURES: 107, FIND_MY_STRUCTURES: 108,
    FIND_CONSTRUCTION_SITES: 111, FIND_MY_CONSTRUCTION_SITES: 114,
    TERRAIN_MASK_WALL: 1, TERRAIN_MASK_SWAMP: 2,
    LOOK_STRUCTURES: 'structure', LOOK_CONSTRUCTION_SITES: 'constructionSite', MY_USERNAME: 'me',
});
global._ = {
    find: (a, f) => (a || []).find(f), filter: (a, f) => (a || []).filter(f),
    flatten: (a) => [].concat(...a), sortBy: (a) => a, map: () => [], some: () => false, each: () => {},
};
global.INTEL = {};
global.RawMemory = {segments: {}, setActiveSegments() {}, setPublicSegments() {}, setDefaultPublicSegment() {}, setActiveForeignSegment() {}};
global.PathFinder = {search() { return {path: [], incomplete: true}; }, CostMatrix: function () { this.set = function () {}; this.get = function () { return 0; }; }};
global.log = {a() {}, d() {}, e() {}};
global.RoomPosition = function (x, y, r) { this.x = x; this.y = y; this.roomName = r; this.lookFor = () => []; };

const FIX = path.join(__dirname, 'fixtures/live-rooms');
const load = (name) => JSON.parse(fs.readFileSync(path.join(FIX, name), 'utf8'));
const E43 = load('E43S9.json');
const E44 = load('E44S23-terrain.json');

function installGame(fx, time) {
    const t = fx.terrain.map ? fx.terrain.map(Number) : fx.terrain.split('').map(Number);
    global.Game = {
        time: time || 1000, cpu: {getUsed() { return 0; }, limit: 100, bucket: 10000}, rooms: {}, creeps: {},
        structures: {}, map: {getRoomTerrain: () => ({get: (x, y) => t[y * 50 + x]}), getRoomLinearDistance: () => 1},
    };
    global.Memory = {rooms: {}};
}

const A = require('planAnchors');
const doc = require('planDoc');

function mockRoom(fx, extra) {
    const room = {
        name: fx.room, memory: {}, controller: {my: true, level: 6, pos: fx.controller, owner: {username: 'me'}},
        sources: fx.sources.map((s) => ({pos: s, x: s.x, y: s.y})), spawns: [], structures: [],
        extensions: [], towers: [], find() { return []; },
    };
    return Object.assign(room, extra || {});
}


const geom = require('planGeomRamparts');
const geomExt = require('planGeomExtensions');
const utils = require('planUtils');
Object.assign(global, {
    FIND_HOSTILE_CREEPS: 103, FIND_MY_SPAWNS: 112, FIND_MY_CREEPS: 102,
    CONTROLLER_STRUCTURES: {
        spawn: {8: 3}, tower: {8: 6}, extension: {8: 60}, storage: {8: 1}, terminal: {8: 1}, lab: {8: 10},
        factory: {8: 1}, powerSpawn: {8: 1}, nuker: {8: 1}, observer: {8: 1}, rampart: {8: 2500}, constructedWall: {8: 2500},
    },
    MAX_CONSTRUCTION_SITES_PER_ROOM: 5,
});

const R = E44.room;
let tick = 20000;
function dynamicRoom(extra) {
    installGame(E44, ++tick);
    const room = mockRoom(E44, Object.assign({
        constructionSites: [], extensions: [], towers: [], spawns: [], labs: [], hostiles: [],
    }, extra || {}));
    room.controller.level = 8;
    room.find = (type) => (type === FIND_HOSTILE_CREEPS ? room.hostiles : []);
    const res = A.rebuildRoom(room, {mode: 'dynamic'});
    assert.ok(res.ok, JSON.stringify(res));
    Game.rooms[room.name] = room;
    Game.constructionSites = {};
    room.hub = res.hub;
    room.sources.forEach((s) => { s.memory = {}; });
    Game.getObjectById = () => null;
    return room;
}
function mkpos(x, y, roomName) {
    return {x, y, roomName, isNearTo: (o) => Math.max(Math.abs(o.x - x), Math.abs(o.y - y)) <= 1,
        getRangeTo: (o) => Math.max(Math.abs((o.x === undefined ? o.pos.x : o.x) - x), Math.abs((o.y === undefined ? o.pos.y : o.y) - y)), lookFor: () => []};
}
function site(room, type, x, y) {
    const s = {structureType: type, pos: mkpos(x, y, room.name), my: true, id: 's' + type + x + '_' + y};
    s.remove = () => {
        room.constructionSites = room.constructionSites.filter((o) => o !== s);
        delete Game.constructionSites[s.id];
        return 0;
    };
    room.constructionSites.push(s);
    Game.constructionSites[s.id] = s;
    return s;
}
function nextTick(room) { Game.time += 1; if (room) utils.invalidateRoomConstructionSiteCache(room); }
function setSeal(room, spots) {
    global.ROOM_RAMPART_SPOTS = global.ROOM_RAMPART_SPOTS || {};
    if (spots) global.ROOM_RAMPART_SPOTS[room.name] = JSON.stringify(spots);
    else delete global.ROOM_RAMPART_SPOTS[room.name];
}

// ---- 1. stray barriers -------------------------------------------------------
{
    const room = dynamicRoom();
    setSeal(room, null);
    const pos = mkpos(24, 24, room.name);
    assert.strictEqual(geom.isRemovableStrayBarrier(pos, room, new Set()), false, 'empty seal set: nothing is a stray');
    assert.strictEqual(geom.isRemovableStrayBarrier(pos, room, null), false, 'no seal set: nothing is a stray');
    assert.strictEqual(geom.isRemovableStrayBarrier(pos, room, undefined), false);

    const oldRampart = {structureType: 'rampart', pos, my: true, id: 'r1', destroy() { return 0; }};
    room.structures = [oldRampart];
    const gate = () => doc.rebuildGate(room, oldRampart, 'fastfill-replace', {dry: true});
    assert.strictEqual(gate().why, 'seal-unplanned', 'on=1 with no seal yet: ramparts wait, never flagged as strays');
    setSeal(room, [{x: 10, y: 10}, {x: 11, y: 10}]);
    // seal planned but unbuilt: no seal-held wait any more
    const why = gate().why;
    assert.ok(why !== 'seal-held' && why !== 'seal-unplanned', 'planned seal, strays retire now: ' + why);
    const onSeal = {structureType: 'rampart', pos: {x: 10, y: 10, roomName: room.name}, my: true, id: 'r2'};
    assert.strictEqual(doc.rebuildGate(room, onSeal, 'fastfill-replace', {dry: true}).why, 'on-seal');
    room.hostiles = [{id: 'h'}];
    assert.strictEqual(gate().why, 'hostiles', 'never with hostiles in the room');
    room.hostiles = [];
    setSeal(room, null);
}

// ---- 2. off-plan sites -------------------------------------------------------
{
    const room = dynamicRoom();
    const hub = room.hub;
    setSeal(room, null);
    assert.strictEqual(doc.rebuildOffPlanSite(room, {structureType: 'storage', pos: {x: hub.x + 9, y: hub.y}}), true);
    assert.strictEqual(doc.rebuildOffPlanSite(room, {structureType: 'storage', pos: {x: hub.x + 1, y: hub.y}}), false, 'on-plan');
    assert.strictEqual(doc.rebuildOffPlanSite(room, {structureType: 'tower', pos: {x: 5, y: 5}}), false, 'unknown plan is never off-plan');
    assert.strictEqual(doc.rebuildOffPlanSite(room, {structureType: 'road', pos: {x: hub.x + 9, y: hub.y}}), false, 'roads are not judged');
    assert.strictEqual(doc.rebuildOffPlanSite(room, {structureType: 'container', pos: {x: hub.x + 9, y: hub.y}}), false);

    const offStore = site(room, 'storage', hub.x + 9, hub.y);
    const onStore = site(room, 'storage', hub.x + 1, hub.y);
    const offTerm = site(room, 'terminal', hub.x + 8, hub.y + 1);
    const road = site(room, 'road', hub.x + 9, hub.y + 1);
    const towerUnknown = site(room, 'tower', 5, 5);
    nextTick(room);
    assert.strictEqual(utils.isPlannedConstructionSite(room, offStore), false, 'off-plan sites are not planned');
    assert.strictEqual(utils.isPlannedConstructionSite(room, onStore), true);
    assert.strictEqual(utils.isPlannedConstructionSite(room, towerUnknown), true, 'unknown plan: counted as planned');
    assert.strictEqual(utils.isPlannedConstructionSite(room, road), true);
    const n = doc.sweepOffPlanSites(room);
    assert.strictEqual(n, 2, 'the two off-plan sites go');
    assert.deepStrictEqual(room.constructionSites.map((s) => s.id).sort(), [onStore.id, road.id, towerUnknown.id].sort());
    assert.strictEqual(doc.sweepOffPlanSites(room), 0, 'nothing left to sweep');

    // a rebuild that is not running sweeps nothing
    const idle = dynamicRoom();
    const lone = site(idle, 'storage', idle.hub.x + 9, idle.hub.y);
    idle.memory.rebuild.on = 0;
    assert.strictEqual(doc.sweepOffPlanSites(idle), 0);
    assert.strictEqual(utils.isPlannedConstructionSite(idle, lone), true, 'planned (legacy) while no rebuild runs');

    // stray barrier sites retire with the sweep once a seal is planned
    const r2 = dynamicRoom();
    setSeal(r2, [{x: 10, y: 10}]);
    const rs = site(r2, 'rampart', 10, 10);
    const stray = site(r2, 'rampart', 30, 30);
    doc.sweepOffPlanSites(r2);
    assert.ok(r2.constructionSites.indexOf(rs) !== -1, 'a seal site stays');
    assert.ok(r2.constructionSites.indexOf(stray) === -1, 'a stray barrier site is cancelled');
    setSeal(r2, null);
    const r3 = dynamicRoom();
    setSeal(r3, null);
    const keep = site(r3, 'rampart', 30, 30);
    doc.sweepOffPlanSites(r3);
    assert.ok(r3.constructionSites.indexOf(keep) !== -1, 'no seal planned (0/0): no barrier site is a stray');
}

// ---- 3. phase order -----------------------------------------------------------
{
    const room = dynamicRoom();
    const hub = room.hub;
    setSeal(room, null);
    const hold = (what) => doc.rebuildPhaseHold(room, what);
    // extensions short: terminal, storage wait
    assert.strictEqual(hold('terminal'), 'extensions');
    assert.strictEqual(hold('storage'), 'extensions');
    // every extension built: terminal goes, storage waits for it
    const exts = [];
    for (let i = 0; i < 60; i++) exts.push({structureType: 'extension', pos: {x: 3 + (i % 20), y: 3 + Math.floor(i / 20)}, my: true});
    room.extensions = exts;
    nextTick(room);
    assert.strictEqual(hold('terminal'), null, 'extensions done: the terminal may be placed');
    assert.strictEqual(hold('storage'), 'terminal', 'storage is last');
    room.terminal = {structureType: 'terminal', pos: {x: hub.x - 1, y: hub.y}, my: true};
    assert.strictEqual(hold('storage'), null, 'terminal on-plan: storage may be placed');
    assert.strictEqual(hold('ramparts'), 'core', 'the new seal waits for the storage');
    room.hostiles = [{id: 'h'}];
    assert.strictEqual(hold('ramparts'), null, 'hostiles lift the seal hold');
    room.hostiles = [];
    room.storage = {structureType: 'storage', pos: {x: hub.x + 1, y: hub.y}, my: true};
    assert.strictEqual(hold('ramparts'), null, 'terminal and storage built: the seal goes');
    assert.strictEqual(hold('specials'), 'rebuild', 'specials and labs wait for the whole rebuild');
    room.memory.rebuild.on = 0;
    for (const w of ['terminal', 'storage', 'ramparts', 'specials']) assert.strictEqual(hold(w), null, w + ' unheld when no rebuild');

    // rebuildGate: old storage waits for the extensions and then the terminal
    const r2 = dynamicRoom();
    setSeal(r2, null);
    const oldStore = {structureType: 'storage', pos: {x: r2.hub.x + 9, y: r2.hub.y}, my: true, id: 'os', store: {getUsedCapacity: () => 0}, destroy() { return 0; }};
    r2.storage = oldStore;
    r2.structures = [oldStore];
    assert.strictEqual(doc.rebuildGate(r2, oldStore, 'fastfill-replace', {dry: true}).why, 'extensions-first');
    r2.extensions = exts;
    nextTick(r2);
    assert.strictEqual(doc.rebuildGate(r2, oldStore, 'fastfill-replace', {dry: true}).why, 'terminal-first');
    r2.terminal = {structureType: 'terminal', pos: {x: r2.hub.x - 1, y: r2.hub.y}, my: true};
    assert.strictEqual(doc.rebuildGate(r2, oldStore, 'fastfill-replace', {dry: true}).ok, true, 'empty old storage may go once the terminal stands');
}

// ---- 3b. specials / labs / ramparts held ---------------------------------------
{
    const room = dynamicRoom();
    setSeal(room, null);
    assert.ok(geomExt.specialsHeldForCore(room), 'specials held while a rebuild runs');
    const done = dynamicRoom();
    done.memory.rebuild.on = 0;
    done.storage = {structureType: 'storage', pos: {x: 1, y: 1}};
    done.terminal = {structureType: 'terminal', pos: {x: 1, y: 2}};
    assert.ok(!geomExt.specialsHeldForCore(done), 'no rebuild, storage and terminal built: free');
    delete done.terminal;
    assert.ok(geomExt.specialsHeldForCore(done), 'terminal missing: held');
    const early = dynamicRoom();
    early.memory.rebuild.on = 0;
    early.controller.level = 3;
    assert.ok(!geomExt.specialsHeldForCore(early), 'below the storage level (RCL 4) nothing is held');

    const economy = require('planEconomy');
    const origHub = doc.getLabHub;
    doc.getLabHub = () => ({hub: {x: 25, y: 25}});
    try {
        const labs = economy.placeLabs(room);
        assert.strictEqual(labs && labs.reason, 'core-first', 'labs wait: ' + JSON.stringify(labs));
    } finally {
        doc.getLabHub = origHub;
    }
    const ramps = require('planRamparts').placeRamparts(room);
    assert.ok(ramps && ramps.ok && ramps.placed === 0 && /^rebuild-/.test(ramps.reason || ''), 'the seal waits: ' + JSON.stringify(ramps));
}

// ---- 4. extension share of the site cap ------------------------------------------
{
    const room = dynamicRoom();
    setSeal(room, null);
    Memory.rooms[room.name] = room.memory;
    const budget = require('planSiteBudget');
    assert.ok(budget.SITE_LAYER_PRIORITY.towers && budget.SITE_LAYER_PRIORITY.extensions, 'layer names');
    // four slow tower sites leave one slot of five: the extensions must get it
    for (let i = 0; i < 4; i++) site(room, 'tower', 5 + i, 5);
    nextTick(room);
    assert.strictEqual(budget.rebuildExtensionShare(room.name, 'towers'), budget.REBUILD_EXT_SHARE, 'share held for the extensions');
    assert.strictEqual(budget.rebuildExtensionShare(room.name, 'extensions'), 0, 'not against themselves');
    assert.strictEqual(budget.rebuildExtensionShare(room.name, 'spawn'), 0, 'spawns are not held back');
    assert.strictEqual(budget.available(room, 'towers'), 0, 'more tower sites wait: the last slot is the extensions\'');
    assert.strictEqual(budget.available(room, 'extensions'), 1, 'extensions place into it');
    // two extension sites placed: the share is used up
    site(room, 'extension', 10, 10);
    site(room, 'extension', 11, 10);
    nextTick(room);
    assert.strictEqual(budget.rebuildExtensionShare(room.name, 'towers'), 0, 'share met');
    // no deficit: nothing to hold for
    const full = dynamicRoom();
    Memory.rooms[full.name] = full.memory;
    full.extensions = [];
    for (let i = 0; i < 60; i++) full.extensions.push({structureType: 'extension', pos: {x: 3 + (i % 20), y: 3 + Math.floor(i / 20)}, my: true});
    nextTick(full);
    assert.strictEqual(budget.rebuildExtensionShare(full.name, 'towers'), 0, 'extensions all built');
    // no rebuild: no share
    const idle = dynamicRoom();
    Memory.rooms[idle.name] = idle.memory;
    idle.memory.rebuild.on = 0;
    nextTick(idle);
    assert.strictEqual(budget.rebuildExtensionShare(idle.name, 'towers'), 0, 'no rebuild, no share');
}
// ---- 5. freeSiteSlotsForExtensions removes off-plan sites ------------------------
{
    const room = dynamicRoom();
    setSeal(room, null);
    const hub = room.hub;
    const keepers = [site(room, 'storage', hub.x + 1, hub.y), site(room, 'road', 4, 4)];
    const stale = [site(room, 'storage', hub.x + 9, hub.y), site(room, 'terminal', hub.x + 8, hub.y + 1), site(room, 'tower', 40, 40)];
    nextTick(room);
    assert.strictEqual(utils.canPlaceConstructionSite(room), false, 'cap full: 5/5');
    const ext = require('planExtensions');
    ext.freeSiteSlotsForExtensions(room);
    nextTick(room);
    assert.ok(room.constructionSites.indexOf(stale[0]) === -1, 'off-plan storage site freed');
    assert.ok(room.constructionSites.indexOf(stale[1]) === -1, 'off-plan terminal site freed');
    assert.ok(room.constructionSites.indexOf(keepers[0]) !== -1, 'on-plan storage site kept');
    assert.ok(utils.canPlaceConstructionSite(room), 'a slot opened for the extensions');
}

// ---- 6. labInBuild ignores off-plan sites -----------------------------------------
{
    const room = dynamicRoom();
    setSeal(room, null);
    const anchor = {x: room.hub.x + 5, y: room.hub.y + 5};
    room.memory.plan = room.memory.plan || {};
    room.memory.plan.anchors = Object.assign({}, room.memory.plan.anchors, {lab: anchor});
    const tiles = A.labPlacementTiles(room, anchor);
    assert.ok(tiles && tiles.length, 'lab plan has tiles');
    assert.strictEqual(doc.rebuildOnPlan(room, 'lab', tiles[0]), true);
    let off = null;
    for (let x = 2; x < 48 && !off; x++) {
        if (!tiles.some((p) => p.x === x && p.y === 2)) off = {x, y: 2};
    }
    assert.strictEqual(doc.rebuildOnPlan(room, 'lab', off), false);
    const orig = geomExt.specialsHeldForCore;
    const origHub = doc.getLabHub;
    geomExt.specialsHeldForCore = () => false; // the hold is tested above; this is the site filter alone
    doc.getLabHub = () => ({hub: anchor});
    try {
        const economy = require('planEconomy');
        const stale = site(room, 'lab', off.x, off.y);
        nextTick(room);
        const r1 = economy.placeLabs(room);
        assert.ok(!(r1 && r1.busy), 'an off-plan lab site is not a lab in build: ' + JSON.stringify(r1));
        stale.remove();
        const live = site(room, 'lab', tiles[0].x, tiles[0].y);
        nextTick(room);
        const r2 = economy.placeLabs(room);
        assert.ok(r2 && r2.busy, 'an on-plan lab site is a lab in build: ' + JSON.stringify(r2));
        live.remove();
    } finally {
        geomExt.specialsHeldForCore = orig;
        doc.getLabHub = origHub;
    }
}
console.log('rebuild-order-harness ok');
