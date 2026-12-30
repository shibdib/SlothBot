/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Planner tick orchestrator — sole tick + sole placement path (Chunk 9).
 *
 * Owns empire scheduling: work queues, per-room phases, throttle, bootstrap.
 * Always used by module.roomPlanner.buildRoom (planBuild removed).
 *
 * All owned-room layout placement goes through plan* act + planSiteBudget.
 * Placement is plan* + siteBudget only (A5: no emergency layout placers).
 *
 * Memory.planner: shadow / pause only (see planFlag). Geometry still lives
 * in planExtensions / templates / planRoads / planRamparts helpers.
 */

const planState = require('planState');
const tickTracker = planState.tickTracker;
const beginPlannerCpu = planState.beginPlannerCpu;
const endPlannerCpu = planState.endPlannerCpu || function () {};
const enterPlannerUnit = planState.enterPlannerUnit || function () {};
const plannerShouldStop = planState.plannerShouldStop;
const noteExtensionWork = planState.noteExtensionWork;
const getResume = planState.getResume || function () {};
const setResume = planState.setResume || function () {};
const clearResume = planState.clearResume || function () {};
const plannerTickBudgetExhausted = planState.plannerTickBudgetExhausted || function () { return false; };
const constructionLayoutRun = planState.constructionLayoutRun || function () { return false; };
const {isColonyEarlyRush} = require('bodyHelpers');
const {listVisibleOwnedRooms} = require('planUtils');
const {isTempleRoom, templeRclCap, templeSafeModeReady} = require('temple');

const {computeLayoutPending} = require('planLayout');

const {
    getTowerDeficit,
    processTowerLayoutResetQueue,
} = require('planAnchors');

// Wave D: pure signals from geom facades
const {needsOwnedRoadWork} = require('planGeomRoads');
// planRoads / planRamparts loaded lazily in phases to avoid circular requires
const geomExtensions = require('planGeomExtensions');
const {
    getExtensionDeficit,
    DYNAMIC_ACCESS_REPAIR_INTERVAL,
    wantsPlannedSpecials,
} = geomExtensions;

const {
    isPlannerEnabled,
    isPlannerShadow,
    isPlannerEmpire,
    getPlannerConfig,
} = require('planFlag');
const planDoc = require('planDoc');
const ensurePlan = planDoc.ensurePlan;
const ensurePlansForOwnedRooms = planDoc.ensurePlansForOwnedRooms;
const getPlan = planDoc.getPlan;
const hasHub = planDoc.hasHub;
const planRevisionKey = planDoc.planRevisionKey || function (plan) {
    if (!plan) return '';
    const hub = plan.anchors && plan.anchors.hub;
    return (plan.mode || '') + '|' + (hub ? hub.x + ',' + hub.y : '');
};
const siteBudget = require('planSiteBudget');
const anchors = require('planAnchors');
const actors = require('planActors');
const extLayer = require('planExtensions');
const coreLayer = require('planCore');
const economyLayer = require('planEconomy');

/**
 * Capacity bootstrap signal (see planGeomExtensions.capacityBootstrapPending).
 * Looked up on the module object so a facade without it reads as "not pending"
 * instead of throwing.
 * @param {Room} room
 * @returns {boolean}
 */
function capacityBootstrapPending(room) {
    return typeof geomExtensions.capacityBootstrapPending === 'function'
        ? !!geomExtensions.capacityBootstrapPending(room)
        : false;
}

/** Empire-level room selection queues (highest first). */
const QUEUE = {
    HUB_BOOTSTRAP: 'hub_bootstrap',
    SPAWN_SITE: 'spawn_site',
    SOFT_LAYOUT: 'soft_layout',
    EARLY_RUSH: 'early_rush',
    STEADY: 'steady',
};

/** Ordered phases within a selected room (and globals before selection). */
const PHASE = {
    GLOBAL_PERIMETER: 'global_perimeter',
    GLOBAL_ROADS: 'global_roads',
    TOWER_RESET_QUEUE: 'tower_reset_queue',
    PLAN_SYNC: 'plan_sync',
    HUB: 'hub',
    ANCHORS: 'anchors',
    TOWERS: 'towers',
    SPAWN: 'spawn',
    EXTENSIONS: 'extensions',
    CORE: 'core',
    SPECIALS: 'specials',
    LAYOUT: 'layout',
    ECONOMY: 'economy',
    AUXILIARY: 'auxiliary',
    RAMPARTS: 'ramparts',
    ROADS: 'roads',
    REBUILD: 'rebuild',
};

/** @type {object|null} */
let lastTickReport = null;

function hasBunkerHub(room) {
    if (!room) return false;
    if (room._hasHubTick === Game.time) return !!room._hasHub;
    let ok = false;
    try {
        ok = hasHub(room);
    } catch (e) {
        ok = !!(room.memory.bunkerHub
            && typeof room.memory.bunkerHub.x === 'number'
            && typeof room.memory.bunkerHub.y === 'number');
    }
    room._hasHub = ok;
    room._hasHubTick = Game.time;
    return ok;
}

/**
 * Hub-phase memo fingerprint. Covers the inputs planAnchors reads for a bunker
 * room: controller level, plan mode + hub anchor + authority, legacy bunkerHub /
 * dynamicLayout memory, and spawn/storage/terminal presence. Roads and sites
 * are not layout inputs. The collar moves with storage and terminal.
 * plan.meta.lastSyncTick is left out on purpose: ensurePlan rewrites it on every
 * sync, so including it would never match.
 */
const HUB_MEMO_MEMORY_FIELDS = ['dynamicLayout', 'bunkerHub'];
// Memo ceiling: even an unchanged room is resynced after this many ticks.
const HUB_MEMO_MAX_TICKS = 1500;

function hubMemoFingerprint(room) {
    const mem = room.memory || {};
    const plan = getPlan(room);
    const hub = plan && plan.anchors ? plan.anchors.hub : null;
    const parts = [
        room.controller ? room.controller.level : 0,
        plan ? plan.mode : '-',
        plan && plan.meta ? plan.meta.authority : '-',
        hub ? hub.x + ',' + hub.y : '-',
        room.spawns ? room.spawns.length : 0,
        room.storage ? 1 : 0,
        room.terminal ? 1 : 0,
        isTempleRoom(room) ? 1 : 0,
    ];
    for (let i = 0; i < HUB_MEMO_MEMORY_FIELDS.length; i++) {
        const v = mem[HUB_MEMO_MEMORY_FIELDS[i]];
        parts.push(v && typeof v === 'object' ? v.x + ',' + v.y : (v ? 1 : 0));
    }
    return parts.join('|');
}

/**
 * Heap-only memo (global, keyed by room name). A global reset has no entry,
 * so the first visit after it recomputes once.
 * Why this is safe: syncAnchorsToPlan (plan resync) and
 * maybePromoteUnfitStampToDynamic are deterministic over plan, terrain and
 * room.memory dynamicLayout/bunkerHub for unchanged inputs; promote only logs.
 * ensureCoreHub is NOT memoized here: its cooldown and branches run live.
 */
function hubSyncMemoStore() {
    if (!global._hubSyncMemo) global._hubSyncMemo = {};
    return global._hubSyncMemo;
}

/** True when the last sync for this room used the same fingerprint and is under the ceiling. */
function hubSyncMemoFresh(room) {
    const memo = hubSyncMemoStore()[room.name];
    if (!memo) return false;
    if (Game.time - memo.tick >= HUB_MEMO_MAX_TICKS) return false;
    return memo.fp === hubMemoFingerprint(room);
}

/** Record the fingerprint after a successful sync (post-state, so the next visit matches). */
function noteHubSync(room) {
    hubSyncMemoStore()[room.name] = {fp: hubMemoFingerprint(room), tick: Game.time};
}

