/*
 * Empire free-liquid governor, and the ordinary energy-transfer cargo choice.
 *
 * Free liquid is owned-room energy above each room's raw operating target.
 * Batteries count at factory unpack yield (10 energy each), and they fill a
 * local deficit before they count as spare. That is not the 0.9×12 pack-cost
 * haircut used for stored-wealth accounting.
 *
 * An empire reserve comes off the top. Discretionary drains stay off until
 * the pool climbs through the on-band, and they turn off again under the
 * off-band. A falling energy-tracker trend lifts the off-band so the flag
 * does not wait for the reserve to hit zero. Memory._energyGov is 1 while
 * the flag is on.
 *
 * Terminal planners ask chooseEnergyCargo. Ordinary raw sends cap at 25%
 * (calcTransactionCost / amount). Above ~17%, a destination that can unpack
 * batteries gets batteries instead. Rescue and critical pressure stay a bit
 * looser, and still well under the old 75% ally exception.
 *
 * Room spend uses stepSpendGrade / stepDonate / stepWant / stepPack. Those
 * read liquid energy against the raw operating target, with an enter line
 * and a lower exit line. Battery-padded energyState does not feed them.
 * Packing waits for 1.5× raw (always at 2×) and does not run while the
 * governor is off. Unpacking starts near 0.8× raw, or during recovery.
 * Spendable battery wealth uses the 10-energy unpack yield.
 *
 * The RCL funnel is a separate drain. Its upgrade spend and its battery
 * unpack stay off while free liquid (pool) is negative. Unpack also stops
 * at the empire battery reserve: the energy reserve divided by unpack
 * yield, and never under 5000 batteries. A finished sink does not keep
 * unpacking that pile while the pool is still negative.
 *
 * Memory._energyRecovery is the per-room 0-energy latch. It is not the
 * spend grade. Grade 0 is raw at or under half of rawEnergyTarget, which
 * at RCL 8 is still 90k–160k. The latch enters when storage and terminal
 * together are actually depleted, or the spawn bank is down to regen and
 * that pile is under the lab reserve. It leaves once the pile is back on
 * its feet (50k), without waiting for the raw target. A pile at or above
 * 60k is never in it. One rescue fill does not clear it. Factory unpack,
 * terminal rescue, and military floors all read this map. Remote staffing
 * does too, and does not drop a fleet the room can still pay for.
 */

'use strict';

const BATTERY_UNPACK_YIELD = 10;
const RESERVE_FRAC = 0.05;
const RESERVE_FLOOR = 50000;
const GAP_FRAC = 0.05;
const GAP_FLOOR = 50000;
const TREND_CUT = -1;

const ENERGY_FEE_CAP = 0.25;
const BATTERY_PREFER_FEE = 0.17;
const BATTERY_FEE_CAP = 0.5;
const EMERGENCY_FEE_MAX = 0.35;
const ALLY_MINERAL_FEE_MAX = 0.75;

// One ordinary energy send is 5k–10k, and the fee is paid on top. The swing
// is wider than that drop so a donor that just qualified stays a donor.
const ENERGY_SEND_MAX = 10000;
const SPEND_SWING = 15000;
// Exit band. Wider than the old 15k cut: a room has to be this far from its
// raw target before a latched donate or request lets go.
const BALANCE_BAND_FLOOR = 25000;
const BALANCE_BAND_FRAC = 0.08;
// Pack only once raw liquid is well above the operating target. The old
// 1.10× / 1.20× band packed the cushion the room needs to ride a bad tick.
const PACK_ENTER_MULT = 1.5;
const PACK_EXIT_MULT = 1.35;
const PACK_ALWAYS_MULT = 2.0;
const UNPACK_MULT = 0.8;
/** Batteries the funnel may not unpack. 5000 is the 50k energy floor at yield 10. */
const BATTERY_RESERVE_FLOOR = 5000;

function batteryUnpackYield() {
    const energy = typeof RESOURCE_ENERGY !== 'undefined' ? RESOURCE_ENERGY : 'energy';
    const battery = typeof RESOURCE_BATTERY !== 'undefined' ? RESOURCE_BATTERY : 'battery';
    const table = typeof COMMODITIES !== 'undefined' ? COMMODITIES : null;
    const def = table && table[energy];
    const bats = def && def.components && def.components[battery];
    const amount = def && def.amount;
    if (bats > 0 && amount > 0) return amount / bats;
    return BATTERY_UNPACK_YIELD;
}

