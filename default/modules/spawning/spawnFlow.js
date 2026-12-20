/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Colony energy-flow helpers shared across spawn queue runners.
 */

/** Energy/tick we try to keep as net surplus even at energyState 3. */
const ENERGY_ACCRUAL_FLOOR = 10;
/** Home harvest below this fraction of pot still stresses a stocked room. */
const HOME_HARVEST_MISS = 0.85;

/**
 * Standing energy in the RCL8 controller link. A 1-WORK upgrader spends 1/tick;
 * the buffer has to clear the 200-energy link send minimum or the refill never
 * qualifies and the controller downgrades on a full storage.
 */
const RCL8_CONTROLLER_LINK_TARGET = 400;
const RCL8_CONTROLLER_LINK_MIN = 100;

/** Controller-link WORK feed while RCL 7 and the room is below target. */
const UPGRADER_FEED_WORK_POOR = 5;
const UPGRADER_FEED_WORK_RECOVERING = 12;

/**
 * WORK the controller link will actually feed. Undefined = no cap (RCL8,
 * RCL<7, funnel, or liquid grade 2+). Matches scaledControllerTarget in
 * linkController. RCL7 keeps the 5/12W throttle so the RCL8 stockpile
 * can actually form; pre-RCL7 sizes from upgradeAccrualFloor instead.
 * The empire governor does not change this cap.
 */
function upgraderFeedWorkCap(room) {
    const rcl = (room && room.controller && room.controller.level) || (room && room.level) || 0;
    if (rcl >= 8 || rcl < 7) return;
    try {
        if (require('module.colonyProfile').isFunnelRoom(room)) return;
    } catch (e) { /* colonyProfile optional at boot */
    }
    try {
        if (require('module.energyGovernor').roomInEnergyRecovery(room)) return 1;
    } catch (e) { /* governor optional */
    }
    const state = usableEnergyState(room);
    if (state <= 0) return UPGRADER_FEED_WORK_POOR;
    if (state === 1) return UPGRADER_FEED_WORK_RECOVERING;
}

/**
 * Spare/trend stress only when the room cannot afford its economy. Stocked
 * rooms spending surplus (factory, repair, haulers) are not stressed; a
 * stocked room whose home sources sit idle still is.
 */
function isFlowStressed(room, spareIncome, trend, homeSnap) {
    if (!(spareIncome < ENERGY_ACCRUAL_FLOOR || trend < -2)) return false;
    if (usableEnergyState(room) < 2) return true;
    if (!homeSnap || !(homeSnap.harvestPot >= 10)) return false;
    return homeSnap.income < homeSnap.harvestPot * HOME_HARVEST_MISS
        || (homeSnap.idleSources || 0) >= 1;
}

/** Per-tick energy state cached by Colony before spawn queues run. */
function spawnEnergyState(room) {
    if (room && room._spawnEnergyState !== undefined) return room._spawnEnergyState;
    return room ? room.energyState : 0;
}

/** Raw warehouse energy and the liquid operating target. */
function roomRawAndTarget(room) {
    let target = 0;
    try {
        target = require('module.colonyProfile').rawEnergyTarget(room) || 0;
    } catch (e) {
        target = 0;
    }
    let raw = 0;
    if (room && room._rawEnergyTick === Game.time && room._rawEnergy != null) {
        raw = room._rawEnergy;
    } else if (room) {
        try {
            raw = require('termKeep').warehouseAmount(room, RESOURCE_ENERGY) || 0;
        } catch (e) {
            raw = 0;
        }
    }
    return {raw: raw, target: target};
}

function sharpLiquidGrade(raw, target) {
    if (!(target > 0)) return 2;
    if (raw > target * 1.5) return 3;
    if (raw >= target) return 2;
    if (raw > target * 0.5) return 1;
    return 0;
}

/**
 * Energy the room can spend. Storage rooms score raw energy against the
 * liquid operating target — energyState counts batteries, so bodies stay full
 * while the spawn cannot pay for them. Grades stick across a dead-band so
 * one terminal send cannot drop the room a step. Pre-storage rooms still
 * use spawn fill.
 */
function usableEnergyState(room) {
    if (!room) return 0;
    if (room._usableEnergyTick === Game.time) return room._usableEnergyState;
    let state;
    if (!room.storage && !room.terminal) {
        state = spawnEnergyState(room) || 0;
    } else {
        const measured = roomRawAndTarget(room);
        try {
            state = require('module.energyGovernor').stepSpendGrade(
                room._spendGradePrev, measured.raw, measured.target
            );
        } catch (e) {
            state = sharpLiquidGrade(measured.raw, measured.target);
        }
        room._spendGradePrev = state;
    }
    room._usableEnergyTick = Game.time;
    room._usableEnergyState = state;
    return state;
}

/**
 * One liquid view for donate, request, funnel, and burn gates.
 * energyState is not consulted. The donate and request latches live on the
 * room heap and survive the ticks of a terminal cooldown.
 */
function liquidSpend(room) {
    const empty = {grade: 0, raw: 0, target: 0, donate: false, want: false};
    if (!room) return empty;
    if (typeof Game !== 'undefined' && room._liquidSpendTick === Game.time && room._liquidSpend) {
        return room._liquidSpend;
    }
    const grade = usableEnergyState(room);
    const measured = (room.storage || room.terminal) ? roomRawAndTarget(room) : {raw: 0, target: 0};
    let donate = false;
    let want = false;
    try {
        const gov = require('module.energyGovernor');
        donate = gov.stepDonate(room._donateOn === 1, measured.raw, measured.target);
        want = grade <= 0 || gov.stepWant(room._wantOn === 1, measured.raw, measured.target);
    } catch (e) {
        donate = grade >= 3;
        want = grade <= 0;
    }
    room._donateOn = donate ? 1 : 0;
    room._wantOn = want ? 1 : 0;
    const view = {
        grade: grade,
        raw: measured.raw,
        target: measured.target,
        donate: donate,
        want: want,
    };
    if (typeof Game !== 'undefined') {
        room._liquidSpendTick = Game.time;
        room._liquidSpend = view;
    }
    return view;
}

/**
 * Defense spending uses the better of liquid vs total wealth. energyState
 * counts batteries against the stockpile; usableEnergyState counts raw
 * against the operating buffer. Factory packing parks raw near that buffer
 * while batteries push wealth to surplus — walls need the surplus signal.
 * A high-raw room that has not packed yet is the opposite: liquid surplus,
 * wealth still below stockpile, and a 200k cap would leave paper ramparts.
 */
function barrierEnergyState(room) {
    return Math.max(spawnEnergyState(room) || 0, usableEnergyState(room) || 0);
}

function batteryEnergyEquiv(amount) {
    // Unpack yield (10 each). The 0.9×12 pack haircut made a battery look
    // like 10.8 energy and let packing inflate spendable wealth.
    let yieldPer = 10;
    try {
        yieldPer = require('module.energyGovernor').batteryUnpackYield();
    } catch (e) { /* 10 */
    }
    return Math.floor((amount || 0) * yieldPer);
}

function roomStockEnergy(room) {
    if (!room) return 0;
    if (room._stockEnergyTick === Game.time && room._stockEnergy != null) return room._stockEnergy;
    let raw;
    if (room._rawEnergyTick === Game.time && room._rawEnergy != null) raw = room._rawEnergy;
    else raw = (typeof room.rawEnergy === 'number') ? room.rawEnergy : 0;
    let batteries = 0;
    try {
        batteries = require('termKeep').warehouseAmount(room, RESOURCE_BATTERY) || 0;
    } catch (e) {
        const storeOf = (s) => (s && s.store && s.store[RESOURCE_BATTERY]) || 0;
        batteries = storeOf(room.storage) + storeOf(room.terminal) + storeOf(room.factory);
    }
    room._stockEnergyTick = Game.time;
    room._stockEnergy = raw + batteryEnergyEquiv(batteries);
    return room._stockEnergy;
}

function rampartHitsMax(rcl) {
    if (typeof RAMPART_HITS_MAX !== 'undefined' && RAMPART_HITS_MAX && RAMPART_HITS_MAX[rcl]) {
        return RAMPART_HITS_MAX[rcl];
    }
    return rcl >= 8 ? 300000000 : 30000000;
}

/**
 * RCL8 baseline rampart pump target (10M) for a room that is not spending
 * from a surplus. Below this, wallers drip at 2 WORK and the seal never
 * climbs. A peaceful room at or above it keeps one pumping waller.
 */