function needsOwnSpawn(room) {
    return !!(room.controller && room.controller.my && hasBunkerHub(room) && !(room.spawns && room.spawns.length));
}

function needsSpawnSite(room) {
    if (room && room._needsSpawnSiteTick === Game.time) return !!room._needsSpawnSite;
    const result = !!(needsOwnSpawn(room) && !room.constructionSites.some(s => s.structureType === STRUCTURE_SPAWN));
    if (room) {
        room._needsSpawnSite = result;
        room._needsSpawnSiteTick = Game.time;
    }
    return result;
}

/**
 * Round-robin pick. Prefer sequential from tickTracker.lastRoom so every-other-tick
 * throttle cannot permanently skip half the list (Game.time % n with even n only
 * hits even/odd indices on work ticks).
 * @param {Room[]} list
 * @param {{sequential?: boolean}} [opts]
 */
function pickRoundRobin(list, opts) {
    if (!list.length) return null;
    const sequential = !opts || opts.sequential !== false;
    if (sequential && typeof tickTracker !== 'undefined' && tickTracker.lastRoom) {
        const lastIndex = list.findIndex(r => r.name === tickTracker.lastRoom);
        return list[(lastIndex + 1) % list.length] || list[0];
    }
    return list[Game.time % list.length];
}

function getVisibleOwnedRooms() {
    return listVisibleOwnedRooms();
}

/**
 * Missing source/controller containers that economy should place.
 * Still true after storage exists — RCL4+ often builds storage first while the
 * controller container never got a site slot under extension forceLayout.
 * Cheap checks only — no pathfinding.
 * @param {Room} room
 * @returns {boolean}
 */
function needsEarlyEconomy(room) {
    if (!room || !room.controller || !room.controller.my) return false;
    if (!(room.spawns && room.spawns.length)) return false;
    // Tick cache — classify queues call this for every owned room each pick.
    if (room._needsEarlyEcoTick === Game.time) return !!room._needsEarlyEco;
    const level = room.controller.level;
    let result = false;
    try {
        const {
            resolveSourceContainer,
            hasSourceContainerSite,
            resolveControllerContainer,
            hasControllerContainerSite,
            shouldSkipControllerContainer,
            sourceNeedsHarvestPad,
        } = require('planUtils');

        if (level >= 2 && level < 8 && !shouldSkipControllerContainer(room)) {
            if (!resolveControllerContainer(room, false) && !hasControllerContainerSite(room)) {
                result = true;
            }
        }
        if (!result && level >= 2) {
            const sources = room.sources || [];
            for (let i = 0; i < sources.length; i++) {
                const s = sources[i];
                if (!sourceNeedsHarvestPad(s, room)) continue;
                if (!resolveSourceContainer(s, room, false) && !hasSourceContainerSite(s)) {
                    result = true;
                    break;
                }
            }
        }
    } catch (e) {
        result = false;
    }
    room._needsEarlyEco = result;
    room._needsEarlyEcoTick = Game.time;
    return result;
}

/**
 * Soft-layout work: towers/extensions OR critical core/economy that used to sit
 * forever in STEADY while other rooms' extension deficits monopolized SOFT_LAYOUT.
 * @param {{
 *   towerDeficit: number,
 *   extensionDeficit: number,
 *   needsOwnSpawn: boolean,
 *   needsRoadWork: boolean,
 *   needsCriticalCore?: boolean,
 *   needsEarlyEconomy?: boolean,
 * }} c
 */
function isSoftLayoutWork(c) {
    // Roads intentionally excluded: ensureOwnedRoadsProgress is the live queue.
    // Room-phase only verifies the persisted desired set.
    return !!(c.towerDeficit > 0
        || c.extensionDeficit > 0
        || c.needsOwnSpawn
        || c.needsCriticalCore
        || c.needsEarlyEconomy
        || c.needsCapacityBootstrap);
}

/**
 * Classify work pressure for a room (diagnostics + queue membership).
 * @param {Room} room
 */
/** Per-room classify memo. Fingerprint-stable across ticks until the room changes. */
const classifyMemo = new Map();

const orchStats = {
    classifyCalls: 0,
    classifySkips: 0,
    dirtyMarks: 0,
    cleanSkips: 0,
    phaseRuns: 0,
    resumes: 0,
};

function resetOrchStats() {
    orchStats.classifyCalls = 0;
    orchStats.classifySkips = 0;
    orchStats.dirtyMarks = 0;
    orchStats.cleanSkips = 0;
    orchStats.phaseRuns = 0;
    orchStats.resumes = 0;
}

function resetDirtyIndex() {
    dirtyRooms.clear();
    for (const k in roomFp) delete roomFp[k];
}

function roomChangeFingerprint(room) {
    const c = room.controller;
    const plan = getPlan(room);
    const sites = room.constructionSites ? room.constructionSites.length : 0;
    const mem = room.memory || {};
    const rev = plan ? planRevisionKey(plan) : '';
    // Typed structure lists are already grouped; do not read room.structures
    // (that getter walks every structure and dirties unvisited rooms).
    return [
        c ? c.level : 0,
        sites,
        rev,
        mem.dynamicLayout ? 1 : 0,
        mem.temple === true ? 1 : 0, // same flag isTempleRoom reads
        mem.plannerForce ? 1 : 0,
        mem.rebuild && mem.rebuild.on ? 1 : 0,
        room.spawns ? room.spawns.length : 0,
        room.extensions ? room.extensions.length : 0,
        room.towers ? room.towers.length : 0,
        room.labs ? room.labs.length : 0,
        room.storage ? 1 : 0,
        room.terminal ? 1 : 0,
        room.factory ? 1 : 0,
        getForceRoom() || '',
    ].join('|');
}

const dirtyRooms = new Set();
const roomFp = Object.create(null);

function refreshDirtyIndex(rooms) {
    dirtyRooms.clear();
    if (constructionLayoutRun()) {
        for (let i = 0; i < rooms.length; i++) dirtyRooms.add(rooms[i].name);
        return;
    }
    for (let i = 0; i < rooms.length; i++) {
        const room = rooms[i];
        const fp = roomChangeFingerprint(room);
        const prev = roomFp[room.name];
        // First observation after a reset only seeds the fingerprint. Marking
        // every owned room dirty here re-solved finished plans for a full
        // empire pass (min-cut + layout) on every deploy/reset.
        if (prev === undefined) {
            roomFp[room.name] = fp;
        } else if (prev !== fp) {
            dirtyRooms.add(room.name);
            roomFp[room.name] = fp;
            orchStats.dirtyMarks++;
        }
        const c = classifyRoom(room);
        if (c.needsHub || c.needsSpawnSite || isSoftLayoutWork(c) || c.earlyRush) {
            dirtyRooms.add(room.name);
        }
        if (getResume(room.name, 'roomPhases')) dirtyRooms.add(room.name);
    }
}

function roomIsDirty(name) {
    if (constructionLayoutRun()) return true;
    return dirtyRooms.has(name);
}