/** Energy above the operating target once batteries are unpacked at yield. */
function roomFree(raw, target, batteries, yieldPer) {
    const y = yieldPer > 0 ? yieldPer : BATTERY_UNPACK_YIELD;
    const liquid = (raw || 0) + (batteries || 0) * y;
    const line = target > 0 ? target : 0;
    return liquid > line ? liquid - line : 0;
}

function poolFromRooms(rows, reserve) {
    const y = batteryUnpackYield();
    let free = 0;
    let surplusRaw = 0;
    let unpack = 0;
    let targetSum = 0;
    const list = rows || [];
    for (let i = 0; i < list.length; i++) {
        const row = list[i] || {};
        const raw = row.raw || 0;
        const target = row.target || 0;
        const bats = row.batteries || 0;
        targetSum += target;
        if (raw > target) surplusRaw += raw - target;
        unpack += bats * y;
        free += roomFree(raw, target, bats, y);
    }
    const res = reserve > 0 ? reserve : 0;
    return {
        free: free,
        pool: free - res,
        surplusRaw: surplusRaw,
        unpack: unpack,
        targetSum: targetSum,
        reserve: res,
    };
}

/**
 * Reserve and hysteresis bands scale with the sum of raw targets.
 * A negative tracker trend (energy per tick) lifts the off-band by half
 * the gap so a falling empire stops spending before the cushion is gone.
 */
function bandsFor(targetSum, trend) {
    const scale = targetSum > 0 ? targetSum : 180000;
    const reserve = Math.max(RESERVE_FLOOR, Math.floor(scale * RESERVE_FRAC));
    const gap = Math.max(GAP_FLOOR, Math.floor(scale * GAP_FRAC));
    const falling = typeof trend === 'number' && trend < TREND_CUT;
    const offBand = falling ? Math.floor(gap * 0.5) : 0;
    const onBand = offBand + gap;
    return {reserve: reserve, offBand: offBand, onBand: onBand, gap: gap, falling: falling ? 1 : 0};
}

/** wasOn stays on down to the off-band, and stays off until the on-band. */
function stepGovernor(wasOn, pool, offBand, onBand) {
    const on = wasOn ? pool >= offBand : pool >= onBand;
    return {on: on, allowed: on && pool >= offBand};
}

/** Absolute dead-band around a raw target. At least one send-plus-fee. */
function spendDeadband(target) {
    const scale = target > 0 ? target : 180000;
    const pct = Math.floor(scale * 0.05);
    return pct > SPEND_SWING ? pct : SPEND_SWING;
}

function gradeCuts(target) {
    const t = target > 0 ? target : 0;
    const dead = spendDeadband(t);
    return {
        enter3: t * 1.5,
        exit3: t * 1.5 - dead,
        enter2: t,
        exit2: t - dead,
        enter1: t * 0.5,
        exit1: t * 0.5 - dead,
        dead: dead,
    };
}

/**
 * Liquid spend grade against the raw operating target. 3 is surplus,
 * 2 is at target, 1 is short, 0 is critical. prev is the last grade;
 * a missing prev uses the enter lines only. One 10k send cannot drop a
 * grade: the exit sits a dead-band below the enter.
 */
function stepSpendGrade(prev, raw, target) {
    if (!(target > 0)) return 2;
    const c = gradeCuts(target);
    const e = raw || 0;
    const known = prev === 0 || prev === 1 || prev === 2 || prev === 3;
    let g = known ? prev : null;
    if (g == null) {
        if (e > c.enter3) return 3;
        if (e >= c.enter2) return 2;
        if (e > c.enter1) return 1;
        return 0;
    }
    if (g < 1 && e > c.enter1) g = 1;
    if (g < 2 && e >= c.enter2) g = 2;
    if (g < 3 && e > c.enter3) g = 3;
    if (g === 3 && e < c.exit3) g = 2;
    if (g === 2 && e < c.exit2) g = 1;
    if (g === 1 && e <= c.exit1) g = 0;
    return g;
}

