/*
 * G4 highCommand harness: response fallback, campaign end on null focus,
 * and siege pause stays intact. No Screeps VM.
 * Run: node test/g4-highcommand-harness.js
 * SB-220: loads the real hcResponse, hcCampaign and siegePause modules and runs them on fixtures.
 */

'use strict';

const path = require('path');
const ROOT = path.resolve(__dirname, '..');
require(path.join(__dirname, 'screeps-resolve.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

Object.assign(global, {
    TOP: 1, TOP_RIGHT: 2, RIGHT: 3, BOTTOM_RIGHT: 4, BOTTOM: 5, BOTTOM_LEFT: 6, LEFT: 7, TOP_LEFT: 8,
    MOVE: 'move', OK: 0, CREEP_LIFE_TIME: 1500, MY_USERNAME: 'shibdib',
});
['ConstructionSite', 'Structure', 'Room', 'Creep', 'StructureSpawn', 'StructureTower', 'OwnedStructure',
    'Deposit', 'Flag', 'Mineral', 'Nuke', 'PowerCreep', 'Resource', 'RoomObject', 'RoomVisual', 'Ruin',
    'Source', 'Store', 'StructureContainer', 'StructureController', 'StructureExtension',
    'StructureExtractor', 'StructureFactory', 'StructureInvaderCore', 'StructureKeeperLair',
    'StructureLab', 'StructureLink', 'StructureNuker', 'StructureObserver', 'StructurePowerBank',
    'StructurePowerSpawn', 'StructurePortal', 'StructureRampart', 'StructureRoad', 'StructureStorage',
    'StructureTerminal', 'StructureWall', 'Tombstone'].forEach((n) => { if (global[n] == null) global[n] = function () {}; });
global.Room.Terrain = function () {};
global.RoomPosition = function (x, y, r) { this.x = x; this.y = y; this.roomName = r; };
global.PathFinder = {CostMatrix: function () {}, search: () => ({path: [], incomplete: false}), use() {}};
global.RawMemory = {get: () => '{}', set() {}};
global.Memory = {}; global.MY_ROOMS = ['W0N0'];
global.CACHE = {ROUTE_CACHE: {}};
global.INTEL = {};
global.FRIENDLIES = []; global.THREATS = []; global.HOLD_SECTOR = false; global.MAX_LEVEL = 8; global.userStrength = () => 0;
global.log = {a() {}};
global.roomLink = (r) => r;
global.getSectorKey = (r) => r;
global.findClosestOwnedRoom = () => 1;

const coords = (name) => {
    const m = /^([WE])(\d+)([NS])(\d+)$/.exec(name);
    let x = parseInt(m[2], 10);
    let y = parseInt(m[4], 10);
    if (m[1] === 'W') x = -x - 1;
    if (m[3] === 'S') y = -y - 1;
    return [x, y];
};
global.Game = {
    time: 5000,
    creeps: {},
    rooms: {},
    cpu: {getUsed() { return 0; }, tickLimit: 500, bucket: 10000},
    map: {
        describeExits() { return {}; },
        getRoomLinearDistance(a, b) { const [ax, ay] = coords(a); const [bx, by] = coords(b); return Math.max(Math.abs(ax - bx), Math.abs(ay - by)); },
        findRoute(a, b) { return new Array(global.Game.map.getRoomLinearDistance(a, b)).fill(0).map(() => ({exit: 3, room: b})); },
        getRoomTerrain() { return {get: () => 0}; },
        getRoomStatus() { return {status: 'normal'}; },
    },
};

let resp, camp, pause;
try {
    resp = require(path.join(ROOT, 'default/modules/highCommand/hcResponse.js'));
    camp = require(path.join(ROOT, 'default/modules/highCommand/hcCampaign.js'));
    pause = require(path.join(ROOT, 'default/modules/siegePause.js'));
} catch (e) {
    console.error('FAIL module load: ' + (e && e.stack));
    process.exit(1);
}

// 1) Response fallback: the top-priority target is out of reach of the idle responder,
// so the responder must be sent to the next target in priority order.
function idleResponder(name, roomName) {
    return {
        name, my: true, ticksToLive: 1400, combatPower: 100,
        pos: {x: 25, y: 25, roomName},
        room: {name: roomName},
        memory: {military: true, awaitingOrders: true},
    };
}
const far = idleResponder('far', 'W0N1');
global.Game.creeps = {far};
global.world = {militaryCreeps: [far]};
// W0N1 -> W20N1 is 20 rooms away (beyond MAX_RESPONSE_DISTANCE 5); W0N1 -> W2N1 is 2.
global.INTEL = {
    W20N1: {owner: 'shibdib'},
    W2N1: {invaderCore: true, activeRemote: Game.time},
};
global.getIntelIndexes = () => ({requestingSupport: ['W20N1'], threats: [], invaderCores: ['W2N1']});
try {
    resp.manageResponseForces();
} catch (e) {
    assert(false, 'manageResponseForces threw: ' + (e && e.stack));
}
assert(far.memory.destination === 'W2N1',
    'idle responder falls through to the reachable lower-priority target W2N1, destination=' + far.memory.destination);
assert(!far.memory.awaitingOrders, 'the dispatched responder is no longer awaiting orders');
assert(global.INTEL.W2N1.responseDispatched === Game.time, 'the target that got a responder is marked dispatched');
assert(global.INTEL.W20N1.responseDispatched == null, 'the unreachable target is not marked dispatched');

// Control: when the top target is reachable, it wins.
Game.time++;
const near = idleResponder('near', 'W0N1');
global.Game.creeps = {near};
global.world = {militaryCreeps: [near]};
global.INTEL.W20N1 = {owner: 'shibdib'};
global.INTEL.W1N1 = {owner: 'shibdib'};
global.INTEL.W2N1 = {invaderCore: true, activeRemote: Game.time};
global.getIntelIndexes = () => ({requestingSupport: ['W1N1'], threats: [], invaderCores: ['W2N1']});
try {
    resp.manageResponseForces();
} catch (e) {
    assert(false, 'manageResponseForces (control) threw: ' + (e && e.stack));
}
assert(near.memory.destination === 'W1N1', 'a reachable top-priority target is served first, destination=' + near.memory.destination);

// 2) requestingSupport already dispatched recently is skipped (responseStaleCheck).
Game.time++;
const stale = idleResponder('stale', 'W0N1');
global.Game.creeps = {stale};
global.world = {militaryCreeps: [stale]};
global.INTEL = {W1N1: {owner: 'shibdib', responseDispatched: Game.time - 10}, W2N1: {invaderCore: true, activeRemote: Game.time}};
global.getIntelIndexes = () => ({requestingSupport: ['W1N1'], threats: [], invaderCores: ['W2N1']});
try {
    resp.manageResponseForces();
} catch (e) {
    assert(false, 'manageResponseForces (stale) threw: ' + (e && e.stack));
}
assert(stale.memory.destination === 'W2N1',
    'a support request dispatched 10 ticks ago is not re-served; responder goes to W2N1, destination=' + stale.memory.destination);

// 3) Campaign: a non-holdSector campaign whose focus cannot be picked ends.
function runCampaign(reason, focusIntel) {
    Game.time += 10;
    global.Memory = {targetRooms: {}};
    const rooms = [{name: 'W5N5', owner: 'enemy', level: 5}];
    global.INTEL = {W5N5: Object.assign({name: 'W5N5', owner: 'enemy', level: 5}, focusIntel)};
    global.Memory._campaign = {user: 'enemy', sector: 'W5N5', rooms: ['W5N5'], phase: 'siege', focus: null, started: 1, reason};
    global.WAR_TARGETS = [];
    return camp.refreshCampaign({byOwner: {enemy: rooms}});
}
// Block the only room so pickFocus cannot choose it.
const playerIntel = require('playerIntel');
const realBlocked = playerIntel.blocked;
playerIntel.blocked = () => true;
let ended;
try {
    ended = runCampaign('worthy', {});
} catch (e) {
    assert(false, 'refreshCampaign threw: ' + (e && e.stack));
}
assert(!ended && !global.Memory._campaign, 'a worthy campaign with no pickable focus is ended, got ' + JSON.stringify(ended));
let held;
try {
    held = runCampaign('holdSector', {});
} catch (e) {
    assert(false, 'refreshCampaign (holdSector) threw: ' + (e && e.stack));
}
assert(held && global.Memory._campaign && global.Memory._campaign.reason === 'holdSector',
    'a holdSector campaign with no focus is kept, got ' + JSON.stringify(held));
playerIntel.blocked = realBlocked;
let kept;
try {
    kept = runCampaign('worthy', {});
} catch (e) {
    assert(false, 'refreshCampaign (pickable) threw: ' + (e && e.stack));
}
assert(kept && kept.focus === 'W5N5', 'a worthy campaign with a pickable focus keeps it, got ' + JSON.stringify(kept));

// 4) Siege pause: sieges stay disabled.
if (pause && typeof pause._resetForTest === 'function') pause._resetForTest();
assert(pause.SIEGE_ENABLED === false, 'siegePause exports SIEGE_ENABLED = false');
assert(typeof pause.siegesEnabled !== 'function' || pause.siegesEnabled() === false, 'siegesEnabled() is false');

if (failed) {
    console.error(failed + ' failed');
    console.error('g4-highcommand-harness: FAIL');
    process.exit(1);
}
console.log('g4-highcommand-harness: PASS');
process.exit(0);
