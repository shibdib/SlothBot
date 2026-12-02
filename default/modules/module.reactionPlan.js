/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Pure lab and factory decisions. No Game or Memory access.
 *
 * Lab stock: stop a finished boost once the empire already holds the cutoff,
 * but keep a short local batch when a higher priority compound still needs it.
 * Overmind's Abathur skips a target the colony already has
 * (src/resources/Abathur.ts getReactionQueue). Hivemind's lab manager
 * prefers the product it has least of and caps T1
 * (src/empire/lab-manager.ts).
 *
 * Factory: one produce() batch is worth running only when every input and the
 * output have a known sell price and the output credits exceed the inputs.
 * Hivemind makes a commodity when the factory level matches and the components
 * are on hand (src/factory-manager.ts mayCreateCommodities). The price check
 * is the extra gate so a full tier-0 pile is not cooked into a loss.
 *
 * The ask is the one the market desk uses when the room has space: history
 * mean plus half a standard deviation (termMarketMath.aboveMarketAsk). The
 * median is only a fallback. An empty history row is not a price, including
 * the cache's placeholder 1.
 */

'use strict';

function empireStockFilled(empireAmount, cutoff) {
    return cutoff > 0 && empireAmount >= cutoff;
}

/**
 * Cooldown of the soonest lab that can still run the current reaction.
 * 0 means a lab is ready this tick, or no lab is usable (caller should
 * retarget instead of sleeping).
 * rows: {usable, cooldown}
 */
function soonestReactionCooldown(rows) {
    if (!rows || !rows.length) return 0;
    let best = Infinity;
    let saw = false;
    for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        if (!row || !row.usable) continue;
        saw = true;
        const cd = row.cooldown || 0;
        if (cd < best) best = cd;
    }
    if (!saw) return 0;
    return best;
}

/**
 * True when `goal` is `needle` or is reacted from it. `components[product]`
 * is the list of direct reagents. `seen` stops a bad cycle.
 */
function chainUses(components, goal, needle, seen) {
    if (!goal || !needle) return false;
    if (goal === needle) return true;
    const parts = components && components[goal];
    if (!parts || !parts.length) return false;
    if (!seen) seen = Object.create(null);
    if (seen[goal]) return false;
    seen[goal] = 1;
    for (let i = 0; i < parts.length; i++) {
        if (chainUses(components, parts[i], needle, seen)) return true;
    }
    return false;
}

/**
 * A goal is still open when the empire is under its cutoff, or a staging
 * room is short of it even though some other room already holds the compound.
 * goals: {boost, empire, cutoff, stagingShort}
 */
function goalOpen(goal) {
    if (!goal) return false;
    if (goal.stagingShort) return true;
    return goal.cutoff > 0 && (goal.empire || 0) < goal.cutoff;
}

/**
 * Empire or the staging room still needs a parent of `needle`, and this room
 * is under a working batch of it.
 * goals: {boost, empire, cutoff, stagingShort}
 * `empireNeedle` is the empire pile of the intermediate. A far room holding
 * some of that pile does not retire the batch; only the local amount does.
 */
function keepMakingPrecursor(goals, needle, localAmount, workingStock, usesFn, empireNeedle) {
    if (!(workingStock > 0) || !(localAmount < workingStock)) return false;
    if (!goals || !usesFn) return false;
    // Touch the empire pile so callers can pass the ledger through. It is not
    // a stop: "someone, somewhere, has some" is not a full chain.
    if (empireNeedle < 0) return false;
    for (let i = 0; i < goals.length; i++) {
        const goal = goals[i];
        if (!goal || goal.boost === needle) continue;
        if (!goalOpen(goal)) continue;
        if (usesFn(goal.boost, needle)) return true;
    }
    return false;
}

// Launch rooms hold a few waves, not the old 50k–100k stockpile.
const LOCAL_COMBAT_MIN = 3000;
const LOCAL_COMBAT_MAX = 10000;

/**
 * Two-wave stock clamped into the local working band. 0 stays 0 so a
 * non-combat resource does not grow a combat pile.
 */
function localCombatKeep(twoWaveStock) {
    const stock = twoWaveStock || 0;
    if (!(stock > 0)) return 0;
    if (stock < LOCAL_COMBAT_MIN) return LOCAL_COMBAT_MIN;
    if (stock > LOCAL_COMBAT_MAX) return LOCAL_COMBAT_MAX;
    return stock;
}

/**
 * Empire combat target. One wave times a few concurrent sieges, and a modest
 * multiple of the local pile times lab-room count. The multiple is capped so
 * 25 lab rooms do not each aim at a full stockpile.
 * `oneWave` is the mineral cost of one wave. `labRooms` is how many rooms can cook.
 */
function globalCombatSetpoint(oneWave, labRooms) {
    if (!(oneWave > 0)) return 0;
    const rooms = labRooms > 0 ? labRooms : 1;
    const sieges = Math.max(2, Math.min(4, Math.ceil(rooms / 6)));
    const bySiege = oneWave * sieges;
    const local = localCombatKeep(oneWave * 2);
    const multiple = Math.max(2, Math.min(6, Math.ceil(rooms / 4)));
    return Math.max(bySiege, local * multiple);
}

const SHARED_BASES = {H: 1, O: 1, X: 1};

