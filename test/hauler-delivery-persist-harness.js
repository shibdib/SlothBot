'use strict';

/*
 * Regression harness for Creep.prototype.haulerDelivery in
 * default/prototypes/prototype.creep.js.
 *
 * A transfer without an amount moves min(carried, free), so after an OK
 * transfer the hauler is empty or the target is full. The destination must
 * be cleared (and the path reset) so a refilled hauler replans by fill
 * priority instead of reusing a stale target such as storage while spawns
 * and extensions are hungry. The harness also checks that the per-room
 * per-tick negative tower cache lets later haulers skip the closest-tower
 * search without ever caching a positive tower.
 *
 * Transfers are applied at the end of the tick (like the real game), so
 * store reads inside a tick are pre-transfer.
 *
 * Run directly: node test/hauler-delivery-persist-harness.js
 * Exits non-zero on the first failed assertion.
 */

const assert = require('assert/strict');
const path = require('path');
const Module = require('module');

global.RESOURCE_ENERGY = 'energy';
global.STRUCTURE_SPAWN = 'spawn';
global.STRUCTURE_EXTENSION = 'extension';
global.STRUCTURE_ROAD = 'road';
global.STRUCTURE_WALL = 'constructedWall';
global.STRUCTURE_RAMPART = 'rampart';
global.STRUCTURE_CONTAINER = 'container';
global.STRUCTURE_TOWER = 'tower';
global.STRUCTURE_STORAGE = 'storage';
global.STRUCTURE_TERMINAL = 'terminal';
global.STRUCTURE_LINK = 'link';
global.STRUCTURE_LAB = 'lab';
global.STRUCTURE_FACTORY = 'factory';
global.STRUCTURE_POWER_SPAWN = 'powerSpawn';
global.STRUCTURE_NUKER = 'nuker';
global.STRUCTURE_OBSERVER = 'observer';
global.STRUCTURE_EXTRACTOR = 'extractor';
global.STRUCTURE_CONTROLLER = 'controller';
global.STRUCTURE_POWER_BANK = 'powerBank';
global.STRUCTURE_INVADER_CORE = 'invaderCore';
global.OK = 0;
global.ERR_NOT_ENOUGH_RESOURCES = -6;
global.ERR_INVALID_TARGET = -7;
global.ERR_FULL = -8;
global.ERR_NOT_IN_RANGE = -9;
global.ERR_TIRED = -11;
global.TOP = 1;
global.TOP_RIGHT = 2;
global.RIGHT = 3;
global.BOTTOM_RIGHT = 4;
global.BOTTOM = 5;
global.BOTTOM_LEFT = 6;
global.LEFT = 7;
global.TOP_LEFT = 8;
global.WORK = 'work';
global.MOVE = 'move';
global.TOUGH = 'tough';
global.HEAL = 'heal';
global.ATTACK = 'attack';
global.RANGED_ATTACK = 'ranged_attack';
global.CLAIM = 'claim';
global.CARRY = 'carry';
global.LINK_CAPACITY = 800;
global.TERMINAL_ENERGY_BUFFER = 10000;
global.terminalEnergyTarget = () => 10000;
global.OBSTACLE_OBJECT_TYPES = [
  'spawn', 'extension', 'road', 'container', 'tower', 'storage', 'terminal',
  'link', 'lab', 'factory', 'powerSpawn', 'nuker', 'observer', 'extractor',
  'constructedWall', 'rampart',
];
global.FRIENDLIES = [];
global.INTEL = {};
global.MY_USERNAME = 'test';
global.MY_ROOMS = [];
global.ICONS = {};
global.Memory = {creeps: {}};
global._ = {
  size: (o) => (o ? Object.keys(o).length : 0),
  sample: (a) => (a && a.length ? a[0] : undefined),
  includes: (a, v) => Array.isArray(a) && a.includes(v),
  contains: (a, v) => Array.isArray(a) && a.includes(v),
  union: (...arrs) => [...new Set([].concat(...arrs))],
  min: (list, fn) => {
    let best = null;
    let bestV = Infinity;
    for (const i of list || []) {
      const v = typeof fn === 'function' ? fn(i) : i[fn];
      if (v < bestV) { bestV = v; best = i; }
    }
    return best;
  },
};

