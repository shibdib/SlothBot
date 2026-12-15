/*

 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.

 *

 * Arbitrage and bargain deal finding.

 */


const state = require('termState');
const {canEmpireSell} = require('termNetwork');
const {
    recordMarketEnergyCost,
    canAffordSend,
    mineralFeeAllowed,
    getCreditFloor,
    canAffordCredits,
    recordCreditSpend
} = require('termBudget');
const {shouldProcureResource, isCompressedBar, barPriceBeatsRaw} = require('termMarket');
const {ordersFor, getOrdersIndex} = require('termCache');
const {
    sellUnitNet,
    transferFactor,
    arbLimits,
    arbCycleState,
    arbHeadroom,
    crossedQuote,
    arbLot,
} = require('termMarketMath');

const TerminalControl = require('termClass');
const termNodes = require('termNodes');


const ARB_SCAN_LIMIT = 12;
const ARB_MIN_AMOUNT = 100;
const ARB_MAX_AMOUNT = 2000;
const ARB_MIN_PROFIT = 100;

Object.assign(TerminalControl.prototype, {

    /**
     * Buy the cheapest ask and sell into the best bid when the book is
     * crossed after transfer energy. One pair per run, from the cached index.
     * If the bid is gone before the sell, the stock stays for a normal sale.
     */
    tryCrossedArb(terminal, globalOrders) {
        if (!terminal || !terminal.store) return false;
        if (terminal.store.getFreeCapacity() < ARB_MIN_AMOUNT) return false;

        const configured = arbLimits({
            reserve: typeof ARB_CREDIT_RESERVE === 'undefined' ? null : ARB_CREDIT_RESERVE,
            cycleCap: typeof ARB_CYCLE_CAP === 'undefined' ? null : ARB_CYCLE_CAP,
            window: typeof ARB_CYCLE_WINDOW === 'undefined' ? null : ARB_CYCLE_WINDOW,
        });
        const reserve = Math.max(configured.reserve, getCreditFloor());
        if (!Memory._banker) Memory._banker = {};
        const cycle = arbCycleState(Memory._banker.arbCycle, Game.time, configured.window);
        Memory._banker.arbCycle = cycle;
        const budget = arbHeadroom(Game.market.credits || 0, reserve, configured.cycleCap, cycle.spent);
        if (budget < 1) return false;

        const idx = getOrdersIndex();
        const byResource = idx && idx.byResource;
        if (!byResource) return false;
        const resources = Object.keys(byResource);
        if (!resources.length) return false;

        const from = terminal.room.name;
        const energyPrice = this.getEnergyValue(globalOrders);
        const energy = terminal.store[RESOURCE_ENERGY] || 0;
        const tickLimit = (Game.cpu && Game.cpu.tickLimit) || 500;
        const t0 = Game.cpu.getUsed();
        let cursor = state.arbCursor || 0;
        if (cursor >= resources.length) cursor = 0;
        const scan = Math.min(ARB_SCAN_LIMIT, resources.length);
        let scanned = 0;

        const isHostile = (roomName) => {
            if (!roomName || typeof INTEL === 'undefined' || typeof HOSTILES === 'undefined') return false;
            return !!(INTEL[roomName] && HOSTILES.includes(INTEL[roomName].user));
        };

        for (let n = 0; n < scan; n++) {
            const used = Game.cpu.getUsed();
            if (used > tickLimit * 0.7 || tickLimit - used < 80) break;
            scanned = n + 1;
            const resource = resources[(cursor + n) % resources.length];
            if (resource === RESOURCE_ENERGY || resource === RESOURCE_BATTERY || resource === RESOURCE_OPS) continue;
            if (typeof PIXEL !== 'undefined' && resource === PIXEL) continue;
            const bucket = byResource[resource];
            if (!bucket) continue;
            const sells = bucket.foreignSell;
            const buys = bucket.foreignBuy;
            if (!sells || !buys || !sells.length || !buys.length) continue;

            const quote = crossedQuote(buys, sells, energyPrice, (roomName) => {
                if (!roomName || roomName === from || isHostile(roomName)) return -1;
                if (!termNodes.canDealFrom(from, {roomName: roomName})) return -1;
                return Game.map.getRoomLinearDistance(from, roomName);
            }, ARB_MIN_AMOUNT);
            if (!quote) continue;

            const buyFactor = transferFactor(quote.askDistance);
            const sellFactor = transferFactor(quote.bidDistance);
            const lot = arbLot({
                askRemaining: quote.ask.remainingAmount,
                bidRemaining: quote.bid.remainingAmount,
                freeCapacity: terminal.store.getFreeCapacity(resource),
                energy: energy,
                buyFactor: buyFactor,
                sellFactor: sellFactor,
                askPrice: quote.ask.price,
                unitProfit: quote.unitProfit,
                budget: budget,
                minAmount: ARB_MIN_AMOUNT,
                maxAmount: ARB_MAX_AMOUNT,
                minProfit: ARB_MIN_PROFIT,
            });
            if (!lot || !canAffordSend(lot.energy)) continue;
            if (!mineralFeeAllowed(energy, lot.energy, {room: terminal.room})) continue;
            if (!termNodes.canDealFrom(from, quote.ask) || !termNodes.canDealFrom(from, quote.bid)) continue;

            if (Game.market.deal(quote.ask.id, lot.amount, from) !== OK) continue;
            recordMarketEnergyCost(terminal.room.name, Math.ceil(lot.amount * buyFactor));
            cycle.spent += lot.cost;
            const sold = Game.market.deal(quote.bid.id, lot.amount, from) === OK;
            if (sold) {
                recordMarketEnergyCost(terminal.room.name, Math.ceil(lot.amount * sellFactor));
                this.recordBankerDeal('buy', resource, lot.amount, lot.cost);
                const revenue = quote.bid.price * lot.amount;
                const profitCredits = revenue - lot.cost;
                if (profitCredits > 0 && Memory._banker.spendingAccount != null) {
                    Memory._banker.spendingAccount += profitCredits * 0.75;
                }
                this.recordBankerDeal('sell', resource, lot.amount, revenue);
                log.w(`Arb: bought ${lot.amount} ${resource} at ${quote.ask.price} and sold at ${quote.bid.price} in ${roomLink(from)}`, 'Market: ');
            } else {
                recordCreditSpend(lot.cost);
                this.recordBankerDeal('buy', resource, lot.amount, lot.cost);
                log.w(`Arb: bought ${lot.amount} ${resource} at ${quote.ask.price}; bid gone, holding for a normal sale in ${roomLink(from)}`, 'Market: ');
            }
            state.arbCursor = (cursor + n + 1) % resources.length;
            if (typeof noteHot === 'function') noteHot('arb', from, Game.cpu.getUsed() - t0);
            return true;
        }

        state.arbCursor = (cursor + scanned) % resources.length;
        if (typeof noteHot === 'function') noteHot('arb', from, Game.cpu.getUsed() - t0);
        return false;
    },

    dealFinder(terminal, globalOrders) {
        if (this.tryCrossedArb(terminal, globalOrders)) return true;
        if (terminal.store.getFreeCapacity() < TERMINAL_CAPACITY * 0.2) return false;

        const energyPrice = this.getEnergyValue(globalOrders);
        const from = terminal.room.name;
        const transferFactor = dest => 1 - Math.exp(-Game.map.getRoomLinearDistance(from, dest) / 30);
        const transactionCost = (amount, dest) => Math.ceil(amount * transferFactor(dest));
        const t0 = Game.cpu.getUsed();
        const tickLimit = (Game.cpu && Game.cpu.tickLimit) || 500;
        const hot = () => {
            const used = Game.cpu.getUsed();
            return used > tickLimit * 0.7 || tickLimit - used < 80;
        };

        // Only what this terminal holds. Walking ALL_COMMODITIES + boosts
        // slice-sorted the whole order book for resources we cannot sell.
        const held = Object.keys(terminal.store);
        for (let i = 0; i < held.length; i++) {
            if (hot()) break;
            const mineral = held[i];
            if (!(terminal.store[mineral] > 0) || !canEmpireSell(mineral)) continue;
            // Same gate as a listed sale: feedstock while a wave is short,
            // and the lab pipeline reserve, come off before a deal.
            let sellCap = terminal.store[mineral];
            if (typeof this.computeSellableAmount === 'function') {
                sellCap = this.computeSellableAmount(terminal, mineral);
            }
            if (!(sellCap >= 10)) continue;

            const buyList = ordersFor(mineral, ORDER_BUY, true);
            const sellList = ordersFor(mineral, ORDER_SELL, true);
            if (!buyList.length || !sellList.length) continue;
            let lowestSell = null;
            for (let s = 0; s < sellList.length; s++) {
                const order = sellList[s];
                if ((order.remainingAmount || 0) < 100) continue;
                if (!lowestSell || order.price < lowestSell.price) lowestSell = order;
            }
            if (!lowestSell) continue;

            let highestBuy = null;
            let bestNetBuy = null;
            let bestNet = -Infinity;
            for (let b = 0; b < buyList.length; b++) {
                const order = buyList[b];
                if ((order.remainingAmount || 0) < 100) continue;
                if (!highestBuy || order.price > highestBuy.price) highestBuy = order;
                if (order.price <= lowestSell.price) continue;
                const distance = order.roomName ? Game.map.getRoomLinearDistance(from, order.roomName) : 30;
                const net = sellUnitNet(order.price, distance, energyPrice);
                if (net > bestNet) {
                    bestNet = net;
                    bestNetBuy = order;
                }
            }

            if (!highestBuy || !bestNetBuy) continue;
            if (highestBuy.price <= lowestSell.price) continue;
            if (bestNetBuy.price < this.sellPriceFloor(mineral)) continue;

            let spread = bestNetBuy.price - lowestSell.price;
            let maxAmount = Math.min(bestNetBuy.remainingAmount, sellCap, terminal.store[mineral], 1000);
            if (maxAmount < 10) continue;

            let amount = maxAmount;
            while (amount >= 10) {
                if (terminal.store[RESOURCE_ENERGY] >= transactionCost(amount, bestNetBuy.roomName)) break;
                amount = Math.floor(amount * 0.75);
            }
            if (amount < 10) continue;

            let costToSell = transactionCost(amount, bestNetBuy.roomName) * energyPrice;
            let netProfit = spread * amount - costToSell;

            const minArbitrageProfit = this.getCreditTrend() > 0 ? 100 : 150;
            if (netProfit <= minArbitrageProfit) continue;

            const sellTxCost = transactionCost(amount, bestNetBuy.roomName);
            if (!canAffordSend(sellTxCost)) continue;
            if (!mineralFeeAllowed(terminal.store[RESOURCE_ENERGY] || 0, sellTxCost, {room: terminal.room})) continue;
            if (!termNodes.canDealFrom(terminal.room.name, bestNetBuy)) continue;
            if (Game.market.deal(bestNetBuy.id, amount, terminal.room.name) === OK) {
                recordMarketEnergyCost(terminal.room.name, sellTxCost);
                this.recordBankerDeal('sell', mineral, amount, bestNetBuy.price * amount);
                return true;
            }
        }

        if (hot() || Game.market.credits < getCreditFloor()) {
            const spent = Game.cpu.getUsed() - t0;
            if (typeof noteHot === 'function') noteHot('deal', terminal.room.name, spent);
            return false;
        }

        const procureResources = BASE_MINERALS.concat(
            (COMPRESSED_COMMODITIES || []).filter(r => r !== RESOURCE_BATTERY)
        );
        for (let i = 0; i < procureResources.length; i++) {
            if (hot()) break;
            const mineral = procureResources[i];
            if (!shouldProcureResource(mineral)) continue;

            let marketHistory = latestMarketHistory(mineral);
            const refPrice = parseFloat(marketHistory.median) || parseFloat(marketHistory.avg);
            if (!refPrice || marketHistory.entries < 5) continue;

            let bargainPrice = refPrice * (this.getCreditTrend() > 0 ? 0.4 : 0.5);

            const sells = ordersFor(mineral, ORDER_SELL, true);
            const cheapSells = [];
            for (let s = 0; s < sells.length; s++) {
                if (sells[s].price <= bargainPrice && (sells[s].remainingAmount || 0) >= 100) cheapSells.push(sells[s]);
            }

            if (cheapSells.length > 0) {
                let bestDeal = cheapSells.sort((a, b) => {
                    let costA = transactionCost(100, a.roomName) * energyPrice / 100;
                    let costB = transactionCost(100, b.roomName) * energyPrice / 100;
                    return (a.price + costA) - (b.price + costB);
                })[0];

                if (isCompressedBar(mineral) && !barPriceBeatsRaw(mineral, bestDeal.price, globalOrders)) continue;

                let buyAmount = Math.min(bestDeal.remainingAmount, 1000);
                let cost = (bestDeal.price * buyAmount);
                let transCost = transactionCost(buyAmount, bestDeal.roomName);

                if (cost < Memory._banker.spendingAccount && transCost < terminal.store[RESOURCE_ENERGY]
                    && canAffordSend(transCost)
                    && mineralFeeAllowed(terminal.store[RESOURCE_ENERGY] || 0, transCost, {room: terminal.room})
                    && canAffordCredits(cost, {allowNegativeTrend: true})
                    && termNodes.canDealFrom(terminal.room.name, bestDeal)) {
                    if (Game.market.deal(bestDeal.id, buyAmount, terminal.room.name) === OK) {
                        recordMarketEnergyCost(terminal.room.name, transCost);
                        recordCreditSpend(cost);
                        log.w(`DEAL FINDER: Bought ${buyAmount} ${mineral} for ${cost} credits (Bargain Price: ${bestDeal.price}) in ${roomLink(terminal.room.name)}`, "Market: ");
                        this.recordBankerDeal('buy', mineral, buyAmount, cost);
                        return true;
                    }
                }
            }
        }
        const spent = Game.cpu.getUsed() - t0;
        if (typeof noteHot === 'function') noteHot('deal', terminal.room.name, spent);
        return false;
    }

});
