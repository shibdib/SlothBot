/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */

const colony = require('main.colony');
const highCommand = require('module.highCommand');
const segments = require('module.segmentManager');
const power = require('module.powerManager');
const spawning = require('module.creepSpawning');
const ExpansionControl = require('module.expansion');
const DiplomacyControl = require('module.diplomacy');
const HudControl = require('module.hud');
const DefenseVisualizer = require('module.defenseVisualizer');
const StateManager = require('module.stateManager');
const energyTracker = require('module.energyTracker');
const energyLedger = require('module.energyLedger');
const profiler = require('tools.profiler');
const cpuWatch = require('module.cpuWatch');
const {sortCreepsForMovement} = require('pathTraffic');
const {stripLegacyShibMemory} = require('pathUtils');
const planner = require('module.roomPlanner');
const {refreshColonyProfiles} = require('module.colonyProfile');
const season = require('module.season');
const scheduler = require('module.scheduler');
const periodicJobs = require('module.periodicJobs');
const creepFault = require('module.creepFault');
const militaryBudget = require('militaryBudget');
let tickTracker = {};

function rollEnergyExpense(kind, prevGlobal, leftoverMemoryKey) {
    const bag = (global.ENERGY_EXPENSE && global.ENERGY_EXPENSE[kind]) || {};
    global[prevGlobal] = bag;
    if (!global.ENERGY_EXPENSE) global.ENERGY_EXPENSE = {};
    global.ENERGY_EXPENSE[kind] = {};
    if (leftoverMemoryKey && Memory[leftoverMemoryKey] !== undefined) delete Memory[leftoverMemoryKey];
}

