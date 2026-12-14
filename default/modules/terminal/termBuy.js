/*

 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.

 *

 * Market buy orders for base minerals and bars. Boosts are never purchased.

 */

const {getEffectiveSupply} = require('termNetwork');
const {
    recordMarketEnergyCost,
    canAffordSend,
    wantsEnergyBuy,
    mineralFeeAllowed,
    getCreditFloor,
    canAffordCredits,
    recordCreditSpend
} = require('termBudget');
const {
    getInboundPlannedAmount,
    getEmpireBuyCandidates,
    shouldProcureResource,
    isCompressedBar,
    maxBarBuyPrice
} = require('termMarket');
const {hasRoomOrder, recordCreatedOrder, ordersFor} = require('termCache');
const {buyUnitCost, energyBuyPrice, energyBuyDecision} = require('termMarketMath');
const {empireHasSpareBoost, warehouseAmount} = require('termKeep');
const FactoryControl = require('module.factoryController');

const TerminalControl = require('termClass');
const termNodes = require('termNodes');

/** Combat-oriented boost categories from BOOST_USE. */
const COMBAT_BOOST_TYPES = new Set(['attack', 'ranged_attack', 'heal', 'tough', 'dismantle', 'move']);
const ALLY_COMBAT_BOOST_AMOUNT = 10000;

function getBoostUseType(resource) {
    if (typeof BOOST_USE === 'undefined' || !BOOST_USE) return null;
    for (const type in BOOST_USE) {
        if (BOOST_USE[type].includes(resource)) return type;
    }
    return null;
}

function isCombatRole(entry) {
    if (!entry) return false;
    if (entry.military) return true;
    return typeof COMBAT_ROLES !== 'undefined' && COMBAT_ROLES.includes(entry.role);
}

function addCombatBoostPart(parts, part) {
    if (!part) return;
    if (COMBAT_BOOST_TYPES.has(part)) parts.add(part);
}

function addCombatBoostParts(parts, list) {
    if (!list) return;
    for (let i = 0; i < list.length; i++) addCombatBoostPart(parts, list[i]);
}

/**
 * Combat boost types we actually need for offensive/defensive ops, plus any
 * specific resources already reserved on labs.
 */
function collectMilitaryBoostNeed() {
    const parts = new Set();

    for (const name of MY_ROOMS) {
        const room = Game.rooms[name];
        if (!room) continue;
        if (room.memory.dangerousAttack || room.memory.earlyWarning) {
            addCombatBoostPart(parts, ATTACK);
            addCombatBoostPart(parts, RANGED_ATTACK);
            addCombatBoostPart(parts, HEAL);
            addCombatBoostPart(parts, TOUGH);
        }
        for (const lab of room.labs || []) {
            const boost = lab.memory && lab.memory.neededBoost;
            if (!boost) continue;
            const t = getBoostUseType(boost);
            if (t && COMBAT_BOOST_TYPES.has(t)) parts.add(t);
        }
    }

    if (typeof CREEP_QUEUES !== 'undefined' && CREEP_QUEUES) {
        for (const queueName in CREEP_QUEUES) {
            const queue = CREEP_QUEUES[queueName];
            if (!queue || typeof queue !== 'object') continue;
            for (const key in queue) {
                const entry = queue[key];
                if (!isCombatRole(entry)) continue;
                addCombatBoostParts(parts, entry.misc && entry.misc.boosts);
            }
        }
    }

    const opBuckets = [Memory.targetRooms, Memory.auxiliaryTargets];
    for (let b = 0; b < opBuckets.length; b++) {
        const mem = opBuckets[b];
        if (!mem) continue;
        for (const roomName in mem) {
            const op = mem[roomName];
            if (!op) continue;
            addCombatBoostParts(parts, op.boosts);
            addCombatBoostParts(parts, op.optionalBoosts);
        }
    }

    return {parts};
}

/**
 * Ally help asks for base minerals always. Boosts only when a military op
 * needs them and we have nothing in-empire to ship.
 */
function collectMilitaryBoostAllyRequests(roomName) {
    const rows = [];
    if (typeof BOOST_USE === 'undefined' || !BOOST_USE) return rows;

    const need = collectMilitaryBoostNeed();
    const requested = new Set();

    const push = (resource) => {
        if (!resource || requested.has(resource)) return;
        requested.add(resource);
        rows.push({
            resourceType: resource,
            amount: ALLY_COMBAT_BOOST_AMOUNT,
            priority: 0.9,
            roomName,
            terminal: true
        });
    };

    for (const part of need.parts) {
        const tiers = BOOST_USE[part];
        const t3 = tiers && tiers[0];
        if (!t3 || empireHasSpareBoost(t3)) continue;
        push(t3);
    }

    return rows;
}