function classifyRoom(room) {
    if (!room || !room.controller || !room.controller.my) {
        return {room: room && room.name, owned: false};
    }
    const fp = roomChangeFingerprint(room);
    const memo = classifyMemo.get(room.name);
    if (memo && memo.fp === fp && memo.room === room) {
        orchStats.classifySkips++;
        return memo.value;
    }
    orchStats.classifyCalls++;
    const hub = hasBunkerHub(room);
    const towerDeficit = hub ? getTowerDeficit(room) : 0;
    const extensionDeficit = hub && room.controller.level >= 2 ? getExtensionDeficit(room) : 0;
    const ownSpawn = needsOwnSpawn(room);
    const spawnSite = needsSpawnSite(room);
    const criticalCore = hub ? needsCriticalCore(room) : false;
    const earlyEconomy = hub ? needsEarlyEconomy(room) : false;
    const earlyRush = isColonyEarlyRush(room) && hub;
    const capBoot = hub ? capacityBootstrapPending(room) : false;

    const soft = {
        towerDeficit,
        extensionDeficit,
        needsOwnSpawn: ownSpawn,
        needsCriticalCore: criticalCore,
        needsEarlyEconomy: earlyEconomy,
        needsCapacityBootstrap: capBoot,
    };

    let queue = QUEUE.STEADY;
    if (!hub) queue = QUEUE.HUB_BOOTSTRAP;
    else if (spawnSite) queue = QUEUE.SPAWN_SITE;
    else if (isSoftLayoutWork(soft)) queue = QUEUE.SOFT_LAYOUT;
    else if (earlyRush) queue = QUEUE.EARLY_RUSH;

    const value = {
        room: room.name,
        owned: true,
        temple: isTempleRoom(room),
        hasHub: hub,
        needsHub: !hub,
        needsSpawnSite: spawnSite,
        needsOwnSpawn: ownSpawn,
        towerDeficit,
        extensionDeficit,
        // Road work is debug-only; it is not read for queue membership.
        needsRoadWork: hub && typeof Memory !== 'undefined' && Memory.plannerDebug
            ? needsOwnedRoadWork(room)
            : undefined,
        needsCriticalCore: criticalCore,
        needsEarlyEconomy: earlyEconomy,
        earlyRush,
        queue,
        v2Enabled: true,
        placementPath: 'v2',
        shadow: isPlannerShadow(room),
        flagEnabled: isPlannerEnabled(room),
    };
    classifyMemo.set(room.name, {tick: Game.time, room, fp, value});
    return value;
}

/**
 * Build named queues for all visible owned rooms (same membership as V1 getNextRoom).
 */
function buildQueues(rooms) {
    const list = rooms || getVisibleOwnedRooms();
    const queues = {
        [QUEUE.HUB_BOOTSTRAP]: [],
        [QUEUE.SPAWN_SITE]: [],
        [QUEUE.SOFT_LAYOUT]: [],
        [QUEUE.EARLY_RUSH]: [],
        [QUEUE.STEADY]: [],
    };

    for (let i = 0; i < list.length; i++) {
        const room = list[i];
        const c = classifyRoom(room);
        if (!c.owned) continue;
        if (c.needsHub) {
            queues[QUEUE.HUB_BOOTSTRAP].push(room);
            continue;
        }
        if (c.needsSpawnSite) {
            queues[QUEUE.SPAWN_SITE].push(room);
            continue;
        }
        if (isSoftLayoutWork(c)) {
            queues[QUEUE.SOFT_LAYOUT].push(room);
            continue;
        }
        if (c.earlyRush) {
            queues[QUEUE.EARLY_RUSH].push(room);
            continue;
        }
        queues[QUEUE.STEADY].push(room);
    }
    return queues;
}

/**
 * Pick next room + which queue won (parity with planBuild.getNextRoom).
 * @returns {{room: Room, queue: string}|null}
 */
function pickNextRoom(rooms) {
    const list = rooms || getVisibleOwnedRooms();
    if (!list.length) return null;

    const queues = buildQueues(list);

    // All queues use sequential RR (lastRoom + 1). Game.time % n + throttle
    // (work every other tick) permanently skips half the rooms when n is even.
    if (queues[QUEUE.HUB_BOOTSTRAP].length) {
        return {room: pickRoundRobin(queues[QUEUE.HUB_BOOTSTRAP]), queue: QUEUE.HUB_BOOTSTRAP};
    }
    if (queues[QUEUE.SPAWN_SITE].length) {
        return {room: pickRoundRobin(queues[QUEUE.SPAWN_SITE]), queue: QUEUE.SPAWN_SITE};
    }
    if (queues[QUEUE.SOFT_LAYOUT].length) {
        return {room: pickRoundRobin(queues[QUEUE.SOFT_LAYOUT]), queue: QUEUE.SOFT_LAYOUT};
    }
    if (queues[QUEUE.EARLY_RUSH].length) {
        return {room: pickRoundRobin(queues[QUEUE.EARLY_RUSH]), queue: QUEUE.EARLY_RUSH};
    }

    return {room: pickRoundRobin(list), queue: QUEUE.STEADY};
}

function shouldRunAtAll() {
    const overallLastRun = tickTracker.lastTick || 0;
    return overallLastRun < Game.time;
}

function shouldRunLayout(lastRun) {
    return !lastRun.task || lastRun.task === 'auxiliary';
}

function shouldRunAuxiliary(lastRun) {
    return !lastRun.task || lastRun.task === 'layout';
}

const CRITICAL_PHASES = {
    [PHASE.SPAWN]: true,
    [PHASE.TOWERS]: true,
};
const WATCH_PHASES = {
    [PHASE.HUB]: true,
    [PHASE.ANCHORS]: true,
    [PHASE.RAMPARTS]: true,
    [PHASE.ROADS]: true,
    [PHASE.ECONOMY]: true,
    [PHASE.GLOBAL_PERIMETER]: true,
    [PHASE.GLOBAL_ROADS]: true,
};

function markPlannerPhase(label) {
    if (!WATCH_PHASES[label]) return;
    try {
        require('module.cpuWatch').mark('planner:' + label);
    } catch (e) { /* optional */
    }
}

function safeRun(label, fn, report, always) {
    if (report && report._phaseStep != null) {
        const i = report._phaseStep++;
        if (i < (report._startAt || 0)) return false;
        // Live tick budget applies to hub/bootstrap/critical phases too.
        // construction-direct ignores it so layouts stay deterministic.
        if (plannerTickBudgetExhausted()) {
            if (report.phases) report.phases.push({phase: label, ok: true, skipped: 'tick_budget'});
            report._yielded = true;
            report._resumeAt = i;
            return false;
        }
        report._resumeAt = i + 1;
    } else if (plannerTickBudgetExhausted()) {
        if (report && report.phases) report.phases.push({phase: label, ok: true, skipped: 'tick_budget'});
        return false;
    }
    if (plannerShouldStop(label) && !always && !CRITICAL_PHASES[label]) {
        if (report && report.phases) {
            report.phases.push({phase: label, ok: true, skipped: 'cpu'});
        }
        return false;
    }
    const t0 = typeof Game !== 'undefined' && Game.cpu && Game.cpu.getUsed
        ? Game.cpu.getUsed()
        : null;
    try {
        fn();
        if (label === PHASE.EXTENSIONS) noteExtensionWork();
        if (report && report.phases) {
            const entry = {phase: label, ok: true};
            if (t0 != null) {
                entry.cpu = Math.round((Game.cpu.getUsed() - t0) * 1000) / 1000;
            }
            report.phases.push(entry);
        }
        markPlannerPhase(label);
        return true;
    } catch (e) {
        if (typeof log !== 'undefined' && log.e) {
            log.e(`${label} failed: ${e && e.stack ? e.stack : e}`, 'PLANNER');
        }
        if (report && report.phases) {
            const entry = {
                phase: label,
                ok: false,
                error: (e && e.message) || String(e),
            };
            if (t0 != null) {
                entry.cpu = Math.round((Game.cpu.getUsed() - t0) * 1000) / 1000;
            }
            report.phases.push(entry);
        }
        markPlannerPhase(label);
        if (typeof Memory !== 'undefined') {
            Memory._plannerPhaseError = {
                tick: Game.time,
                phase: label,
                error: (e && e.message) || String(e),
                stack: e && e.stack ? String(e.stack).slice(0, 400) : undefined,
            };
        }
        return false;
    }
}