class World {
    constructor() {
        global.world = this;
        // Group creeps once per tick to save CPU. Restore role/colony first so
        // wiped memory does not dump economy creeps into the military loop.
        this.militaryCreeps = [];
        this.colonyCreeps = {};
        this.allCreeps = [];
        const rolesToLoad = {longbowSquad: true};
        militaryBudget.beginTick();
        for (const name in Game.creeps) {
            const creep = Game.creeps[name];
            this.allCreeps.push(creep);
            if (creep.ensureCreepRole) creep.ensureCreepRole();
            const roleName = creep.memory && (creep.memory.role === 'roadBuilder' ? 'remoteBuilder' : creep.memory.role);
            if (roleName) rolesToLoad[roleName] = true;
            if (roleName === 'longbowSquad') militaryBudget.noteSquad(creep.memory);
            if (creep.memory.military || !creep.memory.colony) {
                this.militaryCreeps.push(creep);
            } else {
                const colonyName = creep.memory.colony;
                if (!this.colonyCreeps[colonyName]) this.colonyCreeps[colonyName] = [];
                this.colonyCreeps[colonyName].push(creep);
            }
        }
        // Compile before colony work. A timeout mid-require sticks that module
        // for the rest of the global; loadRole swallows that instead of throwing.
        for (const roleName in rolesToLoad) loadRole(roleName);
        cpuWatch.mark('roles');

        // General housekeeping
        this.houseKeeping();
        cpuWatch.mark('house');

        // Manage segments. Marked on its own so an energy-tracker spike is not
        // the segment load that runs just before it.
        this.segmentManager();
        cpuWatch.mark('seg');

        // Accumulate per-tick energy events (owned rooms + visible remotes).
        // Must run before stateManager, which snapshots the rolling averages.
        energyTracker.runAll();
        cpuWatch.mark('et');

        // Exact energy ledger (instrumentation only). Samples every 20 ticks
        // and never throws; reads the same pre-roll expense bags as the tracker.
        // Both ledgers are timed as jobs ('ledger', 'rledger') so their periodic
        // spikes reach the completed-tick record and the spike ring.
        // The job tags feed the completed-tick record and the spike ring in cpuWatch,
        // which keeps a moderate periodic spike regardless of the notify cooldown.
        cpuWatch.noteHotPhase('ledger', null, () => energyLedger.run());
        cpuWatch.mark('ledger');
        try {
            cpuWatch.noteHotPhase('rledger', null, () => require('module.remoteLedger').run());
        } catch (e) { /* stage b is optional */
        }
        cpuWatch.mark('rledger');

        // Terminal/renewal/nuke/factory energy sinks live on the heap. Snapshot last
        // tick's bag for this tick's spare calc, then start a fresh bag.
        rollEnergyExpense('terminal', 'prevTickTerminalEnergyExpense', 'terminalEnergyExpense');
        rollEnergyExpense('renewal', 'prevTickRenewalEnergyExpense', 'renewalEnergyExpense');
        rollEnergyExpense('nuke', 'prevTickNukeEnergyExpense', 'nukeEnergyExpense');
        rollEnergyExpense('factory', 'prevTickFactoryEnergyExpense', 'factoryEnergyExpense');
        rollEnergyExpense('power', 'prevTickPowerEnergyExpense');
        rollEnergyExpense('boost', 'prevTickBoostEnergyExpense');
        // Creep write-offs are one bump per death. Without the roll the bag
        // summed every death since the last global reset and read as a
        // per-tick expense (warBudget -300k, siegeLimit 0).
        rollEnergyExpense('attrition', 'prevTickAttritionEnergyExpense');

        // Season 11 Thorium/reactor pipeline (no-op off shardSeason).
        season.run();

        // Owned-room roles (core / frontier / launch) before energy and terminals.
        refreshColonyProfiles();
        cpuWatch.mark('prof');

        // Manage room states
        this.stateManager();
        cpuWatch.mark('state');

        // Idle operators park before colony movement so they do not
        // step onto tiles haulers already reserved this tick.
        this.parkIdlePowerCreeps();

        // Manage rooms
        this.colonyManager();
        cpuWatch.mark('colonies', this._unmarkedColonyCount ? String(this._unmarkedColonyCount) : null, this._unmarkedColonyCpu || 0);

        // Manage military creeps
        this.militaryCreepManager();
        cpuWatch.mark('military');
        militaryBudget.notePhase();

        // Manage Power Creeps
        this.powerCreepManager();
        cpuWatch.mark('power');

        // Visuals last one tick. Always enter the HUD so room dashboards and
        // cached map layers can paint; heavy rebuilds throttle themselves.
        {
            const sinceReset = global.ticksSinceLastGlobalReset ? global.ticksSinceLastGlobalReset() : 99;
            if (sinceReset > 5) {
                this.hudManager();
            }
        }
        cpuWatch.mark('hud');

        // Handle room building
        if (!global.ticksSinceLastGlobalReset || global.ticksSinceLastGlobalReset() > 5) this.constructionController();
        cpuWatch.mark('planner');

        // Global Queue (Every 10 Ticks)
        {
            const sinceReset = global.ticksSinceLastGlobalReset ? global.ticksSinceLastGlobalReset() : 99;
            if (sinceReset > 5 && (tickTracker['globalQueue'] || 0) + 10 < Game.time) {
                this.globalQueue();
                tickTracker['globalQueue'] = Game.time;
            }
        }

        // High Command
        this.highCommand();
        cpuWatch.mark('hc');

        // Expansion Manager
        {
            const sinceReset = global.ticksSinceLastGlobalReset ? global.ticksSinceLastGlobalReset() : 99;
            if (sinceReset > 100 && (tickTracker['expansionManager'] || 0) + 100 < Game.time) {
                cpuWatch.mark('expand');
                this.expansionManager();
                tickTracker['expansionManager'] = Game.time;
            }
        }

        // Rolling tick CPU for expansion / new-op gating (after colonies + military).
        try {
            require('hcReadiness').noteTickCpu();
        } catch (e) { /* ignore */
        }

        // Spawn/power/terminal bags for this tick are full. Fold into the hourly
        // digest after the economy has actually spent.
        try {
            energyTracker.finishTick();
        } catch (e) {
            log.e(`energyTracker.finishTick failed: ${e && e.message || e}`);
            if (e && e.stack) log.d(e.stack);
        }
    }

