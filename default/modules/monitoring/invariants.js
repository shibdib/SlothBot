'use strict';

const scheduler = require('module.scheduler');

const KEYS = ['rh', 'ro', 'di', 'hi', 'hw', 'rb', 'cs', 'fr', 'sp', 'lo', 'st', 'lb', 'fu', 'tw', 'ct', 'rs', 'dw', 'sl'];
const ECON = ['hauler', 'remoteHarvester', 'remoteHauler', 'remoteBuilder', 'reserver', 'drone', 'upgrader',
  'stationaryHarvester', 'waller', 'fastFiller', 'hubManager', 'labTech', 'mineralHarvester', 'shuttle', 'preHauler'];
const COMBAT = ['attacker', 'defender', 'longbow', 'SKAttacker', 'invaderKillerSk'];
const ENERGY = typeof RESOURCE_ENERGY !== 'undefined' ? RESOURCE_ENERGY : 'energy';
const MOVERS = ['hauler', 'remoteHauler', 'drone', 'remoteBuilder', 'shuttle', 'preHauler',
  'powerHauler', 'thoriumHauler', 'scout', 'explorer'];

function inList(list, v) {
  return list.indexOf(v) !== -1;
}

// Memory._monAcceptedLow = { [roomName]: 1 } marks a room as intentionally thin.
// Set via the monitorAcceptLow() console helper in main.js.
const LOW_STOCK_WINDOW = 2000;

let cachedLowFloor = null;
let floorRetryAt = -Infinity;

// Cached floor-park predicate (remoteMining.remoteFloorParked, falling back
// to remoteBudget.floorParked -- the predicate the remoteBuilder change in
// ship-b724 used). Caching the loaded function avoids a require() on every
// call; only a successful load is cached, so a missing module is retried on
// the next call instead of being pinned for 1000 ticks.
let cachedFloorParkedFn = null;

function floorParkedFn() {
  if (cachedFloorParkedFn) return cachedFloorParkedFn;
  try {
    const rm = require('remoteMining');
    if (rm && typeof rm.remoteFloorParked === 'function') {
      cachedFloorParkedFn = rm.remoteFloorParked;
      return cachedFloorParkedFn;
    }
  } catch (e) {}
  try {
    const rb = require('remoteBudget');
    if (rb && typeof rb.floorParked === 'function') {
      cachedFloorParkedFn = rb.floorParked;
      return cachedFloorParkedFn;
    }
  } catch (e) {}
  return null;
}

/**
 * Soft storage floor, owned by module.colonyProfile. Required lazily because
 * colonyProfile pulls in tools.profiler, which needs Game at load time.
 * Returns null when it cannot be loaded; callers skip the soft alert then.
 * A failed load is retried at most once every 1000 ticks, not on every call.
 */
function lowStockFloor() {
  if (cachedLowFloor > 0) return cachedLowFloor;
  if (Game.time < floorRetryAt) return null;
  floorRetryAt = Game.time + 1000;
  try {
    const floor = require('module.colonyProfile').LOW_STOCK_FLOOR;
    if (floor > 0) cachedLowFloor = floor;
  } catch (e) {
    return null;
  }
  return cachedLowFloor > 0 ? cachedLowFloor : null;
}

/** True when an operator marked this room as intentionally thin. */
function acceptedLow(name) {
  const bag = Memory._monAcceptedLow;
  return !!(bag && bag[name]);
}

function defaultDeps() {
  return {
    reserverBodies(dest, room) {
      try {
        const lvl = room && room.controller ? room.controller.level : 0;
        return require('remoteMining').reserverBodiesWanted(dest, lvl >= 7 ? 3 : 2);
      } catch (e) {
        return 1;
      }
    },
    reserverLead(dest, room, bodyLen) {
      try {
        return require('spawnCounts').replacementLeadTime('reserver', bodyLen, room && room.name, dest);
      } catch (e) {
        return 0;
      }
    },
    remoteBlocked(r) {
      const i = (global.INTEL || {})[r];
      return !!(i && ((i.invaderCore > Game.time) || i.towers || (i.invaderTTL > Game.time)));
    },
    remoteFloorParked(r) {
      const fn = floorParkedFn();
      if (!fn) return false;
      try {
        return !!fn(r);
      } catch (e) {
        return false;
      }
    },
    neighborThreat(room) {
      try {
        return !!require('spawnEssential').neighborDefenseThreat(room);
      } catch (e) {
        return true;
      }
    },
  };
}

