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

const TerminalControl = require('termClass');


Object.assign(TerminalControl.prototype, {

    run() {
        if (!this.room.terminal) return;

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

        // Rebuild notes itself as ldgr on the market hub. Do not wrap it as
        // tm.ldgr on the calling room — same 117 used to bill twice.
        getLedger();

        const t0 = Game.cpu.getUsed();
        const mark = (tag, start) => {
            if (typeof noteHot === 'function') noteHot('tm.' + tag, roomName, Game.cpu.getUsed() - start);
        };
        try {
        const hub = isMarketHub(roomName);
        const seasonNoMarket = typeof IS_SEASON !== 'undefined' && IS_SEASON;
        const globalOrders = seasonNoMarket ? [] : this.getGlobalOrders();
        const myOrders = seasonNoMarket ? {} : getCachedMyOrders();
        // A tick that paid for a fresh getAllOrders, or sits inside the boot
        // floor after a global reset, yields the market desk. Emergency and
        // planned transfers below still run on every such tick.
        const bookPaid = !seasonNoMarket && state.globalOrdersCache.tick === Game.time;
        const desk = deskRunsThisTick(bookPaid, seasonNoMarket, currentBootAge());

        if (hub && desk) {
            const tHk = Game.cpu.getUsed();
            this.pruneNonHubOrders(myOrders);
            runHousekeeping(this, globalOrders, myOrders);
            mark('hk', tHk);
        }

        const terminal = this.room.terminal;

        // Overfull rooms: list sell orders (no cooldown), then evacuate, then fire-sale.
        if (pressured) {
            const tPress = Game.cpu.getUsed();
            if (desk) this.placePressureSellOrders(terminal, myOrders);
            if (this.relieveStoragePressure(terminal)) {
                mark('xfer', tPress);
                return;
            }
            if (desk && runActiveMarket(this, globalOrders)) {
                mark('mkt', tPress);
                return;
            }
            mark('mkt', tPress);
        }

        const NETWORK_PRIORITY = ['siege', 'urgent', 'pressure', 'battery', 'energy', 'ally'];
        const planned = state.ledger?.plannedTransfers || [];
        const hasPriorityOutbound = planned.some(t =>
            t.from === roomName && NETWORK_PRIORITY.concat('resource').includes(t.kind)
        );
            const tXfer = Game.cpu.getUsed();
            if (this.emergencyEnergy(terminal)) {
                mark('xfer', tXfer);
                return;
            }
            if (!hub && !hasPriorityOutbound && this.executePlannedTransfers(terminal, {kinds: ['hub']})) {
                mark('xfer', tXfer);
                return;
            }
            if (this.executePlannedTransfers(terminal, {kinds: NETWORK_PRIORITY})) {
                mark('xfer', tXfer);
                return;
            }
            mark('xfer', tXfer);

        // Hub surplus sells before keep-fills so the tick is not spent restocking satellites.
        if (desk && hub && this.hasSellableSurplus(terminal)) {
            const tMkt = Game.cpu.getUsed();
            if (runActiveMarket(this, globalOrders, {skipBuys: true})) {
                mark('mkt', tMkt);
                return;
            }
            runPassiveMarket(this, globalOrders, myOrders);
            mark('mkt', tMkt);
            return;
        }

            const tXfer2 = Game.cpu.getUsed();
            if (this.executePlannedTransfers(terminal)) {
                mark('xfer', tXfer2);
                return;
            }

        if (!desk) return;
            const tMkt = Game.cpu.getUsed();
            if (runActiveMarket(this, globalOrders)) {
                mark('mkt', tMkt);
                return;
            }
            if (runPassiveMarket(this, globalOrders, myOrders)) {
                mark('mkt', tMkt);
                return;
            }
            mark('mkt', tMkt);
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
