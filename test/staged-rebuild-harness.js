/*
 * Staged fastfill rebuild (planner.convertToFastfill / rebuildRoom).
 *  A. forced convert stamp search: dual-square, then compact, then ring; floor
 *     refusal is a structured error and leaves memory untouched.
 *  B. snapshot exemption: a rebuild retire passes mayRemoveBuilt for an off-plan
 *     structure the snapshot froze, and still keeps on-plan and unrelated ones.
 *  C. safety gate: >=1 built spawn, empty storage/terminal, towers and ramparts
 *     held, bounded extension retirement.
 *  D. dynamic mode: rebuildRoom({mode:'dynamic'}) dry run and commit, on-plan
 *     detection from the dynamic core/tower/extension plan, same gate, specials
 *     (factory/power spawn) and the controller-cap swap for spawns/towers.
 * No Screeps VM. Run: node test/staged-rebuild-harness.js
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {loadRoomPositionPrototype} = require('./screeps-resolve');

// Standard constants come from the shared preload; only the bot's own global is set here.
global.MY_USERNAME = 'me';
global._ = {
    find: (a, f) => (a || []).find(f), filter: (a, f) => (a || []).filter(f),
    flatten: (a) => [].concat(...a), sortBy: (a) => a, map: () => [], some: () => false, each: () => {},
};
global.INTEL = {};
global.RawMemory = {segments: {}, setActiveSegments() {}, setPublicSegments() {}, setDefaultPublicSegment() {}, setActiveForeignSegment() {}};
global.PathFinder = {search() { return {path: [], incomplete: true}; }, CostMatrix: function () { this.set = function () {}; this.get = function () { return 0; }; }};
global.log = {a() {}, d() {}, e() {}};
// RoomPosition comes from the shared test/screeps-globals.js preload (via
// screeps-resolve above). The planner also calls the bot's own position helpers,
// so load the real ones rather than defining partial copies here.
const roomPositionPrototypeFile = loadRoomPositionPrototype();
assert.ok(roomPositionPrototypeFile && fs.existsSync(roomPositionPrototypeFile),
    'real checkForImpassible definition loaded: ' + roomPositionPrototypeFile);
for (const method of ['checkForImpassible', 'checkForConstructionSites', 'checkForAllStructure', 'checkForWall']) {
    assert.strictEqual(typeof RoomPosition.prototype[method], 'function',
        'shared RoomPosition.' + method + ' installed from the bot prototype module');
}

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

// ---- A. forced convert stamp search --------------------------------------
installGame(E43);
{
    const room = mockRoom(E43);
    const r = A.convertRoomToFastfill(room, {dryRun: true});
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.dryRun, true);
    assert.strictEqual(r.variant, 0, 'dual-square fits E43S9');
    // Shared hub scorer tie-break: 14,32 seals with fewer ramparts than 13,32.
    assert.deepStrictEqual(r.hub, {x: 14, y: 32});
    assert.strictEqual(r.rot, 2);
    assert.ok(r.stampExt >= 55, 'dual-square holds ~60 stamp extensions: ' + r.stampExt);
    assert.deepStrictEqual(room.memory, {}, 'dry run leaves memory untouched');
    // newHub never keeps the current hub; this room has none, so the pick matches
    assert.strictEqual(A.convertRoomToFastfill(room, {dryRun: true, newHub: true}).variant, 0);
}

installGame(E44);
{
    const room = mockRoom(E44);
    room.controller.level = 8;
    // default: dual-square and compact do not fit, ring does but holds ~24 < 40
    const r = A.convertRoomToFastfill(room);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.error, 'ext-cap-below-floor', 'structured refusal, not stamp-unfit');
    assert.strictEqual(r.variant, 2);
    assert.strictEqual(r.variantName, 'ring');
    assert.deepStrictEqual(r.hub, {x: 20, y: 37});
    assert.strictEqual(r.rot, 1);
    assert.ok(r.stampExt >= 20 && r.stampExt <= 30, 'ring cap ' + r.stampExt);
    assert.deepStrictEqual(r.tried.map((t) => t.variant), [0, 1], 'dual-square then compact were tried first');
    assert.strictEqual(r.minExt, 40);
    assert.deepStrictEqual(room.memory, {}, 'refusal leaves forceFastfill and search memory as found');

    // parameter lowers the floor
    const ok = A.convertRoomToFastfill(room, {dryRun: true, minExt: r.stampExt});
    assert.strictEqual(ok.ok, true);
    assert.strictEqual(ok.variant, 2);
    assert.strictEqual(ok.stampExt, r.stampExt);
    // variant list restricts the search
    const only0 = A.convertRoomToFastfill(room, {allowVariants: [0]});
    assert.strictEqual(only0.ok, false);
    assert.strictEqual(only0.error, 'stamp-unfit');
    assert.deepStrictEqual(only0.tried.map((t) => t.variant), [0]);
    assert.deepStrictEqual(room.memory, {});
    // a prior forceFastfill flag survives a refusal untouched
    room.memory.forceFastfill = true;
    A.convertRoomToFastfill(room, {allowVariants: [0]});
    assert.strictEqual(room.memory.forceFastfill, true);
    // unknown modes refuse structurally
    const bad = A.rebuildRoom(room, {mode: 'bunker'});
    assert.strictEqual(bad.ok, false);
    assert.strictEqual(bad.error, 'mode-unsupported');
    assert.deepStrictEqual(bad.supported, ['fastfill', 'dynamic']);
}

// ---- D. dynamic staged rebuild ------------------------------------------
installGame(E44);
{
    const room = mockRoom(E44);
    room.controller.level = 8;
    room.memory.forceFastfill = true;
    const before = JSON.stringify(room.memory);
    const dry = A.rebuildRoom(room, {mode: 'dynamic', dryRun: true});
    assert.strictEqual(dry.ok, true, JSON.stringify(dry));
    assert.strictEqual(dry.dryRun, true);
    assert.strictEqual(dry.mode, 'dynamic');
    assert.ok(dry.hub && dry.hub.x >= 3 && dry.hub.x <= 46, 'dynamic hub picked');
    assert.ok(dry.candidates > 0);
    assert.strictEqual(JSON.stringify(room.memory), before, 'dry run leaves memory untouched');
    const bad = A.rebuildRoom(room, {mode: 'dynamic', dryRun: true, newHub: {x: 1, y: 1}});
    assert.strictEqual(bad.error, 'hub-invalid', 'explicit hub goes through the same tile checks');
    room.storage = {structureType: 'storage', pos: {x: dry.hub.x + 1, y: dry.hub.y}};
    const moved = A.rebuildRoom(room, {mode: 'dynamic', dryRun: true, newHub: true});
    assert.strictEqual(moved.ok, true);
    assert.deepStrictEqual(moved.current, dry.hub, 'live collar counts as the current hub');
    assert.ok(Math.max(Math.abs(moved.hub.x - dry.hub.x), Math.abs(moved.hub.y - dry.hub.y)) > 2,
        'newHub:true moves clear of the current core');
    const kept = A.rebuildRoom(room, {mode: 'dynamic', dryRun: true});
    assert.strictEqual(kept.reused, true, 'default keeps a hub the search still ranks first');
    delete room.storage;
    assert.strictEqual(JSON.stringify(room.memory), before);
    const pick = A.searchDynamicHub(room);
    assert.deepStrictEqual({x: pick.x, y: pick.y}, dry.hub, 'dry run reports the search pick');

    const res = A.rebuildRoom(room, {mode: 'dynamic'});
    assert.strictEqual(res.ok, true, JSON.stringify(res));
    assert.deepStrictEqual(res.hub, dry.hub, 'commit lands on the dry-run hub');
    assert.strictEqual(room.memory.forceFastfill, undefined, 'force-fastfill dropped');
    assert.strictEqual(room.memory.dynamicLayout, true);
    assert.ok(doc.rebuildActive(room));
    assert.strictEqual(room.memory.rebuild.mode, 'dynamic');
    assert.strictEqual(doc.getPlanMode(room), 'dynamic');
    assert.deepStrictEqual(doc.getHub(room), dry.hub);
    assert.strictEqual(doc.getTowerHubs(room).length, 0, 'towers replan from the new hub');
    assert.strictEqual(A.rebuildRoom(room, {mode: 'dynamic'}).already, true, 'no redo while active');

    // on-plan detection for a dynamic plan
    const hub = dry.hub;
    assert.strictEqual(doc.rebuildOnPlan(room, 'storage', {x: hub.x + 1, y: hub.y}), true);
    assert.strictEqual(doc.rebuildOnPlan(room, 'terminal', {x: hub.x - 1, y: hub.y}), true);
    assert.strictEqual(doc.rebuildOnPlan(room, 'spawn', {x: hub.x, y: hub.y - 1}), true);
    assert.strictEqual(doc.rebuildOnPlan(room, 'storage', {x: hub.x + 9, y: hub.y}), false);
    assert.strictEqual(doc.rebuildOnPlan(room, 'tower', {x: 5, y: 5}), null, 'tower plan pending');
    assert.strictEqual(doc.rebuildOnPlan(room, 'extension', {x: 5, y: 5}), null, 'extension plan pending');
    // the snapping to the old live collar is off while the rebuild runs
    room.storage = {structureType: 'storage', pos: {x: 30, y: 30}};
    assert.deepStrictEqual(doc.getHub(room), dry.hub);
}


// commit path: sets the rebuild record and a fastfill plan
installGame(E43);
{
    const room = mockRoom(E43);
    room.memory.plan = null;
    let res;
    try {
        res = A.rebuildRoom(room, {mode: 'fastfill'});
    } catch (e) {
        res = {threw: String(e && e.stack).split('\n').slice(0, 3).join(' | ')};
    }
    assert.strictEqual(res.ok, true, JSON.stringify(res));
    assert.strictEqual(room.memory.forceFastfill, true);
    assert.ok(doc.rebuildActive(room), 'rebuild record started');
    assert.strictEqual(room.memory.rebuild.mode, 'fastfill');
    assert.deepStrictEqual(room.memory.rebuild.hub, {x: 14, y: 32});
    const again = A.convertRoomToFastfill(room);
    assert.strictEqual(again.already, true, 'second run does not redo an active rebuild');
}

// ---- B/C. snapshot exemption and safety gate -------------------------------
// planRoads pulls the whole path-finding stack through planGeomRoads; the
// retire gate does not need it.
const geomRoadsPath = require.resolve('planGeomRoads');
require.cache[geomRoadsPath] = {id: geomRoadsPath, filename: geomRoadsPath, loaded: true, exports: {}};
let hasEvac = false;
try { hasEvac = !!require('module.evacuate'); } catch (e) { hasEvac = false; }
const roads = require('planRoads');
require('snapStore').ready = () => true;

function obj(type, x, y, extra) {
    return Object.assign({structureType: type, pos: {x, y}, my: true, id: type + x + '_' + y,
        destroy() { return 0; }}, extra || {});
}

// Build a rebuilt room on E43S9's best stamp (hub 13,32 rot 2)
function rebuiltRoom() {
    installGame(E43, 5000);
    const room = mockRoom(E43);
    const res = A.rebuildRoom(room, {mode: 'fastfill'});
    assert.ok(res.ok);
    const t = require('planTemplates');
    const hub = res.hub;
    const geom = t.geomFor(res.rot, res.variant);
    const spawnOff = geom.core.filter((c) => c.structureType === 'spawn')[0];
    const stamp = {spawn: {x: hub.x + spawnOff.x, y: hub.y + spawnOff.y}};
    const towerOff = (geom.towers && geom.towers[0]) || null;
    stamp.tower = towerOff ? {x: hub.x + towerOff.x, y: hub.y + towerOff.y} : null;
    const stampExt = t.fastfillExtensionTiles(hub.x, hub.y, null, res.rot, Game.map.getRoomTerrain(), res.variant);
    return {room, hub, stamp, stampExt};
}

{
    const {room, stamp, stampExt} = rebuiltRoom();
    const oldSpawn = obj('spawn', 7, 36, {isActive: () => true});
    const oldStorage = obj('storage', 9, 37, {store: {getUsedCapacity: () => 5000}});
    const oldTower = obj('tower', 5, 31);
    const oldRampart = obj('rampart', 20, 20);
    room.spawns = [oldSpawn];
    room.towers = [oldTower];
    room.storage = oldStorage;
    room.structures = [oldSpawn, oldStorage, oldTower, oldRampart];
    const gate = (o, reason) => doc.rebuildGate(room, o, reason || 'fastfill-replace', {dry: true});

    // C. spawn: no replacement, a site does not count
    assert.strictEqual(gate(oldSpawn).ok, false);
    assert.strictEqual(gate(oldSpawn).why, 'no-built-replacement-spawn');
    room.constructionSites = [{structureType: 'spawn', pos: stamp.spawn}];
    assert.strictEqual(gate(oldSpawn).ok, false, 'a spawn site is not a replacement');
    assert.strictEqual(roads.mayRemoveBuilt(room, oldSpawn, 'fastfill-replace'), false);
    // built but inactive replacement does not count
    const newSpawn = obj('spawn', stamp.spawn.x, stamp.spawn.y, {isActive: () => false});
    room.spawns = [oldSpawn, newSpawn];
    assert.strictEqual(gate(oldSpawn).ok, false, 'inactive spawn is not working');
    newSpawn.isActive = () => true;
    assert.strictEqual(gate(oldSpawn).ok, true, 'built working on-plan spawn releases the old one');
    assert.strictEqual(gate(newSpawn).ok, false, 'never retire an on-plan spawn');
    assert.strictEqual(roads.mayRemoveBuilt(room, newSpawn, 'fastfill-replace'), false);

    // C. storage/terminal: not while they hold anything
    // With the real CONTROLLER_STRUCTURES the storage/terminal gate first waits for the
    // planned extensions to be built and for the terminal to stand on the new plan
    // (extensions-first, terminal-first). Model a rebuilt room that is past both steps
    // so these checks exercise the stock hold they are about.
    room.constructionSites = room.constructionSites || [];
    room.extensions = stampExt.slice(0, 40).map((p) => obj('extension', p.x, p.y));
    const onPlanTerminal = obj('terminal', room.memory.rebuild.hub.x + 1, room.memory.rebuild.hub.y - 1,
        {store: {energy: 0, getUsedCapacity: () => 0}});
    room.terminal = onPlanTerminal;
    assert.ok(['not-empty', 'evacuating'].indexOf(gate(oldStorage).why) !== -1, 'stock holds the storage: ' + gate(oldStorage).why);
    assert.strictEqual(doc.shouldKeepEconomyAnchor(room, oldStorage, 'fastfill-replace'), true,
        'fastfill-replace no longer bypasses the anchor check');
    oldStorage.store.getUsedCapacity = () => 0;
    assert.strictEqual(gate(oldStorage).ok, true, 'empty storage may go');
    const term = obj('terminal', 30, 30, {store: {energy: 5000, getUsedCapacity: undefined}});
    assert.strictEqual(gate(term).ok, false, 'terminal contents counted from the store map');
    term.store.energy = 0;
    assert.strictEqual(gate(term).ok, true);
    // room.terminal stays the on-plan terminal: an off-plan one would hold the storage
    // behind terminal-first before the stock check runs.
    // stock above the evacuation residue stays held even in a room that cannot
    // evacuate (no terminal to ship from) unless allowDemolish says so
    oldStorage.store.getUsedCapacity = () => 5000;
    assert.strictEqual(gate(oldStorage).ok, false, 'stock held');
    room.memory.evacuate = {reason: 'rebuild', since: 1, allowDemolish: 1};
    assert.strictEqual(gate(oldStorage).ok, hasEvac ? true : false, 'allowDemolish releases the hold (module.evacuate)');
    delete room.memory.evacuate;
    oldStorage.store.getUsedCapacity = () => 0;

    // C. towers: held until a built on-plan tower exists
    room.controller.level = 8;
    room.towers = [oldTower];
    assert.strictEqual(gate(oldTower).ok, false);
    assert.strictEqual(gate(oldTower).why, 'no-built-replacement-tower');
    if (stamp.tower) {
        const newTower = obj('tower', stamp.tower.x, stamp.tower.y);
        room.towers = [oldTower, newTower];
        room.memory.rebuild.towers0 = 2;
        assert.strictEqual(gate(oldTower).ok, false, 'tower floor: fewer built towers than min(start, 2)');
        assert.strictEqual(gate(oldTower).why, 'tower-floor');
        room.towers = [oldTower, newTower, obj('tower', 1, 1)];
        room.towers[2].pos = {x: stamp.tower.x, y: stamp.tower.y};
        assert.strictEqual(gate(oldTower).ok, true);
    }

    // C. ramparts: the seal stays for every reason but hostile
    assert.strictEqual(gate(oldRampart, 'fastfill-replace').ok, false);
    assert.ok(['seal-held', 'seal-unplanned'].indexOf(gate(oldRampart, 'fastfill-replace').why) !== -1);
    // A planned seal that is not built yet no longer holds the old strays (see
    // rebuild-order-harness); a barrier on the new seal is never retired.
    global.ROOM_RAMPART_SPOTS = global.ROOM_RAMPART_SPOTS || {};
    global.ROOM_RAMPART_SPOTS[room.name] = JSON.stringify([{x: 20, y: 21}, {x: 21, y: 21}]);
    assert.notStrictEqual(gate(oldRampart, 'fastfill-replace').why, 'seal-held', 'a planned seal no longer holds strays until it is built');
    const onSeal = obj('rampart', 20, 21);
    assert.strictEqual(gate(onSeal, 'fastfill-replace').why, 'on-seal');
    delete global.ROOM_RAMPART_SPOTS[room.name];
    assert.strictEqual(roads.mayRemoveBuilt(room, oldRampart, 'rampart-off-plan'), false);
    assert.strictEqual(gate(oldRampart, 'hostile').ok, true);

    // C. extensions: off-plan only, floor and bounded rate
    const onPlan = stampExt[0];
    const offPlan = [];
    for (let i = 0; i < 20; i++) offPlan.push(obj('extension', 40 + (i % 5), 5 + Math.floor(i / 5)));
    room.memory.rebuild.ext0 = 10;
    room.extensions = offPlan.slice();
    assert.strictEqual(gate(obj('extension', onPlan.x, onPlan.y)).why, 'on-plan');
    Game.time = 6000;
    let allowed = 0;
    for (let i = 0; i < 10; i++) {
        const g = doc.rebuildGate(room, offPlan[i], 'fastfill-replace');
        if (g.ok) allowed++;
        else assert.strictEqual(g.why, 'rate');
    }
    assert.strictEqual(allowed, 6, 'at most 6 extensions per 50-tick window');
    Game.time = 6049;
    assert.strictEqual(doc.rebuildGate(room, offPlan[10], 'fastfill-replace').why, 'rate');
    Game.time = 6050;
    assert.strictEqual(doc.rebuildGate(room, offPlan[10], 'fastfill-replace').ok, true, 'window reopens');
    // floor: 60% of the start count stays built
    room.memory.rebuild.ext0 = 40;
    room.memory.rebuild.win = 0;
    room.extensions = offPlan.slice(0, 20);
    assert.strictEqual(doc.rebuildGate(room, offPlan[0], 'fastfill-replace').why, 'ext-floor');
}

// B. snapshot exemption
{
    const {room, stampExt} = rebuiltRoom();
    const offExt = obj('extension', 41, 6);
    const onExt = obj('extension', stampExt[0].x, stampExt[0].y);
    const other = obj('container', 22, 22);
    room.memory.liveStructSnapshot = ['extension@41,6', 'extension@' + stampExt[0].x + ',' + stampExt[0].y,
        'container@22,22'];
    room.memory.rebuild.ext0 = 2;
    room.extensions = [offExt, onExt, obj('extension', 3, 3)];
    Game.time = 7000;
    assert.strictEqual(roads.mayRemoveBuilt(room, offExt, 'fastfill-replace'), true,
        'snapshotted off-plan extension may be retired by a rebuild');
    assert.strictEqual(roads.mayRemoveBuilt(room, onExt, 'fastfill-replace'), false, 'on-plan tile kept');
    assert.strictEqual(roads.mayRemoveBuilt(room, other, 'rebuild-retire'), false, 'snapshot still holds other types');
    room._builtKeep = null;
    // During a rebuild the gate owns extensions for every reason (tower-hub,
    // free-special, clearance...): off-plan only, paced, floored. The window
    // is charged only when the removal is granted.
    const n0 = room.memory.rebuild.winN || 0;
    assert.strictEqual(roads.mayRemoveBuilt(room, onExt, 'tower-hub'), false, 'on-plan extension kept for any reason');
    assert.strictEqual(room.memory.rebuild.winN || 0, n0, 'a refused removal does not use the retire window');
    assert.strictEqual(roads.mayRemoveBuilt(room, offExt, 'extension-clearance'), true,
        'off-plan extension: the rebuild gate decides, not the snapshot');
    // an ended rebuild restores the snapshot freeze
    doc.endRebuild(room);
    room._builtKeep = null;
    assert.strictEqual(roads.mayRemoveBuilt(room, offExt, 'fastfill-replace'), false);
    // a stale plan: no rebuild record, nothing changes for ordinary rooms
    const plain = mockRoom(E43);
    plain.memory.liveStructSnapshot = ['extension@41,6'];
    assert.strictEqual(roads.mayRemoveBuilt(plain, offExt, 'fastfill-replace'), false);
    // status shows what is left
    const st = doc.rebuildStatus(room);
    assert.strictEqual(st.active, false);
}

// rebuildStatus reports spawn-cap below RCL7
{
    const {room} = rebuiltRoom();
    const oldSpawn = obj('spawn', 7, 36, {isActive: () => true});
    room.spawns = [oldSpawn];
    const st = doc.rebuildStatus(room);
    assert.strictEqual(st.active, true);
    assert.strictEqual(st.offPlan.spawn, 1);
    assert.strictEqual(st.blocked.spawn, 'no-built-replacement-spawn');
    assert.ok(st.blocked.spawnCap, 'RCL<7 cannot hold a second spawn');
    room.controller.level = 7;
    assert.ok(!doc.rebuildStatus(room).blocked.spawnCap);
}

// D. the same gate on a dynamic rebuild
{
    installGame(E44, 9000);
    const room = mockRoom(E44);
    room.controller.level = 8;
    const res = A.rebuildRoom(room, {mode: 'dynamic'});
    assert.ok(res.ok);
    const hub = res.hub;
    const oldSpawn = obj('spawn', 10, 10, {isActive: () => true});
    const oldStorage = obj('storage', 11, 11, {store: {getUsedCapacity: () => 0}});
    const oldTower = obj('tower', 12, 12);
    room.spawns = [oldSpawn];
    room.towers = [oldTower];
    room.storage = oldStorage;
    room.memory.rebuild.towers0 = 1;
    const gate = (o, reason) => doc.rebuildGate(room, o, reason || 'fastfill-replace', {dry: true});
    assert.strictEqual(gate(oldSpawn).why, 'no-built-replacement-spawn');
    const newSpawn = obj('spawn', hub.x, hub.y - 1, {isActive: () => true});
    room.spawns = [oldSpawn, newSpawn];
    assert.strictEqual(gate(oldSpawn).ok, true, 'built on-plan dynamic spawn releases the old one');
    assert.strictEqual(gate(newSpawn).ok, false);
    room.terminal = obj('terminal', hub.x - 1, hub.y, {store: {energy: 0, getUsedCapacity: () => 0}});
    assert.strictEqual(gate(oldStorage).ok, true, 'empty off-plan storage may go');
    oldStorage.store.getUsedCapacity = () => 9000;
    assert.strictEqual(gate(oldStorage).ok, false, 'stocked storage held');
    // towers: unknown until the tower anchors are committed
    assert.strictEqual(gate(oldTower).ok, false);
    const plan = doc.getPlan(room);
    plan.anchors.towers = [{x: hub.x + 3, y: hub.y + 3}];
    assert.strictEqual(gate(oldTower).why, 'no-built-replacement-tower');
    room.towers = [oldTower, obj('tower', hub.x + 3, hub.y + 3)];
    assert.strictEqual(gate(oldTower).ok, true);
    assert.strictEqual(gate(obj('rampart', 20, 20)).ok, false, 'no seal planned yet: barriers held');
    const st = doc.rebuildStatus(room);
    assert.strictEqual(st.active, true);
    assert.strictEqual(st.mode, 'dynamic');

    // specials: factory / power spawn off the specials plan, stock and hostiles hold them
    const factory = obj('factory', 30, 30, {store: {getUsedCapacity: () => 0}});
    assert.strictEqual(gate(factory).why, 'plan-unknown', 'specials plan not computed yet');
    plan.layers = plan.layers || {};
    plan.layers.specials = {packed: [(hub.y + 2) * 50 + hub.x + 2]};
    assert.strictEqual(gate(factory).ok, true, 'empty off-plan factory may move');
    factory.store.getUsedCapacity = () => 5000;
    assert.strictEqual(gate(factory).why, 'not-empty');
    const ps = obj('powerSpawn', hub.x + 2, hub.y + 2);
    assert.strictEqual(gate(ps).why, 'on-plan');
    room.structures = [factory, ps];
    assert.strictEqual(doc.rebuildStatus(room).offPlan.factory, 1, 'status counts specials');

    // cap swap: every spawn/tower slot is off-plan, one goes while another works
    global.CONTROLLER_STRUCTURES = {spawn: {8: 3, 6: 1}, tower: {8: 6}};
    plan.anchors.towers = [{x: hub.x + 3, y: hub.y + 3}];
    const sp = [0, 1, 2].map((i) => obj('spawn', 5 + i, 5, {isActive: () => true}));
    room.spawns = sp;
    assert.strictEqual(gate(sp[0]).why, 'cap-swap', 'at cap: one off-plan spawn frees a slot');
    sp[0].spawning = {name: 'x'};
    assert.strictEqual(gate(sp[0]).ok, false, 'never mid-spawn');
    delete sp[0].spawning;
    room.constructionSites = [{structureType: 'spawn', pos: {x: hub.x, y: hub.y - 1}}];
    assert.strictEqual(gate(sp[0]).ok, false, 'one swap at a time');
    room.constructionSites = [];
    room.spawns = sp.slice(0, 2);
    assert.strictEqual(gate(sp[0]).ok, false, 'below cap: wait for the on-plan spawn');
    room.controller.level = 6;
    room.spawns = [sp[0]];
    assert.strictEqual(gate(sp[0]).ok, false, 'RCL<7 cap 1 never swaps');
    room.controller.level = 8;
    const tw = [0, 1, 2, 3, 4, 5].map((i) => obj('tower', 20 + i, 5));
    room.towers = tw;
    assert.strictEqual(gate(tw[0]).why, 'cap-swap');
    room.find = (k) => (k === 'hostiles' ? [{}] : []);
    global.FIND_HOSTILE_CREEPS = 'hostiles';
    assert.strictEqual(gate(tw[0]).ok, false, 'no swap with hostiles in the room');
    delete global.FIND_HOSTILE_CREEPS;
    delete global.CONTROLLER_STRUCTURES;
}

console.log('staged-rebuild-harness ok');

// E. labs and the tower floor on a dynamic rebuild
{
    installGame(E44, 9100);
    const room = mockRoom(E44);
    room.controller.level = 8;
    const res = A.rebuildRoom(room, {mode: 'dynamic'});
    assert.ok(res.ok);
    const hub = res.hub;
    const plan = doc.getPlan(room);
    const gate = (o, reason) => doc.rebuildGate(room, o, reason || 'rebuild-retire', {dry: true});
    global.CONTROLLER_STRUCTURES = {lab: {8: 10, 6: 6}, tower: {8: 6}, spawn: {8: 3}};

    // towers: floor 5 of 6; at the cap one swap costs one, never two
    plan.anchors.towers = [{x: hub.x + 3, y: hub.y + 3}];
    room.memory.rebuild.towers0 = 6;
    const tw = [0, 1, 2, 3, 4, 5].map((i) => obj('tower', 20 + i, 5));
    room.towers = tw;
    assert.strictEqual(gate(tw[0]).why, 'cap-swap', '6 of 6 built: one swap, 5 stay');
    room.towers = tw.slice(0, 5);
    assert.strictEqual(gate(tw[0]).ok, false, 'never below 5 of 6');
    assert.ok(['tower-floor', 'no-built-replacement-tower'].indexOf(gate(tw[0]).why) !== -1);

    // several off-plan towers asked in one pass: removals granted earlier in
    // the tick still show in room.towers, so the second one is refused
    room.towers = tw;
    room.memory.rebuild.twT = undefined;
    assert.strictEqual(gate(tw[0]).ok, true, 'first removal allowed');
    doc.rebuildChargeTower(room);
    assert.strictEqual(gate(tw[1]).ok, false, 'second removal in the same tick is refused');
    assert.strictEqual(gate(tw[1]).why, 'no-built-replacement-tower');
    room.memory.rebuild.twT = undefined;
    room.towers = tw.slice(0, 5);
    room.memory.rebuild.twT = undefined;

    // labs: held until the plan, the new seal, a drained lab and the pack say go
    const lab = obj('lab', 3, 3, {store: {energy: 2000}, cooldown: 0});
    room.labs = [lab];
    assert.strictEqual(gate(lab).why, 'plan-unknown', 'no lab pack planned yet');
    plan.anchors.lab = {x: hub.x + 6, y: hub.y};
    const tiles = A.labPlacementTiles(room, plan.anchors.lab);
    assert.ok(tiles.length >= 6, 'lab pack planned');
    const onPlanLab = obj('lab', tiles[0].x, tiles[0].y);
    assert.strictEqual(gate(onPlanLab).why, 'on-plan');
    assert.strictEqual(gate(lab).why, 'seal-held', 'new seal not built: labs stay');
    global.ROOM_RAMPART_SPOTS = {};
    global.ROOM_RAMPART_SPOTS[room.name] = JSON.stringify([{x: 30, y: 30}]);
    room.structures = [obj('rampart', 30, 30)];
    lab.store = {energy: 2000, XGH2O: 500};
    assert.strictEqual(gate(lab).why, 'evacuating', 'minerals move out first');
    room.memory.evacuate = {reason: 'rebuild', since: 1};
    lab.store = {energy: 2000, XGH2O: 40};
    assert.notStrictEqual(gate(lab).why, 'evacuating', 'dust below the residue may stay');
    delete room.memory.evacuate;
    lab.store = {energy: 2000};
    room.memory.producingBoost = 'XGH2O';
    lab.cooldown = 5;
    assert.strictEqual(gate(lab).why, 'reaction-duty', 'mid reaction');
    lab.cooldown = 0;
    delete room.memory.producingBoost;
    // free slot: the new pack fills first
    assert.strictEqual(gate(lab).why, 'new-pack-pending', 'free lab slot: build the new pack first');
    // at the cap: migrate one at a time
    room.labs = [lab].concat([1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => obj('lab', 40 + i, 40)));
    room.constructionSites = [{structureType: 'lab', pos: {x: tiles[0].x, y: tiles[0].y}}];
    assert.strictEqual(gate(lab).why, 'new-lab-site-pending', 'one swap at a time');
    room.constructionSites = [];
    assert.strictEqual(gate(lab).ok, true, 'cap swap: seal built, drained, no duty');
    room.find = (k) => (k === 'hostiles' ? [{}] : []);
    global.FIND_HOSTILE_CREEPS = 'hostiles';
    assert.strictEqual(gate(lab).why, 'hostiles');
    delete global.FIND_HOSTILE_CREEPS;
    // pace: REBUILD_LAB_MAX per window, charged only when granted
    const live = (o) => doc.rebuildGate(room, o, 'rebuild-retire');
    assert.strictEqual(live(lab).ok, true);
    assert.strictEqual(live(room.labs[1]).ok, true);
    assert.strictEqual(live(room.labs[2]).why, 'rate');
    assert.strictEqual(roads.mayRemoveBuilt(room, room.labs[3], 'rebuild-retire'), false, 'removal path obeys the gate');
    assert.strictEqual(doc.rebuildStatus(room).offPlan.lab, 10, 'status counts labs');
    delete global.CONTROLLER_STRUCTURES;
    delete global.ROOM_RAMPART_SPOTS;
}

// F. hop guard from planned storage, sited extensions stay packed, bounded release
{
    installGame(E44, 12000);
    const room = mockRoom(E44);
    room.controller.level = 8;
    const res = A.rebuildRoom(room, {mode: 'dynamic'});
    assert.ok(res.ok, JSON.stringify(res));
    const hub = res.hub;
    const planExt = require('planExtensions');
    const geomExt = require('planGeomExtensions');
    const oldStorage = obj('storage', 2, 2, {store: {getUsedCapacity: () => 0}});
    room.storage = oldStorage;
    room.structures = [oldStorage];
    room.extensions = [];
    room.constructionSites = [];
    room.towers = [];
    room.spawns = [];
    Game.rooms[room.name] = room;
    assert.strictEqual(doc.rebuildOnPlan(room, 'storage', oldStorage.pos), false, 'old storage is off the new plan');
    const plannedStorage = {x: hub.x + 1, y: hub.y};
    assert.strictEqual(doc.rebuildOnPlan(room, 'storage', plannedStorage), true, 'planned storage tile is on plan');
    const excluded = geomExt.buildLayoutExcluded(room);
    const tiles = [];
    for (let dy = -3; dy <= 3 && tiles.length < 3; dy++) {
        for (let dx = -3; dx <= 3 && tiles.length < 3; dx++) {
            const t = {x: hub.x + dx, y: hub.y + dy};
            if (t.x < 1 || t.x > 48 || t.y < 1 || t.y > 48) continue;
            if (t.x === plannedStorage.x && t.y === plannedStorage.y) continue;
            if (t.x === hub.x - 1 && t.y === hub.y) continue;
            if (t.x === hub.x && t.y === hub.y - 1) continue;
            const pos = new RoomPosition(t.x, t.y, room.name);
            if (geomExt.classifyExtensionTile(room, pos, excluded) !== 'ok') continue;
            tiles.push(t);
        }
    }
    assert.ok(tiles.length >= 2, 'test tiles near planned storage classify ok: ' + JSON.stringify(tiles));
    const planResult = {mode: 'dynamic', extensions: tiles.slice(), corridors: [], access: null, added: []};
    planExt.syncExtensionPlanToDoc(room, planResult);
    let packed = doc.getLayerPacked(room, 'extensions') || [];
    const packedKeys = new Set(packed.map(n => (n % 50) + ',' + Math.floor(n / 50)));
    for (const t of tiles) {
        assert.ok(packedKeys.has(t.x + ',' + t.y),
            'hop guard measured from planned storage keeps near-hub tile ' + t.x + ',' + t.y);
    }
    const sited = tiles[0];
    room.constructionSites = [{structureType: 'extension', pos: {x: sited.x, y: sited.y}, progress: 0, my: true}];
    planExt.syncExtensionPlanToDoc(room, planResult);
    packed = doc.getLayerPacked(room, 'extensions') || [];
    assert.ok(packed.indexOf(sited.x + sited.y * 50) !== -1,
        'sited extension stays in layers.extensions.packed across syncs');
    global.CONTROLLER_STRUCTURES = {extension: {8: 60}, storage: {8: 1}, terminal: {8: 1}};
    try {
        const plan = doc.getPlan(room);
        plan.layers.extensions.packed = tiles.map(t => t.x + t.y * 50);
        room.extensions = tiles.slice(1).map(t => obj('extension', t.x, t.y));
        room.constructionSites = [{structureType: 'extension', pos: {x: sited.x, y: sited.y}, progress: 0, my: true}];
        assert.strictEqual(doc.rebuildExtensionsDone(room), true,
            'bounded gate: every packed tile built or sited, none off-plan');
        assert.strictEqual(doc.rebuildPhaseHold(room, 'storage'), 'terminal',
            'storage still waits for the on-plan terminal');
        room.terminal = obj('terminal', hub.x - 1, hub.y, {store: {getUsedCapacity: () => 0}});
        assert.strictEqual(doc.rebuildPhaseHold(room, 'storage'), null,
            'phase hold lifts once extensions are done and terminal stands (specials release point)');
        assert.strictEqual(geomExt.specialsHeldForCore(room), true,
            'unconditional specials hold still true during rebuild; bounded release is in planCore/planDoc');
        room.extensions.push(obj('extension', 2, 40));
        assert.strictEqual(doc.rebuildExtensionsDone(room), false, 'off-plan built extension blocks done');
        room.extensions.pop();
    } finally {
        delete global.CONTROLLER_STRUCTURES;
    }
    delete Game.rooms[room.name];
}
console.log('staged-rebuild-harness section F ok');
