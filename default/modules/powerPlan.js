/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Pure power-bank and operator-ops decisions. No Game access, so node tests
 * can load this file and the tick path stays a few arithmetic checks.
 */

// Observer highway sweep is 8 rooms. Farther banks are staler and the walk
// eats most of a creep life, so only a fat bank is worth that trip.
const POWER_FRESH_RANGE = 8;
const POWER_FAR_MIN_AMOUNT = 2000;

// Calendar padding for what the arithmetic ignores: healers that spawn after
// the attacker, pathing detours, and contested bank seats.
const POWER_PLAN_MARGIN = 1.2;

// Deposit near full (Overmind keeps the creep on station until ~90%).
// Half a carry is the working stock for OPERATE_SPAWN / OPERATE_POWER.
const OPS_DEPOSIT_RATIO = 0.9;
const OPS_KEEP_RATIO = 0.5;
// One room's spawn + power + lab refreshes for thousands of ticks.
const OPS_ROOM_RESERVE = 2000;

/**
 * Calendar ticks (padded by the margin) for n attackers to finish the bank.
 * Relay waves overlap: the spawner times each replacement to arrive as its
 * incumbent dies (lead = spawn + travel plus a small on-site overlap), so
 * after the first wave lands the bank is hit continuously. The calendar is
 * the first wave's spawn + travel plus the mining time. Infinity when inputs
 * are invalid or a body would arrive with under minOnSite ticks of life.
 */
function powerCalendarTicks(opts, n) {
    const hits = opts.hits != null ? opts.hits : opts.maxHits;
    const dpsEach = opts.dpsEach;
    if (!(hits > 0) || !(dpsEach > 0) || !(n >= 1)) return Infinity;
    const travel = (opts.linear + opts.exitHop) * opts.travelPerRoom;
    const onSite = opts.creepLife - opts.spawnTicks - travel;
    if (!(onSite > 0) || onSite < (opts.minOnSite || 0)) return Infinity;
    const mineTicks = Math.ceil(hits / (n * dpsEach));
    const calendar = opts.spawnTicks + travel + mineTicks;
    const margin = opts.margin != null ? opts.margin : POWER_PLAN_MARGIN;
    return Math.ceil(calendar * margin);
}

function planPowerAttackers(opts) {
    const hits = opts.hits != null ? opts.hits : opts.maxHits;
    const ticksLeft = opts.ticksLeft;
    const dpsEach = opts.dpsEach;
    const space = Math.max(1, opts.space || 1);
    const cap = Math.min(space, opts.maxAttackers);
    const travel = (opts.linear + opts.exitHop) * opts.travelPerRoom;
    const onSite = opts.creepLife - opts.spawnTicks - travel;
    if (!(hits > 0) || !(ticksLeft > 0) || !(dpsEach > 0) || !(cap >= 1)) return null;
    // A body that arrives with almost no life left cannot hold the seat.
    if (onSite < opts.minOnSite) return null;
    for (let n = 1; n <= cap; n++) {
        // Replacements overlap, so only the first wave pays spawn + travel
        // (see powerCalendarTicks).
        if (powerCalendarTicks(opts, n) <= ticksLeft) return n;
    }
    return null;
}

function farBankTooSmall(amount, linear, freshRange, farMin) {
    if (amount == null || !(amount > 0)) return false;
    const range = freshRange != null ? freshRange : POWER_FRESH_RANGE;
    const minFar = farMin != null ? farMin : POWER_FAR_MIN_AMOUNT;
    return linear > range && amount < minFar;
}

function haulersDue(hits, dps, eta) {
    if (!hits) return true;
    if (!(dps > 0) || !(eta >= 0)) return false;
    return hits / dps <= eta;
}

function shouldDepositOps(carried, capacity, powerCount) {
    if (!(carried > 0) || !(capacity > 0)) return false;
    // A creep that only knows GENERATE_OPS has nothing to spend them on.
    if ((powerCount || 0) <= 1) return true;
    return carried >= capacity * OPS_DEPOSIT_RATIO;
}