/**
 * Collapse place* return values to a number for lastRun diagnostics.
 * Objects use `.placed` when present; booleans → 0/1.
 * @param {*} value
 * @returns {number|*}
 */
function placedCount(value) {
    if (value == null) return 0;
    if (typeof value === 'number') return value;
    if (typeof value === 'boolean') return value ? 1 : 0;
    if (typeof value === 'object' && typeof value.placed === 'number') return value.placed;
    return value;
}

/** Memory key: force the next non-bootstrap room-turn onto this owned room (live canary). */
const FORCE_ROOM_KEY = 'plannerForceRoom';

/**
 * @param {string|null|undefined} roomName
 * @returns {string|null}
 */
function setForceRoom(roomName) {
    if (typeof Memory === 'undefined') return null;
    if (!roomName || typeof roomName !== 'string') {
        delete Memory[FORCE_ROOM_KEY];
        return null;
    }
    Memory[FORCE_ROOM_KEY] = roomName;
    return roomName;
}

function getForceRoom() {
    if (typeof Memory === 'undefined') return null;
    const name = Memory[FORCE_ROOM_KEY];
    return typeof name === 'string' && name.length ? name : null;
}

/**
 * Drop unspent soft holds for spawn/towers/extensions.
 * Must run after those layers place and BEFORE core/economy/roads — otherwise
 * reserved-but-unused extension slots starve storage/terminal (and then
 * roads/links which are gated on storage).
 * @param {Room} room
 */
function releaseLayoutSoftReserves(room) {
    siteBudget.release(room, 'spawn');
    siteBudget.release(room, 'towers');
    siteBudget.release(room, 'extensions');
}

/**
 * Missing storage/terminal stamps that unlock economy + roads.
 * When true, core runs before extensions so extension soft-reserves and batch
 * placement cannot monopolize the room site cap for days.
 * @param {Room} room
 * @returns {boolean}
 */
function needsCriticalCore(room) {
    if (!room || !room.controller || !room.controller.my) return false;
    if (room._needsCriticalCoreTick === Game.time) return !!room._needsCriticalCore;
    const level = room.controller.level;
    const sites = room.constructionSites || [];
    let result = false;
    if (level >= 4 && !room.storage) {
        if (!sites.some(s => s.structureType === STRUCTURE_STORAGE)) result = true;
    }
    if (!result && level >= 6 && !room.terminal) {
        if (!sites.some(s => s.structureType === STRUCTURE_TERMINAL)) result = true;
    }
    room._needsCriticalCore = result;
    room._needsCriticalCoreTick = Game.time;
    return result;
}

// Spread slots (same values as cpuSpread.js). Inlined because the planner must
// not depend on a lazy require that tests and boot ordering may not resolve.
const SPREAD_SLOTS = 4;
const PLANNER_ROADS_SLOT = 0;
// Ceiling for the no-spot extension memo. Real changes invalidate it sooner.
const NOSPOT_MAX_TICKS = 50;

/**
 * Global work that runs every orchestrator tick (not tied to the selected room).
 * Tower layout reset is intentionally NOT here — V1 only runs it after throttle.
 */
function runGlobalPhases(report) {
    if (plannerTickBudgetExhausted()) return;
    enterPlannerUnit('global.perimeter');
    safeRun(PHASE.GLOBAL_PERIMETER, () => {
        // Always siteBudget path (Phase 2 — no V1 ensure hybrid).
        require('planRamparts').ensureAllIncompletePerimeters();
    }, report);

    // Spread: roads run on their planner slot only, so they do not stack on the
    // same tick as the selected room's extension/hub work. Placement still runs
    // (at most a few ticks later); nothing is dropped.
    if (Game.time % SPREAD_SLOTS === PLANNER_ROADS_SLOT) {
        enterPlannerUnit('global.roads');
        safeRun(PHASE.GLOBAL_ROADS, () => {
            require('planRoads').ensureOwnedRoadsProgress();
        }, report);
    }
}

/**
 * Keep-lists for demolish gates. Heap-authoritative after snapStore loads;
 * capturing every owned room on the first planner tick after a reset walked
 * FIND_STRUCTURES / room.roads for the whole empire at once. Take them on
 * the room this tick actually plans. Rooms that already have a snapshot
 * are left alone so a rebuild cannot freeze newly built tiles as "original".
 */
function captureMissingLiveSnapshots(room) {
    if (!room || !room.memory) return;
    const mem = room.memory;
    try {
        const roads = require('planRoads');
        const anchorsMod = require('planAnchors');
        if (anchorsMod.rememberLiveTowers && !mem.liveTowerSnapshot) {
            anchorsMod.rememberLiveTowers(room);
        }
        if (roads.purgeInheritedRoadSnapshot) roads.purgeInheritedRoadSnapshot(room);
        if (!mem.liveRoadSnapshot) roads.rememberLiveRoads(room);
        if (require('snapStore').ready(room.name) && !mem.liveStructSnapshot) {
            const structs = [];
            const exts = [];
            const list = room.structures || [];
            for (let s = 0; s < list.length; s++) {
                const obj = list[s];
                if (!obj || !obj.pos || obj.structureType === 'road') continue;
                const owner = obj.owner && (obj.owner.username || obj.owner);
                if (owner && typeof MY_USERNAME !== 'undefined' && owner !== MY_USERNAME) continue;
                const key = obj.pos.x + ',' + obj.pos.y;
                structs.push((obj.structureType || obj.type) + '@' + key);
                if (obj.structureType === 'extension') exts.push(key);
            }
            mem.liveStructSnapshot = structs;
            mem.liveExtSnapshot = exts;
            room._builtKeep = null;
        }
    } catch (e) { /* road module optional during boot */ }
}

/**
 * Per-room phase pipeline — single V2 placement path (Chunk 9).
 * @param {Room} room
 * @param {object} lastRun tickTracker entry (mutated)
 * @param {{earlyRush?: boolean, queue?: string, forceLayout?: boolean}} ctx
 * @param {object} report
 */
