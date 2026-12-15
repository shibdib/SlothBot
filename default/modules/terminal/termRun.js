/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Terminal tick orchestration.
 */
const state = require('termState');
const {getLedger} = require('termNetwork');

const {getCachedGlobalOrders, getCachedMyOrders} = require('termCache');
const {deskRunsThisTick, currentBootAge} = require('termMarketGuard');
const {isMarketHub, runHousekeeping, runActiveMarket, runPassiveMarket} = require('termMarket');
const {getSpendingAccount} = require('termBudget');
const termNodes = require('termNodes');

const TerminalControl = require('termClass');

Object.assign(TerminalControl.prototype, {

    run() {
        if (!this.room.terminal) return;
        try { termNodes.guardKeyNodes(); } catch (e) { /* optional */ }
        // Evacuating: no market desk, balancing or buys. module.evacuate sends.
        if (this.room.memory && this.room.memory.evacuate) return;

        const pressured = this.isCapacityPressured(this.room);
        // Pressured rooms run every 5 ticks so multi-hundred-k piles can drain;
        // healthy rooms keep the cheaper 25-tick cadence.
        const cooldown = pressured ? 5 : 25;
        const roomName = this.room.name;
        const phase = ((roomName.charCodeAt(1) || 0) + (roomName.charCodeAt(3) || 0)) % cooldown;
        if (Game.time % cooldown !== phase) return;
        if (state.lastRun[roomName] && state.lastRun[roomName] + cooldown > Game.time) return;

        state.lastRun[roomName] = Game.time;

        const usedNow = Game.cpu.getUsed();
        const tickLimitNow = (Game.cpu && Game.cpu.tickLimit) || 500;
        if (usedNow > tickLimitNow * 0.7 || tickLimitNow - usedNow < 80) return;

        if (!Memory._banker) Memory._banker = {};
        if (Memory._banker.spendingAccount == null) {
            Memory._banker.spendingAccount = getSpendingAccount();
        }

        const t0 = Game.cpu.getUsed();
        const mark = (tag, start) => {
            if (typeof noteHot === 'function') noteHot('tm.' + tag, roomName, Game.cpu.getUsed() - start);
        };
        // Wrap each attributed block so early returns still emit their mark.
        // This is noteHot only; it does not touch the cpuWatch phase chain.
        const markBlock = (tag, fn) => {
            const start = Game.cpu.getUsed();
            try {
                return fn();
            } finally {
                mark(tag, start);
            }
        };
        try {
        // Rebuild notes itself as tm.ldgr on the calling room. buildLedger's
        // bare ldgr note is suppressed for this call so the same spend is not
        // addBag'd twice on the hub.
        markBlock('ldgr', () => getLedger(false, {attributed: true}));

        const {hub, seasonNoMarket, globalOrders, myOrders} = markBlock('orders', () => {
            const hub = isMarketHub(roomName);
            const seasonNoMarket = typeof IS_SEASON !== 'undefined' && IS_SEASON;
            const globalOrders = seasonNoMarket ? [] : this.getGlobalOrders();
            const myOrders = seasonNoMarket ? {} : getCachedMyOrders();
            return {hub, seasonNoMarket, globalOrders, myOrders};
        });
        // A tick that paid for a fresh getAllOrders, or sits inside the boot
        // floor after a global reset, yields the market desk. Emergency and
        // planned transfers below still run on every such tick.
        const bookPaid = !seasonNoMarket && state.globalOrdersCache.tick === Game.time;
        const desk = deskRunsThisTick(bookPaid, seasonNoMarket, currentBootAge());

        // Spread: housekeeping (order pruning, pricing) runs on alternating
        // terminal cycles, matching runHousekeeping's own 50-tick cadence, so it
        // does not stack on every market tick. Market desk logic is unchanged.
        // Every other terminal cycle (odd cycle index), inlined so termRun has no
        // extra module dependency.
        const hkCycle = (Math.floor(Game.time / cooldown) + phase) % 2 === 1;
        if (hub && desk && hkCycle) {
            markBlock('hk', () => {
                this.pruneNonHubOrders(myOrders);
                runHousekeeping(this, globalOrders, myOrders);
            });
        }

        const terminal = this.room.terminal;

        // Overfull rooms: list sell orders (no cooldown), then evacuate, then fire-sale.
        if (pressured) {
            if (desk) {
                markBlock('mkt', () => this.placePressureSellOrders(terminal, myOrders));
            }
            if (markBlock('xfer', () => this.relieveStoragePressure(terminal))) {
                return;
            }
            if (desk && markBlock('mkt', () => runActiveMarket(this, globalOrders))) {
                return;
            }
        }

        const {NETWORK_PRIORITY, hasPriorityOutbound} = markBlock('xfer', () => {
            const NETWORK_PRIORITY = ['siege', 'urgent', 'pressure', 'battery', 'energy', 'ally'];
            const planned = state.ledger?.plannedTransfers || [];
            const hasPriorityOutbound = planned.some(t =>
                t.from === roomName && !t.sentAt && NETWORK_PRIORITY.concat('resource').includes(t.kind)
            );
            return {NETWORK_PRIORITY, hasPriorityOutbound};
        });
        if (markBlock('xfer', () => this.emergencyEnergy(terminal))) {
            return;
        }
        if (!hub && !hasPriorityOutbound && markBlock('xfer', () => this.executePlannedTransfers(terminal, {kinds: ['hub']}))) {
            return;
        }
        if (markBlock('xfer', () => this.executePlannedTransfers(terminal, {kinds: NETWORK_PRIORITY}))) {
            return;
        }

        // Hub surplus sells before keep-fills so the tick is not spent restocking satellites.
        const sellableSurplus = desk && hub && markBlock('mkt', () => this.hasSellableSurplus(terminal));
        if (sellableSurplus) {
            if (markBlock('mkt', () => runActiveMarket(this, globalOrders, {skipBuys: true}))) {
                return;
            }
            markBlock('mkt', () => runPassiveMarket(this, globalOrders, myOrders));
            return;
        }

        if (markBlock('xfer', () => this.executePlannedTransfers(terminal))) {
            return;
        }

        if (!desk) return;
        if (markBlock('mkt', () => runActiveMarket(this, globalOrders))) {
            return;
        }
        markBlock('mkt', () => runPassiveMarket(this, globalOrders, myOrders));
        } finally {
            const spent = Game.cpu.getUsed() - t0;
            if (typeof noteHot === 'function') noteHot('tm', roomName, spent);
        }
    },

    getGlobalOrders() {
        return this.globalOrders || (this.globalOrders = getCachedGlobalOrders());
    },

    getCreditTrend() {
        return (Memory._banker && Memory._banker.creditTrend != null)
            ? Memory._banker.creditTrend
            : 0;
    }

});
