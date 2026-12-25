/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */

const ObserverControl = require('module.observerController');
const LabManager = require('module.labController');
const FactoryControl = require('module.factoryController');
const DefenseControl = require('module.defense');
const LinkControl = require('module.linkController');
const TerminalControl = require('module.terminalController');
const spawning = require('module.creepSpawning');
const spawnState = require('spawnState');
const DiplomacyControl = require('module.diplomacy');
const profiler = require('tools.profiler');
const {sortCreepsForMovement, vacateSpawnExits} = require('pathTraffic');
const {assignTowsForRoom} = require('pathTow');
const {shouldRecycleUnguardedSkCreep} = require('remoteMining');
const {averageTickCpu} = require('hcReadiness');
const scheduler = require('module.scheduler');
const breachEvac = require('module.breachEvac');
const evacuate = require('module.evacuate');
const safeModeStock = require('module.safeModeStock');
const creepFault = require('module.creepFault');
const lowPower = require('module.lowPower');

class Colony {
    constructor(room, creeps = []) {
        const worldStart = Game.cpu.getUsed();
        this.room = room;
        this.creeps = creeps;
        this.energyState = room.energyState;
        room._spawnEnergyState = this.energyState;
        room._spawnEnergyStateTick = Game.time;
        // Before creeps, so a full room parks remotes on this tick instead of
        // pathing one more haul home. Two store reads; the decision is sticky.
        try {
            lowPower.refresh(room);
        } catch (e) {
            log.e(`low power ${room.name}: ${e && e.message || e}`);
        }

        const tCreeps = Game.cpu.getUsed();
        this.creepManager();
        room._colonyCreepsCpu = Game.cpu.getUsed() - tCreeps;
        room._colonyCreepCount = this.creeps.length;

        const tDef = Game.cpu.getUsed();
        this.defenseController();
        room._colonyDefenseCpu = Game.cpu.getUsed() - tDef;

        const tSpawn = Game.cpu.getUsed();
        this.creepSpawningController();
        room._colonySpawnCpu = Game.cpu.getUsed() - tSpawn;

        this.runOtherControllers(room);

        this.storeCpuData(Game.cpu.getUsed() - worldStart);
    }

    runOtherControllers(room) {
        const mark = (key, start) => {
            room[key] = Game.cpu.getUsed() - start;
        };
        const tickLimit = (Game.cpu && Game.cpu.tickLimit) || 500;
        const skipHeavy = () => {
            const used = Game.cpu.getUsed();
            return used > tickLimit * 0.7 || tickLimit - used < 80;
        };

        // Breach sends take the terminal before the market desk. The common
        // tick does not enter: no attack, no open evacuation, no near nuke.
        try {
            const mem = room.memory || {};
            const nukeEta = mem.nuke;
            if (mem.dangerousAttack || mem.breachEvac || (typeof nukeEta === 'number' && nukeEta <= breachEvac.NUKE_ETA)) {
                breachEvac.run(room, this.creeps);
            }
        } catch (e) {
            log.e(`breach evac ${room.name}: ${e && e.message || e}`);
        }
        try {
            // Room evacuation (console, planner, or a lost siege / nuke from
            // breachEvac above). Quiet rooms never enter.
            if (room.memory && room.memory.evacuate) evacuate.run(room, this.creeps);
        } catch (e) {
            log.e(`evacuate ${room.name}: ${e && e.message || e}`);
        }
        try {
            safeModeStock.consider(room, this.creeps);
        } catch (e) {
            log.e(`safe mode stock ${room.name}: ${e && e.message || e}`);
        }

        let t = Game.cpu.getUsed();
        this.labController();
        mark('_colonyLabCpu', t);

        if (this.room.level >= 5) {
            t = Game.cpu.getUsed();
            this.linkController();
            mark('_colonyLinkCpu', t);
        }

        // Terminals keep their own send cadence. The call is dropped only while
        // the bucket is under the flex floor (3000), so a rebuild tick is not
        // spent on the market desk.
        if (!skipHeavy() && scheduler.terminalAllowed()) {
            t = Game.cpu.getUsed();
            this.terminalController();
            mark('_colonyTermCpu', t);
        }

        // Observers stay every tick: the room observed last tick is only visible
        // now. Skipping the controller drops that vision.
        if (this.room.level >= 8 && !skipHeavy()) {
            const since = global.ticksSinceLastGlobalReset ? global.ticksSinceLastGlobalReset() : 99;
            const dangerTicks = global.POST_RESET_DANGER_TICKS || 150;
            if (since > dangerTicks - 1 || ((this.room.name.charCodeAt(1) || 0) % 3 === since % 3)) {
                t = Game.cpu.getUsed();
                this.observerController();
                mark('_colonyObsCpu', t);
            }
        }

        if (this.room.factory && !skipHeavy()) {
            const since = global.ticksSinceLastGlobalReset ? global.ticksSinceLastGlobalReset() : 99;
            if ((since > 15 || ((this.room.name.charCodeAt(3) || 0) % 2 === since % 2))
                && scheduler.factoryDue(this.room)) {
                t = Game.cpu.getUsed();
                this.factoryController();
                mark('_colonyFacCpu', t);
            }
        }
    }