const RCL8_BARRIER_FLOOR = 10000000;

/** Rampart hits for each threat band (module.rampartThreat). Band 0 is the peaceful baseline. */
const RAMPART_THREAT_TARGET = [0, 30000000, 100000000];

/**
 * Threat floor for an RCL8 room. Reads the cached band only; the INTEL walk
 * runs on the waller cadence, not here.
 */
function threatBarrierFloor(room, exclude) {
    try {
        const rt = require('module.rampartThreat');
        const level = exclude
            ? rt.rampartThreatLevelExcluding(room, exclude)
            : rt.rampartThreatLevel(room);
        return RAMPART_THREAT_TARGET[level] || 0;
    } catch (e) {
        return 0;
    }
}

/** Pump cap for wallers/drones. Maintenance goes to hitsMax separately. */
function barrierHitsTarget(room, maintenance, options) {
    const rcl = (room && room.controller && room.controller.level != null)
        ? room.controller.level
        : ((room && room.level) || 0);
    const energyState = barrierEnergyState(room);
    if (rcl >= 8 && maintenance) return rampartHitsMax(rcl);
    let target;
    if (rcl >= 8) {
        if (energyState >= 3) {
            const stock = roomStockEnergy(room);
            if (stock >= 2000000) target = 50000000;
            else if (stock >= 1000000) target = 20000000;
            else target = 10000000;
        } else if (energyState >= 2) target = RCL8_BARRIER_FLOOR;
        else target = RCL8_BARRIER_FLOOR;
        // Threat band lifts the peaceful 10M baseline to 30M or 100M. Stock caps stay if higher.
        // The offensive gate may exclude the attack dest; wallers still use the cached band.
        const threatFloor = threatBarrierFloor(room, options && options.excludeThreatDests);
        if (threatFloor > target) target = threatFloor;
    } else {
        target = 100000;
        if (rcl >= 6) target = 5000000;
        if (energyState < 2) target = Math.min(target, 200000);
    }
    return raiseBarrierForSafeMode(room, target, rcl, energyState);
}

/**
 * Safe mode is free build time. Raise the rampart cap by the hits half the
 * surplus liquid energy can buy, spread across the seal. The operating
 * reserve stays put, and a hungry room (energy state under 2) does not raise.
 */
function raiseBarrierForSafeMode(room, base, rcl, energyState) {
    const ctrl = room && room.controller;
    if (!ctrl || !ctrl.my || !(ctrl.safeMode > 0) || energyState < 2) return base;
    let raw;
    if (room._rawEnergyTick === Game.time && room._rawEnergy != null) raw = room._rawEnergy;
    else if (typeof room.rawEnergy === 'number') raw = room.rawEnergy;
    else raw = roomStockEnergy(room);
    let reserve = 0;
    if (room._barrierReserveTick === Game.time && room._barrierReserve != null) {
        reserve = room._barrierReserve;
    } else {
        try {
            reserve = require('module.colonyProfile').rawEnergyTarget(room) || 0;
        } catch (e) {
            reserve = 0;
        }
        room._barrierReserveTick = Game.time;
        room._barrierReserve = reserve;
    }
    const surplus = raw - reserve;
    if (!(surplus >= 10000)) return base;
    const count = (room.barriers && room.barriers.length) || (room.ramparts && room.ramparts.length) || 0;
    if (!count) return base;
    const extra = Math.floor((surplus * 0.5) * 100 / count);
    if (extra <= 0) return base;
    const raised = base + extra;
    const max = rampartHitsMax(rcl);
    return raised < max ? raised : max;
}

// Breach evacuation already treats a nuke as 10M on the impact tile and 5M
// out to range 2. Repair uses the same numbers, plus a margin when more than
// one nuke covers the tile, and decay so the rampart is still there at impact.
const NUKE_STACK_MARGIN = 100000;
const PRESSURE_INTERVAL = 10;
const PRESSURE_IGNORE_UNDER = 300;
const PRESSURE_IGNORE_OVER = 1000000;
const PRESSURE_LAYER_HITS = 50000;
const PRESSURE_FORGET = 20000;
const NUKE_REDIRECT_ETA = 30000;

function breachNukeMath() {
    return require('module.breachEvac');
}

function rampartDecayUntil(eta) {
    if (!(eta > 0)) return 0;
    const amount = typeof RAMPART_DECAY_AMOUNT === 'number' ? RAMPART_DECAY_AMOUNT : 300;
    const time = typeof RAMPART_DECAY_TIME === 'number' ? RAMPART_DECAY_TIME : 100;
    if (!(time > 0)) return 0;
    return Math.floor(eta / time) * amount;
}

function roomNukeList(room) {
    if (!room || !room.memory || typeof room.memory.nuke !== 'number') return [];
    if (room._nukeList) return room._nukeList;
    if (room._nukes) return room._nukes;
    if (room.nukes && room.nukes.length) return room.nukes;
    return [];
}

/** Cache blast tiles for this tick. handleNukeAttack passes the list it already found. */
function noteNukeRepair(room, nukes) {
    if (!room) return null;
    const list = nukes || roomNukeList(room);
    room._nukeList = list;
    if (list && list.length) room._nukes = list;
    const map = Object.create(null);
    let eta = null;
    let tiles = 0;
    for (let i = 0; i < list.length; i++) {
        const nuke = list[i];
        const pos = nuke && (nuke.pos || nuke);
        if (!pos || pos.x == null || pos.y == null) continue;
        const land = nuke.timeToLand;
        if (typeof land === 'number' && (eta == null || land < eta)) eta = land;
        for (let dx = -2; dx <= 2; dx++) {
            for (let dy = -2; dy <= 2; dy++) {
                const x = pos.x + dx;
                const y = pos.y + dy;
                if (x < 0 || y < 0 || x > 49 || y > 49) continue;
                const range = Math.max(Math.abs(dx), Math.abs(dy));
                const key = x + ',' + y;
                let rec = map[key];
                if (!rec) {
                    rec = map[key] = [];
                    tiles++;
                }
                rec.push(range);
                // Decay has to last until the last nuke on this tile lands.
                if (typeof land === 'number' && (rec.eta == null || land > rec.eta)) rec.eta = land;
            }
        }
    }
    room._nukeTileTick = Game.time;
    room._nukeTileMap = map;
    room._nukeTileCount = tiles;
    room._nukeEta = eta == null ? 0 : eta;
    return map;
}

function nukeTileMap(room) {
    if (!room) return null;
    if (room._nukeTileTick === Game.time && room._nukeTileMap) return room._nukeTileMap;
    return noteNukeRepair(room, roomNukeList(room));
}

function clearNukeRepair(room) {
    if (!room) return;
    room._nukeList = [];
    room._nukeTileTick = Game.time;
    room._nukeTileMap = Object.create(null);
    room._nukeTileCount = 0;
    room._nukeEta = 0;
}

/**
 * Hits a rampart on this tile needs in order to be standing after the blast.
 * One nuke is 10M at range 0 and 5M at range 1–2. Stacked nukes add the
 * larger of 100k per extra nuke and 1% of the rampart's current hits.
 * Decay until impact is added on top so finishing early does not land short.
 */
function nukeHitsAt(room, pos, currentHits) {
    if (!room || !pos) return 0;
    const map = nukeTileMap(room);
    if (!map || !room._nukeTileCount) return 0;
    const ranges = map[pos.x + ',' + pos.y];
    if (!ranges) return 0;
    const math = breachNukeMath();
    const raw = math.stackedIncoming(ranges);
    if (!(raw > 0)) return 0;
    let n = 0;
    for (let i = 0; i < ranges.length; i++) {
        if (math.nukeIncoming(ranges[i]) > 0) n++;
    }
    let need = raw;
    if (n > 1) {
        const hits = currentHits > 0 ? currentHits : 0;
        const margin = Math.max(NUKE_STACK_MARGIN * (n - 1), Math.floor(hits * 0.01));
        need += margin;
    }
    const eta = ranges.eta != null ? ranges.eta : room._nukeEta;
    return need + rampartDecayUntil(eta);
}

function barrierHitsFor(room, maintenance, pos, currentHits) {
    const base = barrierHitsTarget(room, maintenance);
    const nuke = nukeHitsAt(room, pos, currentHits);
    return nuke > base ? nuke : base;
}

