/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Order pricing, cleanup, and pixel sales.
 */

const state = require('termState');
const {
    selectMarketHub,
    shouldProcureResource,
    isMarketProcureResource,
    isCompressedBar,
    maxBarBuyPrice
} = require('termMarket');
const {getCreditFloor, getSpendingAccount, canAffordCredits, recordCreditSpend} = require('termBudget');
const {warehouseAmount} = require('termKeep');
const {ordersFor} = require('termCache');
const {
    fairFromHistory,
    priceGapMatters,
    restingSellPrice,
    RESTING_ASK_RATIO,
    aboveMarketAsk,
    listingStyle,
    pressureDepth,
    fireSaleFloorRatio,
    staleOrderDecision,
    sellStaleBounds,
    buyStaleBounds,
    STALE_ORDER_TICKS,
} = require('termMarketMath');

const TerminalControl = require('termClass');

// Sell-side anti-scalp. Decoy 0.001 listings used to pull us to lastDay*0.5.
const SELL_FLOOR_RATIO = 0.8;
const SELL_DECOY_RATIO = 0.7;
const SELL_COMPETITOR_MIN_SIZE = 100;

function isPendingOrder(order) {
    return !!(order && (order.pending || (typeof order.id === 'string' && order.id.startsWith('pending_'))));
}

function parseHistPrice(value) {
    const n = parseFloat(value);
    return n > 0 ? n : 0;
}

function orderGroupKey(order) {
    return order.roomName + '|' + order.type + '|' + order.resourceType;
}

function bucketLiveOrders(myOrders) {
    const roomTypeRes = Object.create(null);
    const empireSells = Object.create(null);
    if (!myOrders) return {roomTypeRes, empireSells};
    const mine = typeof MY_ROOMS !== 'undefined' && MY_ROOMS ? MY_ROOMS : [];
    for (const id in myOrders) {
        const order = myOrders[id];
        if (!order || isPendingOrder(order)) continue;
        const key = orderGroupKey(order);
        const list = roomTypeRes[key] || (roomTypeRes[key] = []);
        list.push(order);
        if (order.type === ORDER_SELL && order.roomName && mine.includes(order.roomName)) {
            const sells = empireSells[order.resourceType] || (empireSells[order.resourceType] = []);
            sells.push(order);
        }
    }
    return {roomTypeRes, empireSells};
}

function liveInBucket(list, cancelled, extra) {
    const out = [];
    if (!list) return out;
    for (let i = 0; i < list.length; i++) {
        const order = list[i];
        if (!order || cancelled.has(order.id) || !order.active) continue;
        if (extra && !extra(order)) continue;
        out.push(order);
    }
    return out;
}

function conflictingBuy(order, roomTypeRes, cancelled) {
    const buys = roomTypeRes[order.roomName + '|' + ORDER_BUY + '|' + order.resourceType];
    if (!buys) return false;
    for (let i = 0; i < buys.length; i++) {
        const other = buys[i];
        if (other && other.active && !isPendingOrder(other) && !cancelled.has(other.id) && other.id !== order.id) {
            return true;
        }
    }
    return false;
}

function empireEnergyShort() {
    const names = typeof MY_ROOMS !== 'undefined' && MY_ROOMS ? MY_ROOMS : [];
    for (let i = 0; i < names.length; i++) {
        const room = Game.rooms[names[i]];
        if (room && room.terminal && room.energyState < 2) return true;
    }
    return false;
}

function pickDuplicateKeeper(group, orderType) {
    let keeper = group[0];
    for (let i = 1; i < group.length; i++) {
        const order = group[i];
        if (orderType === ORDER_SELL) {
            if (order.price > keeper.price) {
                keeper = order;
                continue;
            }
            if (order.price < keeper.price) continue;
        } else {
            if (order.price < keeper.price) {
                keeper = order;
                continue;
            }
            if (order.price > keeper.price) continue;
        }
        const orderCreated = order.created || Infinity;
        const keeperCreated = keeper.created || Infinity;
        if (orderCreated < keeperCreated) {
            keeper = order;
            continue;
        }
        if (orderCreated > keeperCreated) continue;
        if ((order.remainingAmount || 0) > (keeper.remainingAmount || 0)) {
            keeper = order;
            continue;
        }
        if ((order.remainingAmount || 0) < (keeper.remainingAmount || 0)) continue;
        if (String(order.id) < String(keeper.id)) keeper = order;
    }
    return keeper;
}


