/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Target room assignment for military and auxiliary ops.
 */

const {getPriority, scoreOriginDistance, siegeOpLevel, isSiegeCounted} = require('hcUtils');
const {decayLevel} = require('hcCombatAdapt');
const {notifySiegeLaunch} = require('module.notifications');
const {SIEGE_REQUIRED_BOOSTS, SIEGE_OPTIONAL_BOOSTS} = require('bodySiegeBoosts');
const siegePause = require('siegePause');

const STRONGHOLD_BLOCK_LOG = Object.create(null);
let strongholdBlocked = 0;

function strongholdAttacksEnabled() {
    return typeof global !== 'undefined' && global.STRONGHOLD_ATTACKS_ENABLED === true;
}

function strongholdBlockedCount() {
    return strongholdBlocked;
}

function noteStrongholdBlocked(room) {
    strongholdBlocked++;
    if (!(STRONGHOLD_BLOCK_LOG[room] > Game.time)) {
        STRONGHOLD_BLOCK_LOG[room] = Game.time + 1500;
        log.d(`Stronghold op in ${room} not launched: stronghold attacks disabled until dojo-tested.`, 'HIGH COMMAND: ');
    }
}

// Boost tier comes from the tower/heal model in siegeReserve. Lazy require:
// siegeReserve is optional at boot, and the legacy T3 requirement is the
// fallback when the model cannot load.
function assignTierBoosts(op, intel, roomName) {
    try {
        require('siegeReserve').assignSiegeBoosts(op, intel, roomName, SIEGE_REQUIRED_BOOSTS, SIEGE_OPTIONAL_BOOSTS);
    } catch (e) {
        op.boostTier = 't3';
        op.boosts = SIEGE_REQUIRED_BOOSTS.slice();
        op.optionalBoosts = SIEGE_OPTIONAL_BOOSTS.slice();
    }
}

// Stage 2 (SB-64): a hostile room with 0-1 towers that an unboosted quad can
// out-heal may be sieged while the general pause is on. Flag off: always false.
function lowTowerEligible(room, operation) {
    if (operation !== 'roomDenial') return false;
    try {
        const intel = typeof INTEL !== 'undefined' ? INTEL[room] : null;
        return !!require('siegeLowTower').eligible(intel, room);
    } catch (e) {
        return false;
    }
}

function inheritEscalation(entry, room) {
    if (!entry || !room) return;
    const intel = typeof INTEL !== 'undefined' ? INTEL[room] : null;
    const level = entry.esc || (intel && intel.esc) || 0;
    if (!level) return;
    const at = entry.escAt || (intel && intel.escAt) || Game.time;
    const d = decayLevel(level, at, Game.time);
    if (!d.level) {
        entry.esc = undefined;
        entry.escAt = undefined;
        if (intel && intel.esc) {
            delete intel.esc;
            delete intel.escAt;
        }
        return;
    }
    entry.esc = d.level;
    entry.escAt = d.at;
    if (intel) {
        if (intel.esc !== d.level) intel.esc = d.level;
        if (intel.escAt !== d.at) intel.escAt = d.at;
    }
}

/**
 * Single source of truth for roomDenial op state. Used by both setTarget and
 * promoteToRoomDenial so a new op and a promoted op end up with identical
 * level, wave limit, priority, boost tier and escalation.
 */
function applyRoomDenialState(entry, roomName, intel, opts) {
    const o = opts || {};
    entry.type = 'roomDenial';
    entry.level = o.level;
    entry.waveLimit = 12;
    entry.priority = getPriority(roomName, 'roomDenial');
    entry.tick = Game.time;
    if (o.sectorCrush) entry.sectorCrush = true;
    let stamped = false;
    try {
        stamped = !!require('siegeLowTower').stamp(entry, intel, roomName);
    } catch (e) {
        stamped = false;
    }
    if (!stamped) {
        if (intel.towers) {
            assignTierBoosts(entry, intel, roomName);
        } else {
            entry.boostTier = undefined;
            entry.boosts = undefined;
            entry.optionalBoosts = undefined;
        }
    }
    inheritEscalation(entry, roomName);
}

function setTarget(room, operation, level = 1, military = true, flags) {
    if (operation === 'stronghold' && !strongholdAttacksEnabled()) { noteStrongholdBlocked(room); return; }
    const lowTowerOk = lowTowerEligible(room, operation);
    if (operation === 'roomDenial' && !siegePause.siegesEnabled() && !lowTowerOk) { siegePause.notePaused(room, 'new roomDenial'); return; }
    let cache = Memory.targetRooms || {};
    if (!military) cache = Memory.auxiliaryTargets || {};
    const entry = {
        tick: Game.time,
        type: operation,
        level: level,
        priority: getPriority(room, operation),
        // Sieges need more waves to break fortified rooms; harassment ops can cancel sooner
        waveLimit: operation === 'roomDenial' ? 12 : (operation === 'stronghold' ? 8 : 4)
    };
    if (flags && flags.sectorCrush) entry.sectorCrush = true;
    if ((flags && flags.camping) || (flags && flags.sectorCrush && operation === 'guard')) {
        entry.camping = true;
    }
    cache[room] = entry;
    if (operation === 'roomDenial') {
        applyRoomDenialState(entry, room, INTEL[room] || {}, {
            level: level,
            sectorCrush: !!entry.sectorCrush
        });
    }
    if (operation === 'remoteDenial') {
        const sm = INTEL[room] && INTEL[room].safemode;
        if (sm > Game.time) cache[room].dDay = sm;
    }
    if (military) Memory.targetRooms = cache; else Memory.auxiliaryTargets = cache;
    // Guard remotes may have no intel (unscanned neighbors are valid targets)
    if (!INTEL[room]) {
        INTEL[room] = {name: room};
        if (global.updateIntelIndex) global.updateIntelIndex(room, null, INTEL[room]);
    }
    inheritEscalation(cache[room], room);
    if (operation === 'roomDenial') notifySiegeLaunch(room);
    const dist = scoreOriginDistance(room, operation);
    const distLabel = Number.isFinite(dist) ? dist.toFixed(1) : '?';
    const crushNote = entry.sectorCrush ? ' [sector crush]' : '';
    return log.a(`${operation} operation planned for ${roomLink(room)} owned by ${INTEL[room].owner || 'N/A'} (Empire center ${distLabel} rooms)${crushNote}`, 'HIGH COMMAND: ');
}