function nukeGap(room, structure) {
    if (!structure || !structure.pos) return 0;
    const need = nukeHitsAt(room, structure.pos, structure.hits);
    const gap = need - (structure.hits || 0);
    return gap > 0 ? gap : 0;
}

function nukeDefenseStatus(room) {
    const empty = {short: 0, eta: 0, worst: 0};
    if (!room || !room.memory || typeof room.memory.nuke !== 'number') return empty;
    const map = nukeTileMap(room);
    if (!map || !room._nukeTileCount) return empty;
    const ramparts = room.ramparts || [];
    let short = 0;
    let worst = 0;
    for (let i = 0; i < ramparts.length; i++) {
        const gap = nukeGap(room, ramparts[i]);
        if (!gap) continue;
        short++;
        if (gap > worst) worst = gap;
    }
    return {short, eta: room._nukeEta || room.memory.nuke || 0, worst};
}

/** Extra wallers while a blast tile is short. Null when the nuke is too far to spend on. */
function wallerNukePlan(short, eta, spendState) {
    if (!short || !(eta > 0) || eta > NUKE_REDIRECT_ETA) return null;
    let count = eta < 5000 ? 3 : 2;
    if (!(spendState >= 1)) count = 1;
    return {
        count,
        band: eta <= 10000 ? 'soon' : 'mid',
    };
}

function widestNukeGap(room, list) {
    if (!list || !list.length) return null;
    let best = null;
    let bestGap = 0;
    for (let i = 0; i < list.length; i++) {
        const gap = nukeGap(room, list[i]);
        if (gap > bestGap) {
            bestGap = gap;
            best = list[i];
        }
    }
    return best;
}

function pressureStore(room) {
    if (room && typeof global.roomHeap === 'function') return global.roomHeap(room.name);
    if (!room._pressureHeap) room._pressureHeap = {};
    return room._pressureHeap;
}

function prunePressure(room, now) {
    const mem = room.memory && room.memory._rp;
    if (!mem) return;
    for (const id in mem) {
        const rec = mem[id];
        if (!rec || now - rec[1] > PRESSURE_FORGET) delete mem[id];
    }
}

function refreshPressureBaseline(heap, room, now) {
    const ramparts = room.ramparts || [];
    const hits = Object.create(null);
    for (let i = 0; i < ramparts.length; i++) {
        const rampart = ramparts[i];
        if (rampart && rampart.id) hits[rampart.id] = rampart.hits || 0;
    }
    heap._rpHits = hits;
    heap._rpAt = now;
}

/**
 * While hostiles are in the room, add hits lost on each rampart.
 * Decay-sized drops and nuke-sized drops are ignored. Crossing 50k
 * returns that rampart once, until markPressurePlaced.
 * Sampled every 10 ticks. The hit snapshot stays on the room heap.
 * `lingering` is the decayed threat. While it is above 0 and the room is
 * empty, the baseline is refreshed and not wiped.
 */
function noteRampartPressure(room, lingering) {
    const place = [];
    if (!room) return place;
    const heap = pressureStore(room);
    const hostiles = room.hostileCreeps;
    const now = typeof Game !== 'undefined' ? Game.time : 0;
    if (!hostiles || !hostiles.length) {
        // Decayed threat means the fight is not over. Keep the baseline so the
        // next sighting continues the same sample, and follow decay so a long
        // tail is not stored as dig damage. Drop it when the line reaches 0.
        if (lingering > 0) {
            if (!(heap._rpAt && now - heap._rpAt < PRESSURE_INTERVAL)) {
                refreshPressureBaseline(heap, room, now);
            }
            return place;
        }
        if (heap._rpHits) {
            delete heap._rpHits;
            delete heap._rpAt;
            prunePressure(room, now);
        }
        return place;
    }
    if (heap._rpAt && now - heap._rpAt < PRESSURE_INTERVAL) return place;
    const prev = heap._rpHits;
    const ramparts = room.ramparts || [];
    const hits = Object.create(null);
    let mem = room.memory && room.memory._rp;
    for (let i = 0; i < ramparts.length; i++) {
        const rampart = ramparts[i];
        if (!rampart || !rampart.id) continue;
        const h = rampart.hits || 0;
        hits[rampart.id] = h;
        if (!prev || prev[rampart.id] == null) continue;
        const delta = prev[rampart.id] - h;
        if (delta <= PRESSURE_IGNORE_UNDER || delta >= PRESSURE_IGNORE_OVER) continue;
        if (!room.memory) continue;
        if (!mem) mem = room.memory._rp = {};
        const rec = mem[rampart.id] || (mem[rampart.id] = [0, now, 0]);
        rec[0] += delta;
        rec[1] = now;
        if (rec[0] > PRESSURE_LAYER_HITS && !rec[2]) place.push(rampart);
    }
    heap._rpHits = hits;
    heap._rpAt = now;
    if (mem) prunePressure(room, now);
    return place;
}

function pressureDamage(room, id) {
    const mem = room && room.memory && room.memory._rp;
    const rec = mem && id && mem[id];
    return rec ? rec[0] || 0 : 0;
}

function hasRampartPressure(room) {
    const mem = room && room.memory && room.memory._rp;
    if (!mem) return false;
    for (const id in mem) return true;
    return false;
}

function markPressurePlaced(room, id) {
    const mem = room && room.memory && room.memory._rp;
    const rec = mem && mem[id];
    if (rec) rec[2] = 1;
}

function towerPowerAtRange(range) {
    const power = typeof TOWER_POWER_ATTACK === 'number' ? TOWER_POWER_ATTACK : 600;
    const optimal = typeof TOWER_OPTIMAL_RANGE === 'number' ? TOWER_OPTIMAL_RANGE : 5;
    const falloffRange = typeof TOWER_FALLOFF_RANGE === 'number' ? TOWER_FALLOFF_RANGE : 20;
    const falloff = typeof TOWER_FALLOFF === 'number' ? TOWER_FALLOFF : 0.75;
    if (range <= optimal) return power;
    if (range >= falloffRange) return Math.round(power * (1 - falloff));
    const span = falloffRange - optimal || 1;
    return Math.round(power * (1 - falloff * ((range - optimal) / span)));
}

function towerCoverage(room, pos) {
    const towers = room && room.towers;
    if (!towers || !towers.length || !pos) return 1;
    let total = 0;
    let live = 0;
    const power = typeof TOWER_POWER_ATTACK === 'number' ? TOWER_POWER_ATTACK : 600;
    for (let i = 0; i < towers.length; i++) {
        const tower = towers[i];
        if (!tower || !tower.pos || typeof tower.pos.getRangeTo !== 'function') continue;
        if (tower.isActive && !tower.isActive()) continue;
        live++;
        total += towerPowerAtRange(tower.pos.getRangeTo(pos));
    }
    if (!live || !power) return 1;
    return total / (live * power);
}

/**
 * Coverage score for a candidate tower hub: summed tower damage over the
 * seal's perimeter spots and exit-adjacent tiles. Each spot uses the same
 * range falloff as towerPowerAtRange. One pass per commit: every
 * (tower, spot) pair is evaluated once, with no per-tile flood. The result
 * is cached on the room keyed by layout and seal key, so it is not
 * recomputed each tick.
 */
function towerHubCoverageScore(room, towerPositions, spots, layoutKey, sealKey) {
    if (!room || !towerPositions || !towerPositions.length || !spots || !spots.length) return 0;
    const key = (layoutKey || '') + '|' + (sealKey || '');
    const heap = (typeof global.roomHeap === 'function' && room.name) ? global.roomHeap(room.name) : room;
    if (heap._towerHubScoreKey === key && heap._towerHubScore != null) return heap._towerHubScore;
    let total = 0;
    for (let i = 0; i < spots.length; i++) {
        const spot = spots[i];
        if (!spot) continue;
        for (let t = 0; t < towerPositions.length; t++) {
            const tp = towerPositions[t];
            if (!tp) continue;
            const range = Math.max(Math.abs(tp.x - spot.x), Math.abs(tp.y - spot.y));
            total += towerPowerAtRange(range);
        }
    }
    heap._towerHubScoreKey = key;
    heap._towerHubScore = total;
    return total;
}

function edgeDistance(pos) {
    if (!pos) return 99;
    const x = pos.x < 49 - pos.x ? pos.x : 49 - pos.x;
    const y = pos.y < 49 - pos.y ? pos.y : 49 - pos.y;
    return x < y ? x : y;
}

