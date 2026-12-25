'use strict';
/**
 * Stationary harvester + source-link: container present, link only, and the
 * transition tick when the pad is torn down. No Screeps VM.
 * Run: node test/stationary-harvester-link-harness.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const ROLE = path.join(ROOT, 'default', 'roles', 'role.stationaryHarvester.js');
const UTILS = path.join(ROOT, 'default', 'modules', 'roomPlanner', 'planUtils.js');
const ECONOMY = path.join(ROOT, 'default', 'modules', 'roomPlanner', 'planEconomy.js');
const SHUTTLE = path.join(ROOT, 'default', 'roles', 'role.shuttle.js');
const CHECKS = path.join(ROOT, 'test', 'construction-direct', 'lib', 'extendedChecks.js');
const LINK_CTRL = path.join(ROOT, 'default', 'modules', 'module.linkController.js');
const UPGRADER = path.join(ROOT, 'default', 'roles', 'role.upgrader.js');

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function extractFunction(src, name) {
    const start = src.indexOf('function ' + name + '(');
    assert(start !== -1, 'missing function ' + name);
    const open = src.indexOf('{', start);
    let depth = 0;
    for (let i = open; i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}') {
            depth--;
            if (depth === 0) return src.slice(start, i + 1);
        }
    }
    throw new Error('unterminated function ' + name);
}

class RoomPosition {
    constructor(x, y, roomName) {
        this.x = x;
        this.y = y;
        this.roomName = roomName || 'W1N1';
    }
    getRangeTo(p) {
        const o = p && p.pos ? p.pos : p;
        return Math.max(Math.abs(this.x - o.x), Math.abs(this.y - o.y));
    }
    isNearTo(p) { return this.getRangeTo(p) <= 1; }
    isEqualTo(p) {
        const o = p && p.pos ? p.pos : p;
        return this.x === o.x && this.y === o.y;
    }
    findInRange() { return []; }
}

function pos(x, y, roomName) {
    return new RoomPosition(x, y, roomName);
}

const live = {};
const Game = {
    time: 100,
    rooms: {},
    getObjectById(id) { return (id && live[id]) || null; },
};

const utilsSrc = fs.readFileSync(UTILS, 'utf8');
const utilsSandbox = {
    Game,
    STRUCTURE_LINK: 'link',
    STRUCTURE_CONTAINER: 'container',
    RESOURCE_ENERGY: 'energy',
    RoomPosition,
    Math,
    console,
};
utilsSandbox.global = utilsSandbox;
vm.createContext(utilsSandbox);
for (const name of [
    'isHubLinkId', 'posOf', 'harvestStandWalkable', 'harvestStandPos',
    'sourceDumpLink', 'sourceDumpLinkSite', 'dumpLinkEnergized', 'sourceNeedsHarvestPad',
]) {
    vm.runInContext(extractFunction(utilsSrc, name), utilsSandbox);
}

const harvestStandPos = utilsSandbox.harvestStandPos;
const sourceDumpLink = utilsSandbox.sourceDumpLink;
const sourceDumpLinkSite = utilsSandbox.sourceDumpLinkSite;
const dumpLinkEnergized = utilsSandbox.dumpLinkEnergized;
const sourceNeedsHarvestPad = utilsSandbox.sourceNeedsHarvestPad;

function store(energy, cap) {
    const s = {energy: energy};
    s[RESOURCE_ENERGY] = energy;
    s.getFreeCapacity = (type) => {
        if (type && type !== 'energy') return 0;
        return Math.max(0, (cap || 800) - s.energy);
    };
    s.getUsedCapacity = () => s.energy;
    return s;
}

const RESOURCE_ENERGY = 'energy';
const OK = 0;
const ERR_NOT_IN_RANGE = -9;

function makeSource(id, x, y, extra) {
    const src = Object.assign({
        id,
        energy: 3000,
        energyCapacity: 3000,
        ticksToRegeneration: 200,
        pos: pos(x, y),
        memory: {},
    }, extra || {});
    src.pos.getRangeTo = src.pos.getRangeTo.bind(src.pos);
    live[id] = src;
    return src;
}

function makeLink(id, x, y, energy) {
    const link = {
        id,
        structureType: 'link',
        hits: 250,
        hitsMax: 250,
        pos: pos(x, y),
        store: store(energy || 0, 800),
        isActive: () => true,
        cooldown: 0,
    };
    live[id] = link;
    return link;
}

function makeContainer(id, x, y, energy) {
    const c = {
        id,
        structureType: 'container',
        hits: 250000,
        hitsMax: 250000,
        pos: pos(x, y),
        store: store(energy || 0, 2000),
    };
    live[id] = c;
    return c;
}

function makeRoom(source, link, container, creeps) {
    const room = {
        name: 'W1N1',
        memory: {hubLink: 'HUB', controllerLink: 'CTRL'},
        links: link ? [link] : [],
        constructionSites: [],
        myCreeps: creeps || [],
        controller: {pos: pos(40, 40), level: 8},
        sources: [source],
        containers: container ? [container] : [],
        spawns: [],
        extensions: [],
    };
    Game.rooms.W1N1 = room;
    return room;
}

// --- harvest stand ---
{
    const source = makeSource('S1', 10, 10);
    const link = makeLink('L1', 12, 10, 0);
    const stand = harvestStandPos(source, link);
    assert(stand && stand.getRangeTo(source.pos) === 1 && stand.getRangeTo(link.pos) === 1,
        'stand is adjacent to both source (10,10) and link (12,10), got '
        + (stand && stand.x + ',' + stand.y));

    const pad = makeContainer('C1', 11, 11, 0);
    source.memory.container = pad.id;
    const prefer = harvestStandPos(source, link);
    assert(prefer && prefer.x === 11 && prefer.y === 11,
        'stand prefers the existing container tile when it is adj to both');
    source.memory.container = undefined;
    delete live.C1;

    const blocked = makeLink('L2', 10, 12, 0);
    // source 10,10 and link 10,12 share (10,11) plus diagonals (9,11)(11,11)
    const other = harvestStandPos(source, blocked);
    assert(other && other.getRangeTo(source.pos) === 1 && other.getRangeTo(blocked.pos) === 1,
        'stand is adjacent to both even when the link sits south of the source');
}

// --- dump link / pad need ---
{
    const source = makeSource('S2', 20, 20);
    const dump = makeLink('DUMP', 22, 20, 50);
    const hub = makeLink('HUB', 21, 20, 50);
    const room = makeRoom(source, dump, null, []);
    room.links = [dump, hub];
    room.memory.hubLink = hub.id;

    assert(sourceDumpLink(source, room) === dump, 'sourceDumpLink skips the hub receiver');
    assert(sourceNeedsHarvestPad(source, room) === false, 'a live dump link does not need a harvest pad');

    const siteRoom = makeRoom(source, null, null, []);
    source.memory = {};
    const site = {id: 'SITE', structureType: 'link', pos: pos(22, 20)};
    siteRoom.constructionSites = [site];
    assert(sourceDumpLinkSite(source, siteRoom) === site, 'an unbuilt dump-link site is a harvest stand target');
    assert(sourceNeedsHarvestPad(source, siteRoom) === false, 'a dump-link site does not need a harvest pad');

    const bare = makeRoom(source, null, null, []);
    source.memory = {};
    assert(sourceNeedsHarvestPad(source, bare) === true, 'no dump and no site still needs a harvest pad');
}

// --- teardown only after the dump is energized ---
{
    const source = makeSource('S3', 15, 15);
    const dump = makeLink('D3', 17, 15, 0);
    const harvester = {spawning: false, memory: {role: 'stationaryHarvester', other: {source: source.id}}};
    const room = makeRoom(source, dump, null, [harvester]);
    room.links = [dump];
    assert(dumpLinkEnergized(dump, room, source) === false,
        'empty dump with an assigned harvester is not yet energized');
    dump.store.energy = 10;
    dump.store[RESOURCE_ENERGY] = 10;
    assert(dumpLinkEnergized(dump, room, source) === true,
        'dump with energy is energized');
    dump.store.energy = 0;
    dump.store[RESOURCE_ENERGY] = 0;
    const emptyRoom = makeRoom(source, dump, null, []);
    emptyRoom.links = [dump];
    assert(dumpLinkEnergized(dump, emptyRoom, source) === true,
        'a built dump with no harvester (planner-only) is treated as energized');
}

// --- wiring: planner + role + checker ---
const roleSrc = fs.readFileSync(ROLE, 'utf8');
const economySrc = fs.readFileSync(ECONOMY, 'utf8');
const shuttleSrc = fs.readFileSync(SHUTTLE, 'utf8');
const checksSrc = fs.readFileSync(CHECKS, 'utf8');

assert(economySrc.includes("mayRemoveBuilt(room, pad, 'source-link')"),
    'teardown uses mayRemoveBuilt reason source-link');
assert(economySrc.includes('dumpLinkEnergized(link, room, source)'),
    'teardown waits for dumpLinkEnergized');
assert(economySrc.includes('if (!sourceNeedsHarvestPad(source, room))'),
    'placeSourceContainers skips a source that already has a dump');
assert(utilsSrc.includes('if (!sourceNeedsHarvestPad(source, room))'),
    'ensureSourceContainerSite does not rebuild after the dump exists');
assert(roleSrc.includes('harvestStandPos(source'),
    'stationary harvester parks on harvestStandPos');
assert(roleSrc.includes('if (!liveContainer && !link)'),
    'parkedHarvest stays locked on a dump-link stand with no container');
assert(roleSrc.includes('if (full && !deposited && !link)'),
    'parkedHarvest does not drop-mine when a dump link exists');
assert(roleSrc.includes('const damaged = !dump && container'),
    'onSourceEmpty does not repair the pad once a dump exists');
assert(shuttleSrc.includes('source.memory.container = undefined'),
    'shuttle clears a stale source-container id');
assert(checksSrc.includes('no walkable harvest stand adjacent to source'),
    'checker asserts a harvest stand per source');
assert(checksSrc.includes('fastfill square ${g} has ${have}/2 containers at RCL8')
    || checksSrc.includes('has ${have}/2 containers at RCL8'),
    'checker asserts both squares get 2 containers at RCL8');

// --- role: container present, link only, transition tick ---
const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
    if (id === 'tools.profiler') {
        return {registerObject() {}, registerFN: (fn) => fn, registerClass() {}};
    }
    if (id === 'planUtils') {
        return {harvestStandPos, sourceDumpLink};
    }
    if (id === 'bodyEconomic') {
        return {bootstrapEconomy: () => false, bootstrapExtensionSitesQueued: () => false};
    }
    return origRequire.apply(this, arguments);
};

global.Game = Game;
global.RESOURCE_ENERGY = 'energy';
global.WORK = 'work';
global.MOVE = 'move';
global.CARRY = 'carry';
global.STRUCTURE_LINK = 'link';
global.STRUCTURE_CONTAINER = 'container';
global.OK = OK;
global.ERR_NOT_IN_RANGE = ERR_NOT_IN_RANGE;
global.ERR_NOT_ENOUGH_RESOURCES = -6;
global.ERR_FULL = -8;
global.RoomPosition = RoomPosition;
global.resolveSourceContainer = () => null;
global.resolveSourceContainerSite = () => null;

const RoleStationaryHarvester = require(ROLE);
Module.prototype.require = origRequire;

function makeCreep(source, link, container, opts) {
    const o = opts || {};
    const actions = [];
    const stand = (container && container.pos) || harvestStandPos(source, link);
    const energy = o.energy != null ? o.energy : 50;
    const cap = o.cap != null ? o.cap : 50;
    const creep = {
        id: o.id || 'H1',
        spawning: false,
        ticksToLive: 1400,
        pos: o.pos || (stand ? pos(stand.x, stand.y) : pos(source.pos.x + 1, source.pos.y)),
        store: store(energy, cap),
        memory: {
            role: 'stationaryHarvester',
            extensionsFound: true,
            other: {
                source: source.id,
                stationary: true,
                linkCheck: true,
            },
            onContainer: o.onContainer !== false,
            containerID: container ? container.id : undefined,
            link: link ? link.id : undefined,
            assignment: source.id,
        },
        room: null,
        harvest(src) {
            actions.push('harvest');
            assert(src === source, 'harvest targets the assigned source');
            return OK;
        },
        transfer(target, res) {
            actions.push('transfer');
            assert(target === link, 'transfer goes to the dump link, got ' + (target && target.id));
            assert(res === RESOURCE_ENERGY, 'transfer resource is energy');
            return OK;
        },
        drop() { actions.push('drop'); return OK; },
        findSource() { return false; },
        repair() { actions.push('repair'); return OK; },
        idleFor() { actions.push('idle'); },
        withdraw() { actions.push('withdraw'); return OK; },
        suicide() { actions.push('suicide'); },
        getActiveBodyparts(type) { return type === 'work' ? 5 : 0; },
        hasActiveBodyparts() { return false; },
        opportunisticFill() { return false; },
        actions,
    };
    creep.pos.isEqualTo = creep.pos.isEqualTo.bind(creep.pos);
    creep.pos.getRangeTo = creep.pos.getRangeTo.bind(creep.pos);
    creep.pos.isNearTo = creep.pos.isNearTo.bind(creep.pos);
    live[creep.id] = creep;
    return creep;
}

function tickHarvester(creep, source, link, container) {
    const room = makeRoom(source, link, container, [creep]);
    if (link) room.links = [link];
    creep.room = room;
    source.memory.link = link && link.id;
    if (container) source.memory.container = container.id;
    else {
        source.memory.container = undefined;
        delete source.memory.containerID;
    }
    Game.time = 101;
    new RoleStationaryHarvester(creep);
    return creep.actions;
}

{
    const source = makeSource('SC', 10, 10);
    const link = makeLink('LC', 12, 11, 0);
    const container = makeContainer('CC', 11, 10, 400);
    const creep = makeCreep(source, link, container);
    const actions = tickHarvester(creep, source, link, container);
    assert(actions.indexOf('harvest') !== -1, 'container-present tick harvests');
    assert(actions.indexOf('transfer') !== -1, 'container-present tick transfers to the dump');
    assert(actions.indexOf('drop') === -1, 'container-present tick does not drop-mine');
    assert(actions.indexOf('repair') === -1, 'container-present tick does not repair');
    assert(actions.indexOf('idle') === -1, 'container-present tick does not idle');
    assert(creep.memory.onContainer === true, 'container-present stays parked');
}

{
    const source = makeSource('SL', 10, 10);
    const link = makeLink('LL', 12, 11, 100);
    const creep = makeCreep(source, link, null);
    const actions = tickHarvester(creep, source, link, null);
    assert(actions.indexOf('harvest') !== -1, 'link-only tick harvests');
    assert(actions.indexOf('transfer') !== -1, 'link-only tick transfers to the dump');
    assert(actions.indexOf('drop') === -1, 'link-only tick does not drop-mine');
    assert(actions.indexOf('repair') === -1, 'link-only tick does not repair a missing container');
    assert(actions.indexOf('idle') === -1, 'link-only tick does not idle');
    assert(creep.memory.onContainer === true, 'link-only stays parked on the harvest stand');
    assert(!creep.memory.containerID, 'link-only does not keep a container id');
}

{
    const source = makeSource('ST', 10, 10);
    const link = makeLink('LT', 12, 11, 0);
    const container = makeContainer('CT', 11, 10, 400);
    const creep = makeCreep(source, link, container);
    tickHarvester(creep, source, link, container);
    creep.actions.length = 0;
    delete live.CT;
    source.memory.container = 'CT';
    creep.memory.containerID = 'CT';
    creep.memory.onContainer = true;
    const actions = tickHarvester(creep, source, link, null);
    assert(actions.indexOf('harvest') !== -1, 'transition tick still harvests');
    assert(actions.indexOf('transfer') !== -1, 'transition tick still transfers to the dump');
    assert(actions.indexOf('drop') === -1, 'transition tick does not drop-mine');
    assert(actions.indexOf('repair') === -1, 'transition tick does not try to repair the missing pad');
    assert(actions.indexOf('idle') === -1, 'transition tick does not idle');
    assert(creep.memory.onContainer === true, 'transition tick stays parked on the stand');
    assert(!creep.memory.containerID, 'transition tick drops the stale container id');
}

// Empty source: no repair of a missing pad, no idle when carry still needs a dump.
{
    const source = makeSource('SE', 10, 10);
    source.energy = 0;
    const link = makeLink('LE', 12, 11, 0);
    const creep = makeCreep(source, link, null, {energy: 50, cap: 50});
    const actions = tickHarvester(creep, source, link, null);
    assert(actions.indexOf('repair') === -1, 'empty source does not repair when dump exists');
    assert(actions.indexOf('drop') === -1, 'empty source does not drop beside a dump');
    assert(actions.indexOf('transfer') !== -1, 'empty source still dumps carry into the link');
}

// --- haulers / accounting during teardown ---
{
    const source = makeSource('SH', 10, 10);
    source.memory.container = 'GONE';
    const shuttle = {
        creep: {memory: {assignment: source.id}},
        room: {},
        resolveAssignedContainer: null,
    };
    const fn = extractFunction(
        'function resolveAssignedContainer() {\n'
        + shuttleSrc.slice(
            shuttleSrc.indexOf('if (!this.creep.memory.assignment) return undefined;'),
            shuttleSrc.indexOf('findContainerOverflowDrop')
        ).replace(/^\s+/gm, (m, i, s) => (i === 0 ? m : ''))
        + '\n}',
        'resolveAssignedContainer'
    );
    const shuttleBox = {
        Game,
        global: {resolveSourceContainer: () => null},
        console,
    };
    vm.createContext(shuttleBox);
    vm.runInContext(fn, shuttleBox);
    const got = shuttleBox.resolveAssignedContainer.call(shuttle);
    assert(got === undefined || got === null, 'shuttle does not target a removed source container');
    assert(source.memory.container === undefined, 'shuttle clears the stale container id');
}

{
    require('./screeps-resolve');
    const etSrc = fs.readFileSync(path.join(ROOT, 'default', 'modules', 'module.energyTracker.js'), 'utf8');
    const start = etSrc.indexOf('function sourceAudit(');
    assert(start !== -1, 'sourceAudit is defined');
    const auditFn = extractFunction(etSrc, 'sourceAudit');
    const cmapFn = extractFunction(etSrc, 'containerById');
    const etBox = {
        Game,
        RESOURCE_ENERGY: 'energy',
        ENERGY_REGEN_TIME: 300,
        SOURCE_ENERGY_CAPACITY: 3000,
        CONTAINER_CAPACITY: 2000,
        console,
    };
    vm.createContext(etBox);
    vm.runInContext(cmapFn + '\n' + auditFn, etBox);
    const gone = makeSource('SG', 5, 5);
    gone.memory.container = 'MISSING';
    gone.energy = 10;
    const livePad = makeContainer('LIVE', 6, 5, 900);
    const kept = makeSource('SK', 8, 8);
    kept.memory.container = livePad.id;
    kept.energy = 10;
    const room = {
        name: 'W1N1',
        sources: [gone, kept],
        containers: [livePad],
    };
    const audit = etBox.sourceAudit(room, new Set(['SG', 'SK']), null);
    assert(audit.cont === 900, 'sourceAudit ignores a missing source container, got ' + audit.cont);
}

// --- unassigned harvesters claim an uncovered home source ---
function claimRoomTick(creep, sources, links, peers) {
    const room = {
        name: 'W1N1',
        memory: {hubLink: 'HUB', controllerLink: 'CTRL'},
        links: links,
        constructionSites: [],
        myCreeps: [creep].concat(peers || []),
        controller: {pos: pos(40, 40), level: 8},
        sources: sources,
        containers: [],
        spawns: [],
        extensions: [],
    };
    Game.rooms.W1N1 = room;
    creep.room = room;
    Game.time += 1;
    new RoleStationaryHarvester(creep);
    return creep.actions;
}

function homeSite(srcId, x, y, linkId, lx, ly) {
    const src = makeSource(srcId, x, y);
    const link = makeLink(linkId, lx, ly, 0);
    src.memory.link = link.id;
    const stand = harvestStandPos(src, link);
    return {src: src, link: link, stand: pos(stand.x, stand.y)};
}

function unassignedAt(home, id) {
    const c = makeCreep(home.src, home.link, null, {id: id, pos: home.stand, energy: 0, cap: 50, onContainer: false});
    c.memory.other.source = undefined;
    c.memory.assignment = undefined;
    return c;
}

// (a) empty home source next to a staffed one: the new harvester claims the empty one.
{
    const A = homeSite('UA', 10, 10, 'ULA', 12, 10);
    const B = homeSite('UB', 30, 30, 'ULB', 32, 30);
    const peer = makeCreep(A.src, A.link, null, {id: 'UP', pos: A.stand, energy: 0, cap: 50, onContainer: false});
    const fresh = unassignedAt(B, 'UN');
    const actions = claimRoomTick(fresh, [A.src, B.src], [A.link, B.link], [peer]);
    assert(fresh.memory.other.source === 'UB',
        'unassigned harvester claims the empty home source, got ' + fresh.memory.other.source);
    assert(fresh.memory.assignment === 'UB', 'claim keeps assignment in sync with other.source');
    assert(actions.indexOf('harvest') !== -1, 'claimed harvester harvests its new source this tick');
}

// (b) stale other.source is cleared and the harvester reclaims an uncovered source.
{
    const A = homeSite('VA', 10, 10, 'VLA', 12, 10);
    const B = homeSite('VB', 30, 30, 'VLB', 32, 30);
    const peer = makeCreep(A.src, A.link, null, {id: 'VP', pos: A.stand, energy: 0, cap: 50, onContainer: false});
    const fresh = unassignedAt(B, 'VN');
    fresh.memory.other.source = 'VGONE';
    fresh.memory.assignment = 'VGONE';
    claimRoomTick(fresh, [A.src, B.src], [A.link, B.link], [peer]);
    assert(fresh.memory.other.source === 'VB',
        'stale other.source is cleared then reclaimed, got ' + fresh.memory.other.source);
    assert(fresh.memory.assignment === 'VB', 'stale assignment is replaced by the reclaimed source');
}

// (c) no double-claim: a source already seated by a peer is skipped.
{
    const A = homeSite('WA', 10, 10, 'WLA', 12, 10);
    const B = homeSite('WB', 30, 30, 'WLB', 32, 30);
    const peerB = makeCreep(B.src, B.link, null, {id: 'WP', pos: B.stand, energy: 0, cap: 50, onContainer: false});
    const fresh = unassignedAt(A, 'WN');
    claimRoomTick(fresh, [B.src, A.src], [B.link, A.link], [peerB]);
    assert(fresh.memory.other.source === 'WA',
        'unassigned harvester does not double-claim the seated source, got ' + fresh.memory.other.source);
    assert(peerB.memory.other.source === 'WB', 'seated peer keeps its source');
}

// --- E44S23 rebuild: source-link receiver gap and upgrade funding floor ---
{
    const linkSrc = fs.readFileSync(LINK_CTRL, 'utf8');
    const gapBox = {};
    vm.createContext(gapBox);
    vm.runInContext(extractFunction(linkSrc, 'sourceReceiverGap'), gapBox);
    const srcA = {id: 'SA'};
    const srcB = {id: 'SB'};
    assert(gapBox.sourceReceiverGap([srcA, srcB], undefined, undefined, undefined) === 2,
        'two source links with no hub, controller, or battery receiver need 2 receivers');
    assert(gapBox.sourceReceiverGap([srcA, srcB], {id: 'HUB'}, undefined, undefined) === 0,
        'a hub receiver covers the source links');
    assert(gapBox.sourceReceiverGap([srcA, srcB], undefined, {id: 'CTL'}, undefined) === 0,
        'a controller link receiver covers the source links');
    assert(gapBox.sourceReceiverGap([], undefined, undefined, undefined) === 0,
        'no source links means no receiver gap');
    assert(linkSrc.includes('policy.rebuildNoHub') && linkSrc.includes('room.memory.linkReceiverGap'),
        'link controller falls back to the controller link and reports the receiver gap');

    const upSrc = fs.readFileSync(UPGRADER, 'utf8');
    const starveBox = {RESOURCE_ENERGY: 'energy'};
    vm.createContext(starveBox);
    vm.runInContext(extractFunction(upSrc, 'rebuildStockStarved'), starveBox);
    const starved = starveBox.rebuildStockStarved;
    assert(starved({memory: {rebuild: {on: 1}}, storage: {store: {energy: 0}}}) === true,
        'empty storage during a rebuild starves upgrade spend');
    assert(starved({memory: {rebuild: {on: 1}}}) === true,
        'no storage during a rebuild starves upgrade spend');
    assert(starved({memory: {rebuild: {on: 1}}, storage: {store: {energy: 500000}}}) === false,
        'funded storage keeps upgrade spend');
    assert(starved({memory: {rebuild: {on: 0}}, storage: {store: {energy: 0}}}) === false,
        'no rebuild, no funding floor');
}

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('stationary-harvester-link-harness ok');