/**
 * Turn an existing op (usually scout) into a roomDenial without wiping
 * assignedRoom / userList. Resets tick so siege stale uses a full lifetime.
 */
function promoteToRoomDenial(roomName) {
    const lowTowerOk = lowTowerEligible(roomName, 'roomDenial');
    if (!siegePause.siegesEnabled() && !lowTowerOk) { siegePause.notePaused(roomName, 'roomDenial promotion'); return; }
    const intel = INTEL[roomName] || {};
    const existing = Memory.targetRooms && Memory.targetRooms[roomName];
    const sectorCrush = !!(existing && existing.sectorCrush)
        || (typeof HOLD_SECTOR !== 'undefined' && HOLD_SECTOR
            && typeof myRoomInSectorCheck === 'function' && myRoomInSectorCheck(roomName));
    if (!existing) {
        setTarget(roomName, 'roomDenial', siegeOpLevel(intel.towers), true, {sectorCrush});
        return;
    }
    existing.camping = undefined;
    applyRoomDenialState(existing, roomName, intel, {
        level: siegeOpLevel(intel.towers),
        sectorCrush: sectorCrush
    });
    notifySiegeLaunch(roomName);
}

function recordSiegeWave(destination) {
    if (!destination) return;
    const op = (Memory.targetRooms || {})[destination];
    if (!op || (op.type !== 'roomDenial' && op.type !== 'stronghold')) return;
    if (op.waveRecordTick === Game.time) return;
    op.waveRecordTick = Game.time;
    op.waves = (op.waves || 0) + 1;
    op.lastWave = Game.time;
    const fizz = typeof Memory !== 'undefined' && Memory._siegeFizzle && Memory._siegeFizzle[destination];
    op.fizzleAtWave = (fizz && fizz.n) || 0;
    // A wave that reached the room clears a no-landing backoff from the last try.
    try {
        const gate = require('offensiveGate');
        if (typeof INTEL !== 'undefined' && INTEL[destination]) gate.clearDenialBackoff(INTEL[destination]);
        if (typeof Memory !== 'undefined' && Memory._denial) delete Memory._denial[destination];
    } catch (e) { /* boot */
    }
    try {
        require('module.notifications').notifySiegeEvent(destination, 'WAVE');
    } catch (e) { /* notifications optional at boot */
    }
}

function operationRan(target) {
    if (!target) return false;
    if (target.waves || target.lastEnemyKilled) return true;
    if ((target.friendlyDead || 0) > 0 || (target.enemyDead || 0) > 0) return true;
    const siege = isSiegeCounted(target);
    // Sieges must actually wave or fight before lastSiege locks the room.
    // Assignment-only (labs empty, never spawned) used to stamp a 3000-tick lock.
    if (siege) return false;
    if (target.assignedAt && target.assignedAt + 200 < Game.time) return true;
    return false;
}

/**
 * Stamp lastOperation / lastSiege only after an op actually ran (or force).
 * Planning and capacity cancels must not lock the room for ATTACK_COOLDOWN.
 */
function stampOperationCooldown(roomName, target, force) {
    if (!target) return;
    if (!force && !operationRan(target)) return;
    const rooms = [roomName];
    if (target.ownerRoom && target.ownerRoom !== roomName) rooms.push(target.ownerRoom);
    const siege = isSiegeCounted(target);
    for (let i = 0; i < rooms.length; i++) {
        const intel = INTEL[rooms[i]];
        if (!intel) continue;
        intel.lastOperation = Game.time;
        if (siege) intel.lastSiege = Game.time;
    }
}

/**
 * Pick the node room that feeds targetRoom and plan a nodeDenial op on it.
 * The op lives in Memory.auxiliaryTargets; hcManageMilitary.manageNodeDenials
 * owns its lifecycle. Kept off roomDenial until sieges are unpaused.
 */
function planNodeDenial(targetRoom, level = 1) {
    let nodes = [];
    try {
        nodes = require('termNodes').nodesFeeding(targetRoom) || [];
    } catch (e) {
        return null;
    }
    if (!nodes.length) return null;
    const node = nodes[0];
    const existing = Memory.auxiliaryTargets && Memory.auxiliaryTargets[node];
    if (existing && existing.type === 'nodeDenial') return node;
    setTarget(node, 'nodeDenial', level, false);
    return node;
}

module.exports = {
    setTarget,
    planNodeDenial,
    promoteToRoomDenial,
    recordSiegeWave,
    operationRan,
    stampOperationCooldown,
    strongholdAttacksEnabled,
    strongholdBlockedCount,
};