function newCtx(now, deps) {
  if (!Memory._inv) Memory._inv = {};
  const inv = Memory._inv;
  if (!inv.f) inv.f = {};
  if (!inv.cs) inv.cs = {};
  if (!global._invHeap) global._invHeap = { pos: {}, haul: {}, lab: {}, deaths: [] };
  return {
    now: now,
    deps: deps || defaultDeps(),
    f: inv.f,
    cs: inv.cs,
    seen: {},
    heap: global._invHeap,
    intel: global.INTEL || {},
    c: {},
  };
}

function since(ctx, key) {
  if (ctx.f[key] === undefined) ctx.f[key] = ctx.now;
  ctx.seen[key] = true;
  return ctx.now - ctx.f[key];
}

function hit(ctx, key, name) {
  const b = ctx.c[key];
  b.n++;
  if (b.ex.length < 3) b.ex.push(String(name).slice(0, 24));
}

function roles(ctx, list) {
  let out = [];
  for (const r of list) {
    const b = ctx.byRole[r];
    if (b) out = out.concat(b);
  }
  return out;
}

function gather(ctx) {
  const M = Memory.creeps || {};
  ctx.byRole = {};
  ctx.creeps = [];
  for (const n in Game.creeps) {
    const m = M[n];
    if (!m) continue;
    const e = {c: Game.creeps[n], m: m, name: n};
    ctx.creeps.push(e);
    (ctx.byRole[m.role] || (ctx.byRole[m.role] = [])).push(e);
  }
  ctx.sites = [];
  for (const id in Game.constructionSites) ctx.sites.push(Game.constructionSites[id]);
  const mine = global.MY_ROOMS ||
    Object.keys(Game.rooms).filter(n => Game.rooms[n].controller && Game.rooms[n].controller.my);
  ctx.rooms = [];
  ctx.mine = {};
  for (const n of mine) {
    const r = typeof n === 'string' ? Game.rooms[n] : n;
    if (!r) continue;
    ctx.rooms.push(r);
    ctx.mine[r.name] = true;
  }
}

function threatened(ctx, name) {
  const room = Game.rooms[name];
  const info = ctx.intel[name];
  if (info && info.threatLevel) return true;
  if (room && room.hostileCreeps && room.hostileCreeps.length) return true;
  return ctx.deps.neighborThreat(room);
}

function workParts(c) {
  if (typeof c.getActiveBodyparts === 'function') return c.getActiveBodyparts(WORK);
  return (c.body || []).filter(p => p.type === WORK).length;
}

function remoteRooms(ctx) {
  const out = {};
  const targets = global.ROOM_REMOTE_TARGETS || {};
  for (const room of ctx.rooms) {
    for (const t of targets[room.name] || []) if (t && t.room) out[t.room] = true;
  }
  if (ctx.heap.coreRoomsAt === undefined || ctx.now - ctx.heap.coreRoomsAt >= 1000) {
    const cores = [];
    for (const r in ctx.intel) {
      const i = ctx.intel[r];
      if (i && i.invaderCore > ctx.now && i.remoteRoom) cores.push(r);
    }
    ctx.heap.coreRooms = cores;
    ctx.heap.coreRoomsAt = ctx.now;
  }
  for (const r of ctx.heap.coreRooms) out[r] = true;
  return Object.keys(out);
}

function countRh(ctx) {
  const groups = {};
  for (const e of ctx.byRole.remoteHarvester || []) {
    const m = e.m;
    if (!(e.c.spawning || e.c.ticksToLive > 300)) continue;
    const k = m.colony + '|' + m.assignment;
    groups[k] = (groups[k] || 0) + 1;
  }
  for (const k in groups) {
    if (groups[k] < 2) continue;
    const p = k.split('|');
    hit(ctx, 'rh', String(p[1]).slice(-4) + '@' + p[0]);
  }
}

// Two reservers on one destination are allowed when the second is the keep-up
// body from the shared helper, or when the older body is inside the replacement
// window (its TTL is at most travel + spawn + margin). Anything else flags.
function reserverOverlap(ctx, room, list, dest) {
  const live = [];
  for (const e of list) live.push({ttl: e.c.spawning ? Infinity : (e.c.ticksToLive || 0), e: e});
  if (live.length < 2) return false;
  live.sort((a, b) => a.ttl - b.ttl);
  const allowed = Math.max(1, ctx.deps.reserverBodies ? (ctx.deps.reserverBodies(dest, room) || 0) : 1);
  if (live.length <= allowed) return false;
  if (live.length === 2 && allowed === 1 && ctx.deps.reserverLead) {
    const body = live[0].e.c.body || [];
    const lead = ctx.deps.reserverLead(dest, room, body.length);
    if (live[0].ttl <= lead) return false;
  }
  return true;
}

