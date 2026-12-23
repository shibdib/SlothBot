'use strict';
// Harness for default/modules/monitoring/invariants.js. Run: node test/invariants-harness.js
// World A must make all 17 counters fire. World B (healthy) must make none fire.
// World A runs at 1000, 1050, then 3100: st and lb need a baseline run before since() can
// reach its threshold, so the 1050 run is required.

const KEYS = ['rh', 'ro', 'di', 'hi', 'hw', 'rb', 'cs', 'fr', 'sp', 'lo', 'st', 'lb', 'fu', 'tw', 'ct', 'rs', 'dw'];
const failures = [];
const errors = [];

function check(cond, msg) {
  if (!cond) failures.push(msg);
}

function setGlobals() {
  global.WORK = 'work';
  global.RESOURCE_ENERGY = 'energy';
  global.MY_USERNAME = 'me';
  global.CONTROLLER_DOWNGRADE = {1: 20000, 2: 10000, 3: 20000, 4: 40000, 5: 80000, 6: 120000, 7: 150000, 8: 200000};
  global.log = {e(m) { errors.push(String(m)); }};
}
setGlobals();
const inv = require('../default/modules/monitoring/invariants.js');

function store(items, cap) {
  const s = Object.assign({}, items);
  s.getUsedCapacity = () => Object.keys(items).reduce((a, k) => a + items[k], 0);
  s.getCapacity = () => cap;
  return s;
}

function creep(name, role, room, o) {
  const opts = o || {};
  const c = {
    name: name,
    spawning: !!opts.spawning,
    ticksToLive: opts.ttl === undefined ? 500 : opts.ttl,
    memory: Object.assign({role: role, colony: room.name}, opts.mem || {}),
    room: room,
    pos: {x: opts.x || 10, y: opts.y || 10, roomName: room.name},
    fatigue: 0,
    body: Array(opts.work || 0).fill(WORK).concat(['move']),
    store: store(opts.store || {}, 50),
    getActiveBodyparts(t) { return this.body.filter(p => p === t).length; },
  };
  Game.creeps[name] = c;
  Memory.creeps[name] = c.memory;
  return c;
}

function room(name, o) {
  const r = Object.assign({
    name: name, memory: {}, hostileCreeps: [], towers: [], labs: [], sources: [{}],
    energyAvailable: 800, energyCapacityAvailable: 800,
  }, o || {});
  Game.rooms[name] = r;
  return r;
}

function resetWorld() {
  global.Game = {
    time: 1000,
    creeps: {},
    rooms: {},
    spawns: {},
    constructionSites: {},
    cpu: {getUsed: () => 0},
    map: {
      getRoomLinearDistance(a, b) {
        const p = (n) => {
          const m = /([WE])(\d+)([NS])(\d+)/.exec(n);
          return {x: (m[1] === 'W' ? -1 : 1) * +m[2], y: (m[3] === 'N' ? -1 : 1) * +m[4]};
        };
        const A = p(a);
        const B = p(b);
        return Math.max(Math.abs(A.x - B.x), Math.abs(A.y - B.y));
      },
    },
  };
  global.Memory = {creeps: {}};
  global.INTEL = {};
  global.CREEP_QUEUES = {};
  global.ROOM_REMOTE_TARGETS = {};
  global.MY_ROOMS = [];
  delete global._invHeap;
  errors.length = 0;
}

// World A: one stub for each counter to fire on.
function worldA() {
  resetWorld();
  global.MY_ROOMS = ['W1N1'];
  global.ROOM_REMOTE_TARGETS = {W1N1: [{room: 'E5N5', source: 'srcE5'}]};
  global.CREEP_QUEUES = {W1N1: {1: ['x']}};
  const home = room('W1N1', {
    energyAvailable: 100,
    controller: {my: true, level: 4, ticksToDowngrade: 100},
    towers: [{my: true, store: store({energy: 100}, 1000)}],
    storage: {store: store({energy: 9600, XGHO2: 500}, 10000)},
    memory: {producingBoost: 'XGHO2'},
  });
  const far = room('W9N1');
  room('E5N5', {controller: {my: false, reservation: undefined}});
  Game.spawns.sp1 = {id: 'sp1', name: 'Spawn1', room: home, spawning: null};
  Game.constructionSites.cs1 = {pos: {roomName: 'W1N1'}, progress: 500};

  creep('rh1', 'remoteHarvester', home, {mem: {assignment: 'src-E5N5'}});
  creep('rh2', 'remoteHarvester', home, {mem: {assignment: 'src-E5N5'}});
  creep('sh1', 'stationaryHarvester', home, {work: 2});
  creep('sh2', 'stationaryHarvester', home, {work: 6});
  creep('def1', 'defender', home);
  creep('hau1', 'hauler', home, {x: 20, y: 20});
  creep('far1', 'drone', far, {mem: {colony: 'W1N1'}});
}