Object.assign(TerminalControl.prototype, {

    pricingUpdate(globalOrders, myOrders) {
        for (let key in myOrders) {
            let order = myOrders[key];
            if (!order || isPendingOrder(order)) continue;

            // Energy, mineral, and bar buy orders are repriced by placeBuyOrders -- skip here
            if (order.type === ORDER_BUY && (order.resourceType === RESOURCE_ENERGY || isMarketProcureResource(order.resourceType))) continue;

            // Initialize the tracker for this order if it doesn't exist
            if (!state.priceUpdateTracker[order.id]) {
                state.priceUpdateTracker[order.id] = {lastChange: 0};
            } else if (state.priceUpdateTracker[order.id].lastChange + 500 > Game.time) {
                continue; // Check less frequently (every 500 ticks) to save CPU/spam
            }

            // Determine the optimal price based on competition.
            // Rooms with space list above the history average. A filling room
            // uses the 98% median ask. A full room follows the book down.
            let currentPrice = order.price;
            const orderRoom = Game.rooms[order.roomName];
            const priceOpts = order.type === ORDER_SELL ? this.sellMarketContext(orderRoom) : null;
            let newPrice = this.calculatePrice(
                order.type,
                order.resourceType,
                currentPrice,
                priceOpts
            );

            // Calculate the cost of changing the price (5% market fee only if price INCREASES)
            let cost = newPrice > currentPrice ? (newPrice - currentPrice) * order.remainingAmount * 0.05 : 0;
            let availableCash = getSpendingAccount();
            const gap = priceGapMatters(currentPrice, newPrice);

            // A listing stuck below the floor is scalper bait. Cancel only then.
            // A raise we cannot afford, but that is still above the floor, stays
            // up — cancelling and relisting would pay the 5% fee on the whole order.
            if (order.type === ORDER_SELL && newPrice > currentPrice && gap && cost > availableCash) {
                if (currentPrice < this.sellPriceFloor(order.resourceType)) {
                    this.cancelOrder(order, 'Cannot afford to raise dump listing');
                }
                continue;
            }

            // 2% minimum. A 0.001 undercut every 500 ticks walks the price down.
            if (gap && cost <= availableCash) {
                if (Game.market.changeOrderPrice(order.id, newPrice) === OK) {
                    state.priceUpdateTracker[order.id].lastChange = Game.time;
                }
            }
        }
    },

    sellPixels() {
        if (Game.resources[PIXEL] && Game.resources[PIXEL] > PIXEL_BUFFER) {
            let sellAmount = Game.resources[PIXEL] - PIXEL_BUFFER;
            const trend = this.getCreditTrend();
            let minPrice = this.sellPriceFloor(PIXEL, trend > 0 ? 0.95 : 0.8);
            if (!(minPrice > 0)) minPrice = 1000;

            // Find best buyer globally (pixels don't have transaction costs)
            // Indexed foreign bids only; no scan over the whole book.
            let orders = ordersFor(PIXEL, ORDER_BUY, true).filter(order => order.price >= minPrice);

            if (orders.length > 0) {
                let bestOrder = orders.sort((a, b) => b.price - a.price)[0];
                let amountToSell = Math.min(sellAmount, bestOrder.remainingAmount);

                if (amountToSell > 0) {
                    if (Game.market.deal(bestOrder.id, amountToSell) === OK) {
                        log.a(`Sold ${amountToSell} Pixels for ${bestOrder.price * amountToSell} credits.`, "Market: ");
                        return true;
                    }
                }
            }
        }
        return false;
    },

    pruneNonHubOrders(myOrders) {
        if (typeof myOrders !== 'object' || !Object.keys(myOrders).length) return;
        const marketHub = state.ledger?.marketHub || selectMarketHub();
        if (!marketHub) return;
        for (const orderId in myOrders) {
            const order = myOrders[orderId];
            if (!order || isPendingOrder(order)) continue;
            if (_.includes(MY_ROOMS, order.roomName) && order.roomName !== marketHub
                && order.type === ORDER_BUY) {
                this.cancelOrder(order, 'Buy orders centralized on market hub');
            }
        }
    },

    orderCleanup(myOrders, globalOrders) {
        // Ensure myOrders is an object and contains valid order data
        if (typeof myOrders !== 'object' || Object.keys(myOrders).length === 0) {
            return;
        }

        this.pruneNonHubOrders(myOrders);

        const currentCredits = Game.market.credits;
        const cancelled = new Set();
        const seenGroups = new Set();
        const {roomTypeRes, empireSells} = bucketLiveOrders(myOrders);
        let energyShort;
        for (let orderId in myOrders) {
            let order = myOrders[orderId];

            if (!order || isPendingOrder(order) || cancelled.has(order.id)) continue;

            // Check if room still exists
            if (!Game.rooms[order.roomName] && Game.market.cancelOrder(order.id) === OK) {
                cancelled.add(order.id);
                log.a(`Order Cancelled: ${order.id} - Room no longer exists.`, 'MARKET: ');
                continue;
            }

            // Cancel inactive orders
            if (!order.active) {
                this.cancelOrder(order, 'Order no longer active');
                cancelled.add(order.id);
                continue;
            }

            // Sell vs buy on the same room/resource — lab procurement conflict
            if (order.type === ORDER_SELL && conflictingBuy(order, roomTypeRes, cancelled)) {
                this.cancelOrder(order, 'Conflicting buy order active');
                cancelled.add(order.id);
                continue;
            }

            // Check if boosts and we shouldn't be selling them
            if (order.type === ORDER_SELL && ALL_BOOSTS.includes(order.resourceType) && (!SELL_BOOSTS || Game.rooms[order.roomName].controller.level < 8)) {
                this.cancelOrder(order, 'Boost sales are disabled');
                cancelled.add(order.id);
                continue;
            }

            // Check credit balance for buying
            if (order.type === ORDER_BUY) {
                const floor = order.resourceType === RESOURCE_ENERGY
                    ? (typeof BUY_ENERGY_CREDIT_BUFFER !== 'undefined' ? BUY_ENERGY_CREDIT_BUFFER : 500000)
                    : getCreditFloor();
                if (currentCredits < floor) {
                    this.cancelOrder(order, 'Low credits');
                    cancelled.add(order.id);
                    continue;
                }
            }

            // Minerals/bars only, and only when we still need them (and are not mining the source)
            if (order.type === ORDER_BUY && order.resourceType !== RESOURCE_ENERGY) {
                if (!isMarketProcureResource(order.resourceType)) {
                    this.cancelOrder(order, 'Boost and compound buys disabled');
                    cancelled.add(order.id);
                    continue;
                }
                if (!shouldProcureResource(order.resourceType)) {
                    this.cancelOrder(order, 'No longer procuring this resource');
                    cancelled.add(order.id);
                    continue;
                }
                if (isCompressedBar(order.resourceType)) {
                    const cap = maxBarBuyPrice(order.resourceType, globalOrders);
                    if (!(cap > 0)) {
                        this.cancelOrder(order, 'Cannot value bar vs raw mineral');
                        cancelled.add(order.id);
                        continue;
                    }
                    if (order.price >= cap) {
                        const capped = cap * 0.99;
                        if (capped > 0) Game.market.changeOrderPrice(order.id, capped);
                        else {
                            this.cancelOrder(order, 'Bar buy not cheaper than raw mineral');
                            cancelled.add(order.id);
                            continue;
                        }
                    }
                }
            }

            // Cancel duplicate orders. Keep best price, then oldest; never drop both
            // when prices tie (lodash max/min is unstable on equal keys).
            const dupKey = `${order.roomName}|${order.type}|${order.resourceType}`;
            if (!seenGroups.has(dupKey)) {
                seenGroups.add(dupKey);
                const group = liveInBucket(roomTypeRes[dupKey], cancelled, (other) => !!other.remainingAmount);
                if (group.length > 1) {
                    const keeper = pickDuplicateKeeper(group, order.type);
                    for (const dup of group) {
                        if (dup.id !== keeper.id) {
                            this.cancelOrder(dup, 'Duplicate order detected');
                            cancelled.add(dup.id);
                        }
                    }
                }
            }
            if (cancelled.has(order.id)) continue;

            // One sell listing per resource empire-wide so satellites do not stack duplicates.
            if (order.type === ORDER_SELL) {
                const empireSellKey = `empire|${ORDER_SELL}|${order.resourceType}`;
                if (!seenGroups.has(empireSellKey)) {
                    seenGroups.add(empireSellKey);
                    const group = liveInBucket(empireSells[order.resourceType], cancelled);
                    if (group.length > 1) {
                        const keeper = pickDuplicateKeeper(group, ORDER_SELL);
                        for (const dup of group) {
                            if (dup.id !== keeper.id) {
                                this.cancelOrder(dup, 'Empire already listing this resource');
                                cancelled.add(dup.id);
                            }
                        }
                    }
                }
            }
            if (cancelled.has(order.id)) continue;

            // Old orders stay up when the price is still fair. Cancel when the
            // price is clearly off the current market, or when an in-between
            // price has not sold anything for the whole window.
            if (order.created && Game.time - order.created >= STALE_ORDER_TICKS) {
                const staleHist = latestMarketHistory(order.resourceType);
                const staleFair = parseHistPrice(staleHist.median) || parseHistPrice(staleHist.avg);
                let bounds = null;
                if (order.type === ORDER_SELL) {
                    const ctx = this.sellMarketContext(Game.rooms[order.roomName]);
                    const floor = ctx.pressure
                        ? fireSaleFloorRatio(pressureDepth(ctx.fullness, ctx.pressureLine))
                        : RESTING_ASK_RATIO;
                    bounds = sellStaleBounds(floor);
                } else if (order.type === ORDER_BUY) {
                    bounds = buyStaleBounds();
                }
                if (staleOrderDecision(order, Game.time, staleFair, bounds) === 'cancel') {
                    this.cancelOrder(order, 'Stale order is mispriced or unsold');
                    cancelled.add(order.id);
                    continue;
                }
            }

            // Cancel energy orders if surplus detected
            if (order.resourceType === RESOURCE_ENERGY) {
                if (order.type === ORDER_BUY) {
                    const orderRoom = Game.rooms[order.roomName];
                    // energyState >= 1 used to cancel a buy the room still
                    // wanted (batteries hold that grade while raw is short).
                    // The next market tick created a new order and paid the
                    // 5% fee again. Cancel only when the buy itself is unwanted.
                    let keep = false;
                    try {
                        const terminal = orderRoom && (orderRoom.terminal || {room: orderRoom});
                        keep = !!(terminal && require('termBuy').roomWantsMarketEnergy(terminal));
                    } catch (e) {
                        keep = false;
                    }
                    if (!keep) {
                        this.cancelOrder(order, 'Energy buy no longer wanted');
                        continue;
                    }
                } else if (order.type === ORDER_SELL) {
                    if (Game.rooms[order.roomName] && Game.rooms[order.roomName].level < 8) {
                        this.cancelOrder(order, 'Pre-RCL8 rooms do not sell energy');
                        continue;
                    }
                    if (energyShort === undefined) energyShort = empireEnergyShort();
                    if (energyShort) {
                        this.cancelOrder(order, 'Energy shortage detected');
                        continue;
                    }
                    if (!SELL_ENERGY) {
                        const sellTerminal = Game.rooms[order.roomName] && Game.rooms[order.roomName].terminal;
                        if (!sellTerminal || !this.canSellSurplusEnergy(sellTerminal)) {
                            this.cancelOrder(order, 'Energy selling not allowed');
                            continue;
                        }
                    }
                    if (Game.rooms[order.roomName].energyState < 2) {
                        this.cancelOrder(order, 'Energy shortage in room');
                        continue;
                    }
                }
                continue;
            }

            // Cancel fulfilled orders
            if (order.remainingAmount === 0) {
                this.cancelOrder(order, 'Order Fulfilled');
                continue;
            }

            // Shard-specific cancellation
            if (['swc', 'botarena'].includes(Game.shard.name) && order.type === ORDER_SELL) {
                this.cancelOrder(order, 'No selling in SWC or BA');
                continue;
            }

            // Extend orders if profitable
            if (order.type === ORDER_SELL) {
                let terminal = Game.rooms[order.roomName].terminal;
                if (terminal && terminal.store[order.resourceType] - order.remainingAmount > 1500) {
                    let availableAmount = terminal.store[order.resourceType] - order.remainingAmount;
                    const floor = this.sellPriceFloor(order.resourceType);
                    const extendRoom = Game.rooms[order.roomName];
                    const extendPressure = extendRoom && this.isCapacityPressured(extendRoom);
                    const fair = this.fairSellPrice(order.resourceType);
                    const extendHist = latestMarketHistory(order.resourceType);
                    const reference = parseHistPrice(extendHist.median) || parseHistPrice(extendHist.avg) || fair;
                    // Do not add size to a healthy-room listing more than 2% under
                    // the median. A later raise bills the 5% fee on the new amount.
                    if (order.price >= floor && (extendPressure || order.price >= reference * RESTING_ASK_RATIO)) {
                        let cost = order.price * availableAmount * 0.05;
                        if (cost <= Memory._banker.spendingAccount * 0.1) {
                            if (Game.market.extendOrder(order.id, availableAmount) === OK) {
                                Memory._banker.spendingAccount -= cost;
                                log.w(`Extended sell order ${order.id} by ${availableAmount} ${order.resourceType} in ${roomLink(order.roomName)}`, "Market: ");
                            }
                        }
                    }
                }
            } else if (order.type === ORDER_BUY) {
                if (this.getCreditTrend() < 0 && order.resourceType !== RESOURCE_ENERGY) continue;
                let terminal = Game.rooms[order.roomName].terminal;
                let keepAmount = this.determineKeepAmount(order.resourceType);
                let currentStored = warehouseAmount(terminal.room, order.resourceType);
                if (terminal && currentStored < keepAmount * 0.8 && order.remainingAmount < REACTION_AMOUNT * 0.5) {
                    let extendAmount = REACTION_AMOUNT - order.remainingAmount;
                    let marketHistory = latestMarketHistory(order.resourceType);
                    if (marketHistory) {
                        let currentPriceRatio = order.price / marketHistory.avg;
                        // Only extend if our price is still reasonable (at least 90% of market avg)
                        if (currentPriceRatio >= 0.9) {
                            let cost = order.price * extendAmount * 0.05;
                            if (canAffordCredits(cost, {allowNegativeTrend: true})) {
                                if (Game.market.extendOrder(order.id, extendAmount) === OK) {
                                    recordCreditSpend(cost);
                                    log.w(`Extended buy order ${order.id} for ${extendAmount} ${order.resourceType} in ${roomLink(order.roomName)}`, "Market: ");
                                }
                            }
                        }
                    }
                }
            }
        }
    },

    cancelOrder(order, reason) {
        if (Game.market.cancelOrder(order.id) === OK) {
            delete state.priceUpdateTracker[order.id];
            log.a(`Order Cancelled: ${order.id} - ${order.resourceType} - ${reason}`, 'MARKET: ');
        }
    },

    /**
     * Typical market price from 14-day history. A single-day crash does not count.
     */
    fairSellPrice(resource) {
        return fairFromHistory(latestMarketHistory(resource));
    },

    /**
     * Minimum price we will list or deal at. Emergency dumps may pass a lower ratio.
     */
    sellPriceFloor(resource, ratio) {
        if (ratio == null) ratio = SELL_FLOOR_RATIO;
        return Math.max(this.fairSellPrice(resource) * ratio, 0.001);
    },

    calculatePrice(orderType, resource, currentPrice = null, opts = null) {
        const marketHistory = latestMarketHistory(resource);
        // Indexed foreign book — do not scan Game.market.getAllOrders per order.
        const buyBook = ordersFor(resource, ORDER_BUY, true);
        const sellBook = ordersFor(resource, ORDER_SELL, true);
        const keepSized = (list, minSize) => {
            const min = minSize || 10;
            const out = [];
            for (let i = 0; i < list.length; i++) {
                const o = list[i];
                if ((o.remainingAmount || o.amount) >= min) out.push(o);
            }
            return out;
        };

        const avgPrice = parseHistPrice(marketHistory.avg) || 1;
        const lastDay = parseHistPrice(marketHistory.last) || avgPrice;
        const trend5 = parseHistPrice(marketHistory.trend5) || lastDay;
        let maxAcceptable = avgPrice * 1.5; // Don't pay more than 150% of avg

        if (orderType === ORDER_SELL) {
            const fair = this.fairSellPrice(resource);
            const reference = parseHistPrice(marketHistory.median) || parseHistPrice(marketHistory.avg) || fair;
            const decoyCut = fair * SELL_DECOY_RATIO;
            const fullness = opts && opts.fullness > 0 ? opts.fullness : 0;
            const pressureLine = opts && opts.pressureLine > 0 ? opts.pressureLine : 0.9;
            const style = listingStyle(fullness, !!(opts && opts.pressure));
            let floorRatio = SELL_FLOOR_RATIO;
            if (style === 'pressure') floorRatio = fireSaleFloorRatio(pressureDepth(fullness, pressureLine));
            const mean = parseHistPrice(marketHistory.mean) || reference;
            const stdDev = parseFloat(marketHistory.stdDev);
            const above = style === 'premium' ? aboveMarketAsk(mean, stdDev > 0 ? stdDev : 0) : 0;

            const activeSells = keepSized(sellBook, SELL_COMPETITOR_MIN_SIZE)
                .filter(o => o.price >= decoyCut)
                .sort((a, b) => a.price - b.price);
            const activeBuys = keepSized(buyBook, SELL_COMPETITOR_MIN_SIZE);
            let bestBuy = 0;
            for (let i = 0; i < activeBuys.length; i++) {
                const p = activeBuys[i].price;
                if (p > bestBuy) bestBuy = p;
            }

            let competitor = 0;
            if (activeSells.length) {
                competitor = activeSells[0].price;
                // One cheap outlier just above the floor is still a decoy.
                if (activeSells.length >= 3 && activeSells[0].price < activeSells[1].price * 0.95) {
                    competitor = activeSells[1].price;
                }
            }

            return restingSellPrice({
                fair: fair,
                reference: reference,
                floorRatio: floorRatio,
                pressure: style === 'pressure',
                above: above,
                competitor: competitor,
                bestBuy: bestBuy,
                trend: trend5,
                current: currentPrice,
            });
        } else { // ORDER_BUY
            let activeBuys = keepSized(buyBook).sort((a, b) => b.price - a.price);

            if (activeBuys.length > 0) {
                let highestCompetitor = activeBuys[0].price;

                if (currentPrice !== null && currentPrice >= highestCompetitor) {
                    // We are currently the highest bidder. Check if we're overpaying.
                    if (currentPrice - highestCompetitor > 0.05 * currentPrice) {
                        return Math.min(highestCompetitor + 0.001, maxAcceptable);
                    }
                    return currentPrice; // Hold our position
                }

                // Not the highest. Try to overbid if it's below our ceiling.
                if (highestCompetitor < maxAcceptable) {
                    return highestCompetitor + 0.001;
                } else {
                    // Hyperinflation detected. Cap at our ceiling.
                    return maxAcceptable;
                }
            } else {
                // No competition
                return marketHistory.trend5 ? Math.min(marketHistory.trend5, avgPrice * 0.95) : avgPrice * 0.95;
            }
        }
    }
});