function countRo(ctx) {
  const t = {};
  for (const e of roles(ctx, ['stationaryHarvester', 'mineralHarvester', 'hubManager', 'reserver'])) {
    const m = e.m;
    if (!m.colony) continue;
    const o = t[m.colony] || (t[m.colony] = { sh: 0, mh: 0, hm: 0, rs: {} });
    if (m.role === 'stationaryHarvester' && (e.c.spawning || e.c.ticksToLive > 200)) o.sh++;
    else if (m.role === 'mineralHarvester') o.mh++;
    else if (m.role === 'hubManager') o.hm++;
    else if (m.role === 'reserver' && m.destination) {
      (o.rs[m.destination] || (o.rs[m.destination] = [])).push(e);
    }
  }
  for (const room of ctx.rooms) {
    const o = t[room.name];
    if (!o) continue;
    const srcs = room.sources || (ctx.intel[room.name] && ctx.intel[room.name].sources);
    const ns = !srcs ? null : (srcs.length !== undefined ? srcs.length : Object.keys(srcs).length);
    if (ns !== null && o.sh > ns) hit(ctx, 'ro', room.name + ':stationaryHarvester');
    if (o.mh > 1) hit(ctx, 'ro', room.name + ':mineralHarvester');
    if (o.hm > 1) hit(ctx, 'ro', room.name + ':hubManager');
    for (const d in o.rs) {
      if (reserverOverlap(ctx, room, o.rs[d], d)) hit(ctx, 'ro', room.name + ':reserver');
    }
  }
}

function countDi(ctx) {
  for (const e of ctx.byRole.defender || []) {
    const m = e.m;
    if (m.operation) continue;
    const rn = e.c.room ? e.c.room.name : m.colony;
    if (!threatened(ctx, rn) && since(ctx, 'di:' + e.name) >= 300) hit(ctx, 'di', e.name);
  }
}

function countHi(ctx) {
  const old = ctx.heap.haul || {};
  const next = {};
  ctx.heap.haul = next;
  for (const e of roles(ctx, ['hauler', 'preHauler'])) {
    const c = e.c;
    const m = e.m;
    if (c.spawning) continue;
    const tgt = m.energyDestination || m.storageDestination;
    const res = typeof RESOURCE_ENERGY !== 'undefined' ? RESOURCE_ENERGY : 'energy';
    const used = (c.store && c.store[res]) || 0;
    const prev = old[e.name];
    next[e.name] = { tgt: tgt, used: used };
    const stuck = !tgt || (!!prev && prev.tgt === tgt && prev.used === used);
    if (stuck && since(ctx, 'hi:' + e.name) >= 50) hit(ctx, 'hi', e.name);
  }
}

function countHw(ctx) {
  for (const e of ctx.byRole.stationaryHarvester || []) {
    if (e.c.spawning) continue;
    const col = Game.rooms[e.m.colony];
    if (col && col.energyCapacityAvailable >= 800 && workParts(e.c) < 5) hit(ctx, 'hw', e.name);
  }
}

function countRb(ctx) {
  const busy = {};
  for (const e of roles(ctx, COMBAT)) {
    if (e.m.destination) busy[e.m.destination] = true;
  }
  for (const r of remoteRooms(ctx)) {
    if (!ctx.deps.remoteBlocked(r)) continue;
    if (since(ctx, 'rb:' + r) >= 1000 && !busy[r]) hit(ctx, 'rb', r);
  }
}

// Construction drone (constructionWork) only builds these types regardless of energy.
// Everything else it builds (nuker, observer, ...) waits behind the misc energy gate.
const CS_UNGATED_TYPES = ['spawn', 'extension', 'storage', 'extractor', 'terminal', 'container', 'link',
  'lab', 'factory', 'powerSpawn', 'tower', 'road', 'rampart', 'constructedWall'];
// Mirrors ENERGY_ACCRUAL_FLOOR in modules/spawning/spawnFlow.js.
const CS_ENERGY_ACCRUAL_FLOOR = 10;

