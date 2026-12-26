/*
 * Longbow squad role: ranged quad for low-tower siege (SB-64) and the
 * boosted siege wave. Movement is owned by squadEngine.run(this); this
 * role only supplies the squad, the target, and the per-tick actions.
 */

'use strict';

const squadEngine = require('squadEngine');
const siegeLowTower = require('siegeLowTower');

class RoleLongbowSquad {
    constructor(creep) {
        this.creep = creep;
        this.name = 'longbowSquad';
    }

    // Ask colony traffic off the spawn apron before the muster/boost walk.
    // The unjam is a side effect, not a gate: the walk still runs this tick.
    unjamSpawnApron() {
        const creep = this.creep;
        if (!creep || !creep.room || !creep.pos) return false;
        const colony = creep.memory && (creep.memory.misc && creep.memory.misc.formColony || creep.memory.colony);
        if (!colony || creep.pos.roomName !== colony) return false;
        const spots = [];
        const spawns = creep.room.find(FIND_MY_SPAWNS) || [];
        for (let i = 0; i < spawns.length; i++) {
            if (spawns[i] && spawns[i].pos) spots.push(spawns[i].pos);
        }
        if (!spots.length) return false;
        let moved = false;
        for (let i = 0; i < spots.length; i++) {
            const spot = spots[i];
            const around = creep.room.lookForAtArea(LOOK_CREEPS, spot.y - 1, spot.x - 1, spot.y + 1, spot.x + 1, true) || [];
            for (let j = 0; j < around.length; j++) {
                const other = around[j] && around[j].creep;
                if (!other || other.id === creep.id || !other.my) continue;
                if (squadEngine.shoveOff(other, [{x: spot.x, y: spot.y, room: colony}])) moved = true;
            }
        }
        return moved;
    }

    performRoleActions() {
        const creep = this.creep;
        if (!creep || !creep.memory) return;
        // Unjam before the muster/boost walk. The old early return starved
        // the walk for a tick; the unjam is a side effect, not a gate.
        this.unjamSpawnApron();
        if (creep.memory.leader) {
            squadEngine.run(this);
        }
        this.musterAndBoost();
    }

    musterAndBoost() {
        const creep = this.creep;
        if (!creep || !creep.memory) return;
        const misc = creep.memory.misc || {};
        if (misc.waitFor && creep.memory.leader) {
            // The squad engine owns the wait; nothing to do here.
        }
    }

    isSquadCommitted(creep) {
        if (!creep || !creep.memory) return false;
        const misc = creep.memory.misc || {};
        return !!(creep.memory.initialFormUp || misc.sealed);
    }

    squadForWave(creep) {
        if (!creep) return [];
        const squad = [];
        const name = creep.memory && creep.memory.squad;
        if (name && creep.room && creep.room.find) {
            const creeps = creep.room.find(FIND_MY_CREEPS) || [];
            for (let i = 0; i < creeps.length; i++) {
                const c = creeps[i];
                if (c && c.memory && c.memory.squad === name) squad.push(c);
            }
        }
        if (!squad.length) squad.push(creep);
        return squad;
    }

    hostileTowersIn(room) {
        if (!room || !room.find) return [];
        return room.find(FIND_HOSTILE_STRUCTURES, {
            filter: (s) => s && s.structureType === STRUCTURE_TOWER,
        }) || [];
    }

    adjustedThreats(room) {
        if (!room || !room.find) return [];
        const out = [];
        const hostiles = room.find(FIND_HOSTILE_CREEPS) || [];
        for (let i = 0; i < hostiles.length; i++) {
            const c = hostiles[i];
            if (!c || !c.pos) continue;
            const melee = c.getActiveBodyparts(ATTACK) || 0;
            const ranged = c.getActiveBodyparts(RANGED_ATTACK) || 0;
            if (!melee && !ranged) continue;
            out.push({x: c.pos.x, y: c.pos.y, range: ranged ? 3 : 1, melee: melee, ranged: ranged});
        }
        return out;
    }

    siegeCloseRange(creep, target) {
        if (!creep || !target || !target.pos) return 3;
        return 1;
    }

    engageKiteDir(creep) {
        return 0;
    }

    // Low-tower transit release: the full quad is in dest, every body is
    // safely inland (depth>=3), and the four tiles form a 2x2. Mirrors the
    // engine check instead of ending on the exit ring.
    lowTowerTransitReleaseReady(members, dest) {
        if (!dest || !members || members.length !== 4) return false;
        const fullSquad = members.filter((m) => m && m.pos && m.pos.roomName === dest);
        const together = fullSquad.length === 4;
        if (!together) return false;
        for (let i = 0; i < fullSquad.length; i++) {
            const m = fullSquad[i];
            if (m.pos.x < 3 || m.pos.y < 3 || m.pos.x > 46 || m.pos.y > 46) return false;
        }
        if (typeof siegeLowTower.transitReleaseReady === 'function') {
            return siegeLowTower.transitReleaseReady(fullSquad, dest);
        }
        return true;
    }
}

module.exports = RoleLongbowSquad;