// World B: healthy stubs, nothing should fire.
function worldB() {
  resetWorld();
  global.MY_ROOMS = ['W1N1'];
  room('W1N1', {
    controller: {my: true, level: 8, ticksToDowngrade: 150000},
    towers: [{my: true, store: store({energy: 1000}, 1000)}],
    storage: {store: store({energy: 1000}, 10000)},
  });
}

function runAt(time, deps) {
  Game.time = time;
  return inv.run({force: true, deps: deps});
}

function checkShape(res, label) {
  check(!!res && typeof res.t === 'number' && typeof res.cpu === 'number' && !!res.c && typeof res.c === 'object',
    label + ': bad output shape');
  for (const k of KEYS) check(!!res && !!res.c && Array.isArray(res.c[k]), label + ': missing key ' + k);
  check(errors.length === 0, label + ': module errors: ' + errors.join('; '));
}

const deps = {remoteBlocked: r => r === 'E5N5', neighborThreat: () => false};

// World A
worldA();
runAt(1000, deps);
runAt(1050, deps);
Game.time = 3100;
inv.noteDeath('dead1', {role: 'drone', colony: 'W1N1', _eb: 3050});
const a = runAt(3100, deps);
checkShape(a, 'worldA');
for (const k of KEYS) {
  const v = a && a.c && a.c[k];
  check(!!v && v[0] >= 1, 'worldA: ' + k + ' did not fire');
  check(!!v && typeof v[1] === 'string', 'worldA: ' + k + ' has no string example');
}

// World B
worldB();
runAt(1000, deps);
const b = runAt(1050, deps);
checkShape(b, 'worldB');
for (const k of KEYS) {
  const v = b && b.c && b.c[k];
  check(!!v && v[0] === 0, 'worldB: ' + k + ' fired on healthy stubs');
}

// (d) inv.ro: reservers on one destination. The keep-up second and an in-window
// replacement pass; an unexplained second body and overlap past the window flag.
function roFlags(ttls, deps) {
  resetWorld();
  global.MY_ROOMS = ['W1N1'];
  const home = room('W1N1', {controller: {my: true, level: 4, ticksToDowngrade: 100000}});
  ttls.forEach((t, i) => creep('rs' + i, 'reserver', home, {ttl: t, mem: {destination: 'E7N7'}}));
  const res = inv.collect(1000, deps);
  return res.c.ro[0];
}
const roDeps = (allowed, lead) => ({
  remoteBlocked: () => false,
  neighborThreat: () => false,
  reserverBodies: () => allowed,
  reserverLead: () => lead,
});
check(roFlags([500, 400], roDeps(1, 280)) === 1, '(d) two ordinary reservers on one destination flag');
check(roFlags([500, 400], roDeps(2, 280)) === 0, '(d) an allowed keep-up second reserver does not flag');
check(roFlags([200, 1400], roDeps(1, 280)) === 0, '(d) an in-window replacement does not flag');
check(roFlags([300, 1400], roDeps(1, 280)) === 1, '(d) overlap past the replacement window flags');
check(roFlags([500, 400, 300], roDeps(2, 280)) === 1, '(d) a third body past the keep-up allowance flags');