/** True when an owned room's drone will not build misc sites (nuker, observer) right now. */
function miscGateClosed(room) {
  if (!room || !room.controller || !room.controller.my) return false;
  const trend = (room.energyInfo && room.energyInfo.trend) || 0;
  const spareIncome = (room.energyInfo && room.energyInfo.spareIncome) || 0;
  return !(spareIncome >= CS_ENERGY_ACCRUAL_FLOOR
    && (room.energyState >= 3 || (room.energyState >= 1 && trend >= 0)));
}

/** A gated misc site is intentionally not being built, so it must not age the cs freeze clock. */
function gatedMiscSite(s, closed) {
  if (!s.structureType || inList(CS_UNGATED_TYPES, s.structureType)) return false;
  const rn = s.pos.roomName;
  if (closed[rn] === undefined) closed[rn] = miscGateClosed(Game.rooms[rn]);
  return closed[rn];
}

function countCs(ctx) {
  // A room can only build if a builder-class creep is assigned to it or physically in it.
  const assigned = {};
  const present = {};
  for (const e of roles(ctx, ['remoteBuilder', 'roadBuilder', 'drone'])) {
    const dest = e.m.destination || e.m.colony;
    if (dest) assigned[dest] = true;
    const siteRoom = e.m.sitePos && e.m.sitePos.roomName;
    if (siteRoom) assigned[siteRoom] = true;
    const roadRoom = e.m.other && e.m.other.roadRoom;
    if (roadRoom) assigned[roadRoom] = true;
    const here = e.c.pos ? e.c.pos.roomName : (e.c.room && e.c.room.name);
    if (here) present[here] = true;
  }
  const sums = {};
  const gateClosed = {};
  for (const s of ctx.sites) {
    const rn = s.pos.roomName;
    // Energy-gated misc sites in an owned room are skipped on purpose; do not count them.
    if (gatedMiscSite(s, gateClosed)) continue;
    sums[rn] = (sums[rn] || 0) + s.progress;
  }
  // Diagnostic only: rooms with stalled sites and no own creep present.
  const occupied = {};
  for (const e of ctx.creeps) {
    if (e.c.pos) occupied[e.c.pos.roomName] = true;
  }
  const noBuilder = [];
  const blocked = [];
  const stalled = [];
  const next = {};
  for (const rn in sums) {
    const prev = ctx.cs[rn];
    const hasBuilder = !!(assigned[rn] || present[rn]);
    // Idle (no alert clock) when no builder is assigned or present, or the
    // remote is floor-parked: building cannot happen there right now (e.g.
    // E34S16, a parked remote with a leftover container site and no builder
    // sent to it), so frozen progress is expected, not a fault.
    // Only consult the floor-park predicate when it can change the verdict:
    // a builder is assigned/present and the room is not owned. Calling it
    // for every site room (owned rooms and no-builder rooms included) every
    // 100 ticks is pure CPU -- the bucket drain behind the ship-b724
    // rollback -- with no effect on the outcome, since those rooms are
    // already idle or cannot be floor-parked remotes. A non-parked room
    // with an assigned/present builder and no progress for 2000 ticks
    // still alerts below, so a genuine stall is not hidden.
    const vis = (typeof Game !== 'undefined' && Game.rooms) ? Game.rooms[rn] : null;
    const owned = !!(vis && vis.controller && vis.controller.my);
    const parked = hasBuilder && !owned
      && !!(ctx.deps.remoteFloorParked && ctx.deps.remoteFloorParked(rn));
    const idle = !hasBuilder || parked;
    let sinceTick = ctx.now;
    if (!idle && prev && prev[0] === sums[rn]) sinceTick = prev[1];
    next[rn] = [sums[rn], sinceTick];
    if (ctx.now - sinceTick >= 2000) {
      hit(ctx, 'cs', rn);
      stalled.push(rn);
      if (!occupied[rn]) noBuilder.push(rn);
      else if (present[rn]) blocked.push(rn);
    }
  }
  ctx.cs = next;
  Memory._inv.cs = next;
  // Diagnostic only. stalled = every alerting room; noBuilder = no own creep in the room;
  // blocked = a builder is in the room but progress is stuck. Nothing here exempts a room.
  global._invCsDiag = { t: ctx.now, stalled: stalled, noBuilder: noBuilder, blocked: blocked };
}