/** How far past the raw target a latched donate or request still holds. */
function balanceBand(target) {
    const scale = target > 0 ? target : 0;
    const pct = Math.floor(scale * BALANCE_BAND_FRAC);
    return pct > BALANCE_BAND_FLOOR ? pct : BALANCE_BAND_FLOOR;
}

function balanceExit(target) {
    return balanceBand(target);
}

/** Fresh donate line: the exit plus one send-and-fee. */
function donateEnterGap(target) {
    return balanceExit(target) + SPEND_SWING;
}

/** Fresh request line: the exit plus one max delivery, so one fill can finish. */
function wantEnterGap(target) {
    return balanceExit(target) + ENERGY_SEND_MAX;
}

/**
 * Donor latch. Stays on down to the exit band, so one 5–10k send does not
 * knock a room out of eligibility for the reverse-send cooldown.
 */
function stepDonate(wasDonating, raw, target) {
    if (!(target > 0)) return false;
    const energy = raw || 0;
    const gap = wasDonating ? balanceExit(target) : donateEnterGap(target);
    return energy >= target + gap;
}

/**
 * Receiver latch. A room that has not asked yet must sit a full send below
 * the exit. Once it has asked, it keeps asking until that exit, so a tight
 * room fills instead of cancelling and asking again.
 */
function stepWant(wasWanting, raw, target) {
    if (!(target > 0)) return false;
    const energy = raw || 0;
    const gap = wasWanting ? balanceExit(target) : wantEnterGap(target);
    // Fresh line is inclusive so one max delivery from that line lands on
    // the exit and the latch drops. A partial fill stays under the exit.
    if (wasWanting) return energy < target - gap;
    return energy <= target - gap;
}

/**
 * Battery packing from liquid energy. Enter at 1.5× the raw target, keep
 * going until raw falls under 1.35×, and always pack at 2×. The caller
 * still refuses to pack while the empire governor is off.
 */
function stepPack(wasPacking, raw, target) {
    if (!(target > 0)) return false;
    const energy = raw || 0;
    if (energy >= target * PACK_ALWAYS_MULT) return true;
    if (wasPacking) return energy >= target * PACK_EXIT_MULT;
    return energy >= target * PACK_ENTER_MULT;
}

/** Governor off never packs, even when raw is past the enter line. */
function packAllowed(govOn, wasPacking, raw, target) {
    if (!govOn) return false;
    return stepPack(wasPacking, raw, target);
}

/**
 * Unpack when raw is under 0.8× the target, and while recovering until raw
 * is back at the target. A room already unpacking keeps going until then,
 * so one batch does not stop the job on the 0.8 line.
 */
function stepUnpack(wasUnpacking, raw, target, recovery) {
    if (!(target > 0)) return !!recovery;
    const energy = raw || 0;
    if (recovery && energy < target) return true;
    if (wasUnpacking) return energy < target;
    return energy < target * UNPACK_MULT;
}

/**
 * Lab-tech storage floor. Same 25k role.labTech keeps in storage so a room
 * can still run labs. Recovery looks at storage and terminal together:
 * an empty storage with a healthy terminal is a haul, not 0-energy.
 */
const STORAGE_ENERGY_RESERVE = 25000;

/**
 * Combined storage + terminal energy. These are absolute piles, not
 * fractions of rawEnergyTarget. Grade 0 at RCL 8 is still 90k–160k, and
 * grade 2 is the full 180k–320k target. Neither line is this latch.
 * Enter at or under 10k (or a spawn-regen crisis under the lab reserve).
 * Leave at 50k. 60k and above is never 0-energy, including a latch that
 * was stuck on from the old grade check.
 */
const RECOVERY_ENTER_ENERGY = 10000;
const RECOVERY_EXIT_ENERGY = 50000;
const RECOVERY_HEALTHY_ENERGY = 60000;
/** Terminal energy a non-emergency fee gate must leave behind. */
const LOW_LIQUID_TERMINAL_FLOOR = 15000;
/** Storage energy a non-emergency fee gate must leave behind. */
const LOW_LIQUID_STORAGE_FLOOR = 25000;
/** Combined storage + terminal energy a non-emergency fee gate must leave behind. */
const LOW_LIQUID_COMBINED_FLOOR = 50000;
/** One spawn regenerates this much. Extensions above it are a real bank. */
const SPAWN_REGEN_ENERGY = 300;
const EXTENSION_BANK_ENERGY = 550;