const registry = new Map();
global.Game = {
  time: 1000,
  creeps: {},
  rooms: {},
  getObjectById: (id) => (id && registry.get(id)) || null,
  map: {describeExits: () => null, getRoomLinearDistance: () => 0},
};
global.Creep = function Creep() {};

const state = {
  planningCalls: 0,
  closestCalls: 0,
  clearCalls: 0,
  transferCalls: 0,
  lastTransferTarget: null,
  errFullIds: new Set(),
  towerFloor: 500,
  pending: [],
};

function resetState() {
  state.planningCalls = 0;
  state.closestCalls = 0;
  state.clearCalls = 0;
  state.transferCalls = 0;
  state.lastTransferTarget = null;
  state.errFullIds = new Set();
  state.towerFloor = 500;
  state.pending = [];
  registry.clear();
  Game.rooms = {};
  Game.creeps = {};
}

// End-of-tick processing: apply queued transfers, then advance the clock.
function advance() {
  for (const p of state.pending) {
    p.creep.store[p.res] = (p.creep.store[p.res] || 0) - p.amt;
    p.target.store[p.res] = (p.target.store[p.res] || 0) + p.amt;
  }
  state.pending = [];
  Game.time++;
}

function makeStore(capacity, initial) {
  const store = {};
  const data = initial || {};
  for (const k in data) store[k] = data[k];
  Object.defineProperties(store, {
    getFreeCapacity: {
      enumerable: false,
      value() {
        let used = 0;
        for (const k in store) used += store[k] || 0;
        return Math.max(0, capacity - used);
      },
    },
    getUsedCapacity: {
      enumerable: false,
      value(resource) {
        if (resource) return store[resource] || 0;
        let used = 0;
        for (const k in store) used += store[k] || 0;
        return used;
      },
    },
    getCapacity: {
      enumerable: false,
      value() { return capacity; },
    },
  });
  return store;
}

function makePos(x, y, roomName) {
  return {
    x,
    y,
    roomName,
    getRangeTo(other) {
      const p = other && other.pos ? other.pos : other;
      if (!p) return Infinity;
      return Math.max(Math.abs(x - p.x), Math.abs(y - p.y));
    },
    isNearTo(other) {
      const p = other && other.pos ? other.pos : other;
      return !!p && Math.max(Math.abs(x - p.x), Math.abs(y - p.y)) <= 1;
    },
    getAdjacentPosition(dir) {
      const dirs = [[0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1]];
      const d = dirs[dir - 1] || [0, 0];
      return makePos(x + d[0], y + d[1], roomName);
    },
    isExit() { return x === 0 || y === 0 || x === 49 || y === 49; },
  };
}

function makeStructure(id, type, x, y, roomName, capacity, energy) {
  const obj = {
    id,
    structureType: type,
    my: true,
    pos: makePos(x, y, roomName),
    store: makeStore(capacity, energy > 0 ? {[RESOURCE_ENERGY]: energy} : {}),
  };
  registry.set(id, obj);
  return obj;
}

function makeRoom(name, extensions, towers) {
  const room = {
    name,
    controller: {my: true, level: 5, owner: {username: 'test'}},
    level: 5,
    spawns: [],
    extensions: extensions || [],
    towers: towers || [],
    labs: [],
    storage: null,
    terminal: null,
    nuker: null,
    factory: null,
    myCreeps: [],
    creeps: [],
    energyAvailable: 0,
    energyCapacityAvailable: 1000,
    energyState: 0,
    energyInfo: null,
    rawEnergy: 0,
    memory: {},
    sources: [],
    containers: [],
    links: [],
    ruins: [],
    tombstones: [],
    droppedEnergy: [],
    hostileCreeps: [],
    hostileStructures: [],
    structures: [],
    constructionSites: [],
    barriers: [],
    roads: [],
    hub: null,
  };
  Game.rooms[name] = room;
  return room;
}

