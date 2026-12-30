'use strict';

/*
 * Regression harness for Creep.prototype.haulerDelivery in
 * default/prototypes/prototype.creep.js.
 *
 * Bug: on a successful transfer the delivery destination was always deleted
 * and the current path cleared, so the next tick replanned the same fill
 * (haulerFillTargets / extensionFillTarget) from scratch. The fix keeps
 * storageDestination on OK (full targets clear via ERR_FULL / free-capacity
 * checks) and caches, per room per tick, whether any tower is under the fill
 * floor so later haulers skip the closest-tower search.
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
  // Without an explicit amount a call moves at most a 100-energy chunk, so
  // both the creep and the target can keep capacity across ticks.
  creep.transfer = function (target, resourceType, amount) {
    state.transferCalls++;
    state.lastTransferTarget = target && target.id;
    if (state.errFullIds.has(target && target.id)) return ERR_FULL;
    if (creep.pos.getRangeTo(target) > 1) return ERR_NOT_IN_RANGE;
    const have = creep.store[resourceType] || 0;
    const free = target.store.getFreeCapacity(resourceType);
    if (free <= 0) return ERR_FULL;
    if (have <= 0) return ERR_NOT_ENOUGH_RESOURCES;
    const amt = amount == null ? Math.min(have, free, 100) : Math.min(amount, have, free);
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

const genericStub = new Proxy(function () {}, {
  get: () => (() => false),
  apply: () => false,
});

const originalLoad = Module._load;
Module._load = function (request) {
  if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
  const isBuiltin = Module.builtinModules && Module.builtinModules.includes(request);
  if (isBuiltin || request.startsWith('.') || request.startsWith('/') || request.includes(':')) {
    return originalLoad.apply(this, arguments);
  }
  return genericStub;
};

const prototypePath = path.join(__dirname, '..', 'default', 'prototypes', 'prototype.creep.js');
delete require.cache[require.resolve(prototypePath)];
require(prototypePath);

function scenarioPersistence() {
  resetState();
  Game.time = 1000;
  const ext = makeStructure('ext1', STRUCTURE_EXTENSION, 10, 10, 'W1N1', 1000, 0);
  const room = makeRoom('W1N1', [ext], []);
  const creep = makeCreep('hau1', room, 10, 11, 500);
  room.myCreeps = [creep];

  creep.haulerDelivery();
  advance();
  assert.equal(creep.memory.storageDestination, 'ext1', 'tick1: planning sets destination');
  assert.equal(state.planningCalls, 1, 'tick1: planning ran once');
  assert.equal(state.transferCalls, 0, 'tick1: no transfer on planning tick');

  creep.haulerDelivery();
  advance();
  assert.equal(state.transferCalls, 1, 'tick2: transfer ran');
  assert.equal(creep.memory.storageDestination, 'ext1',
    'tick2: destination persists after OK while creep keeps energy and target has room');
  assert.equal(state.planningCalls, 1, 'tick2: planning not rerun');
  assert.equal(state.clearCalls, 0, 'tick2: path not cleared on OK');

  creep.haulerDelivery();
  advance();
  assert.equal(state.transferCalls, 2, 'tick3: second transfer ran');
  assert.equal(creep.memory.storageDestination, 'ext1', 'tick3: destination still persists');
  assert.equal(state.planningCalls, 1, 'tick3: planning still not rerun');
  assert.equal(state.clearCalls, 0, 'tick3: path still not cleared');
  assert.ok(creep.store[RESOURCE_ENERGY] > 0, 'creep still has energy');
  assert.ok(ext.store.getFreeCapacity(RESOURCE_ENERGY) > 0, 'extension still has free capacity');
}

function scenarioDrainClearsAndReplans() {
  resetState();
  Game.time = 2000;
  const storage = makeStructure('storage1', STRUCTURE_STORAGE, 10, 10, 'W1N1', 100000, 0);
  const ext = makeStructure('ext2', STRUCTURE_EXTENSION, 14, 10, 'W1N1', 1000, 0);
  const room = makeRoom('W1N1', [ext], []);
  room.storage = storage;
  // 80 energy is below the 100 chunk cap, so this transfer drains the creep
  // into a target that still has plenty of free capacity. The destination is
  // kept anyway; replanning happens only once the target is full.
  const creep = makeCreep('hau1', room, 10, 11, 80);
  room.myCreeps = [creep];
  creep.memory.storageDestination = 'storage1';

  creep.haulerDelivery();
  advance();
  assert.equal(state.lastTransferTarget, 'storage1', 'drain: transfer went to storage');
  assert.equal(creep.store[RESOURCE_ENERGY], 0, 'drain: creep is empty after the transfer');
  assert.ok(storage.store.getFreeCapacity(RESOURCE_ENERGY) > 0, 'drain: storage still has room');
  assert.equal(creep.memory.storageDestination, 'storage1',
    'drain: destination kept on OK; an empty hauler is handled by role pickup');
  assert.equal(state.clearCalls, 0, 'drain: path not cleared on OK');

  // Once the kept target reports full, the next delivery clears and replans.
  creep.store[RESOURCE_ENERGY] = 500;
  state.errFullIds.add('storage1');
  const planningBefore = state.planningCalls;
  creep.haulerDelivery();
  assert.equal(creep.memory.storageDestination, 'ext2',
    'full kept target clears and replans to the hungry extension');
  assert.equal(state.planningCalls, planningBefore + 1, 'planning reran after the target filled');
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
}

function scenarioTowerPreempts() {
  resetState();
  Game.time = 4000;
  const tower = makeStructure('tower1', STRUCTURE_TOWER, 10, 10, 'W1N1', 1000, 100);
  const ext = makeStructure('ext1', STRUCTURE_EXTENSION, 12, 10, 'W1N1', 1000, 0);
  const room = makeRoom('W1N1', [ext], [tower]);
  const creep = makeCreep('hau1', room, 11, 10, 500);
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
  const a = makeCreep('hauA', room, 10, 11, 500);
  const b = makeCreep('hauB', room, 11, 10, 500);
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
  const creep = makeCreep('hau1', room, 11, 10, 500);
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
  const a = makeCreep('hauA', room, 10, 11, 500);
  const b = makeCreep('hauB', room, 11, 10, 500);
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

scenarioPersistence();
console.log('PASS destination persists across ticks without replanning');
scenarioDrainClearsAndReplans();
console.log('PASS drained hauler keeps destination; full target clears and replans');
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

Module._load = originalLoad;
console.log('hauler-delivery-persist harness: all scenarios passed');
