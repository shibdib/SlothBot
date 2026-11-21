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
        }
    }

    housekeeping() {
        // Boosting
        if (this.creep.tryToBoost()) return true;
        // Blinky mode
        this.creep.healInRange(this.room.hostileCreeps.length || this.room.hostileStructures.length);
        // Check and set partner if conditions warrant
        if (this.creep.formSquad()) return true;
    }

    operationManagement() {
        switch (this.creep.memory.operation) {
            case 'borderPatrol':
                this.creep.borderPatrol();
                break;
            case 'guard':
            case 'reactor':
            case 'rebuild':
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
        if (this.creep.handleMilitaryCreep(false, true, false)) return;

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
        } else {
            if (this.creep.findDefensivePosition()) this.creep.idleFor(5);
        }
    }
}

profiler.registerClass(RoleLongbow, 'Longbow');
module.exports = RoleLongbow;
module.exports.contestStaleAction = contestStaleAction;
