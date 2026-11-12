/*

 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.

 *

 * Arbitrage and bargain deal finding.

 */


const {canEmpireSell} = require('termNetwork');
const {
    recordMarketEnergyCost,
    canAffordSend,
    getCreditFloor,
    canAffordCredits,
    recordCreditSpend
} = require('termBudget');
const {shouldProcureResource, isCompressedBar, barPriceBeatsRaw} = require('termMarket');
const {ordersFor} = require('termCache');
const {sellUnitNet} = require('termMarketMath');

const TerminalControl = require('termClass');


Object.assign(TerminalControl.prototype, {

    dealFinder(terminal, globalOrders) {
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
            let maxAmount = Math.min(bestNetBuy.remainingAmount, terminal.store[mineral], 1000);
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
                    && canAffordSend(transCost) && canAffordCredits(cost, {allowNegativeTrend: true})) {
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