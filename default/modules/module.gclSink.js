/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * GCL sink. The decision is pure. The live note rides the funnel pick.
 *
 * When liquid energy averages about 650k, or storages sit near full
 * (under 50k free), the funnel room is also the GCL sink: surplus energy
 * already moves there through the terminal funnel, and that room's
 * upgraders spend it. Liquid is storage plus terminal raw, plus batteries
 * at unpack yield. A negative empire trend turns the sink off even while
 * the 300k hold would still say rich — storage-only wealth on the way
 * down is not a sink. RCL8 controllers take 15 energy a tick, so the sink
 * is only a room below 8. Once every room is 8, the next claim becomes
 * the funnel and therefore the sink. Below ~300k average the sink turns
 * off; the funnel itself keeps climbing. The energy governor has to be
 * on as well.
 *
 * room.memory.lowPower parks remote creeps in a full RCL8 room. The sink is
 * below RCL8 and is the funnel room, so wantsLowPower already refuses it
 * and a refresh deletes the flag. The sink flag is checked there too, and
 * this note clears the same-tick heap bit so isOn() cannot stay true after
 * the memory flag is removed.
 */

'use strict';

const STORAGE_RICH = 650000;
const STORAGE_HOLD = 300000;
const NEAR_FULL_FREE = 50000;
const SAMPLE_TICKS = 10;
const BATTERY_YIELD = 10;

/** Storage + terminal raw, plus batteries at unpack yield. */
function rowLiquid(row, yieldPer) {
    if (!row) return 0;
    if (row.liquid != null) return row.liquid;
    const y = yieldPer > 0 ? yieldPer : BATTERY_YIELD;
    return (row.energy || 0) + (row.terminal || 0) + (row.batteries || 0) * y;
}

function averageLiquid(rows, yieldPer) {
    let energy = 0;
    let free = 0;
    let n = 0;
    const list = rows || [];
    for (let i = 0; i < list.length; i++) {
        const row = list[i];
        if (!row || row.free == null) continue;
        if (row.energy == null && row.liquid == null && row.terminal == null && row.batteries == null) continue;
        energy += rowLiquid(row, yieldPer);
        free += row.free;
        n++;
    }
    if (!n) return null;
    return {rooms: n, avgEnergy: energy / n, avgFree: free / n};
}

/** Storage-only rows still average. Live sampling uses averageLiquid. */
function averageStorage(rows) {
    return averageLiquid(rows);
}

/**
 * On at ~650k average liquid, or when the average room has almost no
 * free storage. Once on, stay on until the average falls under 300k
 * and the rooms are no longer near full. A negative trend is off either
 * way: the 300k hold is too loose while the empire is falling.
 */
function empireEnergyRich(summary, wasOn, trend) {
    if (!summary || !(summary.rooms > 0)) return false;
    if (!(trend >= 0)) return false;
    if (summary.avgEnergy >= STORAGE_RICH || summary.avgFree <= NEAR_FULL_FREE) return true;
    if (wasOn && summary.avgEnergy >= STORAGE_HOLD) return true;
    return false;
}

/** The funnel room, while it is still below RCL8 and the empire is rich. */
function chooseSink(funnelName, funnelRcl, rich) {
    if (!rich || !funnelName) return null;
    if (!(funnelRcl < 8)) return null;
    return funnelName;
}

/**
 * memory is the empire object (`Memory`). rooms is `{name: room.memory}`.
 * Clears the previous room's flag and the sink's lowPower bit.
 */
function applySink(memory, rooms, sinkName) {
    const bag = memory || {};
    const mems = rooms || {};
    const prev = bag._gclSink || null;
    if (sinkName) bag._gclSink = sinkName;
    else delete bag._gclSink;
    if (prev && prev !== sinkName && mems[prev] && mems[prev].gclSink) {
        delete mems[prev].gclSink;
    }
    if (sinkName && mems[sinkName]) {
        mems[sinkName].gclSink = 1;
        if (mems[sinkName].lowPower) delete mems[sinkName].lowPower;
    }
    return sinkName || null;
}

let sample = {tick: -1, rich: false, noted: -1};

function storeAmount(store, resource) {
    return (store && store[resource]) || 0;
}