function makeCreep(name, room, x, y, energy) {
  const creep = Object.create(Creep.prototype);
  creep.name = name;
  creep.id = name + '-id';
  creep.room = room;
  creep.pos = makePos(x, y, room.name);
  creep.memory = {role: 'hauler', colony: room.name};
  creep.store = makeStore(1000, {[RESOURCE_ENERGY]: energy});
  creep.spawning = false;
  creep.ticksToLive = 1000;
  creep.hits = 1000;
  creep.hitsMax = 1000;
  creep.fatigue = 0;
  // Without an explicit amount a call moves min(have, free), like the game.
  creep.transfer = function (target, resourceType, amount) {
    state.transferCalls++;
    state.lastTransferTarget = target && target.id;
    if (state.errFullIds.has(target && target.id)) return ERR_FULL;
    if (creep.pos.getRangeTo(target) > 1) return ERR_NOT_IN_RANGE;
    const have = creep.store[resourceType] || 0;
    const free = target.store.getFreeCapacity(resourceType);
    if (free <= 0) return ERR_FULL;
    if (have <= 0) return ERR_NOT_ENOUGH_RESOURCES;
    const amt = amount == null ? Math.min(have, free) : Math.min(amount, have, free);
    state.pending.push({creep, target, res: resourceType, amt});
    return OK;
  };
  creep.shibMove = function () { return true; };
  creep.move = function () { return OK; };
  creep.say = function () {};
  return creep;
}

const stubs = {
  pathTow: {runTowTruck: () => false},
  'module.lowPower': {isOn: () => false},
  pathUtils: {
    clearShibMove: () => { state.clearCalls++; },
    getShibMove: () => null,
    pathLeavesForSameRoomTarget: () => false,
    noteExitArrival: () => false,
    exitBounceActive: () => false,
    pathIsSameRoomDetour: () => false,
    clearTrailerTowState: () => {},
    creepTravelRoom: (creep) => creep.room && creep.room.name,
  },
  pathTraffic: {
    findYieldDirection: () => 0,
    markMoveBlocked: () => {},
    isTileWalkable: () => true,
  },
  pathFormation: {
    stepInlandOffExit: () => false,
    isSquadCreep: () => false,
    isQuadCreep: () => false,
  },
  pathMatrix: {skInShot: () => false, skStepOut: () => false},
  remoteMining: {
    civilianSkSpook: () => null,
    coreBlocksRoom: () => ({block: false}),
  },
  skThreat: {
    skRoomThreat: () => ({isSk: false}),
    nearestArmed: () => null,
  },
  spawnFlow: {
    roomCanBurnSurplus: () => false,
    usableEnergyState: () => 0,
    roomCanAffordNukerEnergy: () => false,
    nukerEnergySpare: () => 0,
    ENERGY_ACCRUAL_FLOOR: 0,
    noteNukerEnergyDeposit: () => {},
    roomHasPositiveFlow: () => false,
    RCL8_CONTROLLER_LINK_MIN: 500,
    towerFillFloor: () => state.towerFloor,
    closestTowerUnder: (pos, room, floor) => {
      state.closestCalls++;
      let best = null;
      let bestRange = Infinity;
      for (const t of (room && room.towers) || []) {
        if (!t || !t.store) continue;
        if ((t.store[RESOURCE_ENERGY] || 0) >= floor) continue;
        const r = Math.max(Math.abs(pos.x - t.pos.x), Math.abs(pos.y - t.pos.y));
        if (r < bestRange) { bestRange = r; best = t; }
      }
      return best;
    },
    lowestTowerUnder: () => null,
    shouldPreferControllerPad: () => false,
    resolveColonyWarehouse: () => null,
    colonyControllerPadDump: () => null,
    controllerPadNeedsHaulerFill: () => false,
    barrierHitsTarget: () => 1000,
  },
  bodySiegeBoosts: {isOptionalSiegeBoost: () => false},
  spawnHub: {
    hasLiveHubManager: () => false,
    stepExtensionFill: (origin, open) => ({
      target: open && open.length ? open[0] : null,
      queue: (open || []).map((s) => s.id),
    }),
    haulerFillTargets: (room) => {
      state.planningCalls++;
      const out = [];
      const list = [...(room.spawns || []), ...(room.extensions || [])];
      for (const s of list) {
        if (s && s.store && s.store.getFreeCapacity(RESOURCE_ENERGY) > 0) out.push(s);
      }
      return out;
    },
  },
  idleReuse: {
    noteIdle: () => {},
    expireIdle: () => {},
    clearIdle: () => {},
    noteRecycling: () => {},
  },
  'prototype.creep.movement': {},
  'prototype.creep.work': {},
  'prototype.creep.combat': {},
  milCpu: {
    tickBag: () => ({}),
    memoTick: (bag, key, tick, fn) => fn(),
    parkGoalKey: () => 'k',
    parkEarlyExit: () => true,
  },
};