function exitNearLookup(room) {
    if (!room) return null;
    if (room._exitNear) return room._exitNear;
    const heap = (typeof global.roomHeap === 'function' && room.name) ? global.roomHeap(room.name) : null;
    if (heap && heap._exitNear) return heap._exitNear;
    let tiles = room.exitTiles;
    if (!tiles && typeof room.find === 'function') {
        const findExit = typeof FIND_EXIT !== 'undefined' ? FIND_EXIT : 10;
        try {
            tiles = room.find(findExit);
        } catch (e) {
            tiles = null;
        }
    }
    if (!tiles) return null;
    const set = Object.create(null);
    for (let i = 0; i < tiles.length; i++) {
        const tile = tiles[i];
        if (!tile) continue;
        for (let dx = -4; dx <= 4; dx++) {
            for (let dy = -4; dy <= 4; dy++) {
                if (Math.max(Math.abs(dx), Math.abs(dy)) > 4) continue;
                const x = tile.x + dx;
                const y = tile.y + dy;
                if (x < 0 || y < 0 || x > 49 || y > 49) continue;
                set[x + ',' + y] = 1;
            }
        }
    }
    if (heap) heap._exitNear = set;
    else room._exitNear = set;
    return set;
}

function tileNearExit(room, pos) {
    if (!pos) return false;
    const set = exitNearLookup(room);
    if (set) return !!set[pos.x + ',' + pos.y];
    return edgeDistance(pos) <= 4;
}

/**
 * Lower is repaired first. Below the safe floor, real hits win so a paper
 * rampart is not skipped for a bonus. Above it, dug tiles, weak tower
 * coverage, and tiles by an exit sort ahead of a quiet barrier with the
 * same hits.
 */
function pressureAdjustedHits(room, structure) {
    const hits = (structure && structure.hits) || 0;
    const floor = typeof SAFE_RAMPART_HITS === 'number' ? SAFE_RAMPART_HITS : 10000;
    if (!structure || hits < floor) return hits;
    let bonus = 0;
    const dug = pressureDamage(room, structure.id);
    if (dug > 0) bonus += dug < 200000 ? dug : 200000;
    const rampartType = typeof STRUCTURE_RAMPART === 'string' ? STRUCTURE_RAMPART : 'rampart';
    if (structure.pos && structure.structureType === rampartType) {
        const cov = towerCoverage(room, structure.pos);
        if (cov < 0.55) bonus += Math.round((0.55 - cov) * 160000);
        if (tileNearExit(room, structure.pos)) bonus += 25000;
    }
    return hits - bonus;
}

function lowestAdjusted(room, list) {
    if (!list || !list.length) return null;
    let best = null;
    let bestScore = Infinity;
    for (let i = 0; i < list.length; i++) {
        const score = pressureAdjustedHits(room, list[i]);
        if (score < bestScore) {
            bestScore = score;
            best = list[i];
        }
    }
    return best;
}

/** Rampart hits added per repair chunk while a hungry RCL8 room is energy-poor. */
const HUNGRY_POOR_WALL_CHUNK = 50000;

/** Below the RCL8 floor with no live waller, queue the waller just behind drones. Never lowers an already-better (smaller) priority. */
function hungryWallerPriority(basePriority, hungry, liveWallers) {
    if (!hungry || liveWallers > 0) return basePriority;
    const urgent = PRIORITIES.drone + 1;
    return basePriority < urgent ? basePriority : urgent;
}

/** Lowest-hits rampart in list (STRUCTURE_RAMPART only). Prefer ones not in claimed (a Set of ids, may be null) or equal to myId; if all are claimed use all ramparts. Return null when there are no ramparts. Ties: first in list. */
function pickLowestRampart(list, claimed, myId) {
    if (!list || !list.length) return null;
    let open = null;
    let openHits = Infinity;
    let any = null;
    let anyHits = Infinity;
    for (let i = 0; i < list.length; i++) {
        const s = list[i];
        if (!s || s.structureType !== STRUCTURE_RAMPART) continue;
        const h = s.hits || 0;
        if (h < anyHits) {
            any = s;
            anyHits = h;
        }
        const free = !claimed || !claimed.has(s.id) || s.id === myId;
        if (free && h < openHits) {
            open = s;
            openHits = h;
        }
    }
    return open || any;
}

function roomAnchorXY(room) {
    const spot = (room && room.storage && room.storage.pos)
        || (room && room.spawns && room.spawns[0] && room.spawns[0].pos)
        || (room && room.controller && room.controller.pos);
    if (spot && spot.x != null) return {x: spot.x, y: spot.y};
    return {x: 25, y: 25};
}

function chebyshevTo(x, y, ax, ay) {
    return Math.max(Math.abs(x - ax), Math.abs(y - ay));
}

/** One buildable step closer to the anchor. The direct step is tried first. */
function innerRampartTile(x, y, anchorX, anchorY, blocked) {
    const here = chebyshevTo(x, y, anchorX, anchorY);
    if (!here) return null;
    const sx = anchorX === x ? 0 : (anchorX > x ? 1 : -1);
    const sy = anchorY === y ? 0 : (anchorY > y ? 1 : -1);
    const steps = [[sx, sy]];
    if (sx && sy) {
        steps.push([sx, 0]);
        steps.push([0, sy]);
    }
    for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
            if (!dx && !dy) continue;
            steps.push([dx, dy]);
        }
    }
    const seen = Object.create(null);
    for (let i = 0; i < steps.length; i++) {
        const nx = x + steps[i][0];
        const ny = y + steps[i][1];
        const key = nx + ',' + ny;
        if (seen[key]) continue;
        seen[key] = 1;
        if (nx < 1 || nx > 48 || ny < 1 || ny > 48) continue;
        if (chebyshevTo(nx, ny, anchorX, anchorY) >= here) continue;
        if (blocked && blocked(nx, ny)) continue;
        return {x: nx, y: ny};
    }
    return null;
}

function getFlowContext(room) {
    const energyInfo = room.energyInfo;
    const trend = (energyInfo && energyInfo.trend) || 0;
    const spareIncome = (energyInfo && energyInfo.spareIncome) || 0;
    const flowSpare = (energyInfo && typeof energyInfo.flowSpare === 'number')
        ? energyInfo.flowSpare
        : spareIncome + ((energyInfo && energyInfo.militarySpawnExpense) || 0);
    const flowStressed = energyInfo && typeof energyInfo.flowStressed === 'boolean'
        ? energyInfo.flowStressed
        : isFlowStressed(room, spareIncome, trend);
    return {
        energyInfo,
        trend,
        spareIncome,
        flowSpare,
        trendOk: trend >= -2,
        flowHealthy: trend >= 0,
        flowStressed,
    };
}

/**
 * WORK on the single RCL8 upgrader. Downgrade prevention is 1 WORK.
 * The body grows only when the empire governor is on, this room's raw
 * energy is at its operating target, and spare income is positive. A
 * funnel room, a falling trend, or a stressed flow stays at 1. Same creep
 * either way, capped at 15 energy/tick.
 */
const RCL8_UPGRADE_CAP = 15;

function rcl8UpgradeCap() {
    if (typeof CONTROLLER_MAX_UPGRADE_PER_TICK === 'number' && CONTROLLER_MAX_UPGRADE_PER_TICK > 0) {
        return CONTROLLER_MAX_UPGRADE_PER_TICK;
    }
    return RCL8_UPGRADE_CAP;
}

function rcl8UpgradeWorkFromSignals(signals) {
    const s = signals || {};
    if ((s.rcl || 0) < 8) return 1;
    if (s.recovery) return 1;
    // Low-income rooms keep the downgrade drip until spare income is real.
    if (s.lowIncome && !((s.spareIncome || 0) >= ENERGY_ACCRUAL_FLOOR)) return 1;
    if (!s.govOn || s.funnelActive || s.flowStressed || (s.trend || 0) < 0) return 1;
    const atTarget = s.atRawTarget != null ? !!s.atRawTarget : (s.energyState || 0) >= 2;
    if (!atTarget) return 1;
    if (!((s.spareIncome || 0) > 0)) return 1;
    const gross = Math.max(0, s.spareIncome || 0) + Math.max(0, s.currentUpgrade || 0);
    const budget = Math.floor(gross - ENERGY_ACCRUAL_FLOOR);
    if (!(budget > 1)) return 1;
    return Math.max(1, Math.min(rcl8UpgradeCap(), budget));
}

