/*
 * Dojo debug / trace methods for RoleLongbowSquad. Mixed into the class
 * prototype by role.longbowSquad.js so `this` is the role instance.
 * Split out of the role file to keep it under the size cap. Behavior is unchanged.
 */

const {posAfterMove} = require("module.pathFinder");
const {trackDbg: traceDbg} = require("role.longbowSquad.trace");
// A leftover labWait on a finished body still counts toward a stuck streak.
const labWaitHolds = (rec, creep) => rec.labWait && require('siegeSquad').boostsPending(creep.memory);
const trackDbg = (creep) => traceDbg(creep, labWaitHolds);

module.exports = {
    tileAt(creep, x, y) {
        if (!creep || !creep.room || x == null || y == null) return '';
        const parts = [];
        try {
            const terrain = creep.room.getTerrain && creep.room.getTerrain();
            const mask = terrain ? terrain.get(x, y) : 0;
            const wall = typeof TERRAIN_MASK_WALL !== 'undefined' ? TERRAIN_MASK_WALL : 1;
            const swamp = typeof TERRAIN_MASK_SWAMP !== 'undefined' ? TERRAIN_MASK_SWAMP : 2;
            if (mask & wall) parts.push('wall');
            else if (mask & swamp) parts.push('swamp');
            else parts.push('plain');
            if (creep.room.lookForAt) {
                const structs = creep.room.lookForAt(typeof LOOK_STRUCTURES !== 'undefined' ? LOOK_STRUCTURES : 'structure', x, y) || [];
                for (let i = 0; i < structs.length; i++) {
                    if (structs[i] && structs[i].structureType) parts.push(structs[i].structureType);
                }
                const bodies = creep.room.lookForAt(typeof LOOK_CREEPS !== 'undefined' ? LOOK_CREEPS : 'creep', x, y) || [];
                for (let i = 0; i < bodies.length; i++) {
                    if (bodies[i] && bodies[i].id !== creep.id && bodies[i].name) parts.push(bodies[i].name);
                }
            }
        } catch (e) { /* tile note must not change the move */ }
        return parts.join(',');
    },

    tileAhead(creep, dir) {
        if (!creep || !creep.pos || !creep.room || !(dir >= 1 && dir <= 8)) return '';
        const next = posAfterMove(creep.pos, dir);
        if (!next) return 'exit';
        if (next.roomName && creep.pos.roomName && next.roomName !== creep.pos.roomName) return 'exit';
        if (require('squadEngine').edgeExitStep(creep.pos.x, creep.pos.y, dir)) return 'exit';
        const parts = [];
        try {
            const terrain = creep.room.getTerrain && creep.room.getTerrain();
            const mask = terrain ? terrain.get(next.x, next.y) : 0;
            const wall = typeof TERRAIN_MASK_WALL !== 'undefined' ? TERRAIN_MASK_WALL : 1;
            const swamp = typeof TERRAIN_MASK_SWAMP !== 'undefined' ? TERRAIN_MASK_SWAMP : 2;
            if (mask & wall) parts.push('wall');
            else if (mask & swamp) parts.push('swamp');
            else parts.push('plain');
            if (creep.room.lookForAt) {
                const structs = creep.room.lookForAt(LOOK_STRUCTURES, next.x, next.y) || [];
                for (let i = 0; i < structs.length; i++) {
                    if (structs[i] && structs[i].structureType) parts.push(structs[i].structureType);
                }
                const bodies = creep.room.lookForAt(LOOK_CREEPS, next.x, next.y) || [];
                for (let i = 0; i < bodies.length; i++) {
                    if (bodies[i] && bodies[i].id !== creep.id && bodies[i].name) parts.push(bodies[i].name);
                }
            }
        } catch (e) { /* tile note must not change the move */ }
        return parts.join(',');
    },

    noteDojoCombat(creep, retreat) {
        if (typeof Memory === 'undefined' || Memory.dojoDebug !== true || !creep || !creep.pos) return;
        const dest = creep.memory && creep.memory.destination;
        if (!dest || creep.pos.roomName !== dest) return;
        if (creep.memory.groupLeader && !creep.memory.leader && !retreat) return;
        let hits = 0;
        let max = 0;
        let dealt = 0;
        let taken = 0;
        let heal = 0;
        const towers = [];
        try {
            const wave = this.debugBodies(creep);
            const ids = Object.create(null);
            for (let i = 0; i < wave.length; i++) {
                const m = wave[i];
                if (!m) continue;
                hits += m.hits || 0;
                max += m.hitsMax || 0;
                if (m.id) ids[m.id] = 1;
            }
            const attack = typeof EVENT_ATTACK !== 'undefined' ? EVENT_ATTACK : 1;
            const healEv = typeof EVENT_HEAL !== 'undefined' ? EVENT_HEAL : 6;
            const events = creep.room && creep.room.getEventLog ? (creep.room.getEventLog() || []) : [];
            for (let i = 0; i < events.length; i++) {
                const ev = events[i];
                if (!ev) continue;
                const data = ev.data || {};
                if (ev.event === healEv && ids[data.targetId]) heal += data.amount || 0;
                if (ev.event === attack && ids[ev.objectId]) dealt += data.damage || data.amount || 0;
                if (ev.event === attack && ids[data.targetId]) taken += data.damage || data.amount || 0;
            }
            const structs = creep.room.hostileStructures || [];
            for (let i = 0; i < structs.length; i++) {
                const s = structs[i];
                if (s && (s.structureType === 'tower' || s.structureType === STRUCTURE_TOWER)) towers.push(s.id);
            }
        } catch (err) {
            require('dojoDebug').dbg('errors', {
                module: 'role.longbowSquad',
                message: err && (err.message || String(err)),
                stack: err && err.stack,
            });
        }
        require('dojoDebug').dbg('combat', {
            name: creep.name,
            squad: creep.id,
            target: creep.memory.target || null,
            dealt: dealt,
            taken: taken,
            heal: heal,
            towers: towers,
            retreat: !!retreat || !!creep.memory.retreating,
            hp: max ? Math.round(100 * hits / max) : 0,
        });
    },

    // What would block a step onto this tile. A creep with no fatigue can still leave.
    stepBlocks(creep, next) {
        const blocks = [];
        if (!creep || !creep.room || !next) return blocks;
        try {
            const terrain = creep.room.getTerrain && creep.room.getTerrain();
            const mask = terrain ? terrain.get(next.x, next.y) : 0;
            const wall = typeof TERRAIN_MASK_WALL !== 'undefined' ? TERRAIN_MASK_WALL : 1;
            if (mask & wall) blocks.push({x: next.x, y: next.y, kind: 'wall'});
            if (!creep.room.lookForAt) return blocks;
            const structs = creep.room.lookForAt(LOOK_STRUCTURES, next.x, next.y) || [];
            for (let i = 0; i < structs.length; i++) {
                const s = structs[i];
                if (!s) continue;
                const kind = s.structureType;
                if (kind === 'road' || kind === 'container') continue;
                if ((kind === 'rampart') && (s.my || s.isPublic)) continue;
                blocks.push({x: next.x, y: next.y, kind: 'structure', name: kind});
            }
            const bodies = creep.room.lookForAt(LOOK_CREEPS, next.x, next.y) || [];
            for (let i = 0; i < bodies.length; i++) {
                const body = bodies[i];
                if (!body || body.id === creep.id) continue;
                blocks.push({
                    x: next.x, y: next.y, kind: 'creep', name: body.name,
                    moving: !(body.fatigue > 0),
                });
            }
        } catch (e) { /* a bad look must not change the move */ }
        return blocks;
    },

    noteDojoWatch(creep) {
        if (typeof Memory === 'undefined' || Memory.dojoDebug !== true || !creep || !creep.pos) return;
        if (creep.memory && creep.memory.groupLeader && !creep.memory.leader) return;
        const rec = trackDbg(creep);
        this.noteStuck(creep, rec);
        const dest = creep.memory && creep.memory.destination;
        const committed = this.isSquadCommitted(creep);
        let lowTowerCommitted = false;
        if (committed && dest) {
            try {
                const lt = require('siegeLowTower');
                lowTowerCommitted = !!(lt && typeof lt.isLowTowerDest === 'function' && lt.isLowTowerDest(dest));
            } catch (e) { lowTowerCommitted = false; }
        }
        const phase = (creep.memory && creep.memory.sq && creep.memory.sq.phase) || '';
        let squadFatigue = creep.fatigue || 0;
        const watched = this.debugBodies(creep);
        for (let i = 0; i < watched.length; i++) {
            const fat = watched[i] && watched[i].fatigue || 0;
            if (fat > squadFatigue) squadFatigue = fat;
        }
        require('siegeSquad').watchBaseline(rec, phase, committed, !!rec.moved, squadFatigue, Game.time);
        if (dest && Game.map && Game.map.getRoomLinearDistance) {
            const dist = Game.map.getRoomLinearDistance(creep.pos.roomName, dest);
            if (rec.destDist == null || dist < rec.destDist) {
                rec.destDist = dist;
                rec.progressTick = Game.time;
            }
            if (!rec.progressTick) rec.progressTick = Game.time;
            // Low-tower committed squads are exempt from transit-stall /
            // squad-still: siegeLowTower.abortReason's two-sweep strike
            // (via handoff) is the only teardown path for their transit.
            if (committed && !lowTowerCommitted && creep.pos.roomName !== dest) {
                this.raiseDojo(creep, 'transit-stall', {
                    kind: 'transit', ticks: Game.time - rec.progressTick,
                }, dest);
            }
        }
        const bodies = this.debugBodies(creep);
        let moved = !!rec.moved;
        let farRooms = 0;
        let farTicks = 0;
        const leader = this.quadLeader(creep);
        for (let i = 0; i < bodies.length; i++) {
            const m = bodies[i];
            if (!m || !m.pos || !leader || !leader.pos || !Game.map) continue;
            const gap = Game.map.getRoomLinearDistance(m.pos.roomName, leader.pos.roomName);
            if (gap > farRooms) farRooms = gap;
        }
        if (farRooms > 1) {
            if (!rec.gapTick) rec.gapTick = Game.time;
            farTicks = Game.time - rec.gapTick;
        } else rec.gapTick = undefined;
        this.raiseDojo(creep, 'squad-gap', {kind: 'gap', rooms: farRooms, ticks: farTicks}, String(farRooms));
        if (moved || squadFatigue > 0) rec.stillTick = Game.time;
        else if (!rec.stillTick) rec.stillTick = Game.time;
        if (!lowTowerCommitted) {
            this.raiseDojo(creep, 'squad-still', {
                kind: 'still', committed: committed, ticks: Game.time - (rec.stillTick || Game.time),
            }, '');
        }
        const flipPhase = creep._dbgPhase || '';
        if (flipPhase.indexOf('retreat') === 0 || flipPhase.indexOf('enter') === 0) {
            if (rec.lastFlip !== flipPhase) {
                rec.lastFlip = flipPhase;
                if (!rec.flips) rec.flips = [];
                rec.flips.push(Game.time);
            }
        }
        const flips = rec.flips || [];
        const recent = [];
        for (let i = 0; i < flips.length; i++) {
            if (Game.time - flips[i] <= 50) recent.push(flips[i]);
        }
        rec.flips = recent;
        this.raiseDojo(creep, 'phase-flip', {kind: 'flip', transitions: recent.length}, flipPhase);
    },
};