    creepManager() {
        const roomsSeen = new Set();
        for (const creep of this.creeps) {
            const roomName = creep.pos.roomName;
            if (roomsSeen.has(roomName)) continue;
            roomsSeen.add(roomName);
            const room = Game.rooms[roomName];
            if (room) {
                try {
                    assignTowsForRoom(room);
                } catch (e) {
                    log.e(`assignTowsForRoom ${roomName}: ${e}`);
                }
            }
        }

        if (Game.time % 50 === 17) creepFault.prune(Game.creeps);
        const roomCreeps = sortCreepsForMovement(this.creeps);
        for (const creep of roomCreeps) {
            if (creepFault.parked(creep.name, Game.time)) continue;
            try {
                this.minionController(creep);
                creepFault.noteOk(creep.name);
            } catch (e) {
                this.handleCreepError(creep, e);
            }
        }
        // After roles, so the egg's exit push is the last move on that tile.
        try {
            vacateSpawnExits(this.room);
        } catch (e) {
            log.e(`vacateSpawnExits ${this.room.name}: ${e && e.message || e}`);
        }
    }

    handleCreepError(creep, e) {
        creepFault.handleCreepFault(creep, e);
    }

    linkController() {
        new LinkControl().run(this.room);
    }

    labController() {
        new LabManager(this.room).run(this.room);
    }

    terminalController() {
        // Cadence lives in termRun (pressured 5 / healthy 25).
        new TerminalControl(this.room).run();
    }

    observerController() {
        new ObserverControl().run(this.room);
    }

    factoryController() {
        new FactoryControl().run(this.room);
    }

    defenseController() {
        new DefenseControl(this.room).run();
    }

    creepSpawningController() {
        this.room._spawnEnergyState = this.energyState;
        spawning.processBuildQueue(this.room);

        const name = this.room.name;
        // Heap-only record of queues that skipped without running. Keyed by
        // room and label. Cleared when the queue actually runs.
        const rec = (label, reason, used) => {
            const g = global._spawnSkips || (global._spawnSkips = {});
            const k = name + ':' + label;
            const r = g[k] || (g[k] = {since: Game.time, n: 0});
            r.n++;
            r.last = Game.time;
            r.reason = reason;
            r.used = used;
            r.es = this.energyState;
        };
        const runQueue = (label, fn, tickMap, interval, cpuKey) => {
            if (tickMap && !spawnState.throttleDue(tickMap, name, interval)) return;
            const usedNow = Game.cpu.getUsed();
            const limitNow = Game.cpu.limit || 20;
            const remainNow = ((Game.cpu && Game.cpu.tickLimit) || 500) - usedNow;
            if (remainNow < 50) return rec(label, 'tickLimit<50', usedNow);
            if (cpuKey !== '_colonySpawnEssCpu' && usedNow > limitNow * 0.85) return rec(label, 'cpu>0.85', usedNow);
            if (global._spawnSkips) delete global._spawnSkips[name + ':' + label];
            const t0 = usedNow;
            try {
                fn(this.room);
            } catch (e) {
                log.e(`${label} for room ${name}: ${e && e.message || e}`);
                if (e && e.stack) log.d(e.stack);
            }
            const spent = Game.cpu.getUsed() - t0;
            if (cpuKey && spent >= 5) this.room[cpuKey] = spent;
        };

        runQueue('essentialSpawning', spawning.essentialCreepQueue, spawnState.essentialTick, spawnState.ESSENTIAL_INTERVAL, '_colonySpawnEssCpu');
        runQueue('remoteSpawning', spawning.remoteCreepQueue, spawnState.remoteTick, spawnState.REMOTE_INTERVAL, '_colonySpawnRemoteCpu');
        runQueue('miscSpawning', spawning.miscCreepQueue, spawnState.miscTick, spawnState.MISC_INTERVAL, '_colonySpawnMiscCpu');
    }

