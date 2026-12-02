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

// Cadence: run() without force fires only on Game.time % 100 === 61.
worldA();
Game.time = 1000;
check(inv.run({deps: deps}) === null, 'run() returns null off the 61 cadence');
Game.time = 1061;
check(inv.run({deps: deps}) !== null, 'run() fires on the 61 cadence');

// Examples stay capped at 3 per counter (count plus up to 3 names).
const capRun = runAt(1061, deps);
for (const k of KEYS) {
  check(!capRun || !capRun.c || capRun.c[k].length <= 4, 'worldA: ' + k + ' examples capped at 3');
}

// noteDeath: early civilian deaths are recorded; excluded military roles are not.
worldA();
Game.time = 2000;
inv.noteDeath('civ1', {role: 'drone', colony: 'W1N1', _eb: 1990});
inv.noteDeath('mil1', {role: 'attacker', colony: 'W1N1', _eb: 1990});
const dRun = runAt(2000, deps);
check(!!dRun && dRun.c.dw[0] === 1, 'noteDeath records one early civilian death and skips attacker');
check(!!dRun && dRun.c.dw[1] === 'civ1', 'noteDeath example is the civilian death');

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

if (failures.length) {
  console.error(failures.join('\n'));
  process.exit(1);
}
console.log('OK invariants');