function compoundTier(components, boost, seen) {
    const parts = components && components[boost];
    if (!parts || !parts.length) return 0;
    if (!seen) seen = Object.create(null);
    if (seen[boost]) return 0;
    seen[boost] = 1;
    let best = 0;
    for (let i = 0; i < parts.length; i++) {
        const tier = compoundTier(components, parts[i], seen);
        if (tier > best) best = tier;
    }
    return best + 1;
}

/**
 * The one base mineral that identifies this chain (L for heal, K for ranged).
 * Shared bases (H, O, X) and chains that use several minerals return null.
 */
function chainMineral(components, boost) {
    const found = Object.create(null);
    const seen = Object.create(null);
    const stack = [boost];
    while (stack.length) {
        const cur = stack.pop();
        if (!cur || seen[cur]) continue;
        seen[cur] = 1;
        const parts = components && components[cur];
        if (!parts || !parts.length) {
            if (!SHARED_BASES[cur]) found[cur] = 1;
            continue;
        }
        for (let i = 0; i < parts.length; i++) stack.push(parts[i]);
    }
    const keys = Object.keys(found);
    return keys.length === 1 ? keys[0] : null;
}

/**
 * Cookable steps under `root` (not the root, not bare minerals).
 * Each row is {boost, reagents, tier, mineral}.
 */
function chainCompounds(components, root) {
    const out = [];
    if (!root || !components) return out;
    const seen = Object.create(null);
    const queue = [root];
    seen[root] = 1;
    while (queue.length) {
        const cur = queue.shift();
        const parts = components[cur];
        if (!parts) continue;
        for (let i = 0; i < parts.length; i++) {
            const part = parts[i];
            if (!part || seen[part]) continue;
            seen[part] = 1;
            const reagents = components[part];
            if (!reagents || !reagents.length) continue;
            out.push({
                boost: part,
                reagents: reagents.slice(),
                tier: compoundTier(components, part),
                mineral: chainMineral(components, part),
            });
            queue.push(part);
        }
    }
    return out;
}

function canRunJob(room, job) {
    const req = job && job.reagents;
    if (!room || !req || req.length < 2) return false;
    const need = job.need > 0 ? job.need : 1;
    const stock = room.stock || {};
    for (let i = 0; i < req.length; i++) {
        if ((stock[req[i]] || 0) < need) return false;
    }
    return true;
}

/**
 * Empire-level feasibility for one reaction job. A reagent is usable when
 * `supplyOf(reagent)` covers one batch (`job.need`), or when another job in
 * `jobsByBoost` produces it and that job is itself feasible. Memoised and
 * cycle-safe: a loop falls back to on-hand supply instead of recursing.
 * Room-local stock is still `canRunJob()`; this only answers "can the
 * empire feed this chain at all?"
 */
function jobFeasible(job, supplyOf, jobsByBoost, memo, stack) {
    if (!job || !job.boost) return false;
    const id = job.boost;
    if (memo && memo[id] !== undefined) return memo[id];
    if (!memo) memo = Object.create(null);
    if (!stack) stack = Object.create(null);
    if (stack[id]) return false;
    stack[id] = 1;
    const reagents = job.reagents || [];
    const need = job.need > 0 ? job.need : 1;
    let ok = true;
    for (let i = 0; i < reagents.length; i++) {
        const res = reagents[i];
        const producer = jobsByBoost && jobsByBoost[res];
        if (producer && producer.boost && producer.boost !== id && !stack[producer.boost]) {
            if (jobFeasible(producer, supplyOf, jobsByBoost, memo, stack)) continue;
        }
        const have = typeof supplyOf === 'function' ? (supplyOf(res) || 0) : 0;
        if (have >= need) continue;
        ok = false;
        break;
    }
    stack[id] = 0;
    memo[id] = ok;
    return ok;
}

function mineralFeeds(room, job) {
    if (!room || !room.mineral || !job || !job.reagents) return false;
    for (let i = 0; i < job.reagents.length; i++) {
        if (job.reagents[i] === room.mineral) return true;
    }
    return false;
}

/**
 * Give each lab room at most one compound.
 * Reagent holders and base-mineral rooms go first. Terminal T3s take one
 * room (two once every open step has a cook) so the rest of the empire
 * cooks precursors or a different short compound.
 * rooms: {name, stock, mineral, current}
 * jobs: {boost, deficit, staging, tier, reagents, mineral, rank, need}
 * Returns {roomName: boost}.
 */