    storeCpuData(used) {
        let cpuUsageArray = ROOM_CPU_ARRAY[this.room.name] || [];
        cpuUsageArray.push(used);

        if (cpuUsageArray.length > 25) cpuUsageArray.shift();

        if (cpuUsageArray.length === 25) {
            const avgCpu = average(cpuUsageArray);
            const roomCount = MY_ROOMS.length || 1;
            const limit = Game.cpu.limit || 20;
            // Colony used is ~10/room; military + planner + world add ~30–50
            // on the tick. 0.95 made rooms look under-share while the empire
            // sat at 260+ and bucket drained. Tighten when rolling tick CPU
            // (sampled after colonies) is already near/over limit.
            let budgetShare = 0.80;
            const avgTick = averageTickCpu();
            if (avgTick > limit) budgetShare = 0.65;
            else if (avgTick > limit * 0.9) budgetShare = 0.75;
            const roomCpuTarget = (limit * budgetShare) / roomCount;
            if (avgCpu > roomCpuTarget) {
                let cpuOverCount = Math.min(40, this.room.memory.cpuOverage || 0);
                // cpuOverage is not a remote/SK admission gate. Staff still
                // scales with applyCpuOverageCap when the bucket is low. These
                // 40/80 lines are the emergency kill switch with a low bucket.
                // Room share is ~10 vs a target that sits under that, so almost
                // every room used to climb forever (cpu 12k) and freeze haulers
                // at 1 while bucket was full. Cap 40; only climb when the room
                // is well over share or the empire bucket is actually sliding.
                const bucket = Game.cpu.bucket;
                const meaningfullyOver = avgCpu > roomCpuTarget * 1.25;
                const bucketPressure = bucket < BUCKET_MAX * 0.8;
                if (meaningfullyOver || bucketPressure) {
                    cpuOverCount = Math.min(40, cpuOverCount + 1);
                    this.room.memory.cpuOverage = cpuOverCount;
                } else if (cpuOverCount > 0) {
                    cpuOverCount = cpuOverCount <= 2 ? 0 : cpuOverCount - 2;
                    this.room.memory.cpuOverage = cpuOverCount || undefined;
                }
                const severe = avgCpu > roomCpuTarget * 2;
                const bucketLow = bucket < BUCKET_MAX * 0.25;
                const bucketCritical = bucket < BUCKET_MAX * 0.15;
                if ((cpuOverCount >= 80 && bucketCritical) || (severe && cpuOverCount >= 20 && bucketLow)) {
                    this.room.memory.cpuOverage = undefined;
                    this.room.memory.noRemote = Game.time + CREEP_LIFE_TIME;
                    this.suicideRemoteCreeps();
                    log.a(`${roomLink(this.room.name)} remotes disabled (severe CPU + low bucket).`, 'ROOM MANAGER:');
                    cpuUsageArray = [];
                } else if ((cpuOverCount >= 40 && bucketLow) || (severe && cpuOverCount >= 2 && bucketLow)) {
                    this.room.memory.cpuOverage = undefined;
                    this.room.memory.remotePenalty = Game.time + 500;
                    log.a(`${roomLink(this.room.name)} remote spawning penalized to conserve CPU.`, 'ROOM MANAGER:');
                    cpuUsageArray = [];
                }
            } else {
                if (this.room.memory.cpuOverage) {
                    const n = Math.min(40, this.room.memory.cpuOverage);
                    this.room.memory.cpuOverage = n <= 2 ? undefined : n - 2;
                }
                if (this.room.memory.noRemote || this.room.memory.remotePenalty) this.handleNoRemote();
            }
        }

        ROOM_CPU_ARRAY[this.room.name] = cpuUsageArray;
    }