/**
 * Storage at or under this is depleted for the enter rule, even when the
 * terminal can still pay fees. Combined liquid must also stay under
 * RECOVERY_HEALTHY_ENERGY for the latch to enter.
 */
const STORAGE_DEPLETED_ENERGY = STORAGE_ENERGY_RESERVE;

function storageDepleted(view) {
    const v = view || {};
    if (!v.hasStorage) return false;
    if (typeof v.storageEnergy !== 'number' || isNaN(v.storageEnergy)) return false;
    if (v.storageEnergy > STORAGE_DEPLETED_ENERGY) return false;
    // Storage is only depleted when the terminal can still fund a send.
    // An empty terminal with a low storage is a working spawn bank, not a collapse.
    if (typeof v.terminalEnergy !== 'number' || isNaN(v.terminalEnergy)) return false;
    return v.terminalEnergy >= LOW_LIQUID_TERMINAL_FLOOR;
}

/**
 * Shared low-liquid gate for non-emergency fee-paying sends and deals.
 * Returns true only when the room would still hold all three floors after
 * paying `fee`: terminal energy, storage energy, and combined storage +
 * terminal liquid. Missing storage numbers fail closed for that floor only
 * when storage is known to exist.
 */
function lowLiquidAllows(opts) {
    const o = opts || {};
    // A room already in named recovery pays no discretionary fee.
    if (o.recovery) return false;
    const fee = o.fee > 0 ? o.fee : 0;
    const terminalEnergy = typeof o.terminalEnergy === 'number' ? o.terminalEnergy : 0;
    const termFloor = o.terminalFloor > 0 ? o.terminalFloor : LOW_LIQUID_TERMINAL_FLOOR;
    if (terminalEnergy - fee < termFloor) return false;
    if (typeof o.storageEnergy === 'number') {
        if (o.storageEnergy - fee < 0) return false;
        const storageFloor = o.storageFloor > 0 ? o.storageFloor : LOW_LIQUID_STORAGE_FLOOR;
        if (o.storageEnergy < storageFloor) return false;
    }
    if (typeof o.liquid === 'number') {
        const combinedFloor = o.combinedFloor > 0 ? o.combinedFloor : LOW_LIQUID_COMBINED_FLOOR;
        if (o.liquid - fee < combinedFloor) return false;
    }
    return true;
}

function recoveryLiquid(view) {
    const v = view || {};
    if (typeof v.liquid === 'number') return v.liquid;
    return (v.storageEnergy || 0) + (v.terminalEnergy || 0);
}

/**
 * Named 0-energy recovery. Enter when the combined pile is actually
 * depleted, or the spawn bank is down to regen while that pile is under
 * the lab reserve. Stay on through a 5k rescue. Leave once the pile is
 * back on its feet. Do not wait for usable grade 2 or positive flow spare:
 * those held rooms that still had 80k–150k, and rooms whose spare went
 * negative because the latch had deleted their remote income.
 * Pre-storage rooms are not armed; they already have the 300-energy spawn cap.
 */
function stepRecovery(wasOn, view) {
    const v = view || {};
    if (!v.armed) return false;
    const liquid = recoveryLiquid(v);
    if (liquid >= RECOVERY_HEALTHY_ENERGY) return false;
    if (!wasOn) {
        if (liquid <= RECOVERY_ENTER_ENERGY) return true;
        if (v.spawnCrisis && liquid < STORAGE_ENERGY_RESERVE) return true;
        if (storageDepleted(v)) return true;
        return false;
    }
    return liquid < RECOVERY_EXIT_ENERGY;
}

function recoveryMap(create) {
    if (typeof Memory === 'undefined' || !Memory) return null;
    if (!Memory._energyRecovery) {
        if (!create) return null;
        Memory._energyRecovery = {};
    }
    return Memory._energyRecovery;
}

function writeRecovery(name, on) {
    const map = recoveryMap(!!on);
    if (!map || !name) return;
    if (on) {
        map[name] = 1;
        return;
    }
    if (map[name]) delete map[name];
    let any = false;
    for (const key in map) {
        if (map[key]) {
            any = true;
            break;
        }
    }
    if (!any) delete Memory._energyRecovery;
}

