const highCommand = require('module.highCommand');
const {recordSiegeWave} = require('hcTargets');
const {hitsFromDump} = require('bodySiegeBoosts');

function isFriendlyOwner(owner) {
    if (!owner) return true;
    if (owner === MY_USERNAME) return true;
    return typeof FRIENDLIES !== 'undefined' && FRIENDLIES.includes(owner);
}

function attackRouteHops(from, to) {
    if (!from || !to) return Infinity;
    if (from === to) return 0;
    try {
        const hops = require('pathRoute').routeDistance(from, to);
        if (hops < Infinity) return hops;
    } catch (e) { /* pathfinder not loaded yet */
    }
    return Game.map.getRoomLinearDistance(from, to);
}

function isDestNeighbor(dest, roomName) {
    if (!dest || !roomName || dest === roomName) return false;
    const exits = Game.map.describeExits(dest);
    if (!exits) return false;
    const neighbors = Object.values(exits);
    for (let i = 0; i < neighbors.length; i++) {
        if (neighbors[i] === roomName) return true;
    }
    return false;
}

function isViableStaging(roomName, dest) {
    if (!roomName || roomName === dest) return false;
    if (dest && !isDestNeighbor(dest, roomName)) return false;
    const intel = INTEL[roomName];
    if (!intel) return true;
    if (intel.owner && !isFriendlyOwner(intel.owner)) return false;
    return true;
}

function posFacesDest(pos, dest) {
    if (!pos || !dest) return false;
    const exits = Game.map.describeExits(pos.roomName);
    if (!exits) return false;
    if (exits[TOP] === dest) return pos.y === 0;
    if (exits[BOTTOM] === dest) return pos.y === 49;
    if (exits[LEFT] === dest) return pos.x === 0;
    if (exits[RIGHT] === dest) return pos.x === 49;
    return false;
}

function resolveAttackRoom(dest) {
    if (!dest) return undefined;
    const attack = INTEL[dest] && INTEL[dest].attackDirection;
    if (!attack) return undefined;
    const exits = Game.map.describeExits(dest);
    if (!exits) return undefined;
    let roomName = exits[attack] || undefined;
    if (!roomName) {
        const neighbors = Object.values(exits);
        for (let i = 0; i < neighbors.length; i++) {
            if (neighbors[i] === attack) {
                roomName = attack;
                break;
            }
        }
    }
    if (!isViableStaging(roomName, dest)) return undefined;
    return roomName;
}

function closestFriendlyNeighbor(dest, origin) {
    const exits = Game.map.describeExits(dest);
    if (!exits) return undefined;
    const neighbors = Object.values(exits);
    let closest = undefined;
    let minHops = Infinity;
    for (let i = 0; i < neighbors.length; i++) {
        const n = neighbors[i];
        const intel = INTEL[n];
        if (intel && intel.owner && !isFriendlyOwner(intel.owner)) continue;
        const hops = origin ? attackRouteHops(origin, n) : 0;
        if (hops < minHops) {
            minHops = hops;
            closest = n;
        }
    }
    return closest;
}

function resolveDenialStaging(dest, origin) {
    if (!dest) return undefined;
    const destRoom = Game.rooms[dest];
    if (destRoom && destRoom.determineBestAttackRoute) {
        const picked = destRoom.determineBestAttackRoute(origin);
        if (isViableStaging(picked, dest)) return picked;
    }

    const attackRoom = resolveAttackRoom(dest);
    // Intel / live scoring already paid extra hops for a cooler face. Falling
    // back to closestFriendlyNeighbor here is how we kept walking in under the
    // towers from the assigned room's shared wall.
    if (attackRoom) return attackRoom;
    return closestFriendlyNeighbor(dest, origin);
}

Creep.prototype.ensureDenialStaging = function () {
    if (!this.memory.destination) return;
    if (!this.memory.misc) this.memory.misc = {};
    const dest = this.memory.destination;
    const origin = this.memory.misc.formColony || this.memory.colony;
    if (this.memory.misc.stagingOrigin && origin && this.memory.misc.stagingOrigin !== origin) {
        this.memory.misc.staged = undefined;
        this.memory.misc.stagingRoom = undefined;
    }
    this.memory.misc.stagingOrigin = origin;
    const resolved = resolveDenialStaging(dest, origin);
    const current = this.memory.misc.stagingRoom;
    const currentOk = current && current !== dest && isViableStaging(current, dest);
    const here = this.room.name;
    const hereStaging = here !== dest && isViableStaging(here, dest);
    // Only lock this neighbor when it is the scored face. Dest-facing of the
    // closest (hot) neighbor used to overwrite the tunnel and we hopped in.
    if (hereStaging && resolved === here) {
        this.memory.misc.stagingRoom = here;
    } else if (!currentOk) {
        this.memory.misc.stagingRoom = resolved;
        if (current && current !== resolved) this.memory.misc.staged = undefined;
    } else if (resolved && current !== resolved) {
        this.memory.misc.stagingRoom = resolved;
        this.memory.misc.staged = undefined;
    }
    if (dest && this.room.name !== dest && posFacesDest(this.pos, dest)
        && resolved === this.room.name) {
        this.memory.misc.staged = true;
    }
};