function runRoomPhases(room, lastRun, ctx, report) {
    orchStats.phaseRuns++;
    captureMissingLiveSnapshots(room);
    const earlyRush = !!(ctx && ctx.earlyRush);
    report.room = report.room || room.name;
    if (!constructionLayoutRun()) {
        const saved = getResume(room.name, 'roomPhases');
        report._phaseStep = 0;
        report._startAt = saved && saved.next || 0;
        if (report._startAt) orchStats.resumes++;
    }
    const shadow = isPlannerShadow(room);
    report.v2Anchors = true;
    report.placementPath = 'v2';
    report.shadow = shadow;
    report.temple = isTempleRoom(room);
    report.templeCap = report.temple ? templeRclCap(room) : undefined;

    safeRun(PHASE.PLAN_SYNC, () => {
        ensurePlan(room, {resync: true});
    }, report);

    if (!hasBunkerHub(room)) {
        safeRun(PHASE.HUB, () => {
            anchors.ensureCoreHub(room);
        }, report, true);
        if (!hasBunkerHub(room)) {
            report.stopped = 'no_hub';
            if (room.controller.level >= 2 && actors.hasSpawnOrSpawnSite(room)) {
                safeRun(PHASE.EXTENSIONS, () => {
                    const extRes = extLayer.placeExtensions(room);
                    report.extensionsDetail = extRes;
                    report.extensionsPlaced = placedCount(extRes);
                }, report);
            }
            return;
        }
    } else {
        // Plan dual-write; capacity validation on cooldown only.
        safeRun(PHASE.HUB, () => {
            // Memo: an unchanged room fingerprint skips the two recompute calls.
            // The cooldown and ensureCoreHub below still run every visit.
            let promoted = false;
            if (!hubSyncMemoFresh(room)) {
                anchors.syncAnchorsToPlan(room);
                promoted = anchors.maybePromoteUnfitStampToDynamic(room);
                noteHubSync(room);
            }
            const until = room.memory.hubExtensionValidateTick;
            if (!until || until <= Game.time) {
                report.hubEnsure = anchors.ensureCoreHub(room);
            } else {
                report.hubEnsure = {
                    ok: true,
                    source: promoted ? 'stamp-unfit-dynamic' : 'cooldown',
                    validateCooldownUntil: until,
                    remaining: until - Game.time,
                };
            }
        }, report);
    }

    safeRun(PHASE.ANCHORS, () => {
        let atSeal = false;
        try {
            atSeal = require('planGeomRamparts').roomAllowsBunkerPerimeter(room);
        } catch (e) { /* optional */
        }
        if (room.memory && room.memory.dynamicLayout && atSeal) {
            try {
                const geom = require('planGeomRamparts');
                if (!geom.hasPerimeterSpots(room.name) && !geom.perimeterFailIsCurrent(room)) {
                    require('planGeomExtensions').getExtensionPositions(room);
                    require('planRamparts').recalculateRampartsForRoom(room, undefined, {
                        destroyOffPlan: false,
                        holdCleanup: false,
                    });
                }
            } catch (e) { /* optional */
            }
        }
        try {
            require('planRamparts').consumePerimeterDirty(room);
        } catch (e) { /* optional */
        }
        anchors.ensureTowerHubs(room);
        anchors.ensureLabHub(room);
        // inspectAnchors walks sites + tower hubs — console/debug only.
        if (typeof Memory !== 'undefined' && Memory.plannerDebug) {
            report.anchors = anchors.inspectAnchors(room);
        }
    }, report);

    const extDeficit = room.controller && room.controller.level >= 2
        ? getExtensionDeficit(room)
        : 0;
    const criticalCore = needsCriticalCore(room);
    // Missing storage/terminal must force layout turns — otherwise core only runs
    // on half the room-turns while roads/links stay gated forever.
    // needsEarlyEconomy alone must force a layout/aux tick so containers place
    // even when extension deficit is low and criticalCore is already satisfied.
    const earlyEconomyNeed = needsEarlyEconomy(room);
    // Capacity bootstrap: first extension sites before anything else at 300 capacity.
    const capBoot = capacityBootstrapPending(room);
    const forceLayout = earlyRush || needsOwnSpawn(room) || extDeficit > 0
        || !!criticalCore
        || earlyEconomyNeed
        || capBoot
        || !!(ctx && ctx.forceLayout);

    const layoutPending = computeLayoutPending(room);
    siteBudget.setRoomPolicy(room, {layoutPending});
    report.layoutPending = layoutPending;
    report.forceLayout = forceLayout;
    report.extensionDeficit = extDeficit;
    report.criticalCore = criticalCore;
    // Diagnostic: why extension work is or is not reachable during capacity bootstrap.
    if (capBoot) {
        report.capBootstrap = {
            deficit: extDeficit,
            hasSpawnOrSite: actors.hasSpawnOrSpawnSite(room),
            capacity: room.energyCapacityAvailable || 0,
            built: (room.extensions || []).length,
            hub: hasBunkerHub(room),
        };
    }
    // Full layer snapshot is expensive (available() per layer). Hot path: raw counts only.
    if (typeof Memory !== 'undefined' && Memory.plannerDebug) {
        report.budget = siteBudget.snapshot(room, {layoutPending});
    } else {
        report.budget = siteBudget.getRawBudget(room);
    }

    const towerDef = getTowerDeficit(room);

    if (needsSpawnSite(room) || actors.needsSpawnSite(room)) {
        siteBudget.reserve(room, 'spawn', 1);
    }
    const intel = typeof INTEL !== 'undefined' ? INTEL[room.name] : null;
    const towerFirst = typeof TOWER_FIRST !== 'undefined' && TOWER_FIRST;
    // RCL3: last extensions unlock 800-energy 5W bodies. A 3k tower first
    // delays that unless we are under threat or TOWER_FIRST is set.
    // New claims stay on rebuild until a tower exists. Do not spend that
    // window on leftover extensions first.
    const bootstrapNoTower = !(room.towers && room.towers.length);
    const deferTowerForExtensions = !towerFirst
        && !bootstrapNoTower
        && !!(room.controller && room.controller.level === 3 && !room.storage && extDeficit > 0)
        && !(intel && intel.threatLevel);
    report.deferTowerForExtensions = deferTowerForExtensions;

    if (towerDef > 0 && !deferTowerForExtensions) siteBudget.reserve(room, 'towers', Math.min(towerDef, 3));
    // When storage/terminal still missing, do not soft-hold the whole room budget
    // for extensions — core needs a real placement chance this tick.
    if (extDeficit > 0 && !criticalCore) {
        siteBudget.reserve(room, 'extensions', Math.min(extDeficit, 10));
    } else if (extDeficit > 0 && criticalCore) {
        // Keep a modest extension hold so towers/spawn still outrank them, but
        // leave most of the room budget free for storage/terminal stamps.
        siteBudget.reserve(room, 'extensions', Math.min(extDeficit, 1));
    }

    // Towers → spawn always first. Core (storage/terminal) before extensions when
    // critical stamps are missing; otherwise extensions → core (wipe recovery).
    if (towerDef > 0 && !deferTowerForExtensions) {
        safeRun(PHASE.TOWERS, () => {
            const towerRes = actors.placeTowerSites(room, 1);
            report.towersDetail = towerRes;
            report.towersPlaced = placedCount(towerRes);
        }, report);
    }

    if (needsSpawnSite(room) || actors.needsSpawnSite(room)) {
        safeRun(PHASE.SPAWN, () => {
            const spawnRes = actors.ensureSpawnSite(room);
            report.spawnDetail = spawnRes;
            report.spawnPlaced = spawnRes && spawnRes.ok && spawnRes.reason === 'placed' ? 1 : 0;
        }, report);
    }

    // Containers before core/extensions: storage stamps + extension forceLayout
    // otherwise consume every free room site and controller never places (RCL4).
    report.needsEarlyEconomy = earlyEconomyNeed;
    let earlyEconomyRan = false;
    const hasBuiltSpawn = !!(room.spawns && room.spawns.length);
    // Extension deficit is the RCL 2–4 bottleneck. A controller container first
    // would spend a site slot (and drone time) before the 5/10/20 extensions.
    // Containers wait only while the first 5 capacity extensions are still
    // being queued. Once they are sited, containers go next.
    const capacityLow = (room.energyCapacityAvailable || 0) < 550;
    // Extensions are the RCL2-4 bottleneck: defer containers until the
    // extension sites are queued. The capBoot path already runs extensions
    // before economy, so deferring there is harmless.
    const deferEconomyForExtensions = !!(room.controller && room.controller.level <= 4
        && !room.storage && extDeficit > 0);
    const runEarlyEconomy = () => {
        if (earlyEconomyRan || !earlyEconomyNeed || !(hasBuiltSpawn || shadow)) return;
        // Drop unused soft holds so container layers see real remaining budget.
        releaseLayoutSoftReserves(room);
        safeRun(PHASE.ECONOMY, () => {
            const ecoRes = economyLayer.placeEconomy(room);
            report.economyDetail = ecoRes;
            report.economyPlaced = placedCount(ecoRes);
            report.economyEarly = true;
        }, report);
        earlyEconomyRan = true;
    };
    if (!deferEconomyForExtensions) runEarlyEconomy();

    const runCoreAndSpecials = () => {
        if (!actors.hasSpawnOrSpawnSite(room)) return;
        if (!(forceLayout || shouldRunLayout(lastRun))) return;
        safeRun(PHASE.CORE, () => {
            const coreRes = coreLayer.placeCoreStamps(room);
            report.coreDetail = coreRes;
            report.corePlaced = placedCount(coreRes);
        }, report);
        // Factory / power spawn / nuker / observer are not in the core stamps
        // for dynamic AND fastfill rooms. Gate on the layout mode, not the
        // legacy dynamicLayout flag (commitCoreHub never sets it for fastfill,
        // so fastfill rooms never placed their RCL7-8 specials).
        // Temple stamp is scoped out: a temple keeps the room's normal plan and
        // only skips the RCL7-8 specials. Its RCL cap is held by the upgrader
        // (temple.templeUpgradeHeld), not by the planner.
        if (wantsPlannedSpecials(room) && room.controller.level >= 7
            && !isTempleRoom(room)) {
            safeRun(PHASE.SPECIALS, () => {
                const specRes = coreLayer.placeSpecials(room);
                report.specialsDetail = specRes;
                report.specialsPlaced = placedCount(specRes);
            }, report);
        }
    };

    const runExtensions = () => {
        if (room.controller.level < 2) return;
        if (!actors.hasSpawnOrSpawnSite(room)) return;
        const accessDue = !!(room.memory.dynamicLayout
            && (!room.memory.dynamicAccessRepairTick
                || room.memory.dynamicAccessRepairTick + DYNAMIC_ACCESS_REPAIR_INTERVAL <= Game.time));
        if (extDeficit <= 0 && !accessDue) return;
        if (!(forceLayout || shouldRunLayout(lastRun) || accessDue)) return;
        // Memo: an unchanged no-spot result (same deficit, structure and site
        // counts) is not recomputed for NOSPOT_MAX_TICKS. Any real change
        // invalidates it, and an accessDue repair always runs. Heap-only.
        const noSpot = global._extNoSpot || (global._extNoSpot = {});
        const extFp = extDeficit + '|' + (room.structures ? room.structures.length : 0)
            + '|' + (room.constructionSites ? room.constructionSites.length : 0);
        const noSpotMemo = noSpot[room.name];
        // Any room below 550 capacity is in the RCL1-2 extension bottleneck:
        // never let the no-spot memo delay extension retries there.
        const rushLowCap = capacityLow;
        if (!accessDue && !capBoot && !rushLowCap && noSpotMemo && noSpotMemo.fp === extFp
            && Game.time - noSpotMemo.tick < NOSPOT_MAX_TICKS) return;
        safeRun(PHASE.EXTENSIONS, () => {
            const extRes = extLayer.placeExtensions(room);
            report.extensionsDetail = extRes;
            report.extensionsPlaced = placedCount(extRes);
            if (report.extensionsPlaced > 0 || accessDue) delete noSpot[room.name];
            else noSpot[room.name] = {fp: extFp, tick: Game.time};
        }, report);
    };

    if (capBoot) {
        // Capacity bootstrap rule: first extension sites are placed before
        // core/economy compete for the room site cap. Still goes through
        // planExtensions + siteBudget (no direct createConstructionSite).
        runExtensions();
        if (report.capBootstrap) {
            report.capBootstrap.extensionsPlaced = report.extensionsPlaced || 0;
        }
        releaseLayoutSoftReserves(room);
        // Source and controller containers follow the bootstrap extensions.
        runEarlyEconomy();
        runCoreAndSpecials();
    } else if (criticalCore) {
        // Drop unused spawn/tower holds before core so storage can use leftover budget.
        releaseLayoutSoftReserves(room);
        runCoreAndSpecials();
        runExtensions();
    } else {
        runExtensions();
        // Unspent extension/tower/spawn soft holds must not block core this tick.
        releaseLayoutSoftReserves(room);
        runCoreAndSpecials();
    }

    // Any residual soft holds after both layout layers (e.g. extension reserve when
    // criticalCore path reserved 1 but placed 0) — free for economy/roads/ramparts.
    releaseLayoutSoftReserves(room);

    // Staged rebuild: off-plan retirement runs on its own beat. The layers above
    // skip a room whose stamp is already satisfied, which is exactly when the old
    // layout still needs to come down. rebuildGate paces and orders every removal.
    if (!shadow && room.memory && room.memory.rebuild && room.memory.rebuild.on
        && (forceLayout || Game.time % 5 === (room.name.charCodeAt(0) % 5))) {
        safeRun(PHASE.REBUILD, () => {
            const hub = require('planDoc').getHub(room);
            report.rebuildSwept = require('planDoc').sweepOffPlanSites(room);
            const core = hub ? coreLayer.replaceOffPlanFastfillCore(room, hub) : {destroyed: 0};
            const ext = extLayer.retireOffPlanFastfillExtensions(room);
            report.rebuildRetired = (core.destroyed || 0) + (ext.destroyed || 0);
        }, report);
    }

    if (forceLayout || shouldRunLayout(lastRun)) {
        // LAYOUT phase retired — extensions/core are siteBudget phases above.
        if (!forceLayout) lastRun.task = 'layout';
    }

    // Economy + ramparts need a built spawn (builders). Shadow still computes.
    // If containers already ran early, re-run placeEconomy for links/labs/mineral
    // after storage may have been stamped this tick; containers are no-ops when have.
    if (forceLayout || shouldRunAuxiliary(lastRun) || earlyEconomyRan) {
        if (hasBuiltSpawn || shadow) {
            if (!earlyEconomyRan || room.storage || (room.controller && room.controller.level >= 5)) {
                safeRun(PHASE.ECONOMY, () => {
                    const ecoRes = economyLayer.placeEconomy(room);
                    // Prefer early container detail if that was the only run;
                    // otherwise keep the later pass (links/labs) as economyDetail.
                    if (!earlyEconomyRan) {
                        report.economyDetail = ecoRes;
                        report.economyPlaced = placedCount(ecoRes);
                    } else {
                        report.economyDetailLate = ecoRes;
                        const latePlaced = placedCount(ecoRes);
                        report.economyPlaced = (report.economyPlaced || 0) + latePlaced;
                    }
                }, report);
            }
            // Hygiene only — economy/ramparts place via plan* act (A2–A4).
            if (!shadow && hasBuiltSpawn) {
                safeRun(PHASE.AUXILIARY, () => {
                    report.hygiene = require('planCleanup').roomHygiene(room);
                }, report);
            }
            safeRun(PHASE.RAMPARTS, () => {
                const rampRes = require('planRamparts').placeRamparts(room, {layoutPending});
                report.rampartsDetail = rampRes;
                report.rampartsPlaced = placedCount(rampRes);
            }, report);
        } else {
            report.auxSkipped = 'no_spawn';
        }
        if (!forceLayout) lastRun.task = 'auxiliary';
    }

    if (room.storage) {
        // Live placement is ensureOwnedRoadsProgress (GLOBAL_ROADS). Room-phase
        // only verifies the persisted desired set so we do not double-place.
        const verifyEvery = 200;
        if (Game.time % verifyEvery === (room.name.charCodeAt(0) % verifyEvery)) {
            safeRun(PHASE.ROADS, () => {
                const roadRes = require('planRoads').placeOwnedRoads(room, {
                    layoutPending,
                    verify: true,
                });
                report.roadsDetail = roadRes;
                report.roadsPlaced = placedCount(roadRes);
            }, report);
        } else {
            report.roadsSkipped = 'global_ensure';
        }
    }

    // Rampart spots are stored, and this tick's roads are down, so the
    // cluster is checked against the seal that will actually be built.
    if (!shadow && room.controller && room.controller.my) {
        try {
            require('planAnchors').planLabsAfterSeal(room);
        } catch (e) { /* a miss must not fail the rest of the plan */
        }
        try {
            require('planValidate').validateRoomPlan(room);
        } catch (e) { /* self-check must not fail the rest of the plan */
        }
    }

    if (typeof Memory !== 'undefined' && Memory.plannerDebug) {
        report.budgetAfter = siteBudget.snapshot(room, {layoutPending});
    } else {
        report.budgetAfter = siteBudget.getRawBudget(room);
    }

    // Slim lastRun — full phase lists + per-layer counts every turn bloat Memory.
    // Heap report (getLastTickReport) still has detail; plan meta is a short breadcrumb.
    const plan = getPlan(room);
    if (plan) {
        plan.meta = plan.meta || {};
        plan.meta.temple = isTempleRoom(room) || undefined;
        // Temple diagnostics: is safe mode still available, and did the RCL hold
        // ever reach the last progress point.
        plan.meta.templeSafeMode = report.temple ? templeSafeModeReady(room) : undefined;
        plan.meta.templeCapBlocked = (report.temple && room.memory && room.memory.templeLevelCap) || undefined;
        plan.meta.lastRun = {
            tick: Game.time,
            queue: ctx && ctx.queue,
            task: lastRun.task,
            forceLayout: !!forceLayout,
            placed: (report.towersPlaced || 0)
                + (report.spawnPlaced || 0)
                + (report.extensionsPlaced || 0)
                + (report.corePlaced || 0)
                + (report.economyPlaced || 0)
                + (report.roadsPlaced || 0)
                + (report.rampartsPlaced || 0),
        };
    }

    report.task = lastRun.task;
    if (!constructionLayoutRun()) {
        if (report._yielded) {
            setResume(room.name, 'roomPhases', {next: report._resumeAt || 0});
        } else {
            clearResume(room.name, 'roomPhases');
        }
    }
}