function assignLabTargets(rooms, jobs) {
    const assignment = Object.create(null);
    const roomList = [];
    const seenRoom = Object.create(null);
    for (let i = 0; i < (rooms ? rooms.length : 0); i++) {
        const room = rooms[i];
        if (!room || !room.name || seenRoom[room.name]) continue;
        seenRoom[room.name] = 1;
        roomList.push(room);
    }
    const jobList = [];
    const seenJob = Object.create(null);
    for (let i = 0; i < (jobs ? jobs.length : 0); i++) {
        const job = jobs[i];
        if (!job || !job.boost || seenJob[job.boost]) continue;
        if (!(job.deficit > 0) && !job.staging) continue;
        // Skip chains the empire cannot feed. A staging (siege) job always
        // keeps a cook even when `feasible` is false.
        if (job.feasible === false && !job.staging) continue;
        seenJob[job.boost] = 1;
        jobList.push(job);
    }
    if (!roomList.length || !jobList.length) return assignment;
    roomList.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    jobList.sort((a, b) => (a.rank || 0) - (b.rank || 0) || (a.boost < b.boost ? -1 : 1));

    const used = Object.create(null);
    const count = Object.create(null);

    function take(room, job) {
        used[room.name] = 1;
        count[job.boost] = (count[job.boost] || 0) + 1;
        assignment[room.name] = job.boost;
    }

    function pickRoom(want, ok) {
        let best = null;
        for (let i = 0; i < roomList.length; i++) {
            const room = roomList[i];
            if (used[room.name] || (ok && !ok(room))) continue;
            if (!best) {
                best = room;
                continue;
            }
            // Keep the room already cooking this step when both qualify.
            const bestSticky = best.current === want;
            const roomSticky = room.current === want;
            if (roomSticky && !bestSticky) best = room;
        }
        return best;
    }

    // Ranks under 5000 are the open combat / staging chains. A peaceful
    // upgrade the room can already cook must not steal the only lab from those.
    function urgent(job) {
        return (job.rank || 0) < 5000;
    }

    function claimCapable(onlyUrgent) {
        for (let j = 0; j < jobList.length; j++) {
            const job = jobList[j];
            if (count[job.boost]) continue;
            if (onlyUrgent && !urgent(job)) continue;
            if (!onlyUrgent && urgent(job)) continue;
            const room = pickRoom(job.boost, (room) => canRunJob(room, job));
            if (room) take(room, job);
        }
    }

    // Pass 1: a room that already holds both reagents takes that urgent step.
    claimCapable(true);

    // Pass 2: the base-mineral room cooks the urgent step that uses its deposit.
    for (let j = 0; j < jobList.length; j++) {
        const job = jobList[j];
        if (!urgent(job) || count[job.boost]) continue;
        const room = pickRoom(job.boost, (room) => mineralFeeds(room, job));
        if (room) take(room, job);
    }

    // Pass 3: every open T3 gets a lead room, mineral match first.
    for (let j = 0; j < jobList.length; j++) {
        const job = jobList[j];
        if ((job.tier || 0) < 3 || count[job.boost]) continue;
        let room = pickRoom(job.boost, (room) => room.mineral && job.mineral && room.mineral === job.mineral);
        if (!room) room = pickRoom(job.boost, null);
        if (room) take(room, job);
    }

    // Pass 1b: remaining rooms that can cook a non-urgent compound do that.
    claimCapable(false);

    function lowestPrecursor() {
        let low = Infinity;
        for (let j = 0; j < jobList.length; j++) {
            const job = jobList[j];
            if ((job.tier || 0) >= 3) continue;
            const have = count[job.boost] || 0;
            if (have < low) low = have;
        }
        return low;
    }

    // Pass 4: leftover rooms spread across remaining (feasible) precursors.
    // A T3 does not take a second room while any precursor is uncooked, and
    // never more than two. Precursors take turns so one hydroxide step does
    // not absorb every room. A leftover room with no feasible job is left
    // unassigned; labController falls back to its own reachability list.
    let guard = roomList.length + 1;
    while (guard--) {
        let placed = false;
        const low = lowestPrecursor();
        const bare = low === 0;
        for (let j = 0; j < jobList.length; j++) {
            const job = jobList[j];
            const have = count[job.boost] || 0;
            const t3 = (job.tier || 0) >= 3;
            if (t3 && (have >= 2 || (have >= 1 && bare))) continue;
            if (!t3 && have > low) continue;
            const room = pickRoom(job.boost, null);
            if (!room) return assignment;
            take(room, job);
            placed = true;
            break;
        }
        if (!placed) break;
    }
    return assignment;
}

/**
 * Sell price read from a MARKET_HISTORY row. Rooms with space list at the
 * history mean plus half a standard deviation. Median (the cache's `avg`)
 * is the fallback when that mean is missing. 0 means unknown.
 */
function listedSellPrice(data) {
    if (!data || !(Number(data.entries) > 0)) return 0;
    const mean = parseFloat(data.mean);
    const std = parseFloat(data.stdDev);
    let premium = 0;
    if (mean > 0) premium = mean + (std > 0 ? std / 2 : 0);
    const median = parseFloat(data.median) || parseFloat(data.avg);
    const floor = median > 0 ? median * 0.8 : 0;
    if (premium > 0) return Math.max(premium, floor);
    return median > 0 ? median : 0;
}

/**
 * Credits out minus credits in for one factory batch.
 * priceOf returns 0 when the price is unknown. Unknown is not a guess:
 * the caller skips the recipe.
 */
function batchMargin(recipe, priceOf) {
    if (!recipe || !(recipe.amount > 0) || !recipe.components || !priceOf) return null;
    const outPrice = priceOf(recipe.product);
    if (!(outPrice > 0)) return null;
    let cost = 0;
    const components = recipe.components;
    for (const key in components) {
        const qty = components[key];
        if (!(qty > 0)) continue;
        const price = priceOf(key);
        if (!(price > 0)) return null;
        cost += price * qty;
    }
    return outPrice * recipe.amount - cost;
}

/**
 * Best next-tier product the factory can run one batch of.
 * candidates: {resource, amount, components, cap}
 * stockOf(resource) is on-hand. priceOf as in batchMargin.
 * Returns the resource name, or null.
 */
