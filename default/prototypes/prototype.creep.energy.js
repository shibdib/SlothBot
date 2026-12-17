'use strict';

// BEGIN warehouseEnergyDump
function warehouseEnergyDump(room) {
    if (!room) return null;
    const storage = room.storage;
    if (storage && storage.store && (storage.store.getFreeCapacity(RESOURCE_ENERGY) || 0) > 0) {
        return storage;
    }
    const terminal = room.terminal;
    if (terminal && terminal.store && (terminal.store.getFreeCapacity(RESOURCE_ENERGY) || 0) > 0) {
        return terminal;
    }
    return null;
}
// END warehouseEnergyDump

module.exports.warehouseEnergyDump = warehouseEnergyDump;