    houseKeeping() {
        stripLegacyShibMemory();
        // Timing
        if (Memory.tickCooldowns !== undefined) delete Memory.tickCooldowns;

        // Silence alerts in slices. One Object.values(Game.structures) pass
        // every 2500 ticks was a 20–40 CPU house spike on a 26-room empire.
        {
            const structures = Game.structures;
            const ids = Object.keys(structures);
            const n = ids.length;
            if (n) {
                const slice = Math.max(1, Math.ceil(n / 50));
                const start = (Game.time % 50) * slice;
                const end = Math.min(n, start + slice);
                for (let i = start; i < end; i++) {
                    const building = structures[ids[i]];
                    if (building && building.notifyWhenAttacked) building.notifyWhenAttacked(false);
                }
            }
        }

        // One owned room per tick. A full pass every 20 ticks lined up with
        // the other periodic work. Mineral type does not change; a new room
        // still gets a full pass because the count no longer matches.
        if (MY_MINERALS.roomCount !== MY_ROOMS.length) {
            MY_ROOMS.forEach(function (r) {
                const room = Game.rooms[r];
                if (room && room.level >= 6) {
                    const mineral = room.mineral;
                    if (mineral && !MY_MINERALS[mineral.mineralType]) {
                        MY_MINERALS[mineral.mineralType] = true;
                    }
                }
            });
            MY_MINERALS.roomCount = MY_ROOMS.length;
        } else if (MY_ROOMS.length) {
            const room = Game.rooms[MY_ROOMS[Game.time % MY_ROOMS.length]];
            if (room && room.level >= 6) {
                const mineral = room.mineral;
                if (mineral && !MY_MINERALS[mineral.mineralType]) {
                    MY_MINERALS[mineral.mineralType] = true;
                }
            }
        }

        // Diplomacy Manager — run every tick so FRIENDLIES / THREATS / ENEMIES are current immediately after reset.
        const tDip = Game.cpu.getUsed();
        new DiplomacyControl().run();
        const dipSpent = Game.cpu.getUsed() - tDip;
        if (typeof noteHot === 'function') noteHot('dip', 'world', dipSpent);
    }

    hudManager() {
        try {
            new HudControl().run();
        } catch (e) {
            log.e(`HUD: ${e && e.message || e}`);
            if (e && e.stack) log.d(e.stack);
        }
        try {
            new DefenseVisualizer().run();
        } catch (e) {
            log.e(`DefenseViz: ${e && e.message || e}`);
            if (e && e.stack) log.d(e.stack);
        }
    }

    stateManager() {
        new StateManager().run();
    }

    highCommand() {
        highCommand.highCommand();
    }

    constructionController() {
        const bootstrap = ownedRoomNeedsHubBootstrap();
        // Room planner is CPU-heavy; defer during post-reset danger window — except when
        // an owned room still needs a hub (new claims must not wait 150 ticks).
        if (global.isPostResetDangerWindow && global.isPostResetDangerWindow() && !bootstrap) return;

        // Colony already spent the bulk of the tick. A new claim still plans
        // every tick. Otherwise the period is 5, 10, or 20 from the scheduler:
        // 10 once this tick is past 90% of the account limit, 20 when it is
        // already over the limit or the bucket is under 5000.
        const layoutRun = typeof Memory !== 'undefined' && Memory.constructionCheck;
        if (!bootstrap && !layoutRun) {
            const used = Game.cpu.getUsed();
            const limit = Game.cpu.limit || 20;
            const bucket = Game.cpu.bucket != null ? Game.cpu.bucket : 10000;
            const period = scheduler.plannerPeriod(used, limit, bucket, false);
            if (!period) return;
            if (!require('module.tickSchedule').isPlanner(Game.time, period)) return;
        } else if (!layoutRun && !periodicJobs.tickOpen()) return;
        cpuWatch.noteHotPhase('planner', null, () => planner.buildRoom());
    }

    expansionManager() {
        new ExpansionControl().run();
    }

    globalQueue() {
        spawning.globalCreepQueue();
    }

    parkIdlePowerCreeps() {
        const pcs = Game.powerCreeps;
        for (const name in pcs) {
            const pc = pcs[name];
            if (!pc || !pc.my || !pc.ticksToLive) continue;
            try {
                if (pc.idle) { /* getter parks off bunker traffic */
                }
            } catch (e) { /* park is best-effort */
            }
        }
    }

    powerCreepManager() {
        power.powerControl();
    }

    segmentManager() {
        segments.init();
    }

    militaryCreepManager() {
        const creeps = sortCreepsForMovement(this.militaryCreeps);
        if (Game.time % 50 === 17) creepFault.prune(Game.creeps);

        for (const creep of creeps) {
            if (creepFault.parked(creep.name, Game.time)) continue;
            try {
                minionController(creep);
                creepFault.noteOk(creep.name);
            } catch (e) {
                this.handleCreepError(creep, e);
            }
        }
    }