const originalLoad = Module._load;
Module._load = function (request) {
  if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
  const isBuiltin = Module.builtinModules && Module.builtinModules.includes(request);
  if (isBuiltin || request.startsWith('.') || request.startsWith('/') || request.includes(':')) {
    return originalLoad.apply(this, arguments);
  }
  throw new Error('hauler-delivery-persist harness: unmocked module require: ' + request);
};

const prototypePath = path.join(__dirname, '..', 'default', 'prototypes', 'prototype.creep.js');
delete require.cache[require.resolve(prototypePath)];
require(prototypePath);

function scenarioDrainClears() {
  resetState();
  Game.time = 1000;
  const ext = makeStructure('ext1', STRUCTURE_EXTENSION, 10, 10, 'W1N1', 1000, 0);
  const room = makeRoom('W1N1', [ext], []);
  const creep = makeCreep('hau1', room, 10, 11, 500);
  room.myCreeps = [creep];
  creep.memory.storageDestination = 'ext1';

  creep.haulerDelivery();
  advance();
  assert.equal(state.transferCalls, 1, 'drain: transfer ran');
  assert.equal(creep.store[RESOURCE_ENERGY], 0, 'drain: transfer emptied the hauler');
  assert.ok(ext.store.getFreeCapacity(RESOURCE_ENERGY) > 0, 'drain: extension still has room');
  assert.equal(creep.memory.storageDestination, undefined,
    'drain: destination cleared when the transfer empties the hauler');
  assert.ok(state.clearCalls >= 1, 'drain: path cleared on the draining transfer');
}

function scenarioTargetFillsFirst() {
  resetState();
  Game.time = 1500;
  const ext = makeStructure('ext1', STRUCTURE_EXTENSION, 10, 10, 'W1N1', 300, 0);
  const room = makeRoom('W1N1', [ext], []);
  const creep = makeCreep('hau1', room, 10, 11, 500);
  room.myCreeps = [creep];
  creep.memory.storageDestination = 'ext1';

  creep.haulerDelivery();
  advance();
  assert.equal(ext.store.getFreeCapacity(RESOURCE_ENERGY), 0, 'fills-first: target is now full');
  assert.equal(creep.store[RESOURCE_ENERGY], 200, 'fills-first: hauler keeps the remainder');
  assert.equal(creep.memory.storageDestination, undefined,
    'fills-first: destination cleared once the target is full');
  assert.ok(state.clearCalls >= 1, 'fills-first: path cleared');
}

function scenarioRefilledHaulerReplans() {
  resetState();
  Game.time = 2000;
  const storage = makeStructure('storage1', STRUCTURE_STORAGE, 10, 10, 'W1N1', 100000, 0);
  const ext = makeStructure('ext2', STRUCTURE_EXTENSION, 14, 10, 'W1N1', 1000, 0);
  const room = makeRoom('W1N1', [ext], []);
  room.storage = storage;
  const creep = makeCreep('hau1', room, 10, 11, 80);
  room.myCreeps = [creep];
  creep.memory.storageDestination = 'storage1';

  creep.haulerDelivery();
  advance();
  assert.equal(state.lastTransferTarget, 'storage1', 'refill: transfer went to storage');
  assert.equal(creep.store[RESOURCE_ENERGY], 0, 'refill: creep is empty after the transfer');
  assert.ok(storage.store.getFreeCapacity(RESOURCE_ENERGY) > 0, 'refill: storage still has room');
  assert.equal(creep.memory.storageDestination, undefined,
    'refill: draining transfer clears the destination');
  assert.ok(state.clearCalls >= 1, 'refill: path cleared on the draining transfer');

  // The hauler is refilled while storage still has room: fill priority must
  // be replanned and the hungry extension chosen, not the stale storage.
  creep.store[RESOURCE_ENERGY] = 500;
  const planningBefore = state.planningCalls;
  creep.haulerDelivery();
  assert.equal(creep.memory.storageDestination, 'ext2',
    'refilled hauler plans the hungry extension while storage has room');
  assert.equal(state.planningCalls, planningBefore + 1, 'planning reran for the refilled hauler');
}