function opsDepositAmount(carried, capacity, powerCount) {
    if (!(carried > 0)) return 0;
    if ((powerCount || 0) <= 1) return carried;
    const amount = Math.floor(carried - capacity * OPS_KEEP_RATIO);
    return amount > 0 ? amount : 0;
}

function shouldGenerateOps(carried, capacity, roomOps, powerCount) {
    if (!(capacity > 0)) return false;
    if (carried >= capacity) return false;
    if ((powerCount || 0) <= 1) return true;
    if ((roomOps || 0) >= OPS_ROOM_RESERVE && carried >= capacity * OPS_KEEP_RATIO) return false;
    return true;
}

// OPERATE_POWER spends 200 ops. A player fight keeps that on the creep so
// OPERATE_TOWER (10) and OPERATE_SPAWN (100) still have a reserve.
const OPS_THREAT_RESERVE = 200;
const SHELTER_HIT_RATIO = 0.5;

function threatDefense(level) {
    return (level || 0) >= 3;
}

/**
 * OPERATE_TOWER. Threat 3+ is a player. Threat 2 is invaders, and a
 * low-risk cleanup does not spend the ops. Below that, towers are enough.
 */
function operateTowerFires(threatLevel, lowRisk) {
    const level = threatLevel || 0;
    if (level >= 3) return true;
    if (level === 2) return !lowRisk;
    return false;
}

/**
 * OPERATE_SPAWN. Threat 2+ always fires so defenders rebuild faster. Otherwise
 * it fires only when a spawn is busy or a spawn queue is waiting.
 */
function operateSpawnFires(opts) {
    const o = opts || {};
    if ((o.threatLevel || 0) >= 2) return true;
    if ((o.busySpawns || 0) > 0) return true;
    if ((o.queueDepth || 0) > 0) return true;
    return false;
}

/**
 * OPERATE_POWER needs a room that can process power and power stock to spend.
 */
function operatePowerFires(opts) {
    const o = opts || {};
    return !!o.canProcessPower && (o.powerAvailable || 0) > 0;
}

/**
 * OPERATE_STORAGE. Fires once the store is at least 85% full, so the boost
 * is spent where capacity is actually under pressure.
 */
function operateStorageFires(opts) {
    const o = opts || {};
    const base = o.baseCapacity > 0 ? o.baseCapacity : 0;
    if (!(base > 0)) return false;
    return (o.usedCapacity || 0) / base >= 0.85;
}

/**
 * OPERATE_TERMINAL. Fires for a market hub, a pending transfer, or the
 * terminal flagged on cooldown, and otherwise once it is at least 80% full.
 */
function operateTerminalFires(opts) {
    const o = opts || {};
    if (o.isMarketHub || o.hasPendingTransfer || o.onCooldown) return true;
    const base = o.baseCapacity > 0 ? o.baseCapacity : 0;
    if (!(base > 0)) return false;
    return (o.usedCapacity || 0) / base >= 0.80;
}

/**
 * OPERATE_FACTORY. Fires only when the needed commodity is leveled
 * (neededCommodity is its level, 0 if none) and matches the factory level.
 * A factory that is merely producing does not qualify on its own.
 */
function operateFactoryFires(opts) {
    const o = opts || {};
    const level = o.factoryLevel || 0;
    return level > 0 && (o.neededCommodity || 0) === level;
}

/**
 * Stop wandering. Invaders and worse, or a power creep under half hits.
 * Idle parking is separate and always prefers a rampart.
 */
function operatorHoldsRampart(threatLevel, hits, hitsMax) {
    if ((threatLevel || 0) >= 2) return true;
    if (hitsMax > 0 && hits < hitsMax * SHELTER_HIT_RATIO) return true;
    return false;
}