/**
 * Standing controller-link energy. Maintenance stays a sendable batch (or the
 * drip minimum once a leftover fat body would otherwise drink the harvest).
 * Surplus spend sizes the batch to the live WORK so the link can keep up.
 */
function rcl8LinkTargetFromSignals(signals) {
    const s = signals || {};
    const cap = s.linkCap > 0 ? s.linkCap : 800;
    const work = Math.max(1, s.upgradeWork || 1);
    if (!s.surplus) {
        if (work > 2) return Math.min(cap, RCL8_CONTROLLER_LINK_MIN);
        return Math.min(cap, RCL8_CONTROLLER_LINK_TARGET);
    }
    const feedTicks = s.feedTicks > 0 ? s.feedTicks : 40;
    return Math.min(cap, Math.max(RCL8_CONTROLLER_LINK_TARGET, work * feedTicks));
}

/** Source links may top the controller only for the 1-WORK drip, or while spending surplus. */
function rcl8SteerHarvestToController(signals) {
    const s = signals || {};
    if (!s.needsDrip) return false;
    if (s.surplus) return true;
    return (s.upgradeWork || 1) <= 2;
}

function empireFunnelActive() {
    try {
        return !!require('module.colonyProfile').pickFunnelRoom();
    } catch (e) {
        // Fail closed: a missing profile must not turn RCL8 rooms into GCL sinks.
        return true;
    }
}

function rcl8UpgradeSignals(room) {
    const rcl = (room && room.controller && room.controller.level) || (room && room.level) || 0;
    const flow = getFlowContext(room || {});
    const diag = room && room.energyDiag;
    const measured = roomRawAndTarget(room);
    let govOn = false;
    let recovery = false;
    try {
        const gov = require('module.energyGovernor');
        govOn = gov.discretionarySpendAllowed();
        recovery = gov.roomInEnergyRecovery(room);
    } catch (e) {
        govOn = false;
    }
    return {
        rcl,
        funnelActive: empireFunnelActive(),
        energyState: usableEnergyState(room),
        govOn: govOn,
        recovery: recovery,
        lowIncome: roomLowIncomeEconomy(room),
        atRawTarget: measured.target > 0 && measured.raw >= measured.target,
        trend: flow.trend,
        flowStressed: flow.flowStressed,
        spareIncome: flow.spareIncome,
        currentUpgrade: (diag && diag.upgradeExpense) || 0,
    };
}

function rcl8SurplusUpgradeWork(room) {
    return rcl8UpgradeWorkFromSignals(rcl8UpgradeSignals(room));
}

function rcl8LinkCap() {
    return typeof LINK_CAPACITY === 'number' && LINK_CAPACITY > 0 ? LINK_CAPACITY : 800;
}

function rcl8ControllerLinkTarget(room, upgradeWork) {
    return rcl8LinkTargetFromSignals({
        upgradeWork,
        surplus: rcl8SurplusUpgradeWork(room) > 1,
        linkCap: rcl8LinkCap(),
    });
}

/** Hub manager stages a batch only while the controller link is under half its target. */
function rcl8HubShouldStage(room, controllerEnergy) {
    const spending = rcl8SurplusUpgradeWork(room) > 1;
    if (!spending) return (controllerEnergy || 0) < RCL8_CONTROLLER_LINK_MIN;
    const work = (room && room.energyDiag && room.energyDiag.upgradeExpense) || 1;
    const target = rcl8LinkTargetFromSignals({
        upgradeWork: work,
        surplus: true,
        linkCap: rcl8LinkCap(),
    });
    return (controllerEnergy || 0) < target * 0.5;
}

/**
 * Pure low-income / no-remote economy test. A storage-era room with no
 * assigned remotes cannot reach a remote-fed stockpile, and a room that is
 * short on liquid energy while spare income is under the accrual floor
 * cannot afford discretionary sinks either.
 * signals: {rcl, hasStorage, noRemotes, usable, spareIncome}
 */
function lowIncomeFromSignals(signals) {
    const s = signals || {};
    const rcl = s.rcl || 0;
    const storageEra = rcl >= 8 || (!!s.hasStorage && rcl >= 6);
    if (storageEra && s.noRemotes) return true;
    if (!s.hasStorage) return false;
    return (s.usable || 0) <= 1 && (s.spareIncome || 0) < ENERGY_ACCRUAL_FLOOR;
}

/**
 * Live low-income test, cached per room per tick. Not Memory.noRemote: that
 * is a CPU latch. Remotes come from the assigned-remote table.
 */
function roomLowIncomeEconomy(room) {
    if (!room || !room.controller || !room.controller.my) return false;
    const now = typeof Game !== 'undefined' && Game ? Game.time : null;
    if (now != null && room._lowIncomeTick === now) return room._lowIncome === 1;
    let noRemotes = false;
    try {
        const profile = require('module.colonyProfile');
        noRemotes = typeof profile.roomHasNoRemotes === 'function' && !!profile.roomHasNoRemotes(room);
    } catch (e) { /* profile optional: assume remotes */
    }
    const hasStorage = !!room.storage;
    const usable = hasStorage ? usableEnergyState(room) : 0;
    const spareIncome = getFlowContext(room).spareIncome;
    const on = lowIncomeFromSignals({
        rcl: room.controller.level || room.level || 0,
        hasStorage: hasStorage,
        noRemotes: noRemotes,
        usable: usable,
        spareIncome: spareIncome,
    });
    if (now != null) {
        room._lowIncomeTick = now;
        room._lowIncome = on ? 1 : 0;
    }
    return on;
}

/** Discretionary sinks that spend income every tick (factory recipes, optional tower repair). */
function roomCanBurnSurplus(room) {
    // Commodity burns are an empire drain. Defense, spawns, and the 1-WORK
    // RCL8 drip do not call this. Liquid grade 3 is raw above 1.5× the
    // operating target; battery wealth does not open the burn.
    try {
        if (!require('module.energyGovernor').discretionarySpendAllowed()) return false;
    } catch (e) { /* local flow still decides */
    }
    // A low-income / no-remote room does not feed factory or tower burns.
    if (roomLowIncomeEconomy(room)) return false;
    if (usableEnergyState(room) < 3) return false;
    const {spareIncome, flowStressed, trend} = getFlowContext(room);
    return !flowStressed && spareIncome >= ENERGY_ACCRUAL_FLOOR && trend >= 0;
}

/** Last-resort keep if the governor/profile are unavailable. */
const NUKER_ENERGY_FLOOR = 10000;
/** Per-room energy that may enter a nuker in one window. */
const NUKER_FILL_WINDOW = 100;
const NUKER_FILL_WINDOW_CAP = 3000;

// Survives ticks until a global reset. Keys are room names.
const nukerFillWindows = Object.create(null);
let nukerFillSweepWindow = -1;

function nukerFillWindowId() {
    return Math.floor((Game.time || 0) / NUKER_FILL_WINDOW);
}

function sweepNukerFillWindows(windowId) {
    if (nukerFillSweepWindow === windowId) return;
    nukerFillSweepWindow = windowId;
    for (const name in nukerFillWindows) {
        if (nukerFillWindows[name].window < windowId - 1) delete nukerFillWindows[name];
    }
}

function nukerFillDeposited(roomName) {
    const windowId = nukerFillWindowId();
    sweepNukerFillWindows(windowId);
    const rec = roomName && nukerFillWindows[roomName];
    if (!rec || rec.window !== windowId) return 0;
    return rec.amount || 0;
}

function nukerFillRateRemaining(room) {
    if (!room || !room.name) return 0;
    return Math.max(0, NUKER_FILL_WINDOW_CAP - nukerFillDeposited(room.name));
}

function rawEnergyNow(room) {
    if (!room) return 0;
    if (room._rawEnergyTick === Game.time && room._rawEnergy != null) return room._rawEnergy;
    return (typeof room.rawEnergy === 'number') ? room.rawEnergy : 0;
}

/**
 * Any room with a nuker may drip energy into it only while raw energy is
 * above the full operating target (grade >= 1, not in recovery), and only
 * a few thousand energy per 100 ticks. Do not require a power-processing
 * room or the full remaining 300k in one lump.
 */
