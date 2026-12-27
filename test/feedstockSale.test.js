'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const ROOMS = ['W1N1', 'W2N2'];
const FEED = ['O', 'H', 'K', 'KHO2'];

function runFile(context, rel) {
    const code = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    context.module = {exports: {}};
    vm.runInContext(code, context, {filename: rel});
    return context.module.exports;
}

function buildWorld(stock) {
    class TerminalControl {}
    const game = {time: 1000, rooms: {}};
    for (const name of ROOMS) {
        game.rooms[name] = {name: name, memory: {}, labs: [], controller: {my: true, level: 8}};
    }
    const loaded = {};
    const stubs = {
        termKeep: {
            getRoomKeepAmount: () => 0,
            getPressureProtectAmount: () => 0,
            warehouseAmount: () => 0,
            warehouseBag: () => ({}),
            warehouseEmpireAmount: () => 0,
            isCombatT3Boost: () => false,
            combatExportFloor: () => 0,
            combatWorkingStock: () => 0,
            combatDefenseReserve: () => 0,
        },
        termNetwork: {
            canEmpireSell: () => true,
            getEffectiveSupply: (r) => stock[r] || 0,
            getEmpireDemand: () => 0,
            compressedSellableUnits: () => 0,
        },
        termClass: TerminalControl,
        'module.colonyProfile': {isLaunchRoom: () => true},
        'module.reactionPlan': {
            markChainReagents(set) {
                for (const r of FEED) set[r] = 1;
            },
            nukerGhodiumMeltBlocked: () => false,
            nukerGhodiumShort: () => false,
            NUKER_G_BATCH: 1000,
        },
    };
    const context = vm.createContext({
        Game: game,
        Memory: {},
        MY_ROOMS: ROOMS.slice(),
        REACTION_AMOUNT: 1000,
        BOOST_COMPONENTS: {},
        ALL_COMMODITIES: [],
        COMPRESSED_COMMODITIES: [],
        ALL_BOOSTS: ['KHO2'],
        BASE_MINERALS: ['O', 'H', 'K'],
        RESOURCE_CATALYZED_LEMERGIUM_ALKALIDE: 'XLHO2',
        RESOURCE_GHODIUM: 'G',
        RESOURCE_GHODIUM_MELT: 'ghodium_melt',
        RESOURCE_ENERGY: 'energy',
        RESOURCE_OPS: 'ops',
        RESOURCE_BATTERY: 'battery',
        SELL_BOOSTS: false,
        getResourceTotal: (r) => stock[r] || 0,
        require: (name) => {
            if (name === 'siegeReserve') return loaded.siegeReserve;
            if (Object.prototype.hasOwnProperty.call(stubs, name)) return stubs[name];
            throw new Error('unstubbed module ' + name);
        },
    });
    loaded.siegeReserve = runFile(context, 'default/modules/siegeReserve.js');
    runFile(context, 'default/modules/terminal/termInventory.js');
    return {game, stock, siege: loaded.siegeReserve, TerminalControl};
}

function sellable(world, resource, inTerminal, roomName) {
    const tc = Object.create(world.TerminalControl.prototype);
    tc.room = world.game.rooms[roomName || 'W1N1'];
    const terminal = {store: {[resource]: inTerminal}, room: tc.room};
    return world.TerminalControl.prototype.computeSellableAmount.call(tc, terminal, resource);
}

test('feedstock above the reserve stays sellable', () => {
    const stock = {O: 5000, H: 5000, K: 5000, KHO2: 5000};
    const world = buildWorld(stock);
    for (const res of FEED) {
        assert.equal(world.siege.blockHealFeedSale(res), false, res);
        assert.ok(sellable(world, res, 5000) > 0, res);
    }
});

test('feedstock below the reserve is held back', () => {
    const stock = {O: 500, H: 500, K: 500, KHO2: 500};
    const world = buildWorld(stock);
    for (const res of FEED) {
        assert.equal(world.siege.blockHealFeedSale(res), true, res);
        assert.equal(sellable(world, res, 500), 0, res);
    }
});

test('empire keep sums run once per tick; lab pipeline is read live per call', () => {
    const world = buildWorld({O: 5000});
    const proto = world.TerminalControl.prototype;
    const counts = {sum: 0, pipe: 0};
    const origSum = proto.sumRoomKeepAmount;
    const origPipe = proto.computeLabPipeline;
    proto.sumRoomKeepAmount = function (r) {
        counts.sum++;
        return origSum.call(this, r);
    };
    proto.computeLabPipeline = function (r) {
        counts.pipe++;
        return origPipe.call(this, r);
    };

    assert.ok(sellable(world, 'O', 5000, 'W1N1') > 0);
    assert.ok(sellable(world, 'O', 5000, 'W2N2') > 0);
    assert.equal(counts.sum, 1);
    // Lab memory can change mid-tick, so the pipeline is not memoized.
    assert.equal(counts.pipe, 2);

    world.game.time += 1;
    assert.ok(sellable(world, 'O', 5000, 'W1N1') > 0);
    assert.equal(counts.sum, 2);
    assert.equal(counts.pipe, 3);
});