function roomWantsMarketEnergy(terminal) {
    const room = terminal && terminal.room;
    if (!room || typeof Game === 'undefined') return false;
    let govOff = true;
    let unpack = 10;
    try {
        const gov = require('module.energyGovernor');
        govOff = !gov.discretionarySpendAllowed();
        unpack = gov.batteryUnpackYield();
    } catch (e) { /* fail toward buying when the governor cannot be read */
    }
    let raw = 0;
    let target = 0;
    let grade = 2;
    try {
        const spend = require('spawnFlow').liquidSpend(room);
        raw = spend.raw || 0;
        target = spend.target || 0;
        grade = spend.grade;
    } catch (e) { /* no liquid view */
    }
    let recovering = grade <= 0;
    try {
        recovering = recovering || require('module.energyGovernor').roomInEnergyRecovery(room);
    } catch (e) { /* grade already covers usable 0 */
    }
    return wantsEnergyBuy({
        buy: typeof BUY_ENERGY === 'undefined' ? true : !!BUY_ENERGY,
        credits: (Game.market && Game.market.credits) || 0,
        buffer: typeof BUY_ENERGY_CREDIT_BUFFER !== 'undefined' ? BUY_ENERGY_CREDIT_BUFFER : 500000,
        raw: raw,
        target: target,
        batteries: warehouseAmount(room, RESOURCE_BATTERY) || 0,
        unpackYield: unpack,
        govOff: govOff,
        recovery: recovering,
        lowLiquid: typeof grade === 'number' && grade <= 1,
        liquidGrade: grade,
    });
}

function hubStockEnergy(room) {
    let yieldPer = 10;
    try {
        yieldPer = require('module.energyGovernor').batteryUnpackYield();
    } catch (e) { /* 10 */
    }
    const batteryEquiv = Math.floor((warehouseAmount(room, RESOURCE_BATTERY) || 0) * yieldPer);
    return warehouseAmount(room, RESOURCE_ENERGY) + batteryEquiv;
}

function collectAllyEnergyRequest(room) {
    if (!room || !room.terminal) return null;
    let target = 0;
    try {
        target = require('module.colonyProfile').stockpileTarget(room) || 0;
    } catch (e) {
        target = 0;
    }
    if (!(target > 0)) return null;
    const energy = hubStockEnergy(room);
    if (energy >= target * 0.5) return null;
    return {
        resourceType: RESOURCE_ENERGY,
        amount: Math.round((target * 1.2) - energy),
        priority: 1 - (energy / target),
        roomName: room.name,
        terminal: true
    };
}

function collectAllyMineralRequests(roomName, room) {
    const rows = [];
    if (!room || !room.terminal) return rows;
    if (room.terminal.store.getFreeCapacity() < 1000) return rows;
    const candidates = getEmpireBuyCandidates();
    for (let i = 0; i < candidates.length; i++) {
        const candidate = candidates[i];
        const mineral = candidate && candidate.resource;
        if (!mineral || !BASE_MINERALS.includes(mineral)) continue;
        const amount = Math.min(candidate.deficit || 0, REACTION_AMOUNT);
        if (amount < 100) continue;
        rows.push({
            resourceType: mineral,
            amount,
            priority: candidate.isLabNeed || candidate.extreme ? 0.5 : 0.2,
            roomName,
            terminal: true
        });
    }
    return rows;
}

/**
 * Rebuild our public ally resource rows from current hub energy, mineral
 * deficits, and combat T3 gaps. Called at segment-90 store so market ticks
 * and energyState cache cannot leave stale or wiped requests.
 */
function syncOwnAllyRequests() {
    if (!ALLY_HELP_REQUESTS || !ALLY_HELP_REQUESTS[MY_USERNAME]) return;
    const bucket = ALLY_HELP_REQUESTS[MY_USERNAME].requests
        || (ALLY_HELP_REQUESTS[MY_USERNAME].requests = {});
    const hub = Memory._banker && Memory._banker.marketHub;
    if (!hub) {
        bucket.resource = [];
        return;
    }
    const rows = [];
    const room = Game.rooms[hub];
    if (room && room.terminal) {
        const energyRow = collectAllyEnergyRequest(room);
        if (energyRow) rows.push(energyRow);
        const minerals = collectAllyMineralRequests(hub, room);
        for (let i = 0; i < minerals.length; i++) rows.push(minerals[i]);
        const combatBoosts = collectMilitaryBoostAllyRequests(hub);
        for (let i = 0; i < combatBoosts.length; i++) rows.push(combatBoosts[i]);
    }
    bucket.resource = rows;
}