function bestProfitableStep(candidates, priceOf, stockOf) {
    if (!candidates || !candidates.length || !priceOf || !stockOf) return null;
    let best = null;
    let bestMargin = 0;
    for (let i = 0; i < candidates.length; i++) {
        const row = candidates[i];
        if (!row || !row.resource || !(row.amount > 0) || !row.components) continue;
        const cap = row.cap > 0 ? row.cap : 0;
        if (cap && stockOf(row.resource) >= cap) continue;
        let ready = true;
        for (const key in row.components) {
            const qty = row.components[key];
            if (qty > 0 && stockOf(key) < qty) {
                ready = false;
                break;
            }
        }
        if (!ready) continue;
        const margin = batchMargin({
            product: row.resource,
            amount: row.amount,
            components: row.components,
        }, priceOf);
        if (!(margin > 0)) continue;
        if (!best || margin > bestMargin) {
            best = row.resource;
            bestMargin = margin;
        }
    }
    return best;
}

/**
 * Ops burned for one factory batch while OPERATE_FACTORY is up.
 * The power lasts `duration` ticks and the recipe waits `cooldown`, so a
 * 1000-tick effect covers ceil(duration / cooldown) batches.
 */
function opsPerBatch(cooldown, powerInfo) {
    const ops = powerInfo && powerInfo.ops;
    const duration = powerInfo && powerInfo.duration;
    if (!(ops > 0) || !(duration > 0) || !(cooldown > 0)) return 0;
    const batches = Math.ceil(duration / cooldown);
    if (!(batches > 0)) return 0;
    return ops / batches;
}

function operateFactoryInfo(powerInfo) {
    const info = powerInfo || {};
    return {
        ops: info.ops > 0 ? info.ops : 100,
        duration: info.duration > 0 ? info.duration : 1000,
        opsResource: info.opsResource || 'ops',
    };
}

/**
 * Walk the single upgrade chain that starts at `root` (the tier-0 commodity).
 * `consumers[input]` lists recipes that take that input. The next tier is the
 * lowest factory level among those, so a bar that also happens to use the
 * commodity does not pull the chain sideways.
 */
function commodityChain(root, consumers, recipes) {
    const chain = [];
    if (!root) return chain;
    const seen = Object.create(null);
    let current = root;
    while (current && !seen[current] && chain.length < 8) {
        seen[current] = 1;
        chain.push(current);
        const list = consumers && consumers[current];
        if (!list || !list.length) break;
        let next = null;
        let nextLevel = Infinity;
        for (let i = 0; i < list.length; i++) {
            const name = list[i];
            if (seen[name]) continue;
            const def = recipes && recipes[name];
            if (!def || !def.components || !def.level) continue;
            if (def.level < nextLevel) {
                next = name;
                nextLevel = def.level;
            }
        }
        current = next;
    }
    return chain;
}

/**
 * Credits to buy one unit of `resource` if we crafted it from market-priced
 * leaves. Energy, minerals, ops, and anything without a recipe use `priceOf`.
 * A leveled recipe adds OPERATE_FACTORY ops. 0 means the price is unknown.
 * `memo` is per walk so a chain does not price the same bar twice.
 */
function unitCost(resource, recipes, priceOf, powerInfo, memo) {
    if (!resource || !priceOf) return 0;
    const info = operateFactoryInfo(powerInfo);
    if (memo && memo[resource] != null) return memo[resource];
    const recipe = recipes && recipes[resource];
    const market = priceOf(resource);
    // Energy unpacks from batteries and batteries pack energy. Pricing energy
    // at the cached energy ask breaks that cycle. Ops are bought, not cooked.
    const leaf = !recipe || !recipe.components || resource === info.opsResource || resource === 'energy';
    if (leaf) {
        const cost = market > 0 ? market : 0;
        if (memo) memo[resource] = cost;
        return cost;
    }
    if (memo) memo[resource] = 0;
    let prod = 0;
    let ok = true;
    for (const key in recipe.components) {
        const qty = recipe.components[key];
        if (!(qty > 0)) continue;
        const unit = unitCost(key, recipes, priceOf, info, memo);
        if (!(unit > 0)) {
            ok = false;
            break;
        }
        prod += unit * qty;
    }
    if (ok && recipe.level) {
        const opsUnit = unitCost(info.opsResource, recipes, priceOf, info, memo);
        const per = opsPerBatch(recipe.cooldown, info);
        if (!(opsUnit > 0) || !(per > 0)) ok = false;
        else prod += opsUnit * per;
    }
    let cost = 0;
    if (ok && recipe.amount > 0) cost = prod / recipe.amount;
    else if (market > 0) cost = market;
    if (memo) memo[resource] = cost;
    return cost;
}

/**
 * Output ask times batch amount, divided by the recursive input cost.
 * Above 1, the batch is worth more than the inputs it burns. 0 is unknown
 * or a loss. Leveled recipes that have no ops price return 0.
 */