function opsWithdrawAmount(carried, capacity, reserve) {
    const have = carried > 0 ? carried : 0;
    const cap = capacity > 0 ? capacity : 0;
    const want = reserve > 0 ? reserve : OPS_THREAT_RESERVE;
    const goal = cap > 0 ? Math.min(want, cap) : want;
    if (have >= goal) return 0;
    return goal - have;
}

function tileEdgeDist(tile) {
    return Math.min(tile.x, tile.y, 49 - tile.x, 49 - tile.y);
}

function hostileNear(tile, foes) {
    for (let i = 0; i < foes.length; i++) {
        const foe = foes[i];
        if (!foe) continue;
        const dx = tile.x > foe.x ? tile.x - foe.x : foe.x - tile.x;
        const dy = tile.y > foe.y ? tile.y - foe.y : foe.y - tile.y;
        if ((dx > dy ? dx : dy) <= 3) return true;
    }
    return false;
}

function rampartScore(tile, danger) {
    let score = tileEdgeDist(tile) * 4;
    const hits = tile.hits || 0;
    score += hits >= 4000000 ? 40 : Math.floor(hits / 100000);
    if (tile.edge) score -= 500;
    if (tile.wallLine) score -= 400;
    if (tile.road) score -= 220;
    if (tile.apron) score -= 260;
    if (tile.hubBlock) score -= 180;
    if (tile.sealLine) score -= 1200;
    if (danger) score -= 800;
    return score;
}

function betterRampart(score, tile, bestScore, best) {
    if (!best) return true;
    if (score !== bestScore) return score > bestScore;
    const hits = tile.hits || 0;
    const other = best.hits || 0;
    if (hits !== other) return hits > other;
    const id = tile.id == null ? '' : String(tile.id);
    const bestId = best.id == null ? '' : String(best.id);
    return id < bestId;
}

/**
 * Stand tile for an operator. Interior owned ramparts beat the wall line,
 * the map edge, roads, the spawn apron, and the hub. A hostile within
 * range 3 loses when any quieter rampart exists.
 * tiles: {id, x, y, hits, blocked, edge, wallLine, road, apron, hubBlock}
 */
function pickOperatorRampart(tiles, hostiles) {
    const list = tiles || [];
    const foes = hostiles || [];
    let best = null;
    let bestScore = -Infinity;
    let safe = null;
    let safeScore = -Infinity;
    for (let i = 0; i < list.length; i++) {
        const tile = list[i];
        if (!tile || tile.blocked || !(tile.hits > 0)) continue;
        if (tile.x == null || tile.y == null) continue;
        // Seal/wall-line ramparts and hub or road tiles are never idle stands
        // while any other owned rampart exists; the score alone can still lose.
        if (tile.sealLine || tile.hubBlock || tile.road) continue;
        const danger = hostileNear(tile, foes);
        const score = rampartScore(tile, danger);
        if (betterRampart(score, tile, bestScore, best)) {
            best = tile;
            bestScore = score;
        }
        if (!danger && betterRampart(score, tile, safeScore, safe)) {
            safe = tile;
            safeScore = score;
        }
    }
    return safe || best;
}

// Ring of 8 tiles around a bank, as [dx, dy].
const SEAT_RING = [[-1, -1], [0, -1], [1, -1], [-1, 0], [1, 0], [-1, 1], [0, 1], [1, 1]];

function seatKey(x, y) {
    return x + ',' + y;
}

/** Every size-k combination of list (list is at most 8 long). */
function seatCombos(list, k) {
    const out = [];
    const pick = [];
    const walk = (start) => {
        if (pick.length === k) {
            out.push(pick.slice());
            return;
        }
        for (let i = start; i <= list.length - (k - pick.length); i++) {
            pick.push(list[i]);
            walk(i + 1);
            pick.pop();
        }
    };
    walk(0);
    return out;
}

