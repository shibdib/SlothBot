/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Market sell orders and quick liquidation.
 */

const {hasRoomOrder, hasEmpireOrder, recordCreatedOrder, ordersFor} = require('termCache');
const {recordMarketEnergyCost, canAffordSend, mineralFeeAllowed} = require('termBudget');
const {recordTransferEnergyCost, markTerminalsUsed, collectAllyTransferRequests} = require('termTransfers');
const {getRoomKeepAmount, boostSet, warehouseAmount} = require('termKeep');
const {fireSaleFloorRatio, pressureDepth} = require('termMarketMath');
const termNodes = require('termNodes');

const TerminalControl = require('termClass');

const FIRE_SALE_MIN = 100;
const MIN_SALE_PROFIT = 100;

// boostSet() builds the same static set on every terminal call. Cache it
// per tick so sell passes do not rebuild it per terminal per resource.
let boostSetTick = -2;
let boostSetCache = null;
function cachedBoostSet() {
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    if (boostSetCache && boostSetTick === now) return boostSetCache;
    boostSetTick = now;
    try {
        boostSetCache = boostSet();
    } catch (e) {
        boostSetCache = null;
        return null;
    }
    return boostSetCache;
}

let hostileTick = -2;
let hostileSet = null;
function isHostileRoom(roomName) {
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    if (!hostileSet || hostileTick !== now) {
        hostileTick = now;
        hostileSet = new Set(typeof HOSTILES !== 'undefined' && HOSTILES ? HOSTILES : []);
    }
    const intel = typeof INTEL !== 'undefined' && INTEL ? INTEL[roomName] : null;
    return !!(intel && intel.user && hostileSet.has(intel.user));
}