function chainMargin(resource, recipes, priceOf, powerInfo) {
    const def = recipes && recipes[resource];
    if (!def || !(def.amount > 0) || !def.components || !priceOf) return 0;
    const info = operateFactoryInfo(powerInfo);
    const memo = Object.create(null);
    let cost = 0;
    for (const key in def.components) {
        const qty = def.components[key];
        if (!(qty > 0)) continue;
        const unit = unitCost(key, recipes, priceOf, info, memo);
        if (!(unit > 0)) return 0;
        cost += unit * qty;
    }
    if (def.level) {
        const opsUnit = unitCost(info.opsResource, recipes, priceOf, info, memo);
        const per = opsPerBatch(def.cooldown, info);
        if (!(opsUnit > 0) || !(per > 0)) return 0;
        cost += opsUnit * per;
    }
    const out = priceOf(resource);
    if (!(out > 0) || !(cost > 0)) return 0;
    return (out * def.amount) / cost;
}

/**
 * Best commodity in `chain` this factory level can produce.
 * Level 0 (and unleveled recipes) are always allowed. A leveled recipe
 * runs only at that factory level. The winner must clear a margin of 1
 * and pass `canRun` (inputs on hand, energy, cap). Returns
 * `{resource, margin}` or null when nothing beats selling the inputs.
 */
function bestChainTier(chain, factoryLevel, recipes, priceOf, powerInfo, canRun) {
    if (!chain || !chain.length || !priceOf) return null;
    const level = factoryLevel || 0;
    let best = null;
    let bestMargin = 1;
    for (let i = 0; i < chain.length; i++) {
        const resource = chain[i];
        const def = recipes && recipes[resource];
        if (!def || !(def.amount > 0) || !def.components) continue;
        const recipeLevel = def.level || 0;
        if (recipeLevel && recipeLevel !== level) continue;
        if (canRun && !canRun(resource, def)) continue;
        const margin = chainMargin(resource, recipes, priceOf, powerInfo);
        if (!(margin > bestMargin)) continue;
        best = resource;
        bestMargin = margin;
    }
    if (!best) return null;
    return {resource: best, margin: bestMargin};
}

// Slow reactions (XLHO2 is 60, OH is 20). Below this the anchor hub is enough.
const SLOW_REACTION_TICKS = 20;
const CIVIL_BOOST_TICKS = 150;
const COMBAT_BOOST_TICKS = 300;
const WAVE_BOOST_TICKS = 500;
const REACTION_PAIR_RANGE = 2;
// One lab-tech trip. A rotated pair does not restock a full 2500.
const SPIN_REAGENT_CAP = 200;

const COMBAT_CLAIM_ROLES = {
    attacker: 1,
    claimAttacker: 1,
    defender: 1,
    longbow: 1,
    longbowSquad: 1,
    siegeDuo: 1,
    SKAttacker: 1,
    powerAttacker: 1,
    powerHealer: 1,
    cleaner: 1,
};

const COMBAT_CLAIM_OPS = {
    roomDenial: 1,
    stronghold: 1,
    power: 1,
    guard: 1,
    harass: 1,
    remoteDenial: 1,
    borderPatrol: 1,
};

function isSlowReaction(reactionTime) {
    return reactionTime >= SLOW_REACTION_TICKS;
}

function isCombatClaim(role, operation) {
    if (operation && COMBAT_CLAIM_OPS[operation]) return true;
    return !!(role && COMBAT_CLAIM_ROLES[role]);
}

function boostUntilFor(now, combat, wave) {
    const ticks = wave ? WAVE_BOOST_TICKS : (combat ? COMBAT_BOOST_TICKS : CIVIL_BOOST_TICKS);
    return (now || 0) + ticks;
}

/**
 * A reservation with no live creep. `boostUntil` wins. Older claims that
 * never stored one use the previous 150 / 250 tick grace.
 * mem: {neededBoost, boostUntil, requested, amount, liveWave, liveRequestor}
 */
function claimExpired(mem, now) {
    if (!mem || !mem.neededBoost) return false;
    if (mem.liveWave || mem.liveRequestor) return false;
    if (mem.boostUntil != null) return now >= mem.boostUntil;
    const grace = (mem.amount || 0) > 0 ? 250 : CIVIL_BOOST_TICKS;
    return !mem.requested || mem.requested + grace <= now;
}

function canBumpCivilian(mem, now) {
    if (!mem || !mem.neededBoost || mem.combat) return false;
    if (mem.liveWave || mem.liveRequestor) return false;
    return claimExpired(mem, now);
}

/**
 * Hub reagents are written only from the hub labs. An output lab's boost
 * claim is not an input, so it cannot block the cook.
 * hubs: {liveClaim}
 */
function planHubSetup(hubs, components) {
    if (!components || components.length < 2) return null;
    if (!hubs || hubs.length < 2) return null;
    for (let i = 0; i < 2; i++) {
        if (hubs[i] && hubs[i].liveClaim) return null;
    }
    return [components[0], components[1]];
}

/**
 * Take, join, or bump. Null leaves the lab alone — a live wave keeps
 * neededBoost and preReservedFor. A bump drops the civilian names only.
 * existing may be null. incoming: {boost, amount, combat, wave, names,
 * creepId, alreadyReserved}
 */
