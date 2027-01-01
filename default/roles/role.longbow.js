/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */

const profiler = require("tools.profiler");
const spawnState = require('spawnState');

const CONTEST_STALE_RECYCLE = 300;

// BEGIN contestStaleAction
/**
 * Decide what a contest longbow does when no live contest targets its destination.
 * @returns {'clear'|'start'|'retire'|'wait'}
 */
function contestStaleAction(live, staleSince, now, limit) {
    if (live) return 'clear';
    if (typeof staleSince !== 'number') return 'start';
    if (now - staleSince >= limit) return 'retire';
    return 'wait';
}
// END contestStaleAction

class RoleLongbow {
    constructor(creep) {
        this.creep = creep;
        this.room = creep.room;
        this.performRoleActions();
    }

    performRoleActions() {
        if (this.housekeeping()) return;
        if (this.creep.memory.operation) {
            this.operationManagement();
        } else if (this.creep.memory.destination) {
            this.destinationManagement();
        } else if ((this.room.hostileCreeps && this.room.hostileCreeps.length)
            || (this.room.hostileStructures && this.room.hostileStructures.length)) {
            // Idle leftover longbows still fight. Without dest/op they used
            // to sit at spawn while a kiter walked the room.
            this.creep.handleMilitaryCreep(false, false, false);
        }
    }

    housekeeping() {
        // Boosting sits leftover longbows on a lab plan while a kiter walks
        // the owned room. Fight first; labs wait.
        const hostilesHere = (this.room.hostileCreeps && this.room.hostileCreeps.length)
            || (this.room.hostileStructures && this.room.hostileStructures.length);
        const owned = this.room.controller && this.room.controller.my;
        if (!(owned && hostilesHere) && this.creep.tryToBoost()) return true;
        if (this.stepOffExit()) return true;
        // Blinky mode
        this.creep.healInRange(this.room.hostileCreeps.length || this.room.hostileStructures.length);
        // Pairing waits while a kiter walks the unsealed room.
        if (!(owned && hostilesHere) && this.creep.formSquad()) return true;
    }

    // Press and harass longbows were sitting on the siege door (W0N3 26,1
    // and 24,47). Yield when a squad is crossing, and don't camp an exit
    // of the room they are already assigned to.
    stepOffExit() {
        const creep = this.creep;
        const pos = creep && creep.pos;
        if (!pos) return false;
        const dx = pos.x < 49 - pos.x ? pos.x : 49 - pos.x;
        const dy = pos.y < 49 - pos.y ? pos.y : 49 - pos.y;
        const depth = dx < dy ? dx : dy;
        if (depth > 2) return false;
        const mem = creep.memory || {};
        const op = mem.operation;
        if (op === 'roomDenial' || op === 'stronghold') return false;
        let squad = false;
        if (typeof Game !== 'undefined' && Game.creeps) {
            for (const name in Game.creeps) {
                const other = Game.creeps[name];
                if (!other || !other.my || !other.memory || !other.pos) continue;
                if (other.memory.role !== 'longbowSquad') continue;
                if (other.pos.roomName === pos.roomName && pos.getRangeTo(other) <= 4) {
                    squad = true;
                    break;
                }
            }
        }
        const assign = mem.assignment || '';
        const pressHere = assign.indexOf('press:') === 0 && assign.slice(6) === pos.roomName;
        const target = mem.targetRoom || mem.destination;
        const harassHere = op === 'harass' && (!target || target === pos.roomName);
        if (!squad && !pressHere && !harassHere) return false;
        let dir = 0;
        if (dy <= dx && dy <= 2) dir = pos.y < 25 ? BOTTOM : TOP;
        else if (dx <= 2) dir = pos.x < 25 ? RIGHT : LEFT;
        if (!dir) return false;
        // Occupancy-aware: a held tile is shoved or skipped, never a silent failed move.
        const {stepInland} = require('pathFormation');
        return stepInland(creep, dir);
    }

    operationManagement() {
        switch (this.creep.memory.operation) {
            case 'borderPatrol':
                this.creep.borderPatrol();
                break;
            case 'guard':
            case 'reactor':
            case 'rebuild':
            case 'homeDefense':
                this.creep.guardRoom();
                break;
            case 'preTerm':
                // The parent stops the guard once towers cover the child
                // or the terminal is up. Until then this is a normal guard.
                if (!require('module.preTerminal').preTermActive(this.creep.memory, 'guard')) {
                    this.creep.recycleCreep();
                    break;
                }
                this.creep.guardRoom();
                break;
            case 'roomDenial':
                this.creep.denyRoom();
                break;
            case 'harass':
                this.creep.harass();
                break;
            case 'remoteDenial':
                this.creep.remoteDenial();
                break;
        }
    }

    destinationManagement() {
        // Combat handling
        if (this.creep.handleMilitaryCreep(false, false, false)) return;

        // Healing
        if (this.creep.hits < this.creep.hitsMax) {
            if (this.creep.hasActiveBodyparts(HEAL)) {
                this.creep.findDefensivePosition();
                return this.creep.heal(this.creep);
            } else {
                return this.creep.fleeHome();
            }
        }

        const mem = this.creep.memory;
        const live = spawnState.contestDestLive(mem.colony, mem.destination);
        const action = contestStaleAction(live, mem.contestStaleSince, Game.time, CONTEST_STALE_RECYCLE);
        if (action === 'clear') {
            if (mem.contestStaleSince !== undefined) delete mem.contestStaleSince;
        } else if (action === 'start') {
            mem.contestStaleSince = Game.time;
        } else if (action === 'retire') {
            delete mem.contestStaleSince;
            this.creep.recycleCreep();
            return;
        }

        if (this.room.name !== this.creep.memory.destination) {
            return this.creep.shibMove(new RoomPosition(25, 25, this.creep.memory.destination), {range: 22});
        } else if (!(this.room.hostileCreeps && this.room.hostileCreeps.length)) {
            if (this.creep.findDefensivePosition()) this.creep.idleFor(5);
        }
    }
}

profiler.registerClass(RoleLongbow, 'Longbow');
module.exports = RoleLongbow;
module.exports.contestStaleAction = contestStaleAction;