Object.assign(TerminalControl.prototype, {

    /**
     * Sell orders do not spend terminal energy (the buyer pays the deal fee).
     * Used when storage is critically full so a mineral-stuffed, energy-poor
     * terminal can still shed stock and make room for the warehouse pile.
     */
    placePressureSellOrders(terminal, myOrders) {
        if (!this.isCapacityPressured(terminal.room)) return false;
        if (Game.market.credits <= 0) return false;

        const sorted = Object.keys(terminal.store).sort((a, b) => {
            const rank = (r) => (r === RESOURCE_ENERGY ? 2 : r === RESOURCE_BATTERY ? 1 : 0);
            const ra = rank(a);
            const rb = rank(b);
            if (ra !== rb) return ra - rb;
            return (terminal.store[b] || 0) - (terminal.store[a] || 0);
        });

        let listed = false;
        const priceOpts = this.sellMarketContext(terminal.room);
        for (const resource of sorted) {
            if (resource === RESOURCE_OPS) continue;
            if ((resource === RESOURCE_ENERGY || resource === RESOURCE_BATTERY)
                && !this.allowEnergySell(terminal)) continue;
            // Same one-listing rule as placeSellOrders. Cleanup cancels extra empire listings and does not refund fees.
            if (hasEmpireOrder(myOrders, resource, ORDER_SELL)) continue;
            if (hasEmpireOrder(myOrders, resource, ORDER_BUY)) continue;
            if (hasRoomOrder(myOrders, terminal.pos.roomName, resource, ORDER_SELL)) continue;

            let sellAmount = this.computePressureDumpAmount(terminal, resource);
            if (sellAmount < FIRE_SALE_MIN) continue;

            const price = this.calculatePrice(ORDER_SELL, resource, null, priceOpts);
            const orderCost = price * sellAmount * 0.05;
            if (orderCost > Game.market.credits) {
                sellAmount = Math.floor(Game.market.credits / (price * 0.05));
            }
            if (sellAmount < FIRE_SALE_MIN) continue;

            const spec = {
                type: ORDER_SELL,
                resourceType: resource,
                price,
                totalAmount: sellAmount,
                roomName: terminal.pos.roomName
            };
            if (Game.market.createOrder(spec) === OK) {
                recordCreatedOrder(spec);
                log.w(`Pressure Sell Order: ${sellAmount} ${resource} at/per ${price} in ${roomLink(terminal.room.name)}`, "Market: ");
                listed = true;
            }
        }
        return listed;
    },

    placeSellOrders(terminal, globalOrders, myOrders) {
        if (Game.market.credits <= 0) return false;

        let listed = false;
        const boosts = cachedBoostSet();
        const priceOpts = this.sellMarketContext(terminal.room);
        for (let resource of Object.keys(terminal.store)) {
            if (resource === RESOURCE_ENERGY || resource === RESOURCE_BATTERY) {
                if (!this.allowEnergySell(terminal)) continue;
                if (resource === RESOURCE_ENERGY && terminal.room.energyState < 3) continue;
            }

            // One empire listing per resource. Surplus is already pipeline/keep-adjusted.
            if (hasEmpireOrder(myOrders, resource, ORDER_BUY)) continue;
            if (hasEmpireOrder(myOrders, resource, ORDER_SELL)) continue;
            if ((!SELL_BOOSTS || terminal.room.level < 8) && boosts && boosts.has(resource)) continue;

            let sellAmount = this.computeSellableAmount(terminal, resource);
            if (sellAmount < FIRE_SALE_MIN) continue;

            let price = this.calculatePrice(ORDER_SELL, resource, null, priceOpts);
            if (resource === RESOURCE_ENERGY) {
                const energyFloor = this.getEnergyValue(globalOrders || this.getGlobalOrders()) * 0.95;
                if (price < energyFloor) price = energyFloor;
            }

            let cost = price * sellAmount * 0.05;
            if (cost > Game.market.credits) {
                sellAmount = Math.floor(Game.market.credits / (price * 0.05));
            }
            if (sellAmount < FIRE_SALE_MIN) continue;

            if (createSellOrder(terminal, resource, price, sellAmount)) listed = true;
        }

        function createSellOrder(terminal, resourceType, price, sellAmount) {
            if (hasRoomOrder(myOrders, terminal.pos.roomName, resourceType, ORDER_SELL)) return false;
            const spec = {
                type: ORDER_SELL,
                resourceType: resourceType,
                price: price,
                totalAmount: sellAmount,
                roomName: terminal.pos.roomName
            };
            if (Game.market.createOrder(spec) === OK) {
                recordCreatedOrder(spec);
                log.w(`New Sell Order: ${resourceType} at/per ${price} in ${roomLink(terminal.room.name)}`, "Market: ");
                return true;
            }
            return false;
        }

        return listed;
    },

    /**
     * Pass 1 of surplus selling: find the single highest net-credit deal across
     * all candidate resources. Returns {resource, sellAmount, order, net} or null.
     * Uses the same energy/battery gates as placeSellOrders.
     */
    selectBestSurplusDeal(terminal, globalOrders) {
        const from = terminal.pos.roomName;
        const energy = terminal.store[RESOURCE_ENERGY] || 0;
        let energyPrice = null;

        const factorCache = Object.create(null);
        const transferFactor = destRoom => {
            let f = factorCache[destRoom];
            if (f === undefined) {
                f = 1 - Math.exp(-Game.map.getRoomLinearDistance(from, destRoom) / 30);
                factorCache[destRoom] = f;
            }
            return f;
        };
        const isHostile = isHostileRoom;

        const sortedKeys = Object.keys(terminal.store).sort((a, b) => {
            const rank = (r) => (r === RESOURCE_ENERGY ? 2 : r === RESOURCE_BATTERY ? 1 : 0);
            const ra = rank(a);
            const rb = rank(b);
            if (ra !== rb) return ra - rb;
            return (terminal.store[b] || 0) - (terminal.store[a] || 0);
        });

        const boosts = cachedBoostSet();
        let best = null;
        for (const resource of sortedKeys) {
            if (resource === RESOURCE_OPS) continue;
            if (resource === RESOURCE_ENERGY) {
                if (!this.allowEnergySell(terminal) || terminal.room.energyState < 3) continue;
            } else if (resource === RESOURCE_BATTERY && !this.allowEnergySell(terminal)) {
                continue;
            }
            if ((!SELL_BOOSTS || terminal.room.level < 8) && boosts && boosts.has(resource)) continue;

            const sellAmount = this.computeSellableAmount(terminal, resource);
            if (sellAmount < FIRE_SALE_MIN) continue;

            const candidates = ordersFor(resource, ORDER_BUY, true);
            if (!candidates.length) continue;
            let bestPrice = 0;
            for (let i = 0; i < candidates.length; i++) {
                const p = candidates[i].price;
                if (p > bestPrice) bestPrice = p;
            }
            const priceFloor = Math.max(bestPrice * 0.85, this.sellPriceFloor(resource));
            let bestOrder = null;
            let bestNet = MIN_SALE_PROFIT;
            for (let i = 0; i < candidates.length; i++) {
                const o = candidates[i];
                if (o.price < priceFloor) continue;
                if (o.remainingAmount < FIRE_SALE_MIN) continue;
                if (o.roomName === from) continue;
                if (isHostile(o.roomName)) continue;
                if (!termNodes.canDealFrom(from, o)) continue;
                const factor = transferFactor(o.roomName);
                const maxAff = factor <= 0 ? energy : Math.floor(energy / factor);
                const amount = Math.min(sellAmount, o.remainingAmount, maxAff);
                if (amount < FIRE_SALE_MIN) continue;
                if (energyPrice === null) energyPrice = this.getEnergyValue(globalOrders);
                const net = amount * o.price - Math.ceil(amount * factor) * energyPrice;
                if (net > bestNet) {
                    bestOrder = o;
                    bestNet = net;
                }
            }
            if (!bestOrder) continue;

            if (!best || bestNet > best.net) {
                best = {resource: resource, sellAmount: sellAmount, order: bestOrder, net: bestNet};
            }
        }
        return best;
    },

    /**
     * Deal surplus into live buy orders when net credits beat energy cost.
     * Runs on healthy rooms — do not wait for storage to overflow.
     * Pass 2: executes only the single highest net-credit deal from selectBestSurplusDeal.
     */
    sellSurplus(terminal, globalOrders) {
        if (!globalOrders || !globalOrders.length) return false;

        const from = terminal.pos.roomName;
        const energy = terminal.store[RESOURCE_ENERGY] || 0;

        const factorCache = Object.create(null);
        const transferFactor = destRoom => {
            let f = factorCache[destRoom];
            if (f === undefined) {
                f = 1 - Math.exp(-Game.map.getRoomLinearDistance(from, destRoom) / 30);
                factorCache[destRoom] = f;
            }
            return f;
        };
        const transactionCost = (amount, destRoom) => Math.ceil(amount * transferFactor(destRoom));
        const maxAffordable = (destRoom) => {
            const factor = transferFactor(destRoom);
            if (factor <= 0) return energy;
            return Math.floor(energy / factor);
        };

        const deal = this.selectBestSurplusDeal(terminal, globalOrders);
        if (!deal) return false;

        const resource = deal.resource;
        const best = deal.order;
        let amount = Math.min(deal.sellAmount, best.remainingAmount);
        if (resource === RESOURCE_ENERGY) {
            while (amount >= FIRE_SALE_MIN) {
                const fee = transactionCost(amount, best.roomName);
                if (amount + fee <= energy) break;
                amount = Math.floor(amount * 0.75);
            }
        } else if (transactionCost(amount, best.roomName) > energy) {
            amount = maxAffordable(best.roomName);
        }
        if (amount < FIRE_SALE_MIN) return false;
        if (amount * best.price < 5) return false;

        const txCost = transactionCost(amount, best.roomName);
        if (!canAffordSend(txCost)) return false;
        if (resource !== RESOURCE_ENERGY && !mineralFeeAllowed(energy, txCost, {room: terminal.room})) return false;
        if (Game.market.deal(best.id, amount, from) !== OK) return false;

        recordMarketEnergyCost(terminal.room.name, txCost, {resource: resource, amount: amount, dir: 'sell'});
        const credits = best.price * amount;
        log.w(`Surplus sell: ${amount} ${resource} for ${credits} credits from ${roomLink(terminal.room.name)}`, "Market: ");
        if (Memory._banker) Memory._banker.spendingAccount += credits * 0.75;
        this.recordBankerDeal('sell', resource, amount, credits);
        return true;
    },

    /**
     * Score how useful a resource dump would be for an owned destination room.
     * Higher = more "can use it" (demand / hunger). Free space alone ranks lower.
     */
    scoreOwnedResourceNeed(room, resourceType) {
        if (!room?.terminal) return -Infinity;
        const free = room.terminal.store.getFreeCapacity(resourceType);
        if (free < FIRE_SALE_MIN) return -Infinity;

        if (resourceType === RESOURCE_ENERGY) {
            // Only dump energy to rooms that need it — never park in energy-rich rooms.
            const hunger = room.energyState < 1 ? 3 : room.energyState < 2 ? 2 : 0;
            if (!hunger) return -Infinity;
            return hunger * 1e9 + free;
        }

        let need = 0;
        const roomKeep = getRoomKeepAmount(room, resourceType) || 0;
        const have = warehouseAmount(room, resourceType) || 0;
        if (roomKeep > have) need = Math.max(need, roomKeep - have);

        for (const lab of room.labs || []) {
            if (lab.memory?.itemNeeded === resourceType) {
                need = Math.max(need, REACTION_AMOUNT - (lab.store[resourceType] || 0));
            }
            if (lab.memory?.neededBoost === resourceType) {
                const amt = lab.memory.amount || 0;
                need = Math.max(need, amt - (lab.store[resourceType] || 0));
            }
        }
        if (room.memory.producingBoost === resourceType) {
            need = Math.max(need, REACTION_AMOUNT);
        }
        if (room.memory.neededCommodity === resourceType) {
            need = Math.max(need, REACTION_AMOUNT);
        }

        const hub = Memory._banker && Memory._banker.marketHub === room.name;
        if (need > 0) return 1e9 + need + free;
        if (hub) return 1e8 + free;
        return -Infinity;
    },

    /**
     * Ally help-request destinations that want this resource (LOAN / alliance).
     * Returns [{roomName, username, amount, priority}] sorted by priority desc.
     */
    getAllyResourceRequests(resourceType) {
        const all = collectAllyTransferRequests();
        const out = [];
        for (let i = 0; i < all.length; i++) {
            const req = all[i];
            if (!req || req.resourceType !== resourceType) continue;
            out.push({
                roomName: req.roomName,
                username: req.username,
                amount: req.amount,
                priority: req.priority,
            });
        }
        return out;
    },

    quickSell(terminal, globalOrders) {
        const MIN_QUICKSELL_PROFIT = 100;
        if (!this.isCapacityPressured(terminal.room)) return false;

        // Largest stacks first, but dump minerals before energy/batteries so we
        // free capacity without market-selling energy first.
        const sortedKeys = Object.keys(terminal.store).sort((a, b) => {
            const rank = (r) => (r === RESOURCE_ENERGY ? 2 : r === RESOURCE_BATTERY ? 1 : 0);
            const ra = rank(a);
            const rb = rank(b);
            if (ra !== rb) return ra - rb;
            return (terminal.store[b] || 0) - (terminal.store[a] || 0);
        });

        const factorCache = Object.create(null);
        const transferFactor = roomName => {
            let f = factorCache[roomName];
            if (f === undefined) {
                f = 1 - Math.exp(-Game.map.getRoomLinearDistance(terminal.room.name, roomName) / 30);
                factorCache[roomName] = f;
            }
            return f;
        };
        const transactionCost = (amount, roomName) => Math.ceil(amount * transferFactor(roomName));
        const maxAffordable = (energy, roomName) => {
            const factor = transferFactor(roomName);
            if (factor <= 0) return energy;
            return Math.floor(energy / factor);
        };
        const isHostile = isHostileRoom;

        const clampSendAmount = (sellAmount, resourceType, destRoomName, destFree) => {
            sellAmount = Math.min(sellAmount, destFree, 25000);
            if (resourceType !== RESOURCE_ENERGY
                && transactionCost(sellAmount, destRoomName) > terminal.store[RESOURCE_ENERGY]) {
                sellAmount = maxAffordable(terminal.store[RESOURCE_ENERGY], destRoomName);
            }
            if (resourceType === RESOURCE_ENERGY) {
                const fee = transactionCost(sellAmount, destRoomName);
                if (fee + sellAmount > terminal.store[RESOURCE_ENERGY]) {
                    sellAmount = Math.max(0, terminal.store[RESOURCE_ENERGY] - fee - 1);
                }
            }
            return sellAmount;
        };

        const sendToRoom = (destRoomName, sellAmount, resourceType, label) => {
            const destRoom = Game.rooms[destRoomName];
            // Owned rooms need a live terminal. Ally dests may be unvisible;
            // Screeps still accepts send() to a known room name.
            if (_.includes(MY_ROOMS, destRoomName) && !destRoom?.terminal) return false;
            if (destRoom && !destRoom.terminal) return false;
            const destFree = destRoom?.terminal
                ? destRoom.terminal.store.getFreeCapacity(resourceType)
                : sellAmount;
            sellAmount = clampSendAmount(sellAmount, resourceType, destRoomName, destFree);
            if (sellAmount < FIRE_SALE_MIN) return false;
            const txCost = Game.market.calcTransactionCost(sellAmount, terminal.pos.roomName, destRoomName);
            const energyCost = (resourceType === RESOURCE_ENERGY ? sellAmount : 0) + txCost;
            if (!canAffordSend(energyCost, {emergency: true})) return false;
            if (terminal.send(resourceType, sellAmount, destRoomName) !== OK) return false;
            recordTransferEnergyCost(terminal, resourceType, sellAmount, destRoomName);
            markTerminalsUsed(terminal.room.name, destRoomName, resourceType);
            log.w(`${label}: ${sellAmount} ${resourceType} to ${roomLink(destRoomName)} from ${roomLink(terminal.room.name)}.`, "Market: ");
            return true;
        };

        // 1) Owned rooms that can use / store the resource.
        const dumpToOwned = (sellAmount, resourceType) => {
            const owned = [];
            for (const name of MY_ROOMS) {
                if (name === terminal.room.name) continue;
                const room = Game.rooms[name];
                if (!room?.terminal || !room.controller || room.controller.level < 6) continue;
                if (this.isCapacityPressured(room)) continue;
                if (room.terminal.store.getFreeCapacity(resourceType) < FIRE_SALE_MIN) continue;
                const score = this.scoreOwnedResourceNeed(room, resourceType);
                if (score === -Infinity) continue;
                owned.push({name, score});
            }
            owned.sort((a, b) => b.score - a.score);
            for (const {name} of owned) {
                if (sendToRoom(name, sellAmount, resourceType, 'Pressure dump (owned)')) return true;
            }
            return false;
        };

        // 2) Allies that explicitly requested this resource.
        const dumpToAllyRequests = (sellAmount, resourceType) => {
            const requests = this.getAllyResourceRequests(resourceType);
            for (const req of requests) {
                // Prefer live vision of the ally room when available.
                const destRoom = Game.rooms[req.roomName];
                if (destRoom?.terminal) {
                    if (destRoom.terminal.store.getFreeCapacity(resourceType) < FIRE_SALE_MIN) continue;
                } else {
                    // No vision: still try send if we have a request room name
                    // (Screeps allows send to known room names).
                    const intel = INTEL[req.roomName];
                    if (intel?.owner && !FRIENDLIES.includes(intel.owner) && intel.owner !== MY_USERNAME) continue;
                }
                const amount = Math.min(sellAmount, req.amount || sellAmount);
                if (sendToRoom(req.roomName, amount, resourceType, `Pressure dump (ally ${req.username})`)) {
                    return true;
                }
            }
            return false;
        };

        let quickEnergyPrice = null;
        const findBestBuyer = (resourceType, sellAmount, candidates) => {
            const energy = terminal.store[RESOURCE_ENERGY] || 0;
            const floor = this.sellPriceFloor(resourceType);
            if (!candidates.length) return null;
            let energyPrice = quickEnergyPrice;
            let best = null;
            let bestNet = MIN_QUICKSELL_PROFIT;
            for (let i = 0; i < candidates.length; i++) {
                const o = candidates[i];
                if (o.price < floor) continue;
                if (o.remainingAmount < FIRE_SALE_MIN) continue;
                if (o.roomName === terminal.pos.roomName) continue;
                if (isHostile(o.roomName)) continue;
                const factor = transferFactor(o.roomName);
                const maxAff = factor <= 0 ? energy : Math.floor(energy / factor);
                const amount = Math.min(sellAmount, o.remainingAmount, maxAff);
                if (amount < FIRE_SALE_MIN) continue;
                if (energyPrice === null) { energyPrice = this.getEnergyValue(globalOrders); quickEnergyPrice = energyPrice; }
                const net = amount * o.price - Math.ceil(amount * factor) * energyPrice;
                if (net > bestNet) {
                    best = o;
                    bestNet = net;
                }
            }
            return best;
        };

        const saleCtx = this.sellMarketContext(terminal.room);
        const fireRatio = fireSaleFloorRatio(pressureDepth(saleCtx.fullness, saleCtx.pressureLine));

        const findAnyBuyer = (resourceType, candidates) => {
            const floor = this.sellPriceFloor(resourceType, fireRatio);
            let best = null;
            let bestPrice = -Infinity;
            for (let i = 0; i < candidates.length; i++) {
                const o = candidates[i];
                if (o.price < floor) continue;
                if (o.remainingAmount < FIRE_SALE_MIN) continue;
                if (o.roomName === terminal.pos.roomName) continue;
                if (isHostile(o.roomName)) continue;
                if (!termNodes.canDealFrom(terminal.pos.roomName, o)) continue;
                if (o.price > bestPrice) {
                    best = o;
                    bestPrice = o.price;
                }
            }
            return best;
        };

        const handleSale = (buyer, sellAmount, resourceType, fireSale = false) => {
            const floor = this.sellPriceFloor(resourceType, fireSale ? fireRatio : 0.8);
            if (!(buyer.price >= floor)) return false;
            sellAmount = Math.min(sellAmount, buyer.remainingAmount);
            if (transactionCost(sellAmount, buyer.roomName) > terminal.store[RESOURCE_ENERGY]) {
                sellAmount = maxAffordable(terminal.store[RESOURCE_ENERGY], buyer.roomName);
            }
            if (sellAmount < FIRE_SALE_MIN) return false;
            if (sellAmount * buyer.price < 5) return false;
            const txCost = Game.market.calcTransactionCost(sellAmount, terminal.pos.roomName, buyer.roomName);
            if (!canAffordSend(txCost, {emergency: true})) return false;
            if (!fireSale && resourceType !== RESOURCE_ENERGY
                && !mineralFeeAllowed(terminal.store[RESOURCE_ENERGY] || 0, txCost, {room: terminal.room})) return false;
            if (!termNodes.canDealFrom(terminal.pos.roomName, buyer)) return false;
            if (Game.market.deal(buyer.id, sellAmount, terminal.pos.roomName) !== OK) return false;
            recordMarketEnergyCost(terminal.room.name, txCost, {resource: resourceType, amount: sellAmount, dir: 'sell'});
            const credits = buyer.price * sellAmount;
            if (fireSale) {
                log.w(`FIRE SALE: Dumped ${sellAmount} ${resourceType} to ${roomLink(buyer.roomName)} for ${credits} credits to clear space in ${roomLink(terminal.room.name)}.`, "Market: ");
            } else {
                log.w(`Pressure sell: ${sellAmount} ${resourceType} for ${credits} credits from ${roomLink(terminal.room.name)}`, "Market: ");
            }
            if (Memory._banker) Memory._banker.spendingAccount += credits * 0.75;
            this.recordBankerDeal('sell', resourceType, sellAmount, credits);
            return true;
        };

        for (const resourceType of sortedKeys) {
            // Under pressure only protect THIS room's active lab/boost work.
            const dumpAmount = this.computePressureDumpAmount(terminal, resourceType);
            if (dumpAmount < FIRE_SALE_MIN) continue;

            // 1) Own rooms that can use / store it.
            if (dumpToOwned(dumpAmount, resourceType)) return true;

            // 2) Allies with explicit requests for this resource.
            if (dumpToAllyRequests(dumpAmount, resourceType)) return true;

            // 3–4) Market: energy/battery still gated; all resources use profitable then firesale.
            if (resourceType === RESOURCE_ENERGY || resourceType === RESOURCE_BATTERY) {
                if (!this.allowEnergySell(terminal)) continue;
            }

            // Feedstock reserve and lab pipeline are already out of dumpAmount
            // (computeSellableAmount). Do not subtract the pipeline again.
            // The feedstock reserve is tick-cached in siegeReserve, and the
            // empire keep and supply are tick-cached in termInventory.
            const marketAmount = dumpAmount;
            if (marketAmount < FIRE_SALE_MIN) continue;

            // 3) Profitable market sale. One order-book read serves both tiers.
            const candidates = ordersFor(resourceType, ORDER_BUY, true);
            if (!candidates.length) continue;
            const profitable = findBestBuyer(resourceType, marketAmount, candidates);
            if (profitable && handleSale(profitable, marketAmount, resourceType, false)) return true;

            // 4) Fire sale — last resort.
            const anyBuyer = findAnyBuyer(resourceType, candidates);
            if (anyBuyer && handleSale(anyBuyer, marketAmount, resourceType, true)) return true;
        }
        return false;
    }

});