    colonyManager() {
        // Rotate, don't shuffle. The remote/misc spawn gate (0.85*limit) skips
        // rooms that run after the tick is already hot; a fixed rotation gives
        // each room a turn at the front. shuffle() rebuilt a new order every tick.
        const rooms = scheduler.rotatedNames(MY_ROOMS);
        spawning.resolvePendingAssignments();
        try {
            require('spawnCounts').primeCreepCounts();
        } catch (e) { /* counts fill on first getCreepCount */
        }
        // Rooms under the per-room mark threshold. Reported as cols so the
        // phase is their sum, not whatever cheap rooms happened to run last.
        let unmarked = 0;
        let unmarkedCount = 0;

        for (const roomName of rooms) {
            const room = Game.rooms[roomName];
            if (!room) {
                global.MY_ROOMS = global.MY_ROOMS.filter((r) => r !== roomName);
                global.MY_ROOM_SET = new Set(global.MY_ROOMS);
                continue;
            }

            try {
                // invaderCheck runs inside Colony.defenseController — avoid duplicate creep scans here
                const t0 = Game.cpu.getUsed();
                const intel = INTEL[roomName];
                const now = Game.time;
                if (scheduler.ownedIntelDue(roomName, intel, now, CREEP_LIFE_TIME)) {
                    room.cacheRoomIntel();
                }
                new colony(room, this.colonyCreeps[roomName] || []);
                const spent = Game.cpu.getUsed() - t0;
                if (spent >= 8) {
                    const bits = [];
                    const add = (label, value) => {
                        if (value >= 5) bits.push(label + value.toFixed(0));
                    };
                    add('c', room._colonyCreepsCpu || 0);
                    if ((room._colonyCreepCount || 0) >= 8) bits.push('n' + room._colonyCreepCount);
                    add('sp', room._colonySpawnCpu || 0);
                    add('es', room._colonySpawnEssCpu || 0);
                    add('mq', room._colonySpawnMiscCpu || 0);
                    add('rq', room._colonySpawnRemoteCpu || 0);
                    add('df', room._colonyDefenseCpu || 0);
                    add('ob', room._colonyObsCpu || 0);
                    add('tm', room._colonyTermCpu || 0);
                    add('lb', room._colonyLabCpu || 0);
                    add('fc', room._colonyFacCpu || 0);
                    add('lk', room._colonyLinkCpu || 0);
                    const detail = bits.length ? `${roomName} ${bits.join(' ')}` : roomName;
                    cpuWatch.mark('colony', detail, spent);
                } else {
                    unmarked += spent;
                    unmarkedCount++;
                }
            } catch (e) {
                log.e(`Colony Module error in ${roomLink(roomName)}: ${e && e.message || e}`);
                if (e && e.stack) log.d(e.stack);
            }
        }
        this._unmarkedColonyCpu = unmarked;
        this._unmarkedColonyCount = unmarkedCount;
    }

    handleCreepError(creep, error) {
        // Same park as colony creeps. The old military path waited for 50
        // throws and then suicided; each throw is a stack capture on a hot tick.
        creepFault.handleCreepFault(creep, error);
    }
}

profiler.registerClass(World, 'World');
module.exports = World;

function ownedRoomNeedsHubBootstrap() {
    // Unloaded plan segments look like "no hub" and would bypass plannerPeriod
    // every tick until the store is ready, re-entering the orchestrator for
    // a skip. Wait for the load; period ticks still visit and no-op.
    try {
        if (require('planStore').anyNotReady()) return false;
        if (require('snapStore').anyNotReady()) return false;
    } catch (e) { /* store optional */
    }
    const names = global.MY_ROOMS || [];
    let hasHubFn;
    try {
        hasHubFn = require('planDoc').hasHub;
    } catch (e) {
        hasHubFn = null;
    }
    for (let i = 0; i < names.length; i++) {
        const room = Game.rooms[names[i]];
        if (!room || !room.controller || !room.controller.my) continue;
        const hub = hasHubFn
            ? hasHubFn(room)
            : !!(room.memory.bunkerHub && room.memory.bunkerHub.x);
        if (!hub) return true;
    }
    return false;
}

function minionController(minion) {
    if (minion.memory && minion.memory._faultRetire) return minion.recycleCreep();
    // Disable notifications
    if (minion.ticksToLive < 1499 && !minion.memory.notifyDisabled) {
        minion.notifyWhenAttacked(false);
        minion.memory.notifyDisabled = true;
    }
    // Handle idle
    if (minion.idle) {
        return;
    }
    // Track Threat
    DiplomacyControl.trackThreat(minion);
    // Handle edge cases
    if (minion.memory.fleeNukeTime && minion.fleeNukeRoom()) {
        return;
    }
    // Border
    if (minion.borderCheck()) return;
    // Report intel if outside owned rooms — one creep per room per tick.
    // Non-threat refreshes share the empire intel budget. Live hostiles and
    // a missing cache still run immediately.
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
    // Run role
    if (!minion.ensureCreepRole()) return minion.recycleCreep();

    // If being recycled do that
    if (minion.memory.recycling) return minion.recycleCreep();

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