function scenarioFullDestinationClears() {
  resetState();
  Game.time = 3000;
  const extFull = makeStructure('ext1', STRUCTURE_EXTENSION, 10, 10, 'W1N1', 1000, 1000);
  const extOpen = makeStructure('ext2', STRUCTURE_EXTENSION, 12, 10, 'W1N1', 1000, 0);
  const room = makeRoom('W1N1', [extFull, extOpen], []);
  const creep = makeCreep('hau1', room, 11, 10, 500);
  room.myCreeps = [creep];
  creep.memory.storageDestination = 'ext1';

  creep.haulerDelivery();
  assert.equal(creep.memory.storageDestination, 'ext2',
    'full destination clears and replans to the open extension');
  assert.equal(state.planningCalls, 1, 'planning reran after full destination cleared');
  assert.ok(state.clearCalls >= 1, 'path cleared for full destination');
}

function scenarioErrFullClears() {
  resetState();
  Game.time = 3100;
  const ext1 = makeStructure('ext1', STRUCTURE_EXTENSION, 10, 10, 'W1N1', 1000, 0);
  const ext2 = makeStructure('ext2', STRUCTURE_EXTENSION, 12, 10, 'W1N1', 1000, 0);
  const room = makeRoom('W1N1', [ext1, ext2], []);
  const creep = makeCreep('hau1', room, 11, 10, 500);
  room.myCreeps = [creep];
  creep.memory.storageDestination = 'ext1';
  state.errFullIds.add('ext1');

  creep.haulerDelivery();
  assert.equal(creep.memory.storageDestination, 'ext2',
    'ERR_FULL clears the stale destination and replans');
  assert.equal(state.planningCalls, 1, 'planning reran after ERR_FULL');
  assert.ok(state.clearCalls >= 1, 'path cleared when the transfer reports ERR_FULL');
}

function scenarioTowerPreempts() {
  resetState();
  Game.time = 4000;
  const tower = makeStructure('tower1', STRUCTURE_TOWER, 10, 10, 'W1N1', 1000, 100);
  const ext = makeStructure('ext1', STRUCTURE_EXTENSION, 12, 10, 'W1N1', 1000, 0);
  const room = makeRoom('W1N1', [ext], [tower]);
  // Out of transfer range: the hauler walks to the tower, so the
  // destination is legitimately kept.
  const creep = makeCreep('hau1', room, 20, 10, 500);
  room.myCreeps = [creep];
  creep.memory.storageDestination = 'ext1';

  creep.haulerDelivery();
  assert.equal(creep.memory.storageDestination, 'tower1',
    'tower under floor preempts the extension destination');
  assert.equal(state.lastTransferTarget, 'tower1', 'transfer went to the tower');
  assert.equal(state.planningCalls, 0, 'no fill planning on a preempted delivery tick');
}

function scenarioTowerNegativeCache() {
  resetState();
  Game.time = 5000;
  const tower = makeStructure('tower1', STRUCTURE_TOWER, 10, 10, 'W1N1', 1000, 900);
  const ext = makeStructure('ext1', STRUCTURE_EXTENSION, 11, 11, 'W1N1', 1000, 0);
  const room = makeRoom('W1N1', [ext], [tower]);
  // Out of transfer range so the destination persists (no draining transfer).
  const a = makeCreep('hauA', room, 20, 20, 500);
  const b = makeCreep('hauB', room, 21, 20, 500);
  room.myCreeps = [a, b];
  a.memory.storageDestination = 'ext1';
  b.memory.storageDestination = 'ext1';

  a.haulerDelivery();
  b.haulerDelivery();
  assert.equal(state.closestCalls, 1,
    'second hauler in same tick skips closest-tower search when none under floor');
  assert.equal(a.memory.storageDestination, 'ext1', 'first hauler destination persists');
  assert.equal(b.memory.storageDestination, 'ext1', 'second hauler destination persists');
}