function roomCanFillNuker(room) {
    if (!room || !room.nuker) return false;
    // A low-income room does not drain its warehouse into a nuker.
    if (roomLowIncomeEconomy(room)) return false;
    if (room.memory && room.memory.evacuate) return false;
    try {
        if (require('module.energyGovernor').roomInEnergyRecovery(room)) return false;
    } catch (e) { /* governor optional */
    }
    if (usableEnergyState(room) < 1) return false;
    if (nukerEnergyAboveTarget(room) <= 0) return false;
    return nukerFillRateRemaining(room) > 0;
}

/**
 * A hauler-sized chunk is enough. Requiring stock >= remaining need + 10k
 * blocked every packed room whose nuker was more than a few thousand short.
 */
function roomCanAffordNukerEnergy(room, need) {
    if (!room || !(need > 0)) return false;
    if (!roomCanFillNuker(room)) return false;
    return nukerEnergySpare(room) > 0;
}

/** Liquid energy that must stay in the warehouse while hauling to a nuker. */
function nukerEnergyKeep(room) {
    // Fill only while the room is above its full raw operating target.
    // The 50% grade-1 floor let hubs dump storage down to the recovery
    // band in minutes. Fall back to the recovery-exit floor if the
    // profile target is missing.
    let keep = NUKER_ENERGY_FLOOR;
    try {
        const gov = require('module.energyGovernor');
        if (gov.RECOVERY_EXIT_ENERGY > 0) keep = gov.RECOVERY_EXIT_ENERGY;
        else if (gov.RESERVE_FLOOR > 0) keep = Math.max(keep, gov.RESERVE_FLOOR);
    } catch (e) {
        keep = 50000;
    }
    try {
        const target = require('module.colonyProfile').rawEnergyTarget(room);
        if (target > 0) keep = Math.max(keep, target);
    } catch (e) { /* profile unavailable */
    }
    return keep;
}

/** Energy above the full raw operating target, ignoring the rate cap. */
function nukerEnergyAboveTarget(room) {
    if (!room) return 0;
    return Math.max(0, rawEnergyNow(room) - nukerEnergyKeep(room));
}

/**
 * Energy this room may still send to its nuker right now: the leftover
 * above the full operating target, capped by the per-window rate limit.
 * Warehouse pulls use this so a rich room drips instead of emptying
 * storage into the nuker in a few ticks.
 */
function nukerEnergySpare(room) {
    if (!room) return 0;
    return Math.min(nukerEnergyAboveTarget(room), nukerFillRateRemaining(room));
}

function roomWantsNukerEnergy(room) {
    const nuker = room && room.nuker;
    if (!nuker || !nuker.store) return false;
    const need = nuker.store.getFreeCapacity(RESOURCE_ENERGY) || 0;
    return need > 0 && roomCanAffordNukerEnergy(room, need);
}

/** Minimum a sink requests once the empire has at least this much power. */
const POWER_SINK_FLOOR = 5000;
/** Per-core cap. Terminal-sized so a launch room can empty into a core that still has energy in storage. */
const POWER_SINK_CAP = 300000;
/** Pause new power-bank ops once empire stock reaches this. In-flight banks finish. */
const POWER_STOCK_TARGET = 100000;
/** Resume new banks only after stock falls below this (hysteresis). */
const POWER_STOCK_RESUME = 50000;
/** Max rooms that run processPower at once. Extra OPERATE_POWER stations still hold power. */
const POWER_PROCESS_ROOMS = 2;

/** Richer liquid energy ranks first; raw energy breaks ties. */
function powerProcessRank(room) {
    return usableEnergyState(room) * 10000000 + rawEnergyNow(room);
}

function roomHasActivePowerSpawn(room) {
    const spawn = room && room.powerSpawn;
    if (!spawn) return false;
    try {
        if (spawn.isActive && !spawn.isActive()) return false;
    } catch (e) {
        return false;
    }
    return true;
}

function storeAmt(store, resource) {
    return (store && store[resource]) || 0;
}

function roomStoreAmount(room, resource) {
    if (!room) return 0;
    return storeAmt(room.storage && room.storage.store, resource)
        + storeAmt(room.terminal && room.terminal.store, resource)
        + storeAmt(room.factory && room.factory.store, resource);
}

/** energyState 3 without warehouseBag / ally-request side effects. */
function roomLooksEnergyRich(room) {
    if (!room) return false;
    if (room._spawnEnergyState !== undefined) return room._spawnEnergyState >= 3;
    if (room._energyStateTick === Game.time && room._energyStateCached != null) {
        return room._energyStateCached >= 3;
    }
    if (room._usableEnergyTick === Game.time && room._usableEnergyState != null) {
        return room._usableEnergyState >= 3;
    }
    const energy = roomStoreAmount(room, RESOURCE_ENERGY);
    const bats = roomStoreAmount(room, RESOURCE_BATTERY);
    const equiv = energy + batteryEnergyEquiv(bats);
    let target = 0;
    try {
        const profile = require('module.colonyProfile');
        target = (profile.stockpileTarget && profile.stockpileTarget(room))
            || (profile.rawEnergyTarget && profile.rawEnergyTarget(room))
            || 0;
    } catch (e) { /* profile unavailable */
    }
    if (!(target > 0)) return equiv > 250000;
    return equiv > target * 1.5;
}

let powerSinkTick = -1;
let powerHoldNames = null;
let powerProcessNames = null;
let powerSinkKeep = 0;
let powerHarvestOpen = true;
let powerProcessSticky = new Set();

/**
 * Liquid energy at the operating target is enough to feed processPower.
 * energyState 3 (1.5× stockpile, including batteries) stranded conversion in
 * rooms that were already at target with hundreds of thousands of raw energy.
 * Stay on while state is 1 so one processPower tick (and battery unpack)
 * does not immediately shut the spawn off.
 */
function roomCanAffordPowerProcess(room) {
    if (!room) return false;
    // Empire governor on, or warehouse power already at the bank cap: stop the
    // burn and the fill. Holding stations keep their OPERATE_POWER assignment.
    if (!powerProcessGateOpen()) return false;
    const state = usableEnergyState(room);
    if (state >= 2) return true;
    return state >= 1 && powerProcessSticky.has(room.name);
}

/**
 * processPower and the fills behind it stay off while the empire governor
 * flag is on or stock is at/above POWER_STOCK_TARGET. Assignments are
 * untouched; only the burn stops.
 */
function powerProcessGateOpen() {
    if (typeof Memory !== 'undefined' && Memory && Memory._energyGov === 1) return false;
    if (empirePowerStock() >= POWER_STOCK_TARGET) return false;
    return true;
}

/**
 * Empire power warehouses in rooms whose stationed eco has OPERATE_POWER —
 * those are the spawns they buff. processPower runs there once the room has
 * liquid energy at the operating target (usableEnergyState >= 2). Other rooms
 * keep none and ship in. With no assigned operator, surplus RCL8 cores still
 * burn so GPL is not stranded.
 *
 * Spare income is the wrong signal. processPower spends 50 energy/tick (more
 * with OPERATE_POWER) and that cost is booked into spareIncome, so a flow
 * check shuts the spawn off as soon as it starts. Liquid stockpile is the fuel.
 */