function countFr(ctx) {
  for (const e of roles(ctx, ECON)) {
    const m = e.m;
    if (m.operation || !m.colony || !e.c.pos) continue;
    if (Game.map.getRoomLinearDistance(e.c.pos.roomName, m.colony) > 5) hit(ctx, 'fr', e.name);
  }
}

function countSp(ctx) {
  const queues = global.CREEP_QUEUES || {};
  for (const id in Game.spawns) {
    const sp = Game.spawns[id];
    const q = queues[sp.room.name];
    if (!ctx.mine[sp.room.name] || sp.spawning || !q || !Object.keys(q).length) continue;
    if (since(ctx, 'sp:' + sp.id) >= 300) hit(ctx, 'sp', sp.name);
  }
}

function countLo(ctx) {
  for (const room of ctx.rooms) {
    const low = room.energyAvailable < 0.5 * room.energyCapacityAvailable;
    if (low && since(ctx, 'lo:' + room.name) >= 300) hit(ctx, 'lo', room.name);
  }
}
function countSt(ctx) {
  const prevPos = ctx.heap.pos || {};
  const nextPos = {};
  ctx.heap.pos = nextPos;
  for (const e of roles(ctx, MOVERS)) {
    const c = e.c;
    const key = c.pos.x + ',' + c.pos.y + ',' + c.pos.roomName;
    nextPos[e.name] = key;
    if (c.spawning || c.fatigue !== 0 || prevPos[e.name] !== key) continue;
    if (since(ctx, 'st:' + e.name + ':' + key) >= 50) hit(ctx, 'st', e.name);
  }
}
function countLb(ctx) {
  for (const room of ctx.rooms) {
    const mem = room.memory || {};
    const boost = mem.producingBoost;
    if (!boost || mem.labProductionPaused) continue;
    const w = mem.labProductionWaiting;
    if (w && w.until > ctx.now) continue;
    let total = (room.storage && room.storage.store[boost]) || 0;
    total += (room.terminal && room.terminal.store[boost]) || 0;
    for (const lab of room.labs || []) total += (lab.store && lab.store[boost]) || 0;
    const prev = ctx.heap.lab[room.name];
    ctx.heap.lab[room.name] = total;
    if (prev !== total) continue;
    if (since(ctx, 'lb:' + room.name + ':' + total) >= 500) hit(ctx, 'lb', room.name);
  }
}
function countFu(ctx) {
  for (const room of ctx.rooms) {
    const stores = [['storage', room.storage], ['terminal', room.terminal]];
    for (const p of stores) {
      const s = p[1];
      if (s && s.store.getUsedCapacity() > 0.95 * s.store.getCapacity()) {
        hit(ctx, 'fu', room.name + ':' + p[0]);
      }
    }
  }
}
function countTw(ctx) {
  for (const room of ctx.rooms) {
    if (room.hostileCreeps && room.hostileCreeps.length) continue;
    for (const t of room.towers || []) {
      if (!t.my) continue;
      const cap = t.store ? t.store.getCapacity(RESOURCE_ENERGY) : t.energyCapacity;
      const en = t.store ? t.store[RESOURCE_ENERGY] : t.energy;
      if (en < 0.5 * cap) {
        hit(ctx, 'tw', room.name);
        break;
      }
    }
  }
}
function countCt(ctx) {
  const dg = global.CONTROLLER_DOWNGRADE || {};
  const upgraded = {};
  for (const e of ctx.byRole.upgrader || []) {
    if (e.m.colony) upgraded[e.m.colony] = true;
  }
  for (const room of ctx.rooms) {
    const ctl = room.controller;
    if (!ctl || !ctl.my) continue;
    const low = ctl.ticksToDowngrade < 0.5 * dg[ctl.level];
    const idle = ctl.level < 8 && !upgraded[room.name];
    if (low || idle) hit(ctx, 'ct', room.name);
  }
}
function countRs(ctx) {
  const targets = global.ROOM_REMOTE_TARGETS || {};
  const seen = {};
  for (const room of ctx.rooms) {
    for (const t of targets[room.name] || []) {
      const r = t && t.room;
      if (!r || seen[r]) continue;
      seen[r] = true;
      if (typeof global.isSourceKeeperRoomName === 'function' && global.isSourceKeeperRoomName(r)) continue;
      const vis = Game.rooms[r];
      if (vis) {
        const ctl = vis.controller;
        if (!ctl) continue;
        const res = ctl.reservation;
        if (!res || res.username !== global.MY_USERNAME || res.ticksToEnd < 1000) hit(ctx, 'rs', r);
        continue;
      }
      const info = ctx.intel[r];
      if (!info || (info.reservation === undefined && info.reservationExpires === undefined)) continue;
      if (!info.reservation || info.reservation !== global.MY_USERNAME) {
        hit(ctx, 'rs', r);
      } else if (info.reservationExpires !== undefined && info.reservationExpires - ctx.now < 1000) {
        hit(ctx, 'rs', r);
      }
    }
  }
}
function countDw(ctx) {
  const keep = ctx.heap.deaths.filter(d => ctx.now - d.t <= 1500);
  ctx.heap.deaths = keep;
  for (const d of keep) hit(ctx, 'dw', d.n);
}