function applyBoostClaim(existing, incoming, now) {
    if (!incoming || !incoming.boost) return null;
    const prev = existing || {};
    let action = 'deny';
    if (!prev.neededBoost) action = 'take';
    else if (prev.neededBoost === incoming.boost) action = 'join';
    else if (incoming.combat && canBumpCivilian(prev, now)) action = 'bump';
    if (action === 'deny') return null;

    if (action === 'bump') {
        const names = [];
        const src = incoming.names || [];
        for (let i = 0; i < src.length; i++) {
            if (src[i] && names.indexOf(src[i]) < 0) names.push(src[i]);
        }
        return {
            neededBoost: incoming.boost,
            amount: incoming.amount || 0,
            combat: incoming.combat ? 1 : 0,
            boostUntil: boostUntilFor(now, !!incoming.combat, !!incoming.wave),
            paused: true,
            preReservedFor: names.length ? names : undefined,
            requestors: incoming.creepId ? [incoming.creepId] : undefined,
            requested: now,
        };
    }

    const names = [];
    const prevNames = prev.preReservedFor || [];
    for (let i = 0; i < prevNames.length; i++) {
        if (prevNames[i] && names.indexOf(prevNames[i]) < 0) names.push(prevNames[i]);
    }
    const add = incoming.names || [];
    for (let i = 0; i < add.length; i++) {
        if (add[i] && names.indexOf(add[i]) < 0) names.push(add[i]);
    }
    let amount = prev.amount || 0;
    if (incoming.wave) amount = Math.max(amount, incoming.amount || 0);
    else if (!incoming.alreadyReserved) amount += incoming.amount || 0;
    const requestors = prev.requestors ? prev.requestors.slice() : [];
    if (incoming.creepId && requestors.indexOf(incoming.creepId) < 0) requestors.push(incoming.creepId);
    const combat = (incoming.combat || prev.combat) ? 1 : 0;
    return {
        neededBoost: incoming.boost,
        amount: amount,
        combat: combat,
        boostUntil: boostUntilFor(now, combat, !!(incoming.wave || prev.liveWave)),
        paused: true,
        preReservedFor: names.length ? names : undefined,
        requestors: requestors.length ? requestors : undefined,
        requested: now,
    };
}

// A claimed lab with no mineral after this long, while the room or the
// empire still has the boost, is not going to fill itself.
const BOOST_FILL_WAIT = 100;

function qtyCovers(lab, incoming) {
    const qty = lab && lab.qty || 0;
    if (!(qty > 0)) return false;
    const need = incoming && incoming.amount;
    if (!(need > 0)) return true;
    return qty >= need;
}

/**
 * Same-boost claim, then a satellite that already holds enough, then (for
 * combat) a hub or reagent lab that already holds at least incoming.amount.
 * An empty satellite is next. A dirty satellite is last.
 * A dedicated unboost lab (unboost flag) is skipped.
 * labs: {id, hub, exclude, unboost, itemNeeded, neededBoost, mineral, qty,
 * combat, boostUntil, requested, amount, liveWave, liveRequestor}
 * incoming.amount is the mineral the creep still needs (30 per part).
 */
function selectBoostLab(labs, incoming, now) {
    if (!incoming || !incoming.boost || !labs) return null;
    let match = null;
    let matchQty = -1;
    let mineral = null;
    let empty = null;
    let held = null;
    let heldQty = -1;
    let partial = null;
    let any = null;
    let bump = null;
    let preempt = null;
    const combat = !!incoming.combat;
    for (let i = 0; i < labs.length; i++) {
        const lab = labs[i];
        if (!lab || lab.exclude || lab.unboost) continue;
        const locked = !!(lab.hub || lab.itemNeeded);
        // Civilian claims leave the cook alone. Combat only borrows a hub
        // or reagent lab that already contains this boost (or is claimed for it).
        if (locked && !combat) continue;
        if (locked && lab.neededBoost !== incoming.boost && lab.mineral !== incoming.boost) {
            // An empty hub or reagent lab can be taken for a combat boost.
            // A satellite that already holds a different compound cannot.
            if (combat && !lab.mineral && !preempt) preempt = lab;
            continue;
        }
        if (lab.neededBoost && lab.neededBoost !== incoming.boost) {
            if (!locked && combat && !bump && canBumpCivilian(lab, now)) bump = lab;
            continue;
        }
        if (lab.neededBoost === incoming.boost) {
            const qty = lab.qty || 0;
            if (!match || qty > matchQty) {
                match = lab;
                matchQty = qty;
            }
            continue;
        }
        if (locked) {
            const qty = lab.qty || 0;
            if (qtyCovers(lab, incoming) && (!held || qty > heldQty)) {
                held = lab;
                heldQty = qty;
            }
            continue;
        }
        if (lab.mineral === incoming.boost) {
            if (qtyCovers(lab, incoming)) {
                if (!mineral) mineral = lab;
            } else if (!partial) partial = lab;
        } else if (!lab.mineral) {
            if (!empty) empty = lab;
        } else if (!any) {
            const blocked = incoming.blockMinerals && lab.mineral && incoming.blockMinerals[lab.mineral];
            if (!blocked) any = lab;
        }
    }
    // Match, then a lab that already holds the compound, then an empty
    // satellite, then an empty hub. A dirty satellite is last.
    const picked = match || mineral || held || empty || partial || bump || preempt || any;
    return picked ? picked.id : null;
}

