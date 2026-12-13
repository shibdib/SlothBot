/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Guerrilla remote raiding — roam threat remotes, provoke a response, then rotate.
 */

const {dbg} = require('dojoDebug');

const RESPONSE_ENGAGE_TICKS = 50;
const LOW_TTL = 150;

// Lazy accessors: resolved on first use, not at load, so a circular require
// on the load tick cannot leave these modules half-initialised.
const highCommand = {
    generateThreat(creep) {
        return require('module.highCommand').generateThreat(creep);
    },
};

function harassUtils() {
    return require('harassUtils');
}

function isPlayerHostile(creep) {
    return creep.owner && creep.owner.username !== 'Invader';
}

function hasArmedHostile(room) {
    return room.hostileCreeps.some(c =>
        isPlayerHostile(c) && (c.hasActiveBodyparts(ATTACK) || c.hasActiveBodyparts(RANGED_ATTACK))
    );
}

function remoteHasRaidTargets(room) {
    if (room.hostileCreeps.some(isPlayerHostile)) return true;
    return room.hostileStructures.some(s =>
        s.structureType !== STRUCTURE_WALL && s.structureType !== STRUCTURE_RAMPART
    );
}

function shouldRotateRemote(creep, room) {
    const other = creep.memory.other || {};
    const armed = hasArmedHostile(room);

    if (armed) {
        if (!other.responseTick) {
            creep.memory.other.responseTick = Game.time;
            if (!creep.canIWin(25) || creep.hits < creep.hitsMax) return true;
            return false;
        }
        if (!creep.canIWin(25) || creep.hits < creep.hitsMax) return true;
        if (Game.time - other.responseTick >= RESPONSE_ENGAGE_TICKS) return true;
        return false;
    }

    delete creep.memory.other.responseTick;
    return !remoteHasRaidTargets(room);
}

function pickNextRemote(creep) {
    return harassUtils().selectHarassRemote(creep.memory, Game.time, creep.name);
}

function roomOwnedBySomeoneElse(room) {
    const ctrl = room && room.controller;
    if (!ctrl || !ctrl.owner || ctrl.my) return false;
    if (typeof MY_USERNAME === 'string' && ctrl.owner.username === MY_USERNAME) return false;
    return true;
}

Creep.prototype.harass = function () {
    if (!this.memory.other) this.memory.other = {};
    if (!this.memory.targetRoom && this.memory.destination) this.memory.destination = undefined;
    if (!this.memory.harassOwner && this.memory.other.harassOwner) {
        this.memory.harassOwner = this.memory.other.harassOwner;
    }

    if (this.canIWin(25) && this.handleMilitaryCreep()) return;
    this.attackInRange();

    if (this.ticksToLive <= LOW_TTL && !harassUtils().collectThreatRemotes().length) {
        return this.fleeHome(true);
    }

    // A remote that got claimed is not a target. A fight already in the room
    // still uses the rotate timer; cooldown only blocks the next pick.
    const owner = harassUtils().harassOwnerOf(this.memory);
    if (this.memory.targetRoom && !harassUtils().remoteEligible(owner, this.memory.targetRoom)) {
        dbg('harass', () => ({
            creep: this.name,
            drop: 'ineligible',
            target: this.memory.targetRoom,
            inTarget: this.room.name === this.memory.targetRoom,
        }));
        this.memory.targetRoom = undefined;
    }
    if (roomOwnedBySomeoneElse(this.room) && this.memory.targetRoom === this.room.name) {
        dbg('harass', () => ({
            creep: this.name,
            drop: 'claimed',
            target: this.memory.targetRoom,
            inTarget: true,
        }));
        this.memory.targetRoom = undefined;
    }

    const targetRoom = this.memory.targetRoom;

    if (!targetRoom || this.room.name !== targetRoom) {
        if (!targetRoom && !pickNextRemote(this)) return this.fleeHome(true);
        return this.shibMove(new RoomPosition(25, 25, this.memory.targetRoom), {range: 22});
    }

    highCommand.generateThreat(this);

    if (shouldRotateRemote(this, this.room)) {
        if (hasArmedHostile(this.room)) harassUtils().noteHarassDrivenOut(owner, this.room.name);
        const next = pickNextRemote(this);
        if (!next) {
            this.memory.targetRoom = undefined;
            return this.fleeHome(true);
        }
        this.say('ROTATE', true);
        log.a(`Harasser ${this.name} rotating ${roomLink(this.room.name)} → ${roomLink(next)}`, 'HARASS: ');
        return this.shibMove(new RoomPosition(25, 25, next), {range: 22});
    }
};