function liquidRows() {
    const names = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
    const rows = [];
    const energy = typeof RESOURCE_ENERGY !== 'undefined' ? RESOURCE_ENERGY : 'energy';
    const battery = typeof RESOURCE_BATTERY !== 'undefined' ? RESOURCE_BATTERY : 'battery';
    for (let i = 0; i < names.length; i++) {
        const room = Game.rooms[names[i]];
        const storage = room && room.storage;
        if (!storage || !storage.store || !storage.store.getFreeCapacity) continue;
        const terminal = room.terminal;
        const factory = room.factory;
        rows.push({
            energy: storeAmount(storage.store, energy),
            terminal: storeAmount(terminal && terminal.store, energy),
            batteries: storeAmount(storage.store, battery)
                + storeAmount(terminal && terminal.store, battery)
                + storeAmount(factory && factory.store, battery),
            free: storage.store.getFreeCapacity(energy) || 0,
        });
    }
    return rows;
}

/**
 * Called once from the funnel pick. Samples storage every 10 ticks and
 * writes Memory._gclSink plus the room flag every time the funnel is chosen.
 */
function noteFunnel(funnelName) {
    if (typeof Game === 'undefined' || !Game.time) return null;
    if (sample.noted === Game.time) return (Memory && Memory._gclSink) || null;
    sample.noted = Game.time;
    const prev = (Memory && Memory._gclSink) || null;
    if (sample.tick < 0 || Game.time - sample.tick >= SAMPLE_TICKS) {
        let yieldPer = BATTERY_YIELD;
        let trend = 0;
        try {
            const gov = require('module.energyGovernor');
            yieldPer = gov.batteryUnpackYield();
            trend = gov.empireTrend();
        } catch (e) { /* yield 10, trend 0 */
        }
        const summary = averageLiquid(liquidRows(), yieldPer);
        if (summary) {
            sample.tick = Game.time;
            // sample.rich is the liquid hysteresis. The governor clears
            // Memory._gclSink while it is shut; that must not look like the
            // pile fell through 300k. A negative trend still clears it.
            sample.rich = empireEnergyRich(summary, sample.rich || !!prev, trend);
        } else if (sample.tick < 0) {
            sample.rich = false;
        }
    }
    const room = funnelName && Game.rooms[funnelName];
    const rcl = room && room.controller ? room.controller.level : 8;
    // Storage can still look rich while the energy governor is holding
    // discretionary drains. Don't mark a sink until it opens again.
    let govOn = true;
    try {
        govOn = require('module.energyGovernor').discretionarySpendAllowed();
    } catch (e) { /* storage rule stands */
    }
    const sink = chooseSink(funnelName, rcl || 0, sample.rich && govOn);
    const mems = Object.create(null);
    const rooms = Memory && Memory.rooms;
    if (prev && rooms && rooms[prev]) mems[prev] = rooms[prev];
    if (sink && rooms && rooms[sink]) mems[sink] = rooms[sink];
    else if (sink && room && room.memory) mems[sink] = room.memory;
    applySink(Memory, mems, sink);
    // refresh() may already have cached _lowPower for this tick. The sink
    // is not a low-power room; drop the cache so isOn() matches memory.
    if (sink && Game.rooms[sink]) {
        const live = Game.rooms[sink];
        live._lowPower = 0;
        live._lowPowerTick = Game.time;
    }
    if (sink !== prev && typeof log !== 'undefined' && log.a) {
        const link = typeof roomLink === 'function' ? roomLink(sink) : sink;
        if (sink) log.a(`GCL sink ${link} (RCL ${rcl})`, 'EMPIRE:');
        else if (prev && !govOn) log.a('GCL sink off — energy governor.', 'EMPIRE:');
        else if (prev) log.a('GCL sink off — liquid energy or trend below the surplus line.', 'EMPIRE:');
    }
    return sink;
}

module.exports = {
    STORAGE_RICH,
    STORAGE_HOLD,
    NEAR_FULL_FREE,
    averageStorage,
    averageLiquid,
    rowLiquid,
    empireEnergyRich,
    chooseSink,
    applySink,
    noteFunnel,
};