/**
 * Main entry — behavioral parity with planBuild.buildRoom, structured.
 */
function emptyProfile() {
    return {search: 0, ops: 0, flood: 0, minCut: 0};
}

function addProfile(into, tick) {
    into.search += tick.search || 0;
    into.ops += tick.ops || 0;
    into.flood += tick.flood || 0;
    into.minCut += tick.minCut || 0;
}

function publishProfile(report) {
    const tick = global._plannerStats || emptyProfile();
    if (!global._plannerStatsByRoom) global._plannerStatsByRoom = {};
    const name = report.room || '_shared';
    const bucket = global._plannerStatsByRoom[name] || emptyProfile();
    addProfile(bucket, tick);
    global._plannerStatsByRoom[name] = bucket;
    global._plannerStats = emptyProfile();
    const shown = report.room ? bucket : Object.keys(global._plannerStatsByRoom).reduce((sum, key) => {
        addProfile(sum, global._plannerStatsByRoom[key]);
        return sum;
    }, emptyProfile());
    report.profile = {
        search: shown.search,
        ops: shown.ops,
        flood: shown.flood,
        minCut: shown.minCut,
    };
}

function buildRoom() {
    beginPlannerCpu();
    enterPlannerUnit('setup');
    try {
        return buildRoomWork();
    } finally {
        endPlannerCpu();
    }
}

