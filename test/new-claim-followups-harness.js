/*
 * New-claim follow-ups (E43S9, shardX, Nov 2026). Each block fails on the
 * pre-fix code:
 *  (a) loot keeping: cleanRoom ran at claim+1 and destroyed 215 structures
 *      (storage 504k, terminal 80k+100k O, nuker 300k, labs, factory); the
 *      claim-tick destroy() always failed (room not ours yet).
 *  (b) edge bounce: dro8755/dro8826 crossed E42S9|E43S9 45/58 times.
 *  (c) support drones: economy-trimmed 350-energy bodies, no TTL check, no
 *      guard without towers / safe mode.
 * No Screeps VM. Run: node test/new-claim-followups-harness.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
    if (id === 'tools.profiler') return {registerClass: (c) => c, registerObject: (o) => o, wrap: (f) => f()};
    if (id === 'planUtils') return {safeStructureOwner: (s) => s.owner && s.owner.username};
    if (id === 'planRoads') return {mayRemoveBuilt: () => true};
    return path.isAbsolute(id) || id.startsWith('.') ? origRequire.apply(this, arguments) : {};
};

Object.assign(global, {
    OK: 0, ERR_NOT_OWNER: -1, RESOURCE_ENERGY: 'energy', CREEP_LIFE_TIME: 1500,
    STRUCTURE_SPAWN: 'spawn', STRUCTURE_EXTENSION: 'extension', STRUCTURE_CONTAINER: 'container',
    STRUCTURE_ROAD: 'road', STRUCTURE_TOWER: 'tower', STRUCTURE_RAMPART: 'rampart',
    STRUCTURE_STORAGE: 'storage', STRUCTURE_TERMINAL: 'terminal', STRUCTURE_LAB: 'lab',
    STRUCTURE_FACTORY: 'factory', STRUCTURE_NUKER: 'nuker', STRUCTURE_POWER_BANK: 'powerBank',
    STRUCTURE_CONTROLLER: 'controller', STRUCTURE_WALL: 'constructedWall', STRUCTURE_LINK: 'link',
    STRUCTURE_POWER_SPAWN: 'powerSpawn', STRUCTURE_EXTRACTOR: 'extractor', STRUCTURE_OBSERVER: 'observer',
    WORK: 'work', CARRY: 'carry', MOVE: 'move', ATTACK: 'attack', RANGED_ATTACK: 'ranged_attack', HEAL: 'heal',
    TOUGH: 'tough', CLAIM: 'claim',
    MY_USERNAME: 'Shibdib', MY_ROOMS: [], PRIORITIES: {priority: 1},
    Memory: {rooms: {}, auxiliaryTargets: {}, targetRooms: {}},
    Game: {time: 8637811, rooms: {}},
});
global._ = {filter: (l, f) => (l || []).filter(f)};

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    } else {
        console.log('ok   ' + msg);
    }
}

// ---------- (a) loot keeping ----------
function struct(type, used, opts = {}) {
    const s = {
        id: type + (opts.n || ''), structureType: type, destroyed: false,
        my: opts.my, owner: opts.my === undefined ? undefined : {username: opts.my ? 'Shibdib' : '5d5b77de'},
        pos: {checkForRampart: () => opts.rampart || null},
        destroy() { this.destroyed = true; return OK; },
    };
    if (used !== null) {
        const store = {energy: opts.energy != null ? opts.energy : used};
        store.getUsedCapacity = () => used;
        s.store = store;
    }
    return s;
}
function e43s9Room(owned) {
    const list = [
        struct('controller', null, {my: owned}),
        struct('storage', 504000 + 30000, {my: false}),
        struct('terminal', 180000, {my: false, energy: 80000}),
        struct('nuker', 300000, {my: false}),
        struct('factory', 5000, {my: false}),
        struct('lab', 2000, {my: false, n: 1}),
        struct('spawn', 0, {my: false}),
        struct('extension', 0, {my: false}),
        struct('tower', 0, {my: false}),
        struct('rampart', null, {my: false}),
        struct('container', 1500, {}),
        struct('road', null, {}),
    ];
    return {name: 'E43S9', memory: {}, structures: list, hostileStructures: list.filter((s) => s.my === false),
        constructionSites: [], controller: {my: owned, owner: {username: owned ? 'Shibdib' : '5d5b77de'}}};
}
const by = (room, t) => room.structures.find((s) => s.structureType === t);

const RoleClaimer = require(path.join(ROOT, 'default/roles/role.claimer.js'));
const Claimer = RoleClaimer.prototype ? RoleClaimer : (RoleClaimer.RoleClaimer || RoleClaimer);
{
    const room = e43s9Room(true);
    Claimer.prototype.cleanRoom.call({room});
    for (const t of ['storage', 'terminal', 'nuker', 'factory', 'lab', 'container']) {
        assert(!by(room, t).destroyed, `(a) cleanRoom keeps loaded ${t}`);
    }
    for (const t of ['spawn', 'extension', 'tower', 'rampart']) {
        assert(by(room, t).destroyed, `(a) cleanRoom still clears empty hostile ${t}`);
    }
    assert(room.memory.hostileLoot, '(a) cleanRoom flags the room for loot draining');
}
{
    // Not ours yet (hostile/foreign owner): claimRoom must not clean.
    const room = e43s9Room(false);
    room.controller.owner = {username: '5d5b77de'};
    let recycled = false;
    const self = {room, creep: {room, memory: {}, recycleCreep: () => { recycled = true; }}, cleanRoom() { this.cleaned = true; }};
    Claimer.prototype.claimRoom.call(self);
    assert(!self.cleaned && recycled, '(a) claimRoom cleans only when controller.my');
}
{
    const src = read('default/roles/role.claimer.js');
    assert(!/structures\.forEach\([^\n]*s\.destroy\(\)\)/.test(src), '(a) no claim-tick destroy() before ownership');
    assert(/hostileLoot = Game\.time/.test(src), '(a) claim OK sets memory.hostileLoot');
}
{
    const pc = require(path.join(ROOT, 'default/modules/roomPlanner/planCleanup.js'));
    const room = e43s9Room(true);
    room.controller.level = 6;
    assert(!pc.isBadStructure(by(room, 'storage'), room), '(a) planCleanup keeps loaded hostile storage at RCL6');
    assert(!pc.isBadStructure(by(room, 'lab'), room), '(a) planCleanup keeps loaded hostile lab');
    assert(pc.isBadStructure(by(room, 'tower'), room), '(a) planCleanup still removes empty hostile tower');
}
{
    const main = read('default/main.js');
    assert(/r\._hostileStorage = r\.storage;\s*r\.storage = undefined;/.test(main)
        && /r\._hostileTerminal = r\.terminal;\s*r\.terminal = undefined;/.test(main),
    '(a) main hides hostile storage/terminal from room.storage/terminal in owned rooms');
}
// hostileLootTargets is file-local in prototype.creep.js: evaluate its source.
const creepSrc = read('default/prototypes/prototype.creep.js');
let hostileLootTargets = null;
{
    const a = creepSrc.indexOf('function lootNoWithdraw');
    const b = creepSrc.indexOf('Creep.prototype.locateEnergy = function');
    if (a >= 0 && b > a) {
        hostileLootTargets = new Function(creepSrc.slice(a, b) + '\nreturn hostileLootTargets;')();
    }
    assert(!!hostileLootTargets, '(a) hostileLootTargets exists');
}
if (hostileLootTargets) {
    const room = e43s9Room(true);
    Claimer.prototype.cleanRoom.call({room});
    room.storage = undefined;
    room.structures = room.structures.filter((s) => !s.destroyed);
    let loot = hostileLootTargets(room).map((s) => s.structureType).sort();
    assert(JSON.stringify(loot) === JSON.stringify(['factory', 'lab', 'storage', 'terminal']),
        '(a) owned room loots storage/terminal/factory/lab, not nuker: ' + loot.join(','));
    // Drained: everything but the nuker empties → destroyed, nuker held until we have storage.
    Game.time++;
    for (const s of room.structures) if (s.store && s.structureType !== 'nuker' && s.my === false) {
        s.store.getUsedCapacity = () => 0;
        s.store.energy = 0;
    }
    loot = hostileLootTargets(room);
    assert(loot.length === 0 && by(room, 'storage').destroyed && by(room, 'lab').destroyed,
        '(a) emptied hostile stores are destroyed');
    assert(!by(room, 'nuker').destroyed && room.memory.hostileLoot, '(a) nuker kept until own storage can bank its ruin');
    Game.time++;
    room.storage = {my: true};
    hostileLootTargets(room);
    assert(by(room, 'nuker').destroyed, '(a) nuker released into a ruin once own storage exists');
    Game.time++;
    room.structures = room.structures.filter((s) => !s.destroyed);
    hostileLootTargets(room);
    assert(!room.memory.hostileLoot, '(a) loot flag cleared when nothing is left');

    // Hostile rampart (not ours) blocks withdraw; owner safe mode blocks all.
    Game.time++;
    const r2 = e43s9Room(false);
    by(r2, 'storage').pos.checkForRampart = () => ({my: false});
    loot = hostileLootTargets(r2).map((s) => s.structureType);
    assert(!loot.includes('storage') && loot.includes('terminal'), '(a) storage under a hostile rampart is not a target');
    Game.time++;
    r2.controller.safeMode = 1000;
    assert(hostileLootTargets(r2).length === 0, '(a) owner safe mode blocks looting');
}
assert(/room\.memory && room\.memory\.hostileLoot\)\) \{\n\s*const loot = hostileLootTargets\(room\);/.test(creepSrc)
    && !/hostileStorages\.length/.test(creepSrc),
'(a)(b) locateEnergy claims one loot target (no multi-shibMove loop) and runs in flagged owned rooms');

// ---------- (b) edge bounce ----------
const pu = require(path.join(ROOT, 'default/modules/pathFinder/pathUtils.js'));
assert(typeof pu.noteExitArrival === 'function' && typeof pu.exitBounceActive === 'function', '(b) bounce detector exported');
if (typeof pu.noteExitArrival === 'function') {
    // dro8755: (0,3) E43S9 on even ticks, (49,3) E42S9 on odd ticks.
    let t = 8636700;
    const c = {name: 'dro8755', pos: {roomName: 'E42S9'}};
    const flags = [];
    for (let i = 0; i < 8; i++) {
        Game.time = t + i;
        c.pos.roomName = i % 2 ? 'E43S9' : 'E42S9';
        flags.push(pu.noteExitArrival(c));
    }
    assert(!flags[2] && flags[4] && flags[7], '(b) ping-pong flagged after 4 arrivals: ' + flags.join(','));
    Game.time = t + 8;
    assert(pu.noteExitArrival(c), '(b) flag holds while the creep stays on the exit');
    // Normal traveller: one crossing per room, ~50 ticks apart.
    const n = {name: 'dro9000', pos: {roomName: 'E40S9'}};
    let any = false;
    for (let i = 0; i < 6; i++) {
        Game.time = t + 100 + i * 50;
        pu.noteExitArrival(n);
        Game.time += 1;
        n.pos.roomName = 'E4' + (1 + i) + 'S9';
        any = pu.noteExitArrival(n) || any;
    }
    assert(!any, '(b) a normal multi-room walk is never flagged');
}
{
    const a = creepSrc.indexOf('Creep.prototype.borderCheck = function');
    const body = creepSrc.slice(a, creepSrc.indexOf('\n};', a));
    const iBounce = body.indexOf('noteExitArrival(this)');
    const iExempt = body.indexOf('pathLeavesForSameRoomTarget(this)');
    assert(iBounce > 0 && iBounce < iExempt, '(b) borderCheck checks the bounce before the same-room-detour exemption');
    assert(/isSquadCreep\(this\) && noteExitArrival/.test(body) && /!mem\.military/.test(body),
        '(b) squads and military keep their own exit rules');
    assert(/!exitBounceActive\(creep\) && \(pathLeavesForSameRoomTarget/.test(creepSrc), '(b) idle exit step honours the bounce flag');
}

// ---------- (c) support drones ----------
const bh = (() => { try { return require(path.join(ROOT, 'default/modules/bodies/bodyHelpers.js')); } catch (e) { console.error('bodyHelpers load: ' + e.message); return {}; } })();
assert(typeof bh.supportOriginOk === 'function' && typeof bh.isSupportDrone === 'function', '(c) support origin helpers exported');
if (bh.supportOriginOk) {
    assert(!bh.supportOriginOk({energyCapacityAvailable: 550}, 3), '(c) RCL2-capacity origin rejected');
    assert(bh.supportOriginOk({energyCapacityAvailable: 1300}, 6), '(c) RCL4 origin 6 rooms away accepted');
    assert(!bh.supportOriginOk({energyCapacityAvailable: 5600}, 19), '(c) origin whose drones arrive with <600 TTL rejected');
    assert(bh.isSupportDrone({role: 'drone', destination: 'E43S9'}, {name: 'E41S11'})
        && !bh.isSupportDrone({role: 'drone', destination: 'E41S11'}, {name: 'E41S11'}), '(c) support drone = drone for another room');
}
{
    const econ = read('default/modules/bodies/bodyEconomic.js');
    assert(/if \(!earlyBootstrap && !supportDrone\) \{/.test(econ) && /const supportDrone = isDrone && !!gen\.creepInfo\.destination/.test(econ),
        '(c) support drone bodies skip economy trimming');
    const gen = read('default/modules/module.bodyGenerator.js');
    assert(/if \(supportDrone && !recovery && !starved\) \{\s*\/\/ full capacity\s*\} else if \(this\.role !== 'remoteHauler'/.test(gen), '(c) support drones skip the liquid-budget trim');
    const ops = read('default/modules/spawning/spawnOperations.js');
    assert(/creepInfo\.role === 'drone' && !supportOriginOk\(myRoom, distance\)/.test(ops)
        && /entry\.role === 'drone' && !supportOriginOk\(room,/.test(ops), '(c) assignment and global accept apply the origin rule');
    const sg = read('default/modules/spawning/spawnGlobal.js');
    assert(/rebuildNeedsGuard\(key\) \|\| rebuildLacksDefense\(key\)/.test(sg), '(c) guard queued when the target has no tower / safe mode');
    assert(/Math\.min\(priority \+ 1, rebuildPriority\)/.test(sg), '(c) guard priority with or ahead of the drones');
    // Functional: rebuildLacksDefense on the post-claim E43S9.
    const a = sg.indexOf('function rebuildLacksDefense');
    if (a >= 0) {
        const fn = new Function('TOWER_ENERGY_COST', 'INTEL', sg.slice(a, sg.indexOf('\n}\n', a) + 3) + '\nreturn rebuildLacksDefense;')(10, {});
        Game.rooms.E43S9 = {controller: {my: true, safeModeAvailable: 0, safeModeCooldown: 30000}, structures: []};
        assert(fn('E43S9') === true, '(c) E43S9 (no tower, safe mode on cooldown) lacks defense');
        Game.rooms.E43S9.structures = [{structureType: 'tower', my: true, store: {energy: 500}}];
        assert(fn('E43S9') === false, '(c) a fed tower counts as defense');
    } else {
        assert(false, '(c) rebuildLacksDefense exists');
    }
}

Module.prototype.require = origRequire;
if (failed) {
    console.error(failed + ' check(s) failed');
    process.exit(1);
}
console.log('new-claim-followups harness: all checks passed');