function destExitInward(pos) {
    if (pos.x <= 2) return {dx: 1, dy: 0};
    if (pos.x >= 47) return {dx: -1, dy: 0};
    if (pos.y <= 2) return {dx: 0, dy: 1};
    if (pos.y >= 47) return {dx: 0, dy: -1};
    return null;
}

function hostileBarrierAt(pos) {
    const structs = pos.lookFor(LOOK_STRUCTURES);
    let best = null;
    for (let i = 0; i < structs.length; i++) {
        const s = structs[i];
        if (s.structureType === STRUCTURE_WALL) {
            if (s.my) continue;
        } else if (s.structureType === STRUCTURE_RAMPART) {
            if (s.my || s.isPublic) continue;
        } else continue;
        if (!best || s.hits < best.hits) best = s;
    }
    return best;
}

function pickSoloBorderBreach(creep) {
    const inward = destExitInward(creep.pos);
    if (!inward) return null;
    const along = inward.dx !== 0 ? {dx: 0, dy: 1} : {dx: 1, dy: 0};
    let best = null;
    let bestScore = Infinity;
    for (let step = 1; step <= 2; step++) {
        let found = false;
        for (let k = -4; k <= 4; k++) {
            const x = creep.pos.x + inward.dx * step + along.dx * k;
            const y = creep.pos.y + inward.dy * step + along.dy * k;
            if (x < 1 || x > 48 || y < 1 || y > 48) continue;
            const barrier = hostileBarrierAt(new RoomPosition(x, y, creep.room.name));
            if (!barrier || creep.pos.getRangeTo(barrier) > 3) continue;
            found = true;
            const score = barrier.hits + Math.abs(k) * 1e5;
            if (score < bestScore) {
                bestScore = score;
                best = barrier;
            }
        }
        if (found) break;
    }
    return best;
}

function hasLiveCombatPartner(creep) {
    if (creep.memory.partner && Game.getObjectById(creep.memory.partner)) return true;
    if (creep.memory.groupLeader && Game.getObjectById(creep.memory.groupLeader)) return true;
    const ids = creep.memory.squadMembers || [];
    for (let i = 0; i < ids.length; i++) {
        if (Game.getObjectById(ids[i])) return true;
    }
    return false;
}

function soloCanTankTowers(creep) {
    const towers = creep.room.towers || [];
    let dump = 0;
    for (let i = 0; i < towers.length; i++) {
        const t = towers[i];
        const o = t.safeOwnerName ? t.safeOwnerName() : (t.owner && t.owner.username);
        if (!o || FRIENDLIES.includes(o)) continue;
        if (!t.store || t.store[RESOURCE_ENERGY] < TOWER_ENERGY_COST) continue;
        let mult = 1;
        if (t.effects) {
            for (let e = 0; e < t.effects.length; e++) {
                if (t.effects[e].effect === PWR_OPERATE_TOWER && t.effects[e].level) {
                    mult = 1 + (POWER_INFO[PWR_OPERATE_TOWER].effect[t.effects[e].level - 1] / 100);
                    break;
                }
            }
        }
        const range = creep.pos.getRangeTo(t);
        const base = (typeof TOWER_POWER_FROM_RANGE === 'function')
            ? TOWER_POWER_FROM_RANGE(range, TOWER_POWER_ATTACK)
            : TOWER_POWER_ATTACK;
        dump += base * mult;
    }
    if (!dump) return true;
    const ap = (typeof abilityPower === 'function') ? abilityPower(creep.body) : null;
    if (!ap) return false;
    let toughHits = 0;
    const body = creep.body || [];
    for (let i = 0; i < body.length; i++) {
        const p = body[i];
        if (p && p.hits > 0 && p.type === TOUGH) toughHits += p.hits;
    }
    return ap.heal >= hitsFromDump(dump, toughHits, ap.damageMultiplier || 1);
}