function buildRoomWork() {
    const cpuStart = typeof Game !== 'undefined' && Game.cpu && Game.cpu.getUsed
        ? Game.cpu.getUsed()
        : 0;
    const report = {
        tick: Game.time,
        orchestrator: true,
        phases: [],
        room: null,
        queue: null,
        bootstrap: null,
        skipped: false,
    };
    // Mutated by planAccess floods and planGeomRoads PathFinder.search.
    // phases[].cpu is already the per-phase Game.cpu delta.
    global._plannerStats = emptyProfile();
    if (!global._plannerStatsByRoom) global._plannerStatsByRoom = {};
    report.profile = global._plannerStats;
    lastTickReport = report;

    // Plans stored in segments 40-49 are not all on the heap yet (just after a
    // global reset). Skip the planner this tick: a room whose plan is not loaded
    // would otherwise look unplanned and be re-planned.
    try {
        const ps = require('planStore');
        const ss = require('snapStore');
        if (ps.anyNotReady() || ss.anyNotReady()) {
            ps.noteSkip(null, 'planner');
            report.skipped = true;
            report.skipReason = 'plans_not_loaded';
            return report;
        }
    } catch (e) { /* store optional */
    }

    const rooms = getVisibleOwnedRooms();
    report.ownedCount = rooms.length;
    refreshDirtyIndex(rooms);

    // Hub bootstrap — bypass every-other-tick throttle (same as V1).
    // Do NOT empire-wide plan-sync first: that dirtied every room.memory.plan every tick.
    const hubBoot = rooms.filter(r => r.controller && r.controller.my && !hasBunkerHub(r));
    if (hubBoot.length) {
        const room = pickRoundRobin(hubBoot);
        report.bootstrap = QUEUE.HUB_BOOTSTRAP;
        report.room = room.name;
        report.queue = QUEUE.HUB_BOOTSTRAP;
        report.v2 = true;
        report.placementPath = 'v2';
        tickTracker.lastTick = Game.time;
        tickTracker.lastRoom = room.name;
        const lastRun = tickTracker[room.name] || {};
        runRoomPhases(room, lastRun, {
            earlyRush: true,
            queue: QUEUE.HUB_BOOTSTRAP,
            forceLayout: true,
        }, report);
        tickTracker[room.name] = lastRun;
        noteRecentRoomTurn(room.name, QUEUE.HUB_BOOTSTRAP, report.v2, false);
        // Hub search is the job. Global perimeter/roads re-solved min-cut every
        // bootstrap tick and kept the planner over budget on ~half of all ticks.
        report.cpu = Math.round((Game.cpu.getUsed() - cpuStart) * 1000) / 1000;
        publishProfile(report);
        return report;
    }

    // Spawn-site bootstrap
    const spawnBoot = rooms.filter(needsSpawnSite);
    if (spawnBoot.length) {
        const room = pickRoundRobin(spawnBoot);
        report.bootstrap = QUEUE.SPAWN_SITE;
        report.room = room.name;
        report.queue = QUEUE.SPAWN_SITE;
        report.v2 = true;
        report.placementPath = 'v2';
        tickTracker.lastTick = Game.time;
        tickTracker.lastRoom = room.name;
        const lastRun = tickTracker[room.name] || {};
        runRoomPhases(room, lastRun, {
            earlyRush: true,
            queue: QUEUE.SPAWN_SITE,
            forceLayout: true,
        }, report);
        tickTracker[room.name] = lastRun;
        noteRecentRoomTurn(room.name, QUEUE.SPAWN_SITE, report.v2, false);
        report.cpu = Math.round((Game.cpu.getUsed() - cpuStart) * 1000) / 1000;
        publishProfile(report);
        return report;
    }

    if (!constructionLayoutRun() && !getForceRoom() && dirtyRooms.size === 0) {
        orchStats.cleanSkips++;
        report.skipped = true;
        report.skipReason = 'clean';
        runGlobalPhases(report);
        report.cpu = Math.round((Game.cpu.getUsed() - cpuStart) * 1000) / 1000;
        publishProfile(report);
        return report;
    }

    if (!shouldRunAtAll()) {
        // Throttle skip: still allow cheap global soft-queues (they self-cadence),
        // but never empire plan-sync (Memory write storm on all owned rooms).
        runGlobalPhases(report);
        report.skipped = true;
        report.skipReason = 'throttle';
        report.cpu = Math.round((Game.cpu.getUsed() - cpuStart) * 1000) / 1000;
        publishProfile(report);
        return report;
    }

    // Occasional empire plan reconcile only — per-room ensurePlan runs in runRoomPhases.
    // Used to sit on % 50 === 13, which is the Grafana stats tick.
    safeRun(PHASE.PLAN_SYNC, () => {
        let due = false;
        try {
            due = require('module.periodicJobs').empireSyncDue(Game.time);
        } catch (e) {
            due = Game.time % 50 === 23;
        }
        if (due) {
            const dirty = [];
            for (const name of dirtyRooms) dirty.push(name);
            ensurePlansForOwnedRooms({rooms: dirty.length ? dirty : undefined});
            report.empirePlanSync = true;
        } else {
            report.empirePlanSync = false;
        }
    }, report);

    // V1: tower reset only after throttle (not during hub/spawn bootstrap ticks).
    if (Memory.towerLayoutResetQueue && Memory.towerLayoutResetQueue.length) {
        safeRun(PHASE.TOWER_RESET_QUEUE, () => {
            processTowerLayoutResetQueue();
        }, report);
    }

    // Live canary: pin non-bootstrap room-turns to Memory.plannerForceRoom when set.
    const forceName = getForceRoom();
    let room = null;
    let queue = null;
    let forced = false;
    if (forceName) {
        const forcedRoom = Game.rooms[forceName];
        if (forcedRoom && forcedRoom.controller && forcedRoom.controller.my) {
            room = forcedRoom;
            queue = 'force';
            forced = true;
            report.forced = true;
            report.forceRoom = forceName;
        } else {
            report.forceRoomMissing = forceName;
        }
    }

    if (!room) {
        const picked = pickNextRoom(rooms);
        if (!picked || !picked.room) {
            report.skipped = true;
            report.skipReason = 'no_room';
            runGlobalPhases(report);
            report.cpu = Math.round((Game.cpu.getUsed() - cpuStart) * 1000) / 1000;
            publishProfile(report);
            return report;
        }
        room = picked.room;
        queue = picked.queue;
    }

    // Treat storage/container backlog like rush so throttle does not insert a skip
    // tick after a critical room turn (27 rooms × every-other-tick is too slow).
    const criticalWork = hasBunkerHub(room)
        && (needsCriticalCore(room) || needsEarlyEconomy(room) || capacityBootstrapPending(room));
    const earlyRush = isColonyEarlyRush(room) || forced || criticalWork;
    report.room = room.name;
    report.queue = queue;
    report.earlyRush = earlyRush;
    report.criticalWork = criticalWork;
    report.v2 = true;
    report.placementPath = 'v2';
    report.empire = isPlannerEmpire() && !getPlannerConfig().shadow;
    report.shadow = isPlannerShadow(room);
    if (forced && report.empire) {
        // Force pin starves other empire rooms — surface loudly in lastRun.
        report.forceWarn = 'force_room_pins_turns';
    }

    // V1 throttle: non-rush rooms set lastTick = Game.time + 1 → skip next tick.
    // Forced canary / critical core+economy use rush cadence (work every tick).
    tickTracker.lastTick = earlyRush ? Game.time : Game.time + 1;
    tickTracker.lastRoom = room.name;

    if (!forced && !roomIsDirty(room.name) && !getResume(room.name, 'roomPhases')) {
        let alt = null;
        for (let i = 0; i < rooms.length; i++) {
            if (roomIsDirty(rooms[i].name)) {
                alt = rooms[i];
                break;
            }
        }
        if (!alt) {
            orchStats.cleanSkips++;
            report.skipped = true;
            report.skipReason = 'clean';
            runGlobalPhases(report);
            report.cpu = Math.round((Game.cpu.getUsed() - cpuStart) * 1000) / 1000;
            publishProfile(report);
            return report;
        }
        room = alt;
        queue = QUEUE.STEADY;
        report.room = room.name;
        report.queue = queue;
    }

    const lastRun = tickTracker[room.name] || {};
    if (hasBunkerHub(room)) {
        runRoomPhases(room, lastRun, {
            earlyRush,
            queue,
            forceLayout: forced || undefined,
        }, report);
    } else {
        // Should be rare (hub queue empty) — still try hub
        runRoomPhases(room, lastRun, {
            earlyRush: true,
            queue,
            forceLayout: true,
        }, report);
    }
    tickTracker[room.name] = lastRun;

    // After the selected room so towers/spawn/extensions take leftover global
    // site slots before empire roads/perimeters fill the 100-cap.
    runGlobalPhases(report);

    // Soak aid: recent room-turns (RR coverage across empire).
    noteRecentRoomTurn(room.name, queue, report.v2, forced);
    report.cpu = Math.round((Game.cpu.getUsed() - cpuStart) * 1000) / 1000;
    publishProfile(report);
    // Top phase costs for console triage (heap only — not written to Memory).
    if (report.phases && report.phases.length) {
        report.topPhases = report.phases
            .filter(p => p.cpu != null)
            .slice()
            .sort((a, b) => b.cpu - a.cpu)
            .slice(0, 5)
            .map(p => ({phase: p.phase, cpu: p.cpu, ok: p.ok}));
    }
    return report;
}

/** Keep a short ring of recent planner room selections for empire soak (heap). */
const RECENT_ROOM_TURNS_MAX = 40;
let recentRoomTurns = [];

function noteRecentRoomTurn(roomName, queue, v2, forced) {
    if (!roomName) return;
    recentRoomTurns.push({
        tick: Game.time,
        room: roomName,
        queue: queue || null,
        v2: !!v2,
        forced: !!forced,
    });
    if (recentRoomTurns.length > RECENT_ROOM_TURNS_MAX) {
        recentRoomTurns = recentRoomTurns.slice(-RECENT_ROOM_TURNS_MAX);
    }
    if (typeof Memory !== 'undefined' && Memory._plannerRecentRooms) {
        delete Memory._plannerRecentRooms;
    }
}

function getRecentRoomTurns() {
    return recentRoomTurns.slice();
}

function getLastTickReport() {
    return lastTickReport;
}

/**
 * Console-friendly queue membership (room names only).
 */
function inspectQueues() {
    const rooms = getVisibleOwnedRooms();
    const queues = buildQueues(rooms);
    const out = {};
    for (const key in queues) {
        out[key] = queues[key].map(r => r.name);
    }
    const classifications = rooms.map(classifyRoom);
    return {
        tick: Game.time,
        queues: out,
        rooms: classifications,
        lastTick: tickTracker.lastTick,
        lastRoom: tickTracker.lastRoom,
        throttleWouldSkip: !shouldRunAtAll(),
    };
}

module.exports = {
    QUEUE,
    PHASE,
    FORCE_ROOM_KEY,
    buildRoom,
    classifyRoom,
    buildQueues,
    pickNextRoom,
    getVisibleOwnedRooms,
    getLastTickReport,
    inspectQueues,
    hasBunkerHub,
    needsOwnSpawn,
    needsSpawnSite,
    setForceRoom,
    getForceRoom,
    releaseLayoutSoftReserves,
    needsCriticalCore,
    needsEarlyEconomy,
    isSoftLayoutWork,
    getRecentRoomTurns,
    noteRecentRoomTurn,
    HUB_MEMO_MEMORY_FIELDS,
    HUB_MEMO_MAX_TICKS,
    hubMemoFingerprint,
    orchStats,
    resetOrchStats,
    resetDirtyIndex,
    roomChangeFingerprint,
    roomIsDirty,
    refreshDirtyIndex,
    dirtyRooms,
};