function recoverySignals(room) {
    const energyKey = typeof RESOURCE_ENERGY !== 'undefined' ? RESOURCE_ENERGY : 'energy';
    const storage = room && room.storage;
    const terminal = room && room.terminal;
    const storageStore = storage && storage.store;
    const terminalStore = terminal && terminal.store;
    const storageEnergy = storageStore ? (storageStore[energyKey] || 0) : 0;
    const terminalEnergy = terminalStore ? (terminalStore[energyKey] || 0) : 0;
    const cap = (room && room.energyCapacityAvailable) || 0;
    const avail = (room && room.energyAvailable) || 0;
    // Spend grade is intentionally not a signal. Grade 0 is half of the
    // raw target, and that half is a working RCL 8 stockpile.
    // A full spawn (300) with empty extensions is a hauler lag, not a
    // collapse. Crisis is the spawn itself sitting under its regen cap.
    return {
        liquid: storageEnergy + terminalEnergy,
        storageEnergy: storageEnergy,
        terminalEnergy: terminalEnergy,
        hasStorage: !!storageStore,
        spawnCrisis: cap >= EXTENSION_BANK_ENERGY && avail < SPAWN_REGEN_ENERGY,
        armed: !!(storage || terminal),
    };
}

/**
 * Shared view for fee gates. Terminal energy always; storage and combined
 * liquid only when the room has storage. Reads the recovery latch without
 * stepping it. Feed this to lowLiquidAllows.
 */
function roomLiquidView(room) {
    const sig = recoverySignals(room);
    const map = recoveryMap(false);
    const view = {
        terminalEnergy: sig.terminalEnergy,
        recovery: !!(map && room && map[room.name]),
    };
    if (sig.hasStorage) {
        view.storageEnergy = sig.storageEnergy;
        view.liquid = sig.liquid;
    }
    return view;
}

function logRecovery(name, on) {
    if (typeof log === 'undefined' || !log || !log.a) return;
    log.a(name + ' energy recovery ' + (on ? 'on' : 'off'), 'EMPIRE:');
}

/** Step the latch once per tick and return whether this room is in it. */
function roomInEnergyRecovery(room) {
    if (!room || !room.name) return false;
    // Cache only once flow spare exists. An earlier caller would otherwise
    // freeze the latch for the tick on a zero spare and miss the exit.
    if (typeof Game !== 'undefined' && room._recoveryTick === Game.time && room.energyInfo) {
        return !!room._recoveryOn;
    }
    const map = recoveryMap(false);
    const wasOn = !!(map && map[room.name]);
    const on = stepRecovery(wasOn, recoverySignals(room));
    if (on !== wasOn) {
        writeRecovery(room.name, on);
        logRecovery(room.name, on);
    }
    if (typeof Game !== 'undefined' && room.energyInfo) {
        room._recoveryTick = Game.time;
        room._recoveryOn = on ? 1 : 0;
    }
    return on;
}

function recoveryCount() {
    const map = recoveryMap(false);
    if (!map) return 0;
    let n = 0;
    for (const key in map) {
        if (map[key]) n++;
    }
    return n;
}

/** Spendable energy in a battery pile. Unpack yield, not the 0.9×12 pack haircut. */
function batterySpendEnergy(count, yieldPer) {
    const y = yieldPer > 0 ? yieldPer : batteryUnpackYield();
    return Math.floor((count || 0) * y);
}

function feeCapFor(kind) {
    if (kind === 'battery') return BATTERY_FEE_CAP;
    if (kind === 'rescue' || kind === 'pressure' || kind === 'ally-energy') return EMERGENCY_FEE_MAX;
    if (kind === 'ally-mineral') return ALLY_MINERAL_FEE_MAX;
    return ENERGY_FEE_CAP;
}

/**
 * One donor, one cargo. Batteries when the dest can unpack and the raw fee
 * is above the prefer line (or the caller is already unpacking). Raw energy
 * otherwise, inside the ordinary cap. Null when both fail the cap.
 */
