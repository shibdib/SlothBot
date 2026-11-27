/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */

Creep.prototype.borderPatrol = function () {
    let sentence = [ICONS.border, 'Border', 'Patrol'];
    let word = Game.time % sentence.length;
    this.say(sentence[word], true);

    let dest = this.memory.destination;
    // Colony-as-dest is not a patrol. It used to run the in-room hold, and
    // findDefensivePosition then packed every idle longbow onto the hub.
    if (dest && dest === this.memory.colony) {
        this.memory.destination = undefined;
        this.memory.patrolEdge = undefined;
        this.memory.standingGuard = undefined;
        dest = undefined;
    }
    // Already home and the remote is cold: do not walk back through the hub
    // for the standing-guard timer.
    if (dest && this.room.name === this.memory.colony && this.room.name !== dest && !destStillHot(dest)) {
        this.memory.destination = undefined;
        this.memory.patrolEdge = undefined;
        this.memory.standingGuard = undefined;
        dest = undefined;
    }

    // Do not chase a flee through the portal. Fight in dest; from the bounce
    // room only shoot if they followed. A lost fight stays out — military
    // creeps do not honor runCooldown, so walking back in is a yo-yo.
    if (dest && this.room.name !== dest) {
        this.attackInRange();
        this.healInRange(true);
        if (keepPatrolOut(this, dest)) return this.fleeHome(true);
        this.memory.needsMoreSquadMembers = undefined;
        return this.shibMove(new RoomPosition(25, 25, dest), {range: 20});
    }

    if (this.handleMilitaryCreep(false, true, false)) {
        notePatrolEdge(this);
        this.memory.standingGuard = undefined;
        return;
    }

    if (this.hits < this.hitsMax) {
        if (this.hasActiveBodyparts(HEAL)) {
            const owned = this.room.controller && this.room.controller.my;
            if (owned && !this.room.hostileCreeps.length) {
                this.parkOffBunkerTraffic(true);
                return this.heal(this);
            }
            this.findDefensivePosition();
            return this.heal(this);
        }
        return this.fleeHome();
    }

    if (dest) {
        if (!this.canIWin(50)) {
            markNeedsSquad(this);
            return this.fleeHome(true);
        }
        if (!this.room.hostileCreeps.length && !this.room.hostileStructures.length) {
            // One lookup for both uses; the answer is the same within the tick.
            const hot = destStillHot(dest);
            if (!hot) this.memory.needsMoreSquadMembers = undefined;
            holdPatrolEdge(this);
            if (hot) {
                this.memory.standingGuard = undefined;
                return;
            }
            if (!this.memory.standingGuard) this.memory.standingGuard = Game.time;
            else if (this.memory.standingGuard + 100 < Game.time) {
                this.memory.destination = undefined;
                this.memory.patrolEdge = undefined;
            }
            return;
        }
        return;
    }

    idleAtHome(this);
};

// No remote to hold. Stay retaskable, off the hub ring and off bunker roads.
function idleAtHome(creep) {
    creep.memory.needsMoreSquadMembers = undefined;
    creep.memory.awaitingOrders = true;
    if (creep.ticksToLive <= 500 && typeof HOSTILES !== 'undefined' && HOSTILES.length) {
        creep.memory.operation = 'harass';
        return;
    }
    if (scanForNearbyThreats(creep)) return;
    const colony = creep.memory.colony;
    if (colony && creep.room.name !== colony) {
        creep.shibMove(new RoomPosition(25, 25, colony), {range: 22});
        return;
    }
    if (creep.parkOffBunkerTraffic(true)) return;
    creep.idleFor(5);
}

function markNeedsSquad(creep) {
    if (!creep.memory.squadMembers || creep.memory.squadMembers.length < 3) {
        creep.memory.needsMoreSquadMembers = true;
    }
}

// Stay out while the room is still hot and this body already lost, or while
// the flee cooldown from dest is running. Clearing the flag on the walk back
// dropped the reinforcement request before the misc queue could see it.
function keepPatrolOut(creep, dest) {
    const intel = INTEL[dest];
    const towers = !!(intel && intel.towers);
    let over = !!creep.memory.needsMoreSquadMembers;
    if (!over && towers) {
        const ap = abilityPower(creep.body);
        const power = ap.attack + ap.effectiveHeal + (ap.defense / 100);
        over = intel.hostilePower > power;
    }
    const hot = destStillHot(dest) || towers;
    if (over && hot) {
        markNeedsSquad(creep);
        return true;
    }
    return !!(hot && creep.memory.ranFrom === dest
        && creep.memory.runCooldown && Game.time < creep.memory.runCooldown);
}

function destStillHot(dest) {
    const intel = INTEL[dest];
    if (!intel) return false;
    if (intel.threatLevel) return true;
    if (intel.invaderTTL && intel.invaderTTL > Game.time) return true;
    if (intel.lastInvaderSighting && intel.lastInvaderSighting + 200 > Game.time) return true;
    return false;
}

function edgeOf(pos) {
    if (!pos) return 0;
    if (pos.x <= 1) return LEFT;
    if (pos.x >= 48) return RIGHT;
    if (pos.y <= 1) return TOP;
    if (pos.y >= 48) return BOTTOM;
    return 0;
}

function notePatrolEdge(creep) {
    const t = Game.getObjectById(creep.memory.target);
    if (!t || !t.pos || t.pos.roomName !== creep.room.name) return;
    const e = edgeOf(t.pos);
    if (!e) return;
    creep.memory.patrolEdge = e;
    creep.memory.patrolEdgeTick = Game.time;
}

function holdPatrolEdge(creep) {
    const e = creep.memory.patrolEdge;
    if (!e || (creep.memory.patrolEdgeTick || 0) + 200 < Game.time) {
        if (creep.findDefensivePosition()) creep.idleFor(5);
        return;
    }
    let x = 25, y = 25;
    if (e === LEFT) x = 3;
    else if (e === RIGHT) x = 46;
    else if (e === TOP) y = 3;
    else y = 46;
    const pos = new RoomPosition(x, y, creep.room.name);
    if (creep.pos.getRangeTo(pos) > 2) creep.shibMove(pos, {range: 2});
    else creep.idleFor(5);
}

function scanForNearbyThreats(creep) {
    const adjacentRooms = _.map(Game.map.describeExits(creep.room.name));
    for (let roomName of adjacentRooms) {
        let roomIntel = INTEL[roomName];
        if (roomIntel) {
            if (roomIntel.towers) continue;
            if (roomIntel.threatLevel) {
                if (!creep.memory.destination || creep.memory.destination !== roomName) {
                    creep.memory.destination = roomName;
                    creep.memory.awaitingOrders = undefined;
                    creep.say('Threat!', true);
                    return true;
                }
            }
        }
    }
}