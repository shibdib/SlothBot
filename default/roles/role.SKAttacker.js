/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Keeper guard behavior adapted from tigga runKeeperGuard2.
 */

const profiler = require("tools.profiler");
const remoteMining = require("remoteMining");
const skThreat = require("skThreat");

function creepIsBoosted(creep) {
    if (creep.memory && creep.memory.hasBoosted && creep.memory.hasBoosted.length) return true;
    const body = creep.body;
    if (!body) return false;
    for (let i = 0; i < body.length; i++) {
        if (body[i].boost) return true;
    }
    return false;
}

class RoleSKAttacker {
    constructor(creep) {
        this.creep = creep;
        this.room = creep.room;
        const t0 = Game.cpu.getUsed();
        this.performRoleActions();
        if (this.room && ((this.room.memory && this.room.memory.sk)
            || (INTEL[this.room.name] && INTEL[this.room.name].sk))) {
            skThreat.noteSkRoleCpu('SKAttacker', Game.cpu.getUsed() - t0);
        }
    }

    performRoleActions() {
        if (this.housekeeping()) return;
        if (this.creep.hits * 3 < this.creep.hitsMax && this.room.name !== this.creep.memory.destination) {
            this.healSelf();
            this.walkHome();
            return;
        }
        if (this.room.name !== this.creep.memory.destination) {
            this.creep.memory.keeper = undefined;
            this.creep.memory.lair = undefined;
            this.creep.memory.arrived = undefined;
            this.travel();
        } else {
            this.SKAttackerTasks();
        }
    }

    housekeeping() {
        const dest = this.creep.memory.destination;
        if (!dest) {
            this.creep.recycleCreep();
            return true;
        }
        const admit = remoteMining.skGuardAdmissionAction(this.creep);
        if (admit.action !== 'keep') {
            if (admit.action === 'reassign' && admit.dest) {
                this.creep.memory.destination = admit.dest;
                this.creep.memory.arrived = undefined;
                this.creep.memory.keeper = undefined;
                this.creep.memory.lair = undefined;
                this.creep.memory.skDoneTask = true;
                return false;
            }
            if (admit.action === 'finish') return false;
            if (admit.action === 'task') {
                // First useful task: walk to dest (vision / a kill), never
                // recycle a fresh body at home.
                return false;
            }
            if (admit.action === 'home') {
                this.waitOutCombat(false);
                return true;
            }
            if (admit.action === 'recycle') {
                this.creep.recycleCreep();
                return true;
            }
        }
        // Cores/towers last a TTL. Recycle the unboosted body at home so labs
        // do not fill a creep that cannot enter. Invader waves are short —
        // keep the body, wait at colony, walk back when dest clears.
        if (this.room.name !== dest && remoteMining.remotePersistentBlock(dest) && !creepIsBoosted(this.creep)) {
            const colony = this.creep.memory.colony;
            if (!colony || this.room.name === colony) {
                this.creep.recycleCreep();
                return true;
            }
        }
        if (this.creep.tryToBoost()) return true;
        const core = this.room.impassibleStructures.find(s => s.structureType === STRUCTURE_INVADER_CORE);
        if (core) {
            this.room.cacheRoomIntel(true);
            // A deploying (level-0) core does not shut the room. Keep killing keepers.
            if (remoteMining.coreBlocksRoom(this.room.name).block) {
                this.waitOutCombat(true);
                return true;
            }
        }
    }

    /** Walk to colony. Recycle there only for cores/towers (dest stays blocked). */
    waitOutCombat(recycleAtHome) {
        this.creep.memory.arrived = undefined;
        this.creep.memory.keeper = undefined;
        this.creep.memory.lair = undefined;
        this.walkHome();
        if (recycleAtHome && this.creep.memory.colony && this.room.name === this.creep.memory.colony) {
            this.creep.recycleCreep();
        }
    }

    walkHome() {
        const colony = this.creep.memory.colony;
        this.healSelf();
        if (colony && this.room.name !== colony) {
            this.creep.shibMove(new RoomPosition(25, 25, colony), {range: 15});
            return;
        }
        this.creep.idleFor(5);
    }

    travel() {
        if (!this.creep.memory.destination) {
            this.creep.recycleCreep();
            return;
        }
        this.healSelf();
        const dest = this.creep.memory.destination;
        // Cores and towers last a TTL. A kite wave does too: stay out until
        // invaderTTL ends, which is the pre-#85 pause. A lone melee we can
        // catch is not this — walk in and hold it.
        if (remoteMining.remotePersistentBlock(dest)) {
            this.waitOutCombat(true);
            return;
        }
        const vis = Game.rooms[dest];
        if (vis) {
            const decision = remoteMining.guardCombatDecision(
                this.partsIn(vis), this.creep.hits, this.creep.hitsMax);
            if (decision === 'leave') {
                remoteMining.logSkWave(dest, 'leave');
                this.waitOutCombat(false);
                return;
            }
            // 'wait' still walks in: vision is what clears invaderTTL.
        } else if (remoteMining.skCombatBlocksMining(dest)) {
            this.waitOutCombat(false);
            return;
        }
        this.creep.shibMove(new RoomPosition(25, 25, dest), {range: 23});
    }

    noteTravel() {
        // Only the tick we first step into the room. A guard that is already
        // arrived keeps its age off INTEL.skTravel.
        if (this.creep.memory.skTravel || this.creep.memory.arrived) return;
        remoteMining.noteSkArrival(this.creep);
        this.creep.memory.skDoneTask = true;
    }

    partsIn(room) {
        const out = [];
        const creeps = (room && room.creeps) || [];
        for (let i = 0; i < creeps.length; i++) {
            const c = creeps[i];
            if (!c || !c.owner || c.owner.username !== 'Source Keeper') continue;
            out.push({
                owner: 'Source Keeper',
                attack: remoteMining.skBoostedParts(c, ATTACK),
                ranged: remoteMining.skBoostedParts(c, RANGED_ATTACK),
                heal: remoteMining.skBoostedParts(c, HEAL),
                hits: c.hits || 0,
                ticksToLive: c.ticksToLive || 0,
            });
        }
        const hostiles = (room && room.hostileCreeps) || [];
        for (let i = 0; i < hostiles.length; i++) {
            const c = hostiles[i];
            if (!c) continue;
            out.push({
                owner: c.owner && c.owner.username,
                attack: remoteMining.skBoostedParts(c, ATTACK),
                ranged: remoteMining.skBoostedParts(c, RANGED_ATTACK),
                heal: remoteMining.skBoostedParts(c, HEAL),
                hits: c.hits || 0,
                ticksToLive: c.ticksToLive || 0,
            });
        }
        return out;
    }

    /** Step to range 4 from every ranged hostile. Stay in-room when waiting. */
    escapeRanged(stay) {
        const hostiles = this.room.hostileCreeps || [];
        if (remoteMining.skRangedFleeRange(this.partsIn(this.room)) < 4) return false;
        let close = false;
        for (let i = 0; i < hostiles.length; i++) {
            const c = hostiles[i];
            if (!c || !c.pos) continue;
            if (remoteMining.skBoostedParts(c, RANGED_ATTACK) <= 0) continue;
            if (this.creep.pos.getRangeTo(c) < 4) close = true;
        }
        if (!close) return false;
        // shibKite(2) flees ranged threats to range 4 (fleeRange + 2).
        if (typeof this.creep.shibKite === 'function' && this.creep.shibKite(2)) return true;
        if (stay) {
            this.creep.shibMove(new RoomPosition(25, 25, this.room.name), {range: 10});
            return true;
        }
        this.walkHome();
        return true;
    }

    /** Keep vision so invaderTTL/threat drop when the wave walks out. */
    holdVision() {
        this.healSelf();
        if (this.escapeRanged(true)) return;
        const pos = this.creep.pos;
        if (pos && pos.isExit && pos.isExit()) {
            this.creep.shibMove(new RoomPosition(25, 25, this.room.name), {range: 10});
            return;
        }
        this.creep.idleFor(3);
    }

    threatParts() {
        return this.partsIn(this.room);
    }

    SKAttackerTasks() {
        this.noteTravel();
        this.creep.memory.arrived = true;
        // First vision stamps INTEL.sources even when the light slot is busy.
        const intel = typeof INTEL !== 'undefined' && INTEL[this.room.name];
        if (!intel || !(intel.sources > 0)) this.room.cacheRoomIntel(false);
        const decision = remoteMining.guardCombatDecision(
            this.threatParts(), this.creep.hits, this.creep.hitsMax);
        if (decision === 'leave') {
            this.room.cacheRoomIntel(true);
            this.room.invaderCheck();
            remoteMining.logSkWave(this.room.name, 'leave');
            if (this.escapeRanged()) return;
            this.waitOutCombat(remoteMining.remotePersistentBlock(this.room.name));
            return;
        }
        if (decision === 'wait') {
            this.room.cacheRoomIntel(true);
            this.room.invaderCheck();
            remoteMining.logSkWave(this.room.name, 'wait');
            this.holdVision();
            return;
        }
        if (decision === 'hold') {
            remoteMining.logSkWave(this.room.name, 'hold');
        }
        if (decision === 'retreat') {
            this.walkHome();
            return;
        }
        if (decision === 'hold') {
            this.tankInvaders();
            return;
        }
        const sourceKeeper = this.findKeeper();
        if (sourceKeeper) {
            this.creep.memory.lair = undefined;
            this.creep.memory.keeper = sourceKeeper.id;
            this.fightKeeper(sourceKeeper);
        } else {
            this.campLair();
        }
    }