// One pass for every compound in the wave. A lab that already holds a
// requested mineral keeps it. A new compound takes an empty satellite,
// then an empty hub, and never a lab whose mineral another request needs.
function assignWaveLabs(labs, needs) {
    const list = labs || [];
    const reqs = needs || [];
    const used = Object.create(null);
    const out = Object.create(null);
    const want = Object.create(null);
    for (let i = 0; i < reqs.length; i++) {
        if (reqs[i] && reqs[i].boost) want[reqs[i].boost] = 1;
    }
    const take = (need, pred) => {
        if (!need || !need.boost || out[need.boost]) return;
        for (let i = 0; i < list.length; i++) {
            const lab = list[i];
            if (!lab || used[lab.id] || lab.exclude || lab.unboost) continue;
            if (!pred(lab)) continue;
            used[lab.id] = 1;
            out[need.boost] = lab.id;
            return;
        }
    };
    for (let i = 0; i < reqs.length; i++) {
        take(reqs[i], (lab) => lab.mineral === reqs[i].boost && (lab.qty || 0) > 0);
    }
    for (let i = 0; i < reqs.length; i++) {
        take(reqs[i], (lab) => lab.neededBoost === reqs[i].boost);
    }
    for (let i = 0; i < reqs.length; i++) {
        take(reqs[i], (lab) => !lab.mineral && !lab.hub && !lab.itemNeeded && !lab.neededBoost);
    }
    for (let i = 0; i < reqs.length; i++) {
        const need = reqs[i];
        if (!need || !need.combat) continue;
        take(need, (lab) => !!(lab.hub || lab.itemNeeded) && !lab.mineral);
    }
    for (let i = 0; i < reqs.length; i++) {
        const need = reqs[i];
        take(need, (lab) => !!(lab.mineral && !want[lab.mineral] && !lab.neededBoost));
    }
    return out;
}

/**
 * The claim has been up long enough and the mineral is still short, while
 * stock exists. row: {have, need, since, stock, escalated}.
 */
function boostFillStalled(row, now) {
    if (!row || !(row.need > 0)) return false;
    if ((row.have || 0) >= row.need) return false;
    if (!(row.since > 0) || !(now > row.since)) return false;
    if (now - row.since < BOOST_FILL_WAIT) return false;
    if (row.escalated && now < row.escalated + BOOST_FILL_WAIT) return false;
    return (row.stock || 0) > 0;
}

/**
 * 0 keeps the anchor pair. 1 is the second pair. A live boost, a fast
 * reaction, or a layout with one pair stays on the anchor. A spun pair
 * that never reacts falls back after one reaction time.
 */
function chooseReagentPair(state) {
    const s = state || {};
    if (!s.hasAlt || s.boostLive || !isSlowReaction(s.reactionTime)) return 0;
    if (s.active === 1) {
        if (!s.producedSince && s.since != null && s.reactionTime > 0 && s.now >= s.since + s.reactionTime) return 0;
        if (s.batchCooling && s.producedSince) return 0;
        return 1;
    }
    if (s.batchCooling) return 1;
    return 0;
}

/**
 * Two other labs that are each in range of both anchor labs. That pair can
 * be the reagents while the anchor labs are the outputs, and the reverse.
 */
function secondReagentPair(ids, anchorIds, rangeBetween, maxRange) {
    if (!ids || !anchorIds || anchorIds.length < 2 || typeof rangeBetween !== 'function') return null;
    const limit = maxRange > 0 ? maxRange : REACTION_PAIR_RANGE;
    const a = anchorIds[0];
    const b = anchorIds[1];
    const pool = [];
    for (let i = 0; i < ids.length; i++) {
        const id = ids[i];
        if (!id || id === a || id === b) continue;
        if (rangeBetween(id, a) <= limit && rangeBetween(id, b) <= limit) pool.push(id);
    }
    if (pool.length < 2) return null;
    pool.sort();
    return [pool[0], pool[1]];
}

function unboostTravelOk(ttl, range, cooldown) {
    const need = Math.max(0, range || 0) + Math.max(0, cooldown || 0) + 1;
    return ttl > need;
}

/**
 * Returning combat creep, at home, not under attack. A live boost fill
 * that is still short blocks a shared output lab. Ten labs keep one lab
 * for unboost, so that fill is not delayed. TTL has to cover the walk
 * and any cooldown already on the lab.
 */
function shouldUnboost(state) {
    const s = state || {};
    if (!s.combat || !s.boosted || !s.atHome) return false;
    if (s.underAttack) return false;
    if (!s.labId) return false;
    if (s.boostFillDelayed && !s.dedicated) return false;
    return unboostTravelOk(s.ttl, s.range, s.labCooldown);
}

/**
 * labs: {id, hub, unboost, boostBusy, reagent, cooldown, range}
 * Ten labs prefer the marked unboost lab. Fewer labs use a free output.
 */
function pickUnboostLab(labs, opts) {
    const o = opts || {};
    const dedicated = o.labCount >= 10;
    let marked = null;
    let free = null;
    const list = labs || [];
    for (let i = 0; i < list.length; i++) {
        const lab = list[i];
        if (!lab || lab.hub || lab.boostBusy || lab.reagent) continue;
        if (!unboostTravelOk(o.ttl, lab.range, lab.cooldown)) continue;
        if (lab.unboost) marked = lab;
        else if (!free) free = lab;
    }
    if (dedicated && marked) return marked.id;
    if (free) return free.id;
    return marked ? marked.id : null;
}

/**
 * Mineral dropped beside a lab (unboost refund). Energy is not a refund.
 * storeId is storage or the terminal — warehouse stock.
 */
/**
 * Reagents under `root`, not the product. A combat T3 is not feedstock.
 * `set[resource] = 1` for every intermediate and base mineral in the chain.
 */