/** Augmenting path: give slot a healer tile, re-homing earlier slots if needed. */
function augmentSlot(slot, slotSeat, adj, owner, seen) {
    const list = adj[slotSeat[slot]];
    for (let i = 0; i < list.length; i++) {
        const h = list[i];
        if (seen[h]) continue;
        seen[h] = true;
        if (owner[h] === -1 || augmentSlot(owner[h], slotSeat, adj, owner, seen)) {
            owner[h] = slot;
            return true;
        }
    }
    return false;
}

/** True when every attacker in group can get perSeat private healer tiles. */
function seatGroupFits(group, bankX, bankY, walk, perSeat) {
    const inGroup = new Set(group.map((s) => seatKey(s.x, s.y)));
    const healerAt = new Map();
    const healers = [];
    for (const s of group) {
        for (let dx = -1; dx <= 1; dx++) {
            for (let dy = -1; dy <= 1; dy++) {
                const x = s.x + dx;
                const y = s.y + dy;
                const k = seatKey(x, y);
                if ((x === bankX && y === bankY) || inGroup.has(k) || healerAt.has(k)) continue;
                if (!walk(x, y)) continue;
                healerAt.set(k, healers.length);
                healers.push({x, y});
            }
        }
    }
    const adj = group.map((s) => {
        const list = [];
        for (let h = 0; h < healers.length; h++) {
            if (Math.max(Math.abs(healers[h].x - s.x), Math.abs(healers[h].y - s.y)) <= 1) list.push(h);
        }
        return list;
    });
    const slotSeat = [];
    for (let a = 0; a < group.length; a++) {
        for (let j = 0; j < perSeat; j++) slotSeat.push(a);
    }
    const owner = new Array(healers.length).fill(-1);
    for (let slot = 0; slot < slotSeat.length; slot++) {
        const seen = new Array(healers.length).fill(false);
        if (!augmentSlot(slot, slotSeat, adj, owner, seen)) return false;
    }
    return true;
}

/**
 * How many attackers can physically stand next to a bank, each with its own
 * healers. isWalkable(x, y) is supplied by the caller (walls and blocking
 * structures excluded). Tiles outside 1..48 are never walkable.
 * Returns the largest k <= maxAttackers that fits, or 0.
 */
function powerSeatCapacity(bankX, bankY, isWalkable, maxAttackers, healersPer) {
    const perSeat = healersPer > 0 ? healersPer : 2;
    const walk = (x, y) => x >= 1 && x <= 48 && y >= 1 && y <= 48 && !!isWalkable(x, y);
    const seats = [];
    for (let i = 0; i < SEAT_RING.length; i++) {
        const x = bankX + SEAT_RING[i][0];
        const y = bankY + SEAT_RING[i][1];
        if (walk(x, y)) seats.push({x, y});
    }
    const top = Math.min(maxAttackers || 0, seats.length);
    for (let k = top; k >= 1; k--) {
        const groups = seatCombos(seats, k);
        for (let g = 0; g < groups.length; g++) {
            if (seatGroupFits(groups[g], bankX, bankY, walk, perSeat)) return k;
        }
    }
    return 0;
}

/**
 * A bank that decayed (or was looted by others) leaves no power, so the op
 * must end instead of sending haulers.
 */
function powerBankGoneOutcome(hasLoot) {
    return hasLoot ? 'complete' : 'end';
}

function powerOpAlive(op) {
    return !!op && typeof op === 'object' && op.type === 'power';
}

/**
 * Planning stays unboosted unless boosts are actually reserved for the squad;
 * empire-wide stock does not count.
 */
function powerPlanBoostMult(reservedMult) {
    return typeof reservedMult === 'number' && reservedMult > 1 ? reservedMult : 1;
}

/**
 * True when a lab carries a flag that keeps it out of boost work: an unboost
 * lab, a reagent hold, a boost claim, or a pause. The lab controller inlines
 * this same check in its hot loop (see module.labController) to avoid a
 * cross-module call per lab per tick; keep the two in sync.
 */
function labFlagBlocked(mem) {
    return !!(mem && (mem.unboost || mem.itemNeeded || mem.neededBoost || mem.paused));
}