function scenarioTowerDropsBelowFloorNextTick() {
  resetState();
  Game.time = 5500;
  const tower = makeStructure('tower1', STRUCTURE_TOWER, 10, 10, 'W1N1', 1000, 900);
  const ext = makeStructure('ext1', STRUCTURE_EXTENSION, 12, 10, 'W1N1', 1000, 0);
  const room = makeRoom('W1N1', [ext], [tower]);
  // Out of transfer range so the destination persists across ticks.
  const creep = makeCreep('hau1', room, 20, 10, 500);
  room.myCreeps = [creep];
  creep.memory.storageDestination = 'ext1';

  creep.haulerDelivery();
  advance();
  assert.equal(creep.memory.storageDestination, 'ext1', 'no tower under floor: destination kept');

  tower.store[RESOURCE_ENERGY] = 100;
  creep.haulerDelivery();
  assert.equal(creep.memory.storageDestination, 'tower1',
    'a tower dropping below the floor on a later tick preempts (cache is per tick)');
}

function scenarioTowerPositiveNotCached() {
  resetState();
  Game.time = 6000;
  const tower = makeStructure('tower1', STRUCTURE_TOWER, 10, 10, 'W1N1', 1000, 100);
  const ext = makeStructure('ext1', STRUCTURE_EXTENSION, 11, 11, 'W1N1', 1000, 0);
  const room = makeRoom('W1N1', [ext], [tower]);
  // Out of transfer range so the destination persists (no draining transfer).
  const a = makeCreep('hauA', room, 20, 20, 500);
  const b = makeCreep('hauB', room, 21, 20, 500);
  room.myCreeps = [a, b];
  a.memory.storageDestination = 'ext1';
  b.memory.storageDestination = 'ext1';

  a.haulerDelivery();
  b.haulerDelivery();
  assert.equal(state.closestCalls, 2,
    'closest tower is per-creep: positive result does not skip the search');
  assert.equal(a.memory.storageDestination, 'tower1', 'first hauler preempted to tower');
  assert.equal(b.memory.storageDestination, 'tower1', 'second hauler preempted to tower');
}

function scenarioOutOfRangeKeepsDestination() {
  resetState();
  Game.time = 6500;
  const ext = makeStructure('ext1', STRUCTURE_EXTENSION, 10, 10, 'W1N1', 1000, 0);
  const room = makeRoom('W1N1', [ext], []);
  // Far from the extension: the transfer reports ERR_NOT_IN_RANGE, so the
  // hauler walks and must keep its planned destination without replanning.
  const creep = makeCreep('hau1', room, 30, 30, 500);
  room.myCreeps = [creep];
  creep.memory.storageDestination = 'ext1';

  creep.haulerDelivery();
  assert.equal(state.transferCalls, 1, 'out of range: transfer attempted once');
  assert.equal(creep.memory.storageDestination, 'ext1',
    'out of range: destination kept while walking');
  assert.equal(state.planningCalls, 0, 'out of range: no fill replanning');
  assert.equal(creep.store[RESOURCE_ENERGY], 500, 'out of range: nothing transferred');
}

scenarioDrainClears();
console.log('PASS draining transfer clears the destination');
scenarioTargetFillsFirst();
console.log('PASS target filling first clears the destination');
scenarioRefilledHaulerReplans();
console.log('PASS refilled hauler replans to a hungry extension');
scenarioFullDestinationClears();
console.log('PASS full destination clears and replans');
scenarioErrFullClears();
console.log('PASS ERR_FULL clears and replans');
scenarioTowerPreempts();
console.log('PASS tower under floor preempts');
scenarioTowerNegativeCache();
console.log('PASS per-tick negative tower cache skips closest search');
scenarioTowerDropsBelowFloorNextTick();
console.log('PASS tower dropping below floor preempts on a later tick');
scenarioTowerPositiveNotCached();
console.log('PASS closest tower not cached across creeps');
scenarioOutOfRangeKeepsDestination();
console.log('PASS out-of-range hauler keeps its destination without replanning');

Module._load = originalLoad;
console.log('hauler-delivery-persist harness: all scenarios passed');
