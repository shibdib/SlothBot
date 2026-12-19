/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Remote staffing plan under energy / spawn recovery, split out of spawnRemote.js.
 * Stateless: no module-level mutable state.
 */

const {roomInSpawnRecovery} = require('bodyHelpers');

/** Same 10k line as energyGovernor.RECOVERY_ENTER_ENERGY. A room that still holds this can pay a remote. */
const REMOTE_PROFIT_ENERGY = 10000;
const SPAWN_REGEN_ENERGY = 300;
const EXTENSION_BANK_ENERGY = 550;

/**
 * True when the colony can still turn a remote into energy. A full spawn
 * bank can pay the body. A storage-plus-terminal pile at the profit line
 * can refill that bank. Spawn collapse cannot.
 */
function remoteCanProfit(view) {
    const v = view || {};
    if (v.spawnRecovery || v.reboot) return false;
    const cap = v.energyCapacityAvailable || 0;
    const avail = v.energyAvailable || 0;
    if (cap >= EXTENSION_BANK_ENERGY && avail > SPAWN_REGEN_ENERGY) return true;
    const liquid = typeof v.liquid === 'number'
        ? v.liquid
        : (v.storageEnergy || 0) + (v.terminalEnergy || 0);
    return liquid >= REMOTE_PROFIT_ENERGY;
}

/**
 * 'staff' keeps miners, haulers, reservers, and builders.
 * 'haul' only replaces haulers for miners already on a pad.
 * Energy recovery is not a wipe. A room that can still pay keeps the fleet
 * that has to earn the climb back out. Spawn collapse hauls live miners
 * and does not staff a new fleet the 300-energy cap cannot support.
 */
function remoteRecoveryPlan(view) {
    const v = view || {};
    if (v.spawnRecovery || v.reboot) return 'haul';
    const profit = typeof v.canProfit === 'boolean' ? v.canProfit : remoteCanProfit(v);
    if (v.energyRecovery && !profit) return 'haul';
    return 'staff';
}

function roomRemoteRecoveryView(room, energyRecovery) {
    const key = typeof RESOURCE_ENERGY !== 'undefined' ? RESOURCE_ENERGY : 'energy';
    let storageEnergy = 0;
    let terminalEnergy = 0;
    if (room && room.storage && room.storage.store) storageEnergy = room.storage.store[key] || 0;
    if (room && room.terminal && room.terminal.store) terminalEnergy = room.terminal.store[key] || 0;
    // roomInSpawnRecovery already includes the spawn-reboot working set.
    return {
        spawnRecovery: !!(room && roomInSpawnRecovery(room)),
        energyRecovery: !!energyRecovery,
        energyCapacityAvailable: (room && room.energyCapacityAvailable) || 0,
        energyAvailable: (room && room.energyAvailable) || 0,
        storageEnergy: storageEnergy,
        terminalEnergy: terminalEnergy,
        liquid: storageEnergy + terminalEnergy,
    };
}

module.exports = {remoteCanProfit, remoteRecoveryPlan, roomRemoteRecoveryView};