function chooseEnergyCargo(opt) {
    const o = opt || {};
    const minEnergy = o.minEnergy > 0 ? o.minEnergy : 1;
    const minBattery = o.minBattery > 0 ? o.minBattery : 50;
    const rawOk = o.energyAmount >= minEnergy
        && o.energyFee != null && o.energyFee <= ENERGY_FEE_CAP;
    const batOk = !!o.canUnpack
        && o.batteryAmount >= minBattery
        && o.batteryFee != null && o.batteryFee <= BATTERY_FEE_CAP;
    const wantBattery = !!o.forceBattery || o.energyFee == null || o.energyFee > BATTERY_PREFER_FEE;
    if (batOk && wantBattery) return 'battery';
    if (rawOk) return 'energy';
    if (batOk) return 'battery';
    return null;
}

/** Higher is better. Distance is in the denominator so a short hop wins. */
function cargoScore(delivered, cost, distance) {
    const have = delivered > 0 ? delivered : 0;
    const fee = cost > 0 ? cost : 0;
    const dist = distance > 0 ? distance : 0;
    return have / ((1 + fee) * (1 + dist));
}

function emptyView(allowed) {
    return {
        on: 0,
        allowed: !!allowed,
        pool: 0,
        free: 0,
        surplusRaw: 0,
        unpack: 0,
        reserve: 0,
        offBand: 0,
        onBand: 0,
        targetSum: 0,
        trend: 0,
        falling: 0,
    };
}

function formatEnergy(n) {
    const v = Math.round(n || 0);
    const sign = v < 0 ? '-' : '';
    const a = Math.abs(v);
    if (a >= 1000000) {
        const text = (a / 1000000).toFixed(1);
        return sign + (text.endsWith('.0') ? text.slice(0, -2) : text) + 'M';
    }
    if (a >= 1000) return sign + Math.round(a / 1000) + 'k';
    return sign + String(a);
}

function logFlip(on, pool, band) {
    if (typeof log === 'undefined' || !log || !log.a) return;
    const side = on ? 'on' : 'off';
    log.a(
        'Energy governor ' + side + ' — free liquid ' + formatEnergy(pool)
        + ' (' + side + '-band ' + formatEnergy(band) + ')',
        'EMPIRE:'
    );
}

function readAmounts(room, warehouseAmount) {
    const energy = typeof RESOURCE_ENERGY !== 'undefined' ? RESOURCE_ENERGY : 'energy';
    const battery = typeof RESOURCE_BATTERY !== 'undefined' ? RESOURCE_BATTERY : 'battery';
    if (warehouseAmount) {
        return {
            raw: warehouseAmount(room, energy) || 0,
            batteries: warehouseAmount(room, battery) || 0,
        };
    }
    let raw = 0;
    let batteries = 0;
    const stores = [room.storage, room.terminal, room.factory];
    for (let i = 0; i < stores.length; i++) {
        const store = stores[i] && stores[i].store;
        if (!store) continue;
        raw += store[energy] || 0;
        batteries += store[battery] || 0;
    }
    return {raw: raw, batteries: batteries};
}

function collectRows() {
    const names = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
    let warehouseAmount = null;
    let rawTarget = null;
    try {
        warehouseAmount = require('termKeep').warehouseAmount;
    } catch (e) { /* storage + terminal fallback */
    }
    try {
        rawTarget = require('module.colonyProfile').rawEnergyTarget;
    } catch (e) { /* targets stay 0 */
    }
    const rows = [];
    for (let i = 0; i < names.length; i++) {
        const room = Game.rooms && Game.rooms[names[i]];
        if (!room || !room.controller || !room.controller.my) continue;
        const amounts = readAmounts(room, warehouseAmount);
        let target = 0;
        if (rawTarget) {
            try {
                target = rawTarget(room) || 0;
            } catch (e) {
                target = 0;
            }
        }
        rows.push({raw: amounts.raw, batteries: amounts.batteries, target: target});
    }
    return rows;
}

function empireTrend() {
    let colonyTrend = null;
    try {
        colonyTrend = require('module.energyTracker').colonyTrend;
    } catch (e) {
        return 0;
    }
    if (!colonyTrend) return 0;
    const names = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
    let sum = 0;
    let n = 0;
    for (let i = 0; i < names.length; i++) {
        let t = 0;
        try {
            t = colonyTrend(names[i]) || 0;
        } catch (e) {
            t = 0;
        }
        if (t) {
            sum += t;
            n++;
        }
    }
    return n ? sum / n : 0;
}