function refreshPowerSinks() {
    if (powerSinkTick === Game.time && powerHoldNames) return;
    powerSinkTick = Game.time;
    const holders = [];
    const ready = [];
    const fallback = [];
    const names = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
    let isCore = function () {
        return false;
    };
    try {
        isCore = require('module.colonyProfile').isCoreRoom;
    } catch (e) { /* profile unavailable */
    }
    for (let i = 0; i < names.length; i++) {
        const room = Game.rooms[names[i]];
        if (!room || !room.terminal || !roomHasActivePowerSpawn(room)) continue;
        const surplus = roomLooksEnergyRich(room) && !roomLowIncomeEconomy(room);
        if (isCore(room)) {
            holders.push(room.name);
            if (surplus) ready.push(room.name);
        } else if (surplus) {
            fallback.push(room.name);
        }
    }
    let assigned = [];
    try {
        assigned = require('powerSpec').getPowerProcessRoomNames() || [];
    } catch (e) {
        assigned = [];
    }
    const assignedHold = [];
    const assignedReady = [];
    for (let i = 0; i < assigned.length; i++) {
        const room = Game.rooms[assigned[i]];
        if (!room || !roomHasActivePowerSpawn(room)) continue;
        assignedHold.push(assigned[i]);
        if (roomCanAffordPowerProcess(room)) assignedReady.push(assigned[i]);
    }
    // OPERATE_POWER stations are the only sinks. Hold power on the stations
    // that can burn this tick so it is not parked in an energy-poor buff room.
    // Do not burn unbuffed spawns while a station exists.
    let chosen;
    if (assigned.length) {
        assignedReady.sort((a, b) => powerProcessRank(Game.rooms[b]) - powerProcessRank(Game.rooms[a]));
        const processReady = assignedReady.slice(0, POWER_PROCESS_ROOMS);
        chosen = assignedReady.length ? assignedReady : assignedHold;
        powerHoldNames = new Set(chosen);
        powerProcessNames = new Set(processReady);
        powerProcessSticky = new Set(processReady);
    } else {
        chosen = holders.length ? holders : fallback;
        const pool = holders.length ? ready : fallback;
        pool.sort((a, b) => powerProcessRank(Game.rooms[b]) - powerProcessRank(Game.rooms[a]));
        powerHoldNames = new Set(chosen);
        powerProcessNames = new Set(pool.slice(0, POWER_PROCESS_ROOMS));
        powerProcessSticky = new Set();
    }
    let total = 0;
    if (chosen.length) {
        for (let i = 0; i < names.length; i++) {
            total += roomStoreAmount(Game.rooms[names[i]], RESOURCE_POWER);
        }
    }
    if (!chosen.length || !(total > 0)) {
        powerSinkKeep = 0;
        return;
    }
    let share = Math.ceil(total / chosen.length);
    if (total >= POWER_SINK_FLOOR) share = Math.max(share, POWER_SINK_FLOOR);
    powerSinkKeep = Math.min(POWER_SINK_CAP, share);
}

function roomIsPowerSink(room) {
    if (!room || !room.name) return false;
    refreshPowerSinks();
    return powerHoldNames.has(room.name);
}

/** Terminal keep for an OPERATE_POWER station (or surplus-core fallback). Zero elsewhere. */
function powerSinkKeepAmount(room) {
    if (!roomIsPowerSink(room)) return 0;
    return powerSinkKeep;
}

function roomCanProcessPower(room) {
    if (!room || !room.name) return false;
    if (room.memory && room.memory.evacuate) return false;
    if (roomLowIncomeEconomy(room)) return false;
    refreshPowerSinks();
    return powerProcessNames.has(room.name);
}

function empirePowerStock() {
    return typeof getResourceTotal === 'function' ? (getResourceTotal(RESOURCE_POWER) || 0) : 0;
}

/**
 * New power banks are expensive military ops. Pause them while the warehouse
 * can feed processPower; resume after stock drops well below the cap so one
 * processed tick does not spawn a 3-attacker wave.
 */
/** Once per tick: power stock, processing room count, and whether new banks may launch. */
function notePowerStats(stock, harvestOpen) {
    if (typeof Memory === 'undefined' || !Memory || typeof Game === 'undefined') return;
    refreshPowerSinks();
    const now = Game.time;
    let s = Memory._ed;
    if (!s || s.tick !== now) s = Memory._ed = {tick: now, drip: 0, full: 0, under: {}};
    s.powerStock = stock;
    s.processRoomCount = powerProcessNames ? powerProcessNames.size : 0;
    s.harvestOpen = harvestOpen ? 1 : 0;
}

let powerHarvestRestored = false;

/**
 * The pause/resume flag lives on the heap and is lost on a global reset. Take
 * it back from Memory once. Memory._ed is rebuilt every tick by other modules,
 * so Memory._powerHarvestOpen is the durable copy. With no saved flag, stock
 * inside the hysteresis band defaults to paused (never to open).
 */
function restorePowerHarvest(stock) {
    if (powerHarvestRestored) return;
    powerHarvestRestored = true;
    const mem = typeof Memory !== 'undefined' ? Memory : null;
    const ed = mem && mem._ed;
    if (ed && (ed.harvestOpen === 0 || ed.harvestOpen === 1)) {
        powerHarvestOpen = ed.harvestOpen === 1;
        return;
    }
    if (mem && (mem._powerHarvestOpen === 0 || mem._powerHarvestOpen === 1)) {
        powerHarvestOpen = mem._powerHarvestOpen === 1;
        return;
    }
    powerHarvestOpen = stock < POWER_STOCK_RESUME;
}

function empireNeedsPower() {
    const stock = empirePowerStock();
    restorePowerHarvest(stock);
    if (stock >= POWER_STOCK_TARGET) powerHarvestOpen = false;
    else if (stock < POWER_STOCK_RESUME) powerHarvestOpen = true;
    const flag = powerHarvestOpen ? 1 : 0;
    if (typeof Memory !== 'undefined' && Memory && Memory._powerHarvestOpen !== flag) {
        Memory._powerHarvestOpen = flag;
    }
    notePowerStats(stock, powerHarvestOpen);
    return powerHarvestOpen;
}

function roomHasPositiveFlow(room) {
    const {spareIncome, flowStressed} = getFlowContext(room);
    return !flowStressed && spareIncome >= ENERGY_ACCRUAL_FLOOR;
}

function noteNukerEnergyDeposit(dest, resource, amount) {
    if (resource && resource !== RESOURCE_ENERGY) return;
    if (!dest || dest.structureType !== STRUCTURE_NUKER) return;
    if (!(amount > 0)) return;
    const room = dest.room;
    const roomName = room && room.name;
    if (global.bumpEnergyExpense && roomName) global.bumpEnergyExpense('nuke', roomName, amount);
    if (!roomName) return;
    const windowId = nukerFillWindowId();
    sweepNukerFillWindows(windowId);
    let rec = nukerFillWindows[roomName];
    if (!rec || rec.window !== windowId) {
        rec = {window: windowId, amount: 0};
        nukerFillWindows[roomName] = rec;
    }
    const before = rec.amount;
    rec.amount += amount;
    if (before <= 0 || rec.amount >= NUKER_FILL_WINDOW_CAP) {
        if (typeof log !== 'undefined' && log.d) {
            const raw = rawEnergyNow(room);
            const keep = nukerEnergyKeep(room);
            const parts = ['nukerFill', roomName, '+' + amount,
                'window=' + rec.amount + '/' + NUKER_FILL_WINDOW_CAP,
                'raw=' + raw, 'keep=' + keep];
            if (rec.amount >= NUKER_FILL_WINDOW_CAP) parts.push('cap');
            log.d(parts.join(' '));
        }
    }
}

// Peace keeps a 100-energy gap so one repair shot does not yank every hauler.
// Threat closes that gap: a tower that can still take a load gets it.
const TOWER_FILL_PEACE_GAP = 100;
const TOWER_FILL_THREAT_GAP = 50;
const TOWER_FILL_URGENT = 500;

function towerEnergyCap() {
    return typeof TOWER_CAPACITY === 'number' ? TOWER_CAPACITY : 1000;
}

const towersEngagedTick = {};

function markTowersEngaged(roomName) {
    if (!roomName) return;
    towersEngagedTick[roomName] = Game.time;
}

function roomTowerThreat(room) {
    if (!room) return false;
    if (room._towersEngaged) return true;
    const engaged = towersEngagedTick[room.name];
    if (engaged === Game.time || engaged === Game.time - 1) return true;
    if (room.memory && room.memory.dangerousAttack) return true;
    return false;
}

/** Energy level haulers should bring a tower back up to. */
function towerFillFloor(room) {
    const gap = roomTowerThreat(room) ? TOWER_FILL_THREAT_GAP : TOWER_FILL_PEACE_GAP;
    return towerEnergyCap() - gap;
}

function towerUnderFloor(tower, floor) {
    if (!tower || !tower.store || !tower.my) return false;
    if ((tower.store.getFreeCapacity(RESOURCE_ENERGY) || 0) <= 0) return false;
    return (tower.store[RESOURCE_ENERGY] || 0) < floor;
}

function closestTowerUnder(pos, room, floor) {
    const towers = (room && room.towers) || [];
    let best = null;
    let bestRange = 999;
    for (let i = 0; i < towers.length; i++) {
        const tower = towers[i];
        if (!towerUnderFloor(tower, floor)) continue;
        const range = pos.getRangeTo(tower);
        if (range < bestRange) {
            best = tower;
            bestRange = range;
        }
    }
    return best;
}