function markChainReagents(set, components, root) {
    if (!set || !root || !components) return;
    const seen = Object.create(null);
    const stack = [root];
    seen[root] = 1;
    while (stack.length) {
        const cur = stack.pop();
        const parts = components[cur];
        if (!parts) continue;
        for (let i = 0; i < parts.length; i++) {
            const part = parts[i];
            if (!part || seen[part]) continue;
            seen[part] = 1;
            set[part] = 1;
            stack.push(part);
        }
    }
}

/**
 * True when `resource` is feedstock for a launch or staging room that is
 * in a wave or short of a combat boost. Empire T3 above one wave does not
 * clear this. The T3 product itself is not held.
 * rooms: {role:'launch'|'staging', underWave, short:{boost:1}}
 * roots: combat T3 names protected in full while `underWave` is set.
 */
function feedstockHeld(resource, rooms, components, roots) {
    if (!resource || !components) return false;
    const set = Object.create(null);
    const list = rooms || [];
    const waveRoots = roots || [];
    for (let i = 0; i < list.length; i++) {
        const room = list[i];
        if (!room) continue;
        if (room.role !== 'launch' && room.role !== 'staging') continue;
        if (room.underWave) {
            for (let r = 0; r < waveRoots.length; r++) {
                markChainReagents(set, components, waveRoots[r]);
            }
        }
        const short = room.short;
        if (!short) continue;
        for (const boost in short) {
            if (short[boost]) markChainReagents(set, components, boost);
        }
    }
    return !!set[resource];
}

/**
 * A factory recipe eats a mineral or intermediate a live reaction, an
 * assigned plan, or a boost hold still needs. Energy is not a feedstock.
 */
function factoryConsumesReserved(components, reserved) {
    if (!components || !reserved) return false;
    const energy = typeof RESOURCE_ENERGY !== 'undefined' ? RESOURCE_ENERGY : 'energy';
    for (const key in components) {
        if (key === energy || key === 'energy') continue;
        if (!(components[key] > 0)) continue;
        if (reserved[key]) return true;
    }
    return false;
}

// One lab batch for an empty nuker. The nuker holds 5000; labs refill
// as the loose pile is hauled in, instead of cooking a combat stockpile.
const NUKER_G_BATCH = 1000;

/** Loose ghodium is under the small floor and a nuker still has space. */
function nukerGhodiumShort(input) {
    if (!input || !(input.unfilled > 0)) return false;
    const batch = input.batch > 0 ? input.batch : NUKER_G_BATCH;
    const floor = input.unfilled < batch ? input.unfilled : batch;
    return (input.onHand || 0) < floor;
}

/**
 * Cook G before a credit melt or an optional T3. Combat still open, a
 * tight energy pile, or missing reagents return null so those labs stay
 * on the combat chain.
 */
function nukerGhodiumTarget(input) {
    if (!nukerGhodiumShort(input)) return null;
    if (!input || input.combatOpen) return null;
    if (!input.energyOk || !input.mineralOk) return null;
    return input.ghodium || 'G';
}

/**
 * A credit melt has to leave enough loose G to fill empty nukers.
 * Surplus above that gap can still melt. The cook itself stays on the
 * small batch floor.
 */
function nukerGhodiumMeltBlocked(input) {
    if (!input || !(input.unfilled > 0)) return false;
    return (input.onHand || 0) < input.unfilled;
}

function refundDropTask(drops, storeId) {
    if (!storeId || !drops) return null;
    for (let i = 0; i < drops.length; i++) {
        const drop = drops[i];
        if (!drop || !drop.nearLab) continue;
        if (!drop.resource || drop.resource === 'energy') continue;
        if (!(drop.amount > 0)) continue;
        return {
            withdrawTarget: drop.id,
            deliveryTarget: storeId,
            resource: drop.resource,
            amount: drop.amount,
        };
    }
    return null;
}

module.exports = {
    empireStockFilled,
    soonestReactionCooldown,
    chainUses,
    goalOpen,
    keepMakingPrecursor,
    localCombatKeep,
    globalCombatSetpoint,
    compoundTier,
    chainMineral,
    chainCompounds,
    jobFeasible,
    assignLabTargets,
    listedSellPrice,
    batchMargin,
    bestProfitableStep,
    opsPerBatch,
    operateFactoryInfo,
    commodityChain,
    unitCost,
    chainMargin,
    bestChainTier,
    SLOW_REACTION_TICKS,
    CIVIL_BOOST_TICKS,
    COMBAT_BOOST_TICKS,
    WAVE_BOOST_TICKS,
    SPIN_REAGENT_CAP,
    isSlowReaction,
    isCombatClaim,
    boostUntilFor,
    claimExpired,
    canBumpCivilian,
    planHubSetup,
    applyBoostClaim,
    selectBoostLab,
    assignWaveLabs,
    BOOST_FILL_WAIT,
    boostFillStalled,
    chooseReagentPair,
    secondReagentPair,
    unboostTravelOk,
    shouldUnboost,
    pickUnboostLab,
    refundDropTask,
    markChainReagents,
    feedstockHeld,
    factoryConsumesReserved,
    NUKER_G_BATCH,
    nukerGhodiumShort,
    nukerGhodiumTarget,
    nukerGhodiumMeltBlocked,
};