let cache = {tick: -1, view: null};
let refreshing = false;

function refresh() {
    if (typeof Game === 'undefined' || !Game || !Game.time) return emptyView(false);
    if (cache.tick === Game.time && cache.view) return cache.view;
    // pickFunnelRoom notes the sink, which asks this. A re-entry must not
    // walk rooms again or clear the sink with a half-built answer.
    if (refreshing) return cache.view || emptyView(false);
    refreshing = true;
    try {
        const memory = typeof Memory !== 'undefined' ? Memory : null;
        const wasOn = !!(memory && memory._energyGov === 1);
        const rows = collectRows();
        const trend = empireTrend();
        let targetSum = 0;
        for (let i = 0; i < rows.length; i++) targetSum += rows[i].target || 0;
        const band = bandsFor(targetSum, trend);
        const summed = poolFromRooms(rows, band.reserve);
        const step = stepGovernor(wasOn, summed.pool, band.offBand, band.onBand);
        if (memory && step.on !== wasOn) {
            if (step.on) memory._energyGov = 1;
            else delete memory._energyGov;
            logFlip(step.on, summed.pool, step.on ? band.onBand : band.offBand);
        }
        const view = {
            on: step.on ? 1 : 0,
            allowed: !!step.allowed,
            pool: summed.pool,
            free: summed.free,
            surplusRaw: summed.surplusRaw,
            unpack: summed.unpack,
            reserve: band.reserve,
            offBand: band.offBand,
            onBand: band.onBand,
            targetSum: targetSum,
            trend: trend,
            falling: band.falling,
        };
        cache = {tick: Game.time, view: view};
        return view;
    } finally {
        refreshing = false;
    }
}

/**
 * How many batteries stay put. The energy reserve converted at unpack
 * yield, and at least BATTERY_RESERVE_FLOOR when that reserve is small.
 */
function batteryReserveCount(reserveEnergy, yieldPer) {
    const y = yieldPer > 0 ? yieldPer : batteryUnpackYield();
    const energy = reserveEnergy > 0 ? reserveEnergy : RESERVE_FLOOR;
    const fromEnergy = Math.ceil(energy / y);
    return fromEnergy > BATTERY_RESERVE_FLOOR ? fromEnergy : BATTERY_RESERVE_FLOOR;
}

/** Free liquid is the pool (spare minus the empire reserve). Negative means below it. */
function funnelUpgradeAllowed(pool) {
    return pool >= 0;
}

/**
 * Funnel unpack needs a non-negative pool and a full batch left above the
 * battery reserve. `batch` is one factory produce (50 batteries).
 */
function funnelUnpackAllowed(pool, batteries, reserveBatteries, batch) {
    if (!funnelUpgradeAllowed(pool)) return false;
    const floor = reserveBatteries > 0 ? reserveBatteries : BATTERY_RESERVE_FLOOR;
    const need = batch > 0 ? batch : 0;
    return (batteries || 0) >= floor + need;
}

/** Hold upgrade spend for the live sink, or for a finished one while the pool is negative. */
function funnelSpendShouldHold(isSink, finishedUnpack, pool) {
    if (!isSink && !finishedUnpack) return false;
    return !funnelUpgradeAllowed(pool);
}

/**
 * Storage energy an OPERATE_CONTROLLER cast must sit above: the room's raw
 * operating target at the spare-stock line (1.5x). Below it the room keeps
 * its energy for its own spending. 0 when the target is unknown.
 */
function controllerSurplusFloor(room) {
    if (!room) return 0;
    try {
        const profile = require('module.colonyProfile');
        return (profile.rawEnergyTarget(room) || 0) * PACK_ENTER_MULT;
    } catch (e) {
        return 0;
    }
}

/**
 * Per-room surplus predicate for OPERATE_CONTROLLER: storage strictly above
 * the surplus floor, a known (non-zero) floor, and the empire governor's
 * discretionary-spend signal on. Fails closed when the floor is unknown.
 */
function controllerSurplusAllowed(room, storageEnergy) {
    if (!room) return false;
    const floor = controllerSurplusFloor(room);
    if (!(floor > 0)) return false;
    if (!((storageEnergy || 0) > floor)) return false;
    return discretionarySpendAllowed();
}