function lowestTowerUnder(room, floor) {
    const towers = (room && room.towers) || [];
    let best = null;
    let bestEnergy = Infinity;
    for (let i = 0; i < towers.length; i++) {
        const tower = towers[i];
        if (!towerUnderFloor(tower, floor)) continue;
        const energy = tower.store[RESOURCE_ENERGY] || 0;
        if (energy < bestEnergy) {
            best = tower;
            bestEnergy = energy;
        }
    }
    return best;
}

function liveColonyLink(id) {
    if (!id) return null;
    const obj = Game.getObjectById(id);
    if (!obj || obj.structureType !== STRUCTURE_LINK || !obj.store) return null;
    if (obj.isActive && !obj.isActive()) return null;
    return obj;
}

function colonyControllerPadDump(colony) {
    if (!colony || !colony.controller || colony.controller.level >= 8) return null;
    // Hub manager is 0-MOVE on the hub. It can fill a controller link, not
    // the container. RCL5 has two link slots (hub + source), so skipping the
    // pad here left the upgrade container empty on a full storage.
    if (liveColonyLink(colony.memory && colony.memory.controllerLink)) return null;
    const pad = global.resolveControllerContainer && global.resolveControllerContainer(colony);
    if (!pad || !pad.store || pad.store.getFreeCapacity(RESOURCE_ENERGY) <= 0) return null;
    return pad;
}

function resolveColonyWarehouse(colony) {
    if (!colony) return null;
    if (colony.storage && colony.storage.store.getFreeCapacity(RESOURCE_ENERGY) > 0) return colony.storage;
    if (colony.terminal && colony.terminal.store.getFreeCapacity(RESOURCE_ENERGY) > 0) return colony.terminal;
    if (colony.memory && colony.memory.protoStorage) {
        const proto = Game.getObjectById(colony.memory.protoStorage);
        colony.protoStorage = proto;
        if (proto && proto.store && proto.store.getFreeCapacity(RESOURCE_ENERGY) > 0) return proto;
    }
    return null;
}

function spawnEnergyHungry(colony) {
    if (!colony) return false;
    const cap = colony.energyCapacityAvailable || 0;
    const avail = colony.energyAvailable || 0;
    return cap > 0 && avail < cap * 0.85;
}

/** Keep this much on the controller container so a parked upgrader is not idle. */
const CONTROLLER_PAD_DRIP = 200;
/** Harvest buffer on the pad while RCL<7 is still below stockpile target. */
const CONTROLLER_PAD_WORKING = 800;

function colonyWarehouseEnergy(colony) {
    if (!colony) return 0;
    if (colony._rawEnergyTick === Game.time && colony._rawEnergy != null) return colony._rawEnergy;
    if (typeof colony.rawEnergy === 'number') return colony.rawEnergy;
    try {
        return require('termKeep').warehouseAmount(colony, RESOURCE_ENERGY) || 0;
    } catch (e) {
        let n = 0;
        if (colony.storage && colony.storage.store) n += colony.storage.store[RESOURCE_ENERGY] || 0;
        if (colony.terminal && colony.terminal.store) n += colony.terminal.store[RESOURCE_ENERGY] || 0;
        return n;
    }
}

function roomHasLiveUpgrader(room) {
    const creeps = (room && room.myCreeps) || [];
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        if (!c || c.spawning || !c.memory || c.memory.role !== 'upgrader' || c.memory.recycling) continue;
        return true;
    }
    return false;
}

function controllerPadEnergy(pad) {
    return (pad && pad.store && pad.store[RESOURCE_ENERGY]) || 0;
}

/**
 * Pull warehouse energy onto the controller pad: drip while parked upgraders
 * would idle, or fill from surplus at energyState 2+.
 */
function controllerPadNeedsHaulerFill(room) {
    const pad = colonyControllerPadDump(room);
    if (!pad) return false;
    if (controllerPadEnergy(pad) < CONTROLLER_PAD_DRIP) return true;
    return usableEnergyState(room) >= 2 && pad.store.getFreeCapacity(RESOURCE_ENERGY) > 200;
}

/**
 * Spawn first. Then either dump surplus onto the pad (energyState 2+) or drip
 * just enough that parked upgraders keep working. Remotes used to skip the
 * pad until the stockpile target, which left 4 idle bodies on an empty RCL4
 * container while storage filled. Pre-RCL7 delivers harvest up to a working
 * buffer; warehouse pull stays a drip so the stockpile still grows.
 */
function shouldPreferControllerPad(colony, warehouse) {
    const pad = colonyControllerPadDump(colony);
    if (!pad) return false;
    if (spawnEnergyHungry(colony)) return false;
    if (colony.storage || colony.terminal) {
        if (usableEnergyState(colony) >= 2) return true;
        const rcl = (colony.controller && colony.controller.level) || colony.level || 0;
        if (rcl < 7 && controllerPadEnergy(pad) < CONTROLLER_PAD_WORKING) return true;
        if (controllerPadEnergy(pad) >= CONTROLLER_PAD_DRIP) return false;
        if (!roomHasLiveUpgrader(colony)) return false;
        const spawnFloor = typeof SPAWN_ENERGY_CAPACITY === 'number' ? SPAWN_ENERGY_CAPACITY : 300;
        return colonyWarehouseEnergy(colony) >= spawnFloor;
    }
    if (warehouse && warehouse.store) {
        const stored = warehouse.store[RESOURCE_ENERGY] || 0;
        if (stored >= CONTAINER_CAPACITY * 0.5) return true;
        if (controllerPadEnergy(pad) >= CONTROLLER_PAD_DRIP || !roomHasLiveUpgrader(colony)) return false;
        return stored > 0;
    }
    return true;
}

module.exports = {
    ENERGY_ACCRUAL_FLOOR,
    isFlowStressed,
    RCL8_CONTROLLER_LINK_TARGET,
    RCL8_CONTROLLER_LINK_MIN,
    RCL8_UPGRADE_CAP,
    rcl8UpgradeWorkFromSignals,
    rcl8LinkTargetFromSignals,
    rcl8SteerHarvestToController,
    rcl8SurplusUpgradeWork,
    rcl8ControllerLinkTarget,
    rcl8HubShouldStage,
    UPGRADER_FEED_WORK_POOR,
    UPGRADER_FEED_WORK_RECOVERING,
    upgraderFeedWorkCap,
    spawnEnergyState,
    usableEnergyState,
    liquidSpend,
    roomRawAndTarget,
    barrierEnergyState,
    barrierHitsTarget,
    barrierHitsFor,
    RCL8_BARRIER_FLOOR,
    RAMPART_THREAT_TARGET,
    nukeHitsAt,
    nukeGap,
    nukeDefenseStatus,
    noteNukeRepair,
    clearNukeRepair,
    wallerNukePlan,
    widestNukeGap,
    noteRampartPressure,
    pressureDamage,
    hasRampartPressure,
    markPressurePlaced,
    pressureAdjustedHits,
    lowestAdjusted,
    pickLowestRampart,
    hungryWallerPriority,
    HUNGRY_POOR_WALL_CHUNK,
    towerCoverage,
    towerHubCoverageScore,
    tileNearExit,
    roomAnchorXY,
    innerRampartTile,
    getFlowContext,
    lowIncomeFromSignals,
    roomLowIncomeEconomy,
    roomCanBurnSurplus,
    roomCanFillNuker,
    roomCanAffordNukerEnergy,
    nukerEnergyKeep,
    nukerEnergySpare,
    nukerFillRateRemaining,
    roomWantsNukerEnergy,
    roomCanProcessPower,
    roomIsPowerSink,
    powerSinkKeepAmount,
    empirePowerStock,
    empireNeedsPower,
    POWER_SINK_CAP,
    POWER_STOCK_TARGET,
    POWER_STOCK_RESUME,
    POWER_PROCESS_ROOMS,
    refreshPowerSinks,
    roomHasPositiveFlow,
    noteNukerEnergyDeposit,
    TOWER_FILL_URGENT,
    towerFillFloor,
    closestTowerUnder,
    lowestTowerUnder,
    roomTowerThreat,
    markTowersEngaged,
    colonyControllerPadDump,
    resolveColonyWarehouse,
    spawnEnergyHungry,
    shouldPreferControllerPad,
    CONTROLLER_PAD_DRIP,
    CONTROLLER_PAD_WORKING,
    controllerPadNeedsHaulerFill,
};