Object.assign(TerminalControl.prototype, {

    placeBuyOrders(terminal, globalOrders, myOrders) {
        const buyCandidates = shuffle(getEmpireBuyCandidates());

        for (const candidate of buyCandidates) {
            const mineral = candidate.resource;
            if (!shouldProcureResource(mineral, candidate)) continue;

            const target = REACTION_AMOUNT;
            const isLabNeed = candidate.isLabNeed;
            const extreme = !!candidate.extreme;

            const inbound = getInboundPlannedAmount(terminal.room.name, mineral);
            const adjustedStored = getEffectiveSupply(mineral) + inbound;
            const hubFree = terminal.store.getFreeCapacity(mineral);
            let buyAmount = Math.min(candidate.deficit, REACTION_AMOUNT, hubFree);
            if (buyAmount < 100) continue;

            const publicShard = ['shard0', 'shard1', 'shard2', 'shard3', 'shardX'].includes(Game.shard.name);
            if (!isLabNeed && !extreme && publicShard) {
                buyAmount = Math.min(buyAmount, target * 0.5);
            }

            if (Game.market.credits < getCreditFloor()) continue;

            const activeBuyOrder = _.find(myOrders, (o) => o.roomName === terminal.room.name && o.resourceType === mineral && o.type === ORDER_BUY);
            const hist = latestMarketHistory(mineral);
            const histAvg = parseFloat(hist.median) || parseFloat(hist.avg) || 1;
            const mineralBuyOrders = ordersFor(mineral, ORDER_BUY, true).filter(o => o.remainingAmount >= 50);
            const sortedMineralPrices = mineralBuyOrders.map(o => o.price).sort((a, b) => a - b);
            const p90mineral = sortedMineralPrices.length ? sortedMineralPrices[Math.floor(sortedMineralPrices.length * 0.9)] : null;
            const avgPrice = p90mineral ? Math.min(histAvg, p90mineral) : histAvg;
            const stockRatio = candidate.stockRatio != null ? candidate.stockRatio : adjustedStored / target;
            const baseMult = (isLabNeed && adjustedStored < 500) || extreme ? 0.95
                : stockRatio < 0.25 ? 0.88
                    : stockRatio < 0.5 ? 0.82
                        : 0.75;
            const escalationTicks = (isLabNeed && adjustedStored < 500) || extreme ? 5000
                : stockRatio < 0.25 ? 20000
                    : 50000;
            const mineralOrderAge = activeBuyOrder ? Game.time - activeBuyOrder.created : 0;
            const ageMult = Math.min(1.0, baseMult + (mineralOrderAge / escalationTicks) * (1.0 - baseMult));
            let targetPrice = avgPrice * ageMult;
            const barCap = isCompressedBar(mineral) ? maxBarBuyPrice(mineral, globalOrders) : 0;
            if (isCompressedBar(mineral)) {
                if (!(barCap > 0)) continue;
                targetPrice = Math.min(targetPrice, barCap * 0.99);
                if (!(targetPrice < barCap)) continue;
            }
            if (!activeBuyOrder) {
                buyAmount = Math.min(buyAmount, REACTION_AMOUNT);
                if (createBuyOrder(mineral, targetPrice, buyAmount)) break;
            } else {
                adjustBuyPrice(activeBuyOrder, targetPrice, avgPrice);
            }

            // Instant fills: at or below median. Empire-wide extreme may pay 5% over.
            if (this.getCreditTrend() < 0 && !extreme) continue;
            const dealCap = extreme ? histAvg * 1.05 : histAvg;

            const mineralSells = ordersFor(mineral, ORDER_SELL, true);
            const energyPrice = this.getEnergyValue(globalOrders);
            const from = terminal.room.name;
            let sellOrder = null;
            let bestUnit = Infinity;
            for (let i = 0; i < mineralSells.length; i++) {
                const order = mineralSells[i];
                if (barCap && !(order.price < barCap)) continue;
                if (order.price > dealCap) continue;
                if ((order.remainingAmount || 0) < 100) continue;
                if (!termNodes.canDealFrom(from, order)) continue;
                const distance = order.roomName ? Game.map.getRoomLinearDistance(from, order.roomName) : 30;
                const unit = buyUnitCost(order.price, distance, energyPrice);
                if (unit < bestUnit) {
                    bestUnit = unit;
                    sellOrder = order;
                }
            }
            if (sellOrder && sellOrder.id) {
                if (sellOrder.remainingAmount < buyAmount) buyAmount = Math.min(buyAmount, sellOrder.remainingAmount);
                if (sellOrder.price * buyAmount > Memory._banker.spendingAccount) buyAmount = _.floor(Memory._banker.spendingAccount / sellOrder.price);
                const dealCost = sellOrder.price * buyAmount;
                if (buyAmount >= 100 && canAffordCredits(dealCost, {emergency: extreme})) {
                    const txCost = Game.market.calcTransactionCost(buyAmount, terminal.room.name, sellOrder.roomName);
                    if (!canAffordSend(txCost)) continue;
                    if (!mineralFeeAllowed(terminal.store[RESOURCE_ENERGY] || 0, txCost, {emergency: !!extreme, room: terminal.room})) continue;
                    if (Game.market.deal(sellOrder.id, buyAmount, terminal.room.name) === OK) {
                        recordMarketEnergyCost(terminal.room.name, txCost, {resource: mineral, amount: buyAmount, dir: 'buy'});
                        recordCreditSpend(dealCost);
                        const why = extreme ? '(SHORTAGE)' : isLabNeed ? '(LAB NEED)' : '';
                        log.w(`Bought ${buyAmount} ${mineral} for ${dealCost} credits in ${roomLink(terminal.room.name)} ${why}`, "Market: ");
                        this.recordBankerDeal('buy', mineral, buyAmount, dealCost);
                        break;
                    }
                }
            }
        }

        // Governor off, or this room is low / recovering. Do not wait for
        // energyState 0: batteries can hold that grade at 1 while raw is short.
        // Batteries that cover the raw gap at unpack yield skip the buy.
        if (roomWantsMarketEnergy(terminal)) {
            const energyHist = latestMarketHistory(RESOURCE_ENERGY);
            const market = parseFloat(energyHist.median) || parseFloat(energyHist.avg) || 0;
            let bestBuy = 0;
            const foreignBuys = ordersFor(RESOURCE_ENERGY, ORDER_BUY, true);
            for (let i = 0; i < foreignBuys.length; i++) {
                const row = foreignBuys[i];
                if (!row || !(row.remainingAmount >= 500)) continue;
                if (row.price > bestBuy) bestBuy = row.price;
            }
            const existingOrder = _.find(myOrders, o => o && o.resourceType === RESOURCE_ENERGY && o.roomName === terminal.room.name && o.type === ORDER_BUY);
            const targetPrice = energyBuyPrice(market, {bestBuy: bestBuy});
            const decision = energyBuyDecision(existingOrder, targetPrice);
            // A new order at 85% of market never filled and the 5% create fee
            // was paid again every time cleanup cancelled it. Reprice the one
            // order, or skip when the book is above the cap.
            if (decision === 'create') {
                if (createBuyOrder(RESOURCE_ENERGY, targetPrice, 10000, {
                    emergency: true,
                    floor: typeof BUY_ENERGY_CREDIT_BUFFER !== 'undefined' ? BUY_ENERGY_CREDIT_BUFFER : 500000,
                })) return true;
            } else if (decision === 'reprice' && !existingOrder.pending) {
                adjustBuyPrice(existingOrder, targetPrice, market, {emergency: true});
            }
        }

        function adjustBuyPrice(order, targetPrice, refPrice, creditOpts) {
            if (!order || order.pending || !(refPrice > 0)) return;
            if (Math.abs(order.price - targetPrice) <= 0.02 * refPrice) return;
            const remaining = order.remainingAmount || 0;
            const raise = Math.max(0, targetPrice - order.price) * remaining * 0.05;
            const opts = creditOpts || {allowNegativeTrend: true};
            if (raise > 0 && !canAffordCredits(raise, opts)) return;
            if (Game.market.changeOrderPrice(order.id, targetPrice) === OK && raise > 0) {
                recordCreditSpend(raise);
            }
        }

        function createBuyOrder(resourceType, price, buyAmount, creditOpts = {allowNegativeTrend: true}) {
            if (buyAmount <= 0) return false;
            if (hasRoomOrder(myOrders, terminal.pos.roomName, resourceType, ORDER_BUY)) return false;
            const fee = price * buyAmount * 0.05;
            if (!canAffordCredits(fee, creditOpts)) return false;
            const spec = {
                type: ORDER_BUY,
                resourceType: resourceType,
                price: price,
                totalAmount: buyAmount,
                roomName: terminal.pos.roomName
            };
            if (Game.market.createOrder(spec) === OK) {
                recordCreatedOrder(spec);
                recordCreditSpend(fee);
                log.w(`New Buy Order: ${resourceType} at/per ${price} in ${roomLink(terminal.room.name)}`, "Market: ");
                return true;
            }
            return false;
        }
    }

});

module.exports = {syncOwnAllyRequests, roomWantsMarketEnergy};