    suicideRemoteCreeps() {
        this.creeps
            .forEach(creep => {
                const role = creep.memory && creep.memory.role;
                if (!role || !(role.includes('remote') || role.includes('SK'))) return;
                // Keep live income. noRemote already blocks new spawns; killing
                // miners/haulers emptied pads for 1500 ticks (miss20).
                if (role === 'remoteHarvester' || role === 'remoteHauler') return;
                creep.suicide();
            });
    }

    handleNoRemote() {
        if (this.room.memory.noRemote && this.room.memory.noRemote <= Game.time) {
            log.a(`${roomLink(this.room.name)} has re-enabled remote spawning.`, 'ROOM MANAGER:');
            this.room.memory.noRemote = undefined;
        }
        if (this.room.memory.remotePenalty && this.room.memory.remotePenalty <= Game.time) {
            this.room.memory.remotePenalty = undefined;
        }
    }

    minionController(minion) {
        // Set only after repeated faults. Keeps the walk to a spawn ahead of
        // whatever call was throwing.
        if (minion.memory && minion.memory._faultRetire) return minion.recycleCreep();

        // Holds the creep until the terminal is loaded or the safe-mode
        // charge exists. Runs before the idle skip so the job cannot stall.
        if (minion.memory && minion.memory.breachLoad && breachEvac.driveLoad(minion)) return;
        if (minion.memory && minion.memory.evacLoad && evacuate.driveLoad(minion)) return;
        if (minion.memory && minion.memory.safeModeJob && safeModeStock.drive(minion)) return;

        // Full room: remote miners and haulers drop a haul that is still
        // outside and sit. Breach, safe-mode, and nuke flee already returned.
        if (lowPower.parkCreep(minion)) return;

        // Parked economy creeps already skip their role via the idle getter.
        // Once they have stepped off the road, skip that getter on most ticks.
        // Combat, claim, and injured creeps are not eligible.
        if (scheduler.economyIdleSkip(minion)) return;

        // Disable notifications if not already disabled
        if (minion.ticksToLive < 1499 && !minion.memory.notifyDisabled) {
            minion.notifyWhenAttacked(false);
            minion.memory.notifyDisabled = true;
        }

        const parked = minion.memory.onContainer || minion.memory.inPlace;
        // Paired trucks run even when parked, so a bad pair is released.
        if ((!parked || minion.memory.trailer) && minion.towTruck()) return;

        if (shouldRecycleUnguardedSkCreep(minion)) return minion.recycleCreep();

        // Idle-reuse preemption: a reused remote builder already in its
        // assigned work room with usable energy stays and spends that
        // energy there instead of walking to the queued room. Partial
        // energy counts - the role builds/repairs on any carry in the
        // work room. Clear the reuse walk (and a stale recycling flag
        // from donor registration) so the role runs below.
        const reuseHere = minion.room && minion.room.name;
        const reuseSiteRoom = (minion.memory.sitePos && minion.memory.sitePos.roomName) || '';
        const reuseAtWorkEarly = !!minion.memory._reuseTo && reuseHere
            && minion.store && minion.store.energy > 0
            && (minion.memory.destination === reuseHere
                || (minion.memory.other && minion.memory.other.roadRoom === reuseHere)
                || (minion.memory.constructionSite && reuseSiteRoom === reuseHere)
                || minion.memory._reuseWorkRoom === reuseHere);
        if (reuseAtWorkEarly) {
            delete minion.memory._reuseTo;
            delete minion.memory._reuseWorkRoom;
            if (minion.memory.recycling) minion.memory.recycling = undefined;
            if ((minion.memory.role === 'remoteBuilder' || minion.memory.role === 'roadBuilder')
                && minion.memory.destination !== reuseHere
                && ((minion.memory.other && minion.memory.other.roadRoom === reuseHere)
                    || (minion.memory.constructionSite && reuseSiteRoom === reuseHere)
                    || minion.memory._reuseWorkRoom === reuseHere)) {
                minion.memory.destination = reuseHere;
            }
        }

        // Return if idle (unless reuse preemption kept this creep on its work-room job)
        if (minion.idle && !reuseAtWorkEarly) return;

        // Track Threat — parked remotes skip; haulers still scan the room.
        if (!parked) DiplomacyControl.trackThreat(minion);

        // Handle edge cases (border or nuke flee)
        if (minion.memory.fleeNukeTime && minion.fleeNukeRoom()) {
            return;
        }

        // Border
        if (minion.borderCheck()) return;

        // Report intel if outside owned rooms — one creep per room per tick.
        // `!cached` used to send every creep in the room through the preamble
        // while heavy intel waited on the one-slot gate.
        const ownedHere = (typeof MY_ROOM_SET !== 'undefined' && MY_ROOM_SET)
            ? MY_ROOM_SET.has(minion.room.name)
            : MY_ROOMS.includes(minion.room.name);
        if (!ownedHere && minion.room._intelCreepTick !== Game.time) {
            minion.room._intelCreepTick = Game.time;
            if (scheduler.remoteIntelDue(minion.room, INTEL[minion.room.name], Game.time)) {
                minion.room.invaderCheck();
                minion.room.cacheRoomIntel();
            }
        }

        // If no role, restore from the spawn name when we can; otherwise recycle
        if (!minion.ensureCreepRole()) return minion.recycleCreep();

        // If we're fleeing, continue only while the threat is still real.
        if (minion.memory.runCooldown && Game.time < minion.memory.runCooldown) {
            if (minion.fleeHome(true)) return;
        }

        // If being recycled do that
        if (minion.memory.recycling) return minion.recycleCreep();

        // Idle reuse hands this creep a job in another room. Walk there before
        // the role hauls whatever room it is standing in.
        // A reused remote builder already working its room with energy stays
        // there. Walking it to the queued room dropped its carried energy.
        // Partial energy counts, and a live site in this room is the job
        // even if destination was overwritten by the reuse handoff.
        const reuseRoom = minion.memory._reuseTo;
        const reuseSiteRoomLater = (minion.memory.sitePos && minion.memory.sitePos.roomName) || '';
        const reuseAtWork = !!reuseRoom && minion.room
            && (minion.memory.destination === minion.room.name
                || (minion.memory.other && minion.memory.other.roadRoom === minion.room.name)
                || (minion.memory.constructionSite && reuseSiteRoomLater === minion.room.name)
                || minion.memory._reuseWorkRoom === minion.room.name)
            && minion.store && minion.store.energy > 0;
        if (reuseAtWork) {
            delete minion.memory._reuseTo;
            delete minion.memory._reuseWorkRoom;
            if (minion.memory.recycling) minion.memory.recycling = undefined;
            if ((minion.memory.role === 'remoteBuilder' || minion.memory.role === 'roadBuilder')
                && minion.memory.destination !== minion.room.name) {
                minion.memory.destination = minion.room.name;
            }
        } else if (reuseRoom) {
            if (minion.room.name !== reuseRoom) {
                minion.shibMove(new RoomPosition(25, 25, reuseRoom), {range: 23});
                return;
            }
            delete minion.memory._reuseTo;
        }

        const roleName = minion.memory.role === 'roadBuilder' ? 'remoteBuilder' : minion.memory.role;
        const Role = loadRole(roleName);
        if (!Role) return;

        const tRole = Game.cpu.getUsed();
        new Role(minion);
        const roleSpent = Game.cpu.getUsed() - tRole;
        if (typeof noteRoleCpu === 'function') {
            noteRoleCpu(roleName, roleSpent, minion.room && minion.room.name);
        }
        if (typeof noteRemoteCreepCpu === 'function') noteRemoteCreepCpu(minion, roleSpent);
    }
}

profiler.registerClass(Colony, 'Colony');
module.exports = Colony;