function discretionarySpendAllowed() {
    try {
        return !!refresh().allowed;
    } catch (e) {
        return false;
    }
}

function view() {
    try {
        return refresh();
    } catch (e) {
        return emptyView(false);
    }
}

module.exports = {
    BATTERY_UNPACK_YIELD: BATTERY_UNPACK_YIELD,
    RESERVE_FRAC: RESERVE_FRAC,
    RESERVE_FLOOR: RESERVE_FLOOR,
    GAP_FRAC: GAP_FRAC,
    GAP_FLOOR: GAP_FLOOR,
    TREND_CUT: TREND_CUT,
    ENERGY_FEE_CAP: ENERGY_FEE_CAP,
    BATTERY_PREFER_FEE: BATTERY_PREFER_FEE,
    BATTERY_FEE_CAP: BATTERY_FEE_CAP,
    EMERGENCY_FEE_MAX: EMERGENCY_FEE_MAX,
    ALLY_MINERAL_FEE_MAX: ALLY_MINERAL_FEE_MAX,
    batteryUnpackYield: batteryUnpackYield,
    roomFree: roomFree,
    poolFromRooms: poolFromRooms,
    bandsFor: bandsFor,
    stepGovernor: stepGovernor,
    feeCapFor: feeCapFor,
    chooseEnergyCargo: chooseEnergyCargo,
    cargoScore: cargoScore,
    ENERGY_SEND_MAX: ENERGY_SEND_MAX,
    SPEND_SWING: SPEND_SWING,
    BALANCE_BAND_FLOOR: BALANCE_BAND_FLOOR,
    BALANCE_BAND_FRAC: BALANCE_BAND_FRAC,
    PACK_ENTER_MULT: PACK_ENTER_MULT,
    PACK_EXIT_MULT: PACK_EXIT_MULT,
    PACK_ALWAYS_MULT: PACK_ALWAYS_MULT,
    UNPACK_MULT: UNPACK_MULT,
    BATTERY_RESERVE_FLOOR: BATTERY_RESERVE_FLOOR,
    batteryReserveCount: batteryReserveCount,
    funnelUpgradeAllowed: funnelUpgradeAllowed,
    funnelUnpackAllowed: funnelUnpackAllowed,
    funnelSpendShouldHold: funnelSpendShouldHold,
    spendDeadband: spendDeadband,
    gradeCuts: gradeCuts,
    stepSpendGrade: stepSpendGrade,
    balanceBand: balanceBand,
    balanceExit: balanceExit,
    donateEnterGap: donateEnterGap,
    wantEnterGap: wantEnterGap,
    stepDonate: stepDonate,
    stepWant: stepWant,
    stepPack: stepPack,
    packAllowed: packAllowed,
    stepUnpack: stepUnpack,
    STORAGE_ENERGY_RESERVE: STORAGE_ENERGY_RESERVE,
    STORAGE_DEPLETED_ENERGY: STORAGE_DEPLETED_ENERGY,
    RECOVERY_ENTER_ENERGY: RECOVERY_ENTER_ENERGY,
    RECOVERY_EXIT_ENERGY: RECOVERY_EXIT_ENERGY,
    RECOVERY_HEALTHY_ENERGY: RECOVERY_HEALTHY_ENERGY,
    LOW_LIQUID_TERMINAL_FLOOR: LOW_LIQUID_TERMINAL_FLOOR,
    LOW_LIQUID_STORAGE_FLOOR: LOW_LIQUID_STORAGE_FLOOR,
    LOW_LIQUID_COMBINED_FLOOR: LOW_LIQUID_COMBINED_FLOOR,
    lowLiquidAllows: lowLiquidAllows,
    roomLiquidView: roomLiquidView,
    storageDepleted: storageDepleted,
    stepRecovery: stepRecovery,
    roomInEnergyRecovery: roomInEnergyRecovery,
    recoveryCount: recoveryCount,
    batterySpendEnergy: batterySpendEnergy,
    empireTrend: empireTrend,
    discretionarySpendAllowed: discretionarySpendAllowed,
    controllerSurplusFloor: controllerSurplusFloor,
    controllerSurplusAllowed: controllerSurplusAllowed,
    view: view,
};