    findKeeper() {
        const stored = Game.getObjectById(this.creep.memory.keeper);
        if (stored && this.isKeeper(stored)) return stored;
        return this.creep.pos.findClosestByRange(this.room.creeps, {filter: (c) => this.isKeeper(c)});
    }

    healSelf() {
        if (this.creep.hits < this.creep.hitsMax && this.creep.hasActiveBodyparts(HEAL)) {
            this.creep.heal(this.creep);
            return true;
        }
        this.creep.healInRange();
        return false;
    }

    isKeeper(creep) {
        return creep.owner && creep.owner.username === 'Source Keeper';
    }

    fightKeeper(keeper) {
        const range = this.creep.pos.getRangeTo(keeper);
        const meleeHeal = remoteMining.skGuardHealsInMelee(this.creep.hits, this.creep.hitsMax, range);
        if (meleeHeal) this.creep.heal(this.creep);
        else this.healSelf();
        if (range <= 3 && this.creep.hasActiveBodyparts(RANGED_ATTACK)) this.creep.rangedAttack(keeper);
        if (range <= 1) this.creep.attack(keeper);
        else this.creep.shibMove(keeper, {range: 1, ignoreKeeper: keeper.id});
    }

    tankInvaders() {
        const hostiles = this.room.hostileCreeps || [];
        let target = null;
        let best = Infinity;
        for (let i = 0; i < hostiles.length; i++) {
            const c = hostiles[i];
            if (!c || !c.pos) continue;
            const owner = c.owner && c.owner.username;
            if (owner === 'Source Keeper') continue;
            const range = this.creep.pos.getRangeTo(c);
            if (range < best) {
                best = range;
                target = c;
            }
        }
        const meleeHeal = target && remoteMining.skGuardHealsInMelee(this.creep.hits, this.creep.hitsMax, best);
        if (meleeHeal) this.creep.heal(this.creep);
        else this.healSelf();
        if (!target) {
            this.campLair();
            return;
        }
        if (best <= 3 && this.creep.hasActiveBodyparts(RANGED_ATTACK)) this.creep.rangedAttack(target);
        if (best <= 1) this.creep.attack(target);
        else this.creep.shibMove(target, {range: 1});
    }

    campLair() {
        this.creep.memory.keeper = undefined;
        if (this.creep.hits < this.creep.hitsMax) this.healSelf();
        let lair = Game.getObjectById(this.creep.memory.lair);
        // Live keepers leave ticksToSpawn undefined. Don't camp that lair.
        if (!lair || !lair.ticksToSpawn) {
            lair = this.nextLair();
        }
        if (!lair || !lair.id) {
            this.creep.memory.lair = undefined;
            this.creep.shibMove(new RoomPosition(25, 25, this.room.name), {range: 10});
            return;
        }
        this.creep.memory.lair = lair.id;
        if (!this.creep.pos.isNearTo(lair)) {
            this.creep.shibMove(lair, {range: 1});
            return;
        }
        // No keeper, next spawn > 20: idle until the tick before spawn.
        // Combat still runs every tick the creep is near a live keeper.
        const ticks = lair.ticksToSpawn;
        if (ticks > 20) {
            const threat = skThreat.skRoomThreat(this.room);
            if (!threat.keeperAlive && !threat.armedHostile) {
                skThreat.noteSkIdle('SKAttacker', ticks - 1);
                this.creep.idleFor(ticks - 1);
            }
        }
    }

    nextLair() {
        const dest = this.creep.memory.destination;
        const lairs = this.room.keeperLairs;
        let best = undefined;
        let bestTicks = Infinity;
        for (let i = 0; i < lairs.length; i++) {
            const s = lairs[i];
            const ticks = s.ticksToSpawn;
            if (typeof ticks !== 'number' || s.room.name !== dest) continue;
            if (ticks < bestTicks) {
                bestTicks = ticks;
                best = s;
            }
        }
        return best;
    }
}

profiler.registerClass(RoleSKAttacker, 'SKAttacker');
module.exports = RoleSKAttacker;