// Soft storage alert. Clears by itself: when energy recovers the condition is
// false, the key is not seen this tick, and prune() drops its timer.
function countSl(ctx) {
  for (const room of ctx.rooms) {
    if (!room.controller || room.controller.level < 7 || acceptedLow(room.name)) continue;
    const st = room.storage;
    const term = room.terminal;
    const en = ((st && st.store && st.store[ENERGY]) || 0) + ((term && term.store && term.store[ENERGY]) || 0);
    const floor = lowStockFloor();
    if (!(floor > 0) || en >= floor) continue;
    if (since(ctx, 'sl:' + room.name) >= LOW_STOCK_WINDOW) hit(ctx, 'sl', room.name);
  }
}

const COUNTERS = [countRh, countRo, countDi, countHi, countHw, countRb, countCs, countFr, countSp,
  countLo, countSt, countLb, countFu, countTw, countCt, countRs, countDw, countSl];

function prune(ctx) {
  for (const k in ctx.f) {
    if (!ctx.seen[k]) delete ctx.f[k];
  }
}

function collect(now, deps) {
  const ctx = newCtx(now, deps);
  for (const k of KEYS) ctx.c[k] = { n: 0, ex: [] };
  gather(ctx);
  // Per-counter CPU stays on the heap (global._invCpu) for console checks.
  const cb = {};
  let tc = Game.cpu.getUsed();
  for (let i = 0; i < COUNTERS.length; i++) {
    COUNTERS[i](ctx);
    const tn = Game.cpu.getUsed();
    cb[KEYS[i]] = Math.round((tn - tc) * 100) / 100;
    tc = tn;
  }
  global._invCpu = cb;
  const c = {};
  for (const k of KEYS) c[k] = [ctx.c[k].n].concat(ctx.c[k].ex);
  prune(ctx);
  return { t: now, c: c };
}

function run(opts) {
  if (!(opts && opts.force) && Game.time % 100 !== 61) return null;
  if (!(opts && opts.force) && !scheduler.optionalAllowed()) return null;
  const t0 = Game.cpu.getUsed();
  let result;
  try {
    result = collect(Game.time, opts && opts.deps);
  } catch (e) {
    if (typeof log !== 'undefined') log.e('invariants: ' + (e && e.message || e));
    return null;
  }
  result.cpu = Math.round((Game.cpu.getUsed() - t0) * 100) / 100;
  global._invLast = result;
  return result;
}

function latest() {
  return global._invLast || null;
}

function noteDeath(name, mem) {
  if (!mem || !mem._eb) return;
  // Set by module.lowPower.js parkCreep when a net-parked, empty remote creep is
  // recycled on purpose. That death is expected, so it is not counted as a waste.
  if (mem._parkRecycle) return;
  const longLife = ['reserver', 'claimer', 'reactorClaimer'];
  const noDw = ['attacker', 'defender', 'longbow', 'SKAttacker', 'invaderKillerSk', 'scout', 'explorer'];
  const now = Game.time;
  const life = inList(longLife, mem.role) ? 600 : 1500;
  if (!(now - mem._eb < 0.1 * life)) return;
  if (mem.operation || mem.military || inList(noDw, mem.role)) return;
  const room = (mem.lastPos && mem.lastPos.roomName) || mem.colony;
  const info = global.INTEL && global.INTEL[room];
  if (info && info.threatLevel) return;
  if (!global._invHeap) global._invHeap = { pos: {}, haul: {}, lab: {}, deaths: [] };
  const deaths = global._invHeap.deaths;
  if (deaths.length >= 50) return;
  deaths.push({ n: name, t: now });
}

module.exports = { run, collect, latest, noteDeath, KEYS, acceptedLow, lowStockFloor };