/**
 * OPERATE_LAB. Fires only on a lab free of flags that holds room for the
 * product, while the hub holds the reagents it reacts from.
 * Callers must short-circuit cheap rejects (dry hub, flags, wrong mineral)
 * before computing hasFreeCapacity: JS evaluates arguments eagerly, so
 * getFreeCapacity() inside the opts object is paid even for blocked labs.
 * That eager store read on every lab was the PR714 CPU spike.
 */
function operateLabFires(opts) {
    if (!opts || !opts.hubReagentsReady) return false;
    if (opts.isUnboost || opts.isReagent || opts.isBoostClaimed || opts.isPaused || opts.wrongMineral) return false;
    return !!opts.hasFreeCapacity;
}

// OPERATE_CONTROLLER lifts upgrade for a fixed window. Recast only once the
// window is nearly spent so a cast does not overlap a live one.
const OPERATE_CONTROLLER_REFRESH = 10;
// Screeps cost of OPERATE_CONTROLLER. Used when a caller does not supply
// opsCost, so the pure gate fails closed below the real cast cost.
const OPERATE_CONTROLLER_OPS_COST = 200;

/**
 * StructureController.upgradeBlocked is the number of ticks remaining, not an
 * absolute game tick. Any positive value means upgrades are blocked now.
 */
function controllerUpgradeBlocked(ticksRemaining) {
    return (ticksRemaining || 0) > 0;
}

/**
 * OPERATE_CONTROLLER on an owned RCL8 controller. This is the one gate for
 * every cast decision: no upgrade block, no threat-level defense, ops in hand,
 * no effect already running, some upgrader capacity to consume the boost, and
 * storage above the governor's surplus floor with discretionary spend allowed.
 * upgradeBlocked is a boolean; callers derive it from the controller's
 * ticks-remaining value with controllerUpgradeBlocked, never from Game.time.
 */
function operateControllerFires(opts) {
    const o = opts || {};
    if (!(o.controllerLevel >= 8) || o.upgradeBlocked) return false;
    if (threatDefense(o.threatLevel)) return false;
    if ((o.effectTicks || 0) >= OPERATE_CONTROLLER_REFRESH) return false;
    const opsCost = o.opsCost > 0 ? o.opsCost : OPERATE_CONTROLLER_OPS_COST;
    if ((o.carriedOps || 0) < opsCost) return false;
    if (!(o.consumerCapacity > 0)) return false;
    if (!(o.storageEnergy > o.surplusFloor)) return false;
    return !!o.governorSurplus;
}

/** True while an OPERATE_CONTROLLER effect has ticks left on the controller. */
function controllerOpActive(ticksRemaining) {
    return (ticksRemaining || 0) > 0;
}

module.exports = {
    POWER_FRESH_RANGE,
    POWER_FAR_MIN_AMOUNT,
    POWER_PLAN_MARGIN,
    OPS_DEPOSIT_RATIO,
    OPS_KEEP_RATIO,
    OPS_ROOM_RESERVE,
    OPS_THREAT_RESERVE,
    SHELTER_HIT_RATIO,
    planPowerAttackers,
    powerCalendarTicks,
    powerSeatCapacity,
    farBankTooSmall,
    haulersDue,
    shouldDepositOps,
    opsDepositAmount,
    shouldGenerateOps,
    threatDefense,
    operateTowerFires,
    operateSpawnFires,
    operatePowerFires,
    operateStorageFires,
    operateTerminalFires,
    operateFactoryFires,
    operatorHoldsRampart,
    opsWithdrawAmount,
    pickOperatorRampart,
    powerBankGoneOutcome,
    powerOpAlive,
    powerPlanBoostMult,
    labFlagBlocked,
    operateLabFires,
    operateControllerFires,
    controllerOpActive,
    controllerUpgradeBlocked,
    OPERATE_CONTROLLER_REFRESH,
    OPERATE_CONTROLLER_OPS_COST,
};