// (e) inv.dw: a net-park recycle of an empty remote body is not an early death.
// An unexplained young death still counts, and an old recycled body never did.
function dwFlags(mem) {
  resetWorld();
  global.MY_ROOMS = ['W1N1'];
  room('W1N1', {controller: {my: true, level: 4, ticksToDowngrade: 100000}});
  Game.time = 3100;
  inv.noteDeath('rHa1', mem);
  return inv.collect(3100, deps).c.dw[0];
}
check(dwFlags({role: 'remoteHauler', colony: 'W1N1', _eb: 3050}) === 1, '(e) a young unexplained death still counts');
check(dwFlags({role: 'remoteHauler', colony: 'W1N1', _eb: 3050, _parkRecycle: 3050}) === 0,
  '(e) a net-park recycle is not counted');
check(dwFlags({role: 'remoteHarvester', colony: 'W1N1', _eb: 1000, _parkRecycle: 1000}) === 0,
  '(e) an old recycled body is not counted');

// (f) inv.cs: energy-gated misc sites (nuker/observer) in an owned room are skipped on
// purpose while the room's misc energy gate is closed, so they must not count as frozen.
function csFlags(sites, roomOpts) {
  resetWorld();
  global.MY_ROOMS = ['W1N1'];
  const home = room('W1N1', Object.assign({controller: {my: true, level: 8, ticksToDowngrade: 150000}}, roomOpts || {}));
  creep('dr1', 'drone', home);
  sites.forEach((st, i) => {
    Game.constructionSites['cs' + i] = {structureType: st, pos: {roomName: 'W1N1'}, progress: 100};
  });
  runAt(1000, deps);
  return runAt(3100, deps).c.cs[0];
}
check(csFlags(['nuker', 'observer'], {energyState: 0, energyInfo: {spareIncome: 6, trend: -3.7}}) === 0,
  '(f) gated nuker/observer sites at energyState 0 do not flag cs');
check(csFlags(['nuker', 'observer'], {energyState: 0, energyInfo: {spareIncome: 15, trend: 1}}) === 0,
  '(f) gated nuker/observer sites at energyState 0 with spare income do not flag cs');
check(csFlags(['nuker', 'observer'], {energyState: 3, energyInfo: {spareIncome: 15, trend: 0}}) === 1,
  '(f) nuker/observer sites with the misc gate open still flag cs');
check(csFlags(['nuker', 'observer'], {energyState: 2, energyInfo: {spareIncome: 15, trend: 1}}) === 1,
  '(f) nuker/observer sites at energyState 2 with non-negative trend still flag cs');
check(csFlags(['nuker', 'observer'], {energyState: 3, energyInfo: {spareIncome: 6, trend: 1}}) === 0,
  '(f) nuker/observer sites below the spare-income floor do not flag cs');
check(csFlags(['extension'], {energyState: 0, energyInfo: {spareIncome: 6, trend: -3.7}}) === 1,
  '(f) a priority extension site at energyState 0 still flags cs');
check(csFlags(['nuker', 'container'], {energyState: 0, energyInfo: {spareIncome: 6, trend: -3.7}}) === 1,
  '(f) a gated nuker plus an ungated container still flags cs');
check(csFlags(['road'], {energyState: 0, energyInfo: {spareIncome: 6, trend: -3.7}}) === 1,
  '(f) a road site at energyState 0 still flags cs');

// (g) inv.cs: the misc gate is evaluated once per room per run, not once per gated site,
// so a large backlog of gated sites costs one room check instead of one per site.
function csGateReads() {
  resetWorld();
  global.MY_ROOMS = ['W1N1'];
  let reads = 0;
  const home = room('W1N1', {controller: {my: true, level: 8, ticksToDowngrade: 150000}, energyState: 0});
  Object.defineProperty(home, 'energyInfo', {
    get() { reads++; return {spareIncome: 6, trend: -3.7}; },
    enumerable: true,
  });
  creep('dr1', 'drone', home);
  for (let i = 0; i < 300; i++) {
    Game.constructionSites['cs' + i] = {structureType: 'nuker', pos: {roomName: 'W1N1'}, progress: 1};
  }
  inv.collect(1000, deps);
  reads = 0;
  inv.collect(1100, deps);
  return reads;
}
check(csGateReads() <= 4, '(g) gated misc gate is evaluated once per room, not once per site');

if (failures.length) {
  console.error(failures.join('\n'));
  process.exit(1);
}
console.log('OK invariants');