function engageDenialBreach(creep, barrier) {
    creep.memory.target = barrier.id;
    if (creep.pos.getRangeTo(barrier) > 3) {
        creep.shibMove(barrier, {range: 3});
        if (creep.hasActiveBodyparts(RANGED_ATTACK)) creep.attackInRange();
        if (creep.hasActiveBodyparts(HEAL)) creep.heal(creep);
        return true;
    }
    if (creep.hasActiveBodyparts(RANGED_ATTACK)) creep.rangedAttack(barrier);
    else if (creep.hasActiveBodyparts(ATTACK) && creep.pos.isNearTo(barrier)) creep.attack(barrier);
    if (creep.hasActiveBodyparts(HEAL)) creep.heal(creep);
    return true;
}

function recordSoloSiegeDeparture(creep) {
    if (creep.memory.siegeWaveRecorded) return;
    const op = creep.memory.operation;
    if (op !== 'roomDenial' && op !== 'stronghold') return;
    if (creep.memory.misc && creep.memory.misc.waitFor > 1) return;
    const dest = creep.memory.destination;
    if (!dest || creep.room.name !== dest) return;
    creep.memory.siegeWaveRecorded = true;
    recordSiegeWave(dest);
    try {
        const log = require('siegeLog');
        const bodies = creep.body ? [creep.body] : [];
        log.noteArrival(dest, op, creep.ticksToLive || 0, log.boostCode(bodies));
    } catch (e) { /* recorder must not change the walk */ }
}

Creep.prototype.denyRoom = function (options = {}) {
    // Make sure to display status to inform the user what's happening
    const sentence = ['Coming', 'For', 'That', 'Booty'];
    this.say(sentence[Game.time % sentence.length], true);

    if (!options.squadMove) recordSoloSiegeDeparture(this);

    if (this.room.name === this.memory.destination) {
        if (!this.memory.activeTracked || this.memory.activeTracked + 50 < Game.time) {
            const armedHostiles = this.room.creeps.filter((c) => !c.my && (c.hasActiveBodyparts(ATTACK) || c.hasActiveBodyparts(RANGED_ATTACK)));
            if (INTEL[this.room.name]) INTEL[this.room.name].activeDefenders = armedHostiles.length > 0;
            this.memory.activeTracked = Game.time;
        }

        this.operationManager();

        const nextOp = highCommand.operationSustainability(this.room);
        if (nextOp) {
            this.memory.operation = nextOp;
            const ids = this.memory.squadMembers || [];
            for (let i = 0; i < ids.length; i++) {
                const m = Game.getObjectById(ids[i]);
                if (m && m.memory) m.memory.operation = nextOp;
            }
            return;
        }

        // Packed quads move via shibSquadMovement — fightRanged would peel the leader.
        if (options.squadMove) return;

        // Dest-exit: chip the wall. fightRanged kites at range 5–7 of a tower
        // and never picks a border barrier.
        const barrier = pickSoloBorderBreach(this);
        if (barrier) return engageDenialBreach(this, barrier);

        if (!soloCanTankTowers(this)) {
            if (hasLiveCombatPartner(this)) {
                if (this.memory.holdPortal) this.memory.holdPortal = undefined;
            } else {
                this.memory.holdPortal = true;
                const exit = this.pos.findClosestByPath(FIND_EXIT);
                if (exit) this.shibMove(exit, {range: 0});
                return;
            }
        } else if (this.memory.holdPortal) {
            this.memory.holdPortal = undefined;
        }

        // Ignore-border would skip exit-camping defenders — the usual hold.
        if (this.handleMilitaryCreep(false, true, false)) return;

        if (this.room.controller && this.pos.getRangeTo(this.room.controller) > 5) {
            return this.shibMove(this.room.controller, {range: 4});
        }

        const idleExit = this.pos.findClosestByPath(FIND_EXIT);
        if (idleExit) this.idleFor(this.pos.getRangeTo(idleExit) * 0.5);
        return;
    }

    // Packed quad travel is the caller's job (2×2 step, not a solo shibMove).
    if (options.squadMove) return;

    this.ensureDenialStaging();
    const staging = this.memory.misc && this.memory.misc.stagingRoom;
    if (staging && staging !== this.memory.destination && this.room.name === staging) {
        return this.shibMove(new RoomPosition(25, 25, this.memory.destination), {range: 23});
    }
    const destination = staging && !this.memory.misc.staged
        ? staging
        : this.memory.destination;
    if (this.room.name !== destination) {
        return this.shibMove(new RoomPosition(25, 25, destination), {range: 23});
    }
};
