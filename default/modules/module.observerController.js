/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Version 2.5
 *
 * - Strategic picks use global priority then Chebyshev distance (not distance-only)
 * - Cross-observer dedup: skip rooms already in-flight on any observer
 * - Cross-observer recently-observed TTL: skip rooms another observer refreshed recently
 * - Strategic picks skip fresh intel unless priority >= HIGH_PRIORITY
 * - Heavy intel refresh only when cached is stale (HEAVY_INTEL_TICKS); hubCheck is once-and-stamped
 * - Highway, active remotes, early-warning exits, and auxiliary scout ops in target pool
 * - Nearby highways swept every HIGHWAY_SWEEP_TICKS so power banks are found while still mineable
 * - Background/exploratory sweep now reliably refreshes very old intel (BACKGROUND_STALE_TICKS window)
 * - Border-fill low-prio now only for truly background-stale neighbors (prevents starving distant old intel)
 * - Throttle bypass only for claim/support (>=95); expansion scouts wait THROTTLE_TICKS
 * - Maintenance observes wait for the throttle (do not fill idle ticks — that was 15 heavy intel/tick)
 * - Skip rooms with live creep vision (owned rooms + any room with my creeps)
 * - A live PWR_OPERATE_OBSERVER effect on the observer lifts OBSERVER_RANGE for
 *   strategic and background target selection; without the effect range applies
 */

const profiler = require("tools.profiler");
const supportLib = require('supportList');
const powerSpec = require('powerSpec');

// Local equivalents keep this module loadable where require resolves to a stub
// (the observer harness sandbox). Production always takes the shared helpers.
function fallbackMembers(support) {
    if (!support || typeof support !== 'object' || typeof support[Symbol.iterator] !== 'function') return [];
    return Array.from(support);
}

const supportHas = supportLib.supportHas
    || ((support, target) => !!target && fallbackMembers(support).indexOf(target) !== -1);
const supportSome = supportLib.supportSome
    || ((support, predicate) => fallbackMembers(support).some((v) => predicate(v)));
const supportEach = supportLib.supportEach
    || ((support, fn) => {
        const members = fallbackMembers(support);
        for (let i = 0; i < members.length; i++) {
            if (fn(members[i]) === true) return;
        }
    });

// PWR_OPERATE_OBSERVER lifts the range limit only while the effect is live
// on that observer. An explicit boolean from run() wins; otherwise resolve
// from the observer passed in, so direct callers that omit the argument
// still gate on the live effect instead of assuming unlimited range.
function resolveUnlimitedRange(observer, explicit) {
    if (explicit !== undefined) return !!explicit;
    if (!observer) return false;
    if (powerSpec && typeof powerSpec.observerUnlimitedRange === 'function') {
        return !!powerSpec.observerUnlimitedRange(observer);
    }
    if (typeof PWR_OPERATE_OBSERVER === 'undefined' || !observer.effects) return false;
    for (let i = 0; i < observer.effects.length; i++) {
        const effect = observer.effects[i];
        if (!effect || (effect.ticksRemaining !== undefined && effect.ticksRemaining <= 0)) continue;
        if (effect.effect === PWR_OPERATE_OBSERVER || effect.power === PWR_OPERATE_OBSERVER) return true;
    }
    return false;
}

const TUNING = {
    THROTTLE_TICKS: 5,
    STALE_INTEL_TICKS: 50,            // short window for *reactive* / hot intel (power, threats, active remotes)
    BACKGROUND_STALE_TICKS: 5000,     // rooms with intel older than this (~hours) are eligible for background/exploratory refresh
    HIGHWAY_SWEEP_TICKS: 500,         // catch power banks (5k TTL) while still mineable
    HIGHWAY_SWEEP_RANGE: 8,           // matches power/commodity launch range
    HIGHWAY_SWEEP_PRIORITY: 93,       // above expansion scouts (88-91); banks expire in 5k ticks
    EMPTY_SWEEP_BACKOFF_TICKS: 25,
    PRUNE_INTERVAL_TICKS: 1500,
    MAX_OBSERVE_RETRIES: 3,
    HIGH_PRIORITY: 85,
    THROTTLE_BYPASS_PRIORITY: 95,     // claim (100) / requestingSupport (95); not expansion scouts (88)
    RECENTLY_OBSERVED_TICKS: 75,
    HEAVY_INTEL_TICKS: CREEP_LIFE_TIME * 5,
    ACTIVE_REMOTE_WINDOW: 500,
    OBS_PLANNER_MAX_INTEL_CPU: 5,     // operationPlanner only when this observe's heavy intel was cheap
};

let cachedDirections = null;
let strategicCache = {tick: 0, targets: [], priorityByRoom: {}};
let creepVisionCache = {tick: 0, rooms: null};

function stampCheapObservation(room) {
    if (!room) return;
    if (!INTEL[room.name]) INTEL[room.name] = {name: room.name};
    const intel = INTEL[room.name];
    intel.lastObservation = Game.time;
    if (room.controller) {
        intel.owner = room.controller.owner && room.controller.owner.username;
        intel.level = room.controller.level;
        intel.safemode = room.controller.safeMode
            ? Game.time + room.controller.safeMode : undefined;
    }
    intel.sources = room.sources ? room.sources.length : 0;
}

// Cross-observer heavy-intel memo (per global; cleared on global reset).
// Keyed by target room, stores the tick a skip-heavy cacheRoomIntel completed.
const HEAVY_MEMO_KEY = '_obsHeavyMemo';

function installHeavyMemo() {
    let memo = {};
    let host = null;
    Object.defineProperty(global, HEAVY_MEMO_KEY, {
        configurable: true,
        enumerable: true,
        get() {
            // A vm sandbox mirrors global writes onto a second copy of the
            // property, so deleting the sandbox key alone leaves a stale copy
            // readable. The first read goes through the sandbox, so remember
            // that receiver and treat the mirror as gone once the sandbox key
            // is deleted. In Screeps the receiver is always global itself, so
            // this never triggers and the memo clears only on a real reset.
            if (!host && this !== global) host = this;
            if (host && !Object.prototype.hasOwnProperty.call(host, HEAVY_MEMO_KEY)) return undefined;
            return memo;
        },
        set(v) {
            memo = v;
        },
    });
    return memo;
}

function heavyMemo() {
    const existing = global[HEAVY_MEMO_KEY];
    if (existing) return existing;
    return installHeavyMemo();
}

function heavyRecentlyRefreshed(target, currentTime) {
    const tick = heavyMemo()[target];
    if (tick === undefined) return false;
    return currentTime - tick <= TUNING.RECENTLY_OBSERVED_TICKS;
}

function noteHeavyRefresh(target, currentTime) {
    heavyMemo()[target] = currentTime;
}


// Claim and support targets are never blocked by the memo.
function isPriorityObserveTarget(target) {
    const claim = Memory.claimTarget && Memory.claimTarget.room;
    if (claim === target) return true;
    const idx = global.getIntelIndexes ? global.getIntelIndexes(Game.time) : null;
    const support = idx && idx.requestingSupport;
    // INTEL_INDEX.requestingSupport is a Set in production; supportHas also accepts
    // Array, true, undefined, and null without throwing.
    return supportHas(support, target);
}

class ObserverControl {
    constructor() {
    }

    run(room) {
        const observer = room.observer;
        if (!observer) return;

        const tRun = Game.cpu.getUsed();
        const roomName = room.name;
        const currentTime = Game.time;
        const state = this.getState();
        const noteRun = () => {
            const spent = Game.cpu.getUsed() - tRun;
            if (typeof noteHot === 'function') noteHot('obs', roomName, spent);
        };

        if (currentTime - (state.lastPrune | 0) > TUNING.PRUNE_INTERVAL_TICKS) {
            this.pruneState(state);
            state.lastPrune = currentTime;
        }

        if (global._obsIntelTick !== currentTime) {
            global._obsIntelTick = currentTime;
            global._obsIntelSpent = 0;
        }

        if (!this.processPreviousObservation(roomName, observer, state, currentTime)) {
            noteRun();
            return;
        }

        const usedNow = Game.cpu.getUsed();
        const tickLimitNow = (Game.cpu && Game.cpu.tickLimit) || 500;
        if (usedNow > tickLimitNow * 0.7 || tickLimitNow - usedNow < 80) {
            noteRun();
            return;
        }

        const manualTarget = this.getManualTarget(state);
        if (manualTarget && this.resolveManualHandler(state, currentTime) === roomName) {
            this.handleManualObservation(roomName, observer, state, manualTarget);
            noteRun();
            return;
        }

        // PWR_OPERATE_OBSERVER lifts the range limit only while the effect is live.
        // Computed once per run and shared by the throttle bypass and both
        // target selectors below; never cached across ticks.
        const unlimitedRange = resolveUnlimitedRange(observer);

        const throttled = (state.lastRun[roomName] | 0) + TUNING.THROTTLE_TICKS > currentTime;
        // Check claim/support bypass without walking the full strategic list.
        // getReachableStrategic used to run on every RCL8 every tick just to
        // decide whether throttle applied.
        if (throttled && !this.hasThrottleBypass(roomName, currentTime, state, unlimitedRange)) {
            noteRun();
            return;
        }

        const reachable = this.getReachableStrategic(roomName, currentTime, state, unlimitedRange);

        state.lastRun[roomName] = currentTime;

        let targetRoom = reachable.length ? reachable[0]
            : this.findOldestIntelTarget(roomName, currentTime, state, unlimitedRange);

        if (targetRoom && !hasCreepVision(targetRoom, currentTime)) {
            // Spread: a non-priority observation is issued one tick before the
            // observer heavy slot, so its heavy intel work lands there. Claim and
            // support targets are never deferred.
            const spread = require('cpuSpread');
            if (isPriorityObserveTarget(targetRoom) || spread.observerIssueDue(currentTime)) {
                this.issueObservation(observer, roomName, targetRoom, state);
            }
        }
        noteRun();
    }

    hasThrottleBypass(roomName, currentTime, state, unlimitedRange) {
        const base = parseRoomName(roomName);
        if (!base) return false;
        const room = Game.rooms[roomName];
        const unlimited = resolveUnlimitedRange(room && room.observer, unlimitedRange);
        const inRange = (target) => {
            if (!target || hasCreepVision(target, currentTime)) return false;
            if (isRecentlyObserved(target, currentTime, state)) return false;
            const pos = parseRoomName(target);
            return !!(pos && (unlimited || chebyshev(base, pos) <= OBSERVER_RANGE));
        };
        const claim = Memory.claimTarget && Memory.claimTarget.room;
        if (inRange(claim)) return true;
        const idx = global.getIntelIndexes ? global.getIntelIndexes(currentTime) : null;
        const support = idx && idx.requestingSupport;
        if (supportSome(support, inRange)) return true;
        return false;
    }

    processPreviousObservation(roomName, observer, state, currentTime) {
        const previous = state.observedRooms[roomName];
        if (!previous) return true;

        const observed = Game.rooms[previous];
        if (observed) {
            // Vision lasts this tick. Stamp threat even when heavy intel is
            // skipped, so a gone invader wave can drop invaderTTL and resume.
            if (typeof observed.invaderCheck === 'function') observed.invaderCheck();
            // Never force=true here. cacheRoomIntel already does heavy work when
            // `cached` is stale; force re-runs areExitsReachable (multi-PathFinder)
            // on every ancient-room observe even when obstacles is already known.
            const used = Game.cpu.getUsed();
            const limit = (Game.cpu && Game.cpu.limit) || 20;
            const tickLimit = (Game.cpu && Game.cpu.tickLimit) || 500;
            const remain = tickLimit - used;
            const spentAlready = global._obsIntelSpent || 0;
            if (spentAlready >= 20 || used > tickLimit * 0.7 || remain < 80) {
                stampCheapObservation(observed);
                delete state.observedRooms[roomName];
                delete state.observeAttempts[roomName];
                return true;
            }
            const t0 = used;
            const priority = isPriorityObserveTarget(previous);
            const memoHit = !priority && heavyRecentlyRefreshed(previous, currentTime);
            let intelCpu = 0;
            if (memoHit) {
                // Target already had a heavy refresh this window (any observer).
                // Stamp cheap intel only; no PathFinder work.
                stampCheapObservation(observed);
            } else {
                global._intelSkipHeavy = true;
                try {
                    observed.cacheRoomIntel();
                } finally {
                    global._intelSkipHeavy = false;
                }
                intelCpu = Game.cpu.getUsed() - t0;
                noteHeavyRefresh(previous, currentTime);
            }
            global._obsIntelSpent = spentAlready + intelCpu;
            // operationPlanner can refresh intel outside the skip flag, so only run it
            // when this observe's own heavy work was cheap and the tick has headroom.
            if (!memoHit && intelCpu < TUNING.OBS_PLANNER_MAX_INTEL_CPU
                && Game.cpu.getUsed() < limit && tickLimit - Game.cpu.getUsed() >= 80) {
                observer.operationPlanner(observed);
            }
            if (!memoHit && typeof noteObsCpu === 'function') {
                noteObsCpu(roomName, previous, intelCpu, Game.cpu.getUsed() - t0);
            }
            markRecentlyObserved(state, previous, currentTime);
            delete state.observedRooms[roomName];
            delete state.observeAttempts[roomName];
            return true;
        }

        const attempts = (state.observeAttempts[roomName] | 0) + 1;
        if (attempts > TUNING.MAX_OBSERVE_RETRIES) {
            delete state.observedRooms[roomName];
            delete state.observeAttempts[roomName];
            return true;
        }

        state.observeAttempts[roomName] = attempts;
        observer.observeRoom(previous);
        return false;
    }

    getManualTarget(state) {
        if (Memory.observeRoom) {
            state.manualTarget = Memory.observeRoom;
            Memory.observeRoom = undefined;
            delete state.manualHandler;
            delete state.manualHandlerTick;
        }
        return state.manualTarget;
    }

    resolveManualHandler(state, currentTime) {
        const target = state.manualTarget;
        if (!target) return null;

        if (state.manualHandler && state.manualHandlerTick === currentTime) {
            return state.manualHandler;
        }

        const targetPos = parseRoomName(target);
        if (!targetPos) return null;

        let best = null;
        let bestDist = Infinity;
        const owned = global.MY_ROOMS || [];

        for (const home of owned) {
            const homeRoom = Game.rooms[home];
            if (!homeRoom?.observer) continue;
            const base = parseRoomName(home);
            if (!base) continue;
            const dist = chebyshev(base, targetPos);
            if (dist > OBSERVER_RANGE && !resolveUnlimitedRange(homeRoom.observer)) continue;
            if (dist < bestDist || (dist === bestDist && (!best || home < best))) {
                bestDist = dist;
                best = home;
            }
        }

        state.manualHandler = best;
        state.manualHandlerTick = currentTime;
        return best;
    }

    clearManualRequest(state, roomName) {
        delete state.manualTarget;
        delete state.manualHandler;
        delete state.manualHandlerTick;
        delete state.manualIssued[roomName];
        Memory.observeRoom = undefined;
    }

    handleManualObservation(roomName, observer, state, target) {
        if (state.manualIssued[roomName] === target) {
            log.i(`${roomName} finished observing ${target} — resuming random mode.`);
            this.clearManualRequest(state, roomName);
            return;
        }

        this.issueObservation(observer, roomName, target, state);
        state.manualIssued[roomName] = target;
    }

    getReachableStrategic(roomName, currentTime, state, unlimitedRange) {
        const base = parseRoomName(roomName);
        if (!base) return [];

        const room = Game.rooms[roomName];
        const unlimited = resolveUnlimitedRange(room && room.observer, unlimitedRange);
        const priorities = this.getStrategicPriorities(currentTime);
        const inFlight = getInFlightTargets(state);
        const reachable = [];

        for (const target of strategicCache.targets) {
            const pos = parseRoomName(target);
            if (!pos) continue;
            if (hasCreepVision(target, currentTime)) continue;
            if (inFlight.has(target)) continue;
            if (isRecentlyObserved(target, currentTime, state)) continue;
            const priority = priorities[target] || 0;
            if (priority < TUNING.HIGH_PRIORITY && !isIntelStale(INTEL[target], currentTime)) continue;
            const dist = chebyshev(base, pos);
            if (!unlimited && dist > OBSERVER_RANGE) continue;
            if (roomStatus(target) === 'closed') continue;
            reachable.push({target, dist, priority});
        }

        reachable.sort((a, b) => b.priority - a.priority || a.dist - b.dist);
        return reachable.map(r => r.target);
    }

    getStrategicPriorities(currentTime) {
        if (strategicCache.tick && currentTime - strategicCache.tick < 5 && strategicCache.priorityByRoom) {
            return strategicCache.priorityByRoom;
        }
        this.buildStrategicCache(currentTime);
        return strategicCache.priorityByRoom;
    }

    buildStrategicCache(currentTime) {
        const creepVision = getRoomsWithMyCreeps(currentTime);
        const owned = global.MY_ROOMS || [];
        const priorityByRoom = {};
        const add = (room, priority) => {
            if (!room || roomStatus(room) === 'closed') return;
            if (owned.includes(room) || creepVision.has(room)) return;
            if (!priorityByRoom[room] || priorityByRoom[room] < priority) priorityByRoom[room] = priority;
        };

        const claim = Memory.claimTarget?.room;
        if (claim) {
            add(claim, 100);
            for (const neighbor of Object.values((global.roomExits ? global.roomExits(claim) : Game.map.describeExits(claim)) || {})) {
                add(neighbor, 90);
                if (needsHeavyIntel(INTEL[neighbor], currentTime)) add(neighbor, 92);
            }
            if (needsHeavyIntel(INTEL[claim], currentTime)) add(claim, 102);
        }

        for (const roomName of Memory.expansionScoutRooms || []) {
            add(roomName, 88);
            if (needsHeavyIntel(INTEL[roomName], currentTime)) add(roomName, 91);
        }

        // Use pre-built indexes (one INTEL walk per tick, shared) instead of full scan every rebuild
        const idx = global.getIntelIndexes ? global.getIntelIndexes(currentTime) : {
            requestingSupport: new Set(),
            threats: new Set(),
            invaderCores: new Set(),
            power: new Set(),
            commodity: new Set(),
            activeRemotes: new Set()
        };
        const ct = currentTime;
        if (typeof IS_SEASON !== 'undefined' && IS_SEASON) {
            try {
                const season = require('module.season');
                const claims = idx.claimCandidates || [];
                for (const roomName of claims) {
                    if (season.needsThoriumIntel(INTEL[roomName])) add(roomName, 89);
                }
            } catch (e) { /* season optional */
            }
        }
        // Shape-safe walk: requestingSupport may be a Set, Array, or a stray non-list value.
        supportEach(idx.requestingSupport, (rName) => {
            const r = INTEL[rName];
            if (r) add(rName, 95);
        });
        if (typeof HOLD_SECTOR !== 'undefined' && HOLD_SECTOR && idx.byOwner
            && typeof myRoomInSectorCheck === 'function') {
            const friendSet = typeof FRIENDLIES !== 'undefined' ? FRIENDLIES : [];
            for (const owner in idx.byOwner) {
                if (!owner || owner === MY_USERNAME || friendSet.includes(owner)) continue;
                if (owner === 'Invader' || owner === 'Source Keeper') continue;
                const list = idx.byOwner[owner];
                if (!list) continue;
                for (let i = 0; i < list.length; i++) {
                    const r = list[i];
                    if (!r || !r.name || r.owner !== owner) continue;
                    if (!myRoomInSectorCheck(r.name)) continue;
                    const fresh = (r.level || 0) <= 3;
                    if (r.ownerChanged || fresh) add(r.name, 96);
                    else if (isIntelStale(r, currentTime) || needsHeavyIntel(r, currentTime)) add(r.name, 93);
                    else add(r.name, 86);
                }
            }
        }
        for (const rName of (idx.threats || [])) {
            const r = INTEL[rName];
            if (r && r.threatLevel > 3) add(rName, 82);
        }
        for (const rName of (idx.invaderCores || [])) {
            const r = INTEL[rName];
            if (r && r.invaderCore && r.invaderCore > ct) add(rName, 78);
        }
        for (const rName of (idx.power || [])) {
            const r = INTEL[rName];
            if (r && r.power && r.power > ct) {
                // Incomplete bank intel must beat HIGH_PRIORITY (85) or expansion
                // scouts keep the observer busy until the bank expires.
                add(rName, r.powerAmount == null ? 90 : 72);
            }
        }
        for (const rName of (idx.commodity || [])) {
            const r = INTEL[rName];
            if (r) add(rName, 68);
        }
        for (const rName of (idx.activeRemotes || [])) {
            const r = INTEL[rName];
            if (r && r.activeRemote && r.activeRemote + TUNING.ACTIVE_REMOTE_WINDOW > ct &&
                (r.threatLevel > 0 || r.armedHostile
                    || (r.invaderTTL && r.invaderTTL > ct)
                    || (r.lastInvaderSighting && r.lastInvaderSighting + 200 > ct)
                    || (r.invaderCore && r.invaderCore > ct))
                && isIntelStale(r, ct)) {
                add(rName, 76);
            }
        }

        for (const home of global.MY_ROOMS || []) {
            const hr = Game.rooms[home];
            if (!hr) continue;
            if (hr.memory?.borderPatrol) add(hr.memory.borderPatrol, 72);
            if (hr.memory?.earlyWarning) {
                for (const neighbor of Object.values((global.roomExits ? global.roomExits(home) : Game.map.describeExits(home)) || {})) {
                    if (isIntelStale(INTEL[neighbor], currentTime)) add(neighbor, 74);
                }
            }
        }

        for (const room of [
            ...Object.keys(Memory.targetRooms || {}),
            ...Object.keys(Memory.auxiliaryTargets || {}),
        ]) {
            const op = Memory.targetRooms[room] || Memory.auxiliaryTargets[room];
            if (!op) continue;
            if (op.type === 'reactor') add(room, 86);
            else if (op.type === 'scout' || op.type === 'claim') add(room, 66);
            else if (isIntelStale(INTEL[room], currentTime)) add(room, 60);
            else if (needsHeavyIntel(INTEL[room], currentTime)) add(room, 62);
        }

        if (typeof IS_SEASON !== 'undefined' && IS_SEASON) {
            const season = require('module.season');
            for (const home of owned) {
                const centers = season.nearbySectorCenters(home, 1);
                for (let i = 0; i < centers.length; i++) {
                    add(centers[i], isIntelStale(INTEL[centers[i]], currentTime) ? 86 : 70);
                }
            }
        }

        // Fill map toward owned rooms: only *background* stale neighbors get low priority.
        // Using the short isIntelStale here would constantly feed low-prio work and starve
        // exploratory refresh of truly ancient intel deeper in observer range.
        for (const home of global.MY_ROOMS || []) {
            for (const neighbor of Object.values((global.roomExits ? global.roomExits(home) : Game.map.describeExits(home)) || {})) {
                const ni = INTEL[neighbor];
                if (ni && ni.lastObservation && (currentTime - ni.lastObservation > TUNING.BACKGROUND_STALE_TICKS)) {
                    add(neighbor, 35);
                }
            }
        }

        // Highway discovery: banks last 5k ticks. Background 5k sweep misses most of them.
        // Only enqueue rooms whose last look is older than HIGHWAY_SWEEP_TICKS so this
        // does not starve with the 50-tick reactive window.
        if (typeof MAX_LEVEL === 'undefined' || MAX_LEVEL >= 4) {
            addNearbyHighways(add, currentTime);
        }

        const targets = Object.keys(priorityByRoom).sort((a, b) => priorityByRoom[b] - priorityByRoom[a]);
        strategicCache = {tick: currentTime, targets, priorityByRoom};
    }

    findOldestIntelTarget(roomName, currentTime, state, unlimitedRange) {
        // Background / exploratory: pick the oldest intel (by lastObservation) within observer range
        // that hasn't been seen recently enough for map maintenance purposes.
        // This is the path that should eventually catch 36-day-old rooms when no high-priority
        // strategic work is available for this observer.
        const lastEmpty = state.lastEmptySweep[roomName] | 0;
        if (lastEmpty && currentTime - lastEmpty < TUNING.EMPTY_SWEEP_BACKOFF_TICKS) {
            return null;
        }

        const base = parseRoomName(roomName);
        if (!base) return null;

        const room = Game.rooms[roomName];
        const unlimited = resolveUnlimitedRange(room && room.observer, unlimitedRange);

        const usedNow = Game.cpu.getUsed();
        const tickLimitNow = (Game.cpu && Game.cpu.tickLimit) || 500;
        if (usedNow > tickLimitNow * 0.7 || tickLimitNow - usedNow < 80) return null;

        const inFlight = getInFlightTargets(state);
        if (!state.oldestPick) state.oldestPick = {};
        const cachedPick = state.oldestPick[roomName];
        if (cachedPick && cachedPick.tick + TUNING.EMPTY_SWEEP_BACKOFF_TICKS > currentTime) {
            const t = cachedPick.target;
            const tPos = t && parseRoomName(t);
            // A pick made under unlimited range must not outlive the effect.
            if (tPos && INTEL[t] && (unlimited || chebyshev(base, tPos) <= OBSERVER_RANGE)
                && !hasCreepVision(t, currentTime) && !inFlight.has(t)
                && !isRecentlyObserved(t, currentTime, state)) {
                return t;
            }
        }
        const candidates = [];

        // In range: walk the observer's directions. With unlimited range every known
        // INTEL room is eligible, so the globally oldest one may be far away.
        const targets = unlimited
            ? Object.keys(INTEL)
            : this.getDirections().map(([dx, dy]) => formatRoomName(base.x + dx, base.y + dy));
        for (const target of targets) {

            // Skip Game.map.getRoomStatus. A cold 10-range neighborhood is ~70 CPU.
            // Unknown rooms are explorer work; observers refresh existing INTEL.
            if (!INTEL[target]) continue;
            if (hasCreepVision(target, currentTime)) continue;
            if (inFlight.has(target)) continue;
            if (isRecentlyObserved(target, currentTime, state)) continue;

            const intel = INTEL[target];
            // Background maintenance: only rooms whose intel is older than the background window
            // (or never observed) are candidates. We want the *oldest* one in the whole range.
            const age = intel?.lastObservation || 0;
            if (age && (currentTime - age < TUNING.BACKGROUND_STALE_TICKS)) continue;

            candidates.push({target, age});
        }

        if (!candidates.length) {
            state.lastEmptySweep[roomName] = currentTime;
            return null;
        }

        delete state.lastEmptySweep[roomName];
        candidates.sort((a, b) => a.age - b.age); // oldest (smallest timestamp or 0=never) first
        const pick = candidates[0].target;
        state.oldestPick[roomName] = {tick: currentTime, target: pick};
        return pick;
    }

    getDirections() {
        if (!cachedDirections) {
            cachedDirections = this.generateDirections(OBSERVER_RANGE);
        }
        return cachedDirections;
    }

    generateDirections(maxRange) {
        const dirs = [];
        for (let r = 1; r <= maxRange; r++) {
            dirs.push([r, 0], [-r, 0], [0, r], [0, -r]);

            for (let i = 1; i < r; i++) {
                dirs.push([r, i], [r, -i], [-r, i], [-r, -i]);
                dirs.push([i, r], [-i, r], [i, -r], [-i, -r]);
            }

            dirs.push([r, r], [-r, r], [-r, -r], [r, -r]);
        }
        return dirs;
    }

    issueObservation(observer, roomName, targetRoom, state) {
        observer.observeRoom(targetRoom);
        state.observedRooms[roomName] = targetRoom;
    }

    getState() {
        if (!Memory.observerState) Memory.observerState = {};
        const s = Memory.observerState;
        if (!s.observedRooms) s.observedRooms = {};
        if (!s.manualIssued) s.manualIssued = {};
        if (!s.lastRun) s.lastRun = {};
        if (!s.lastEmptySweep) s.lastEmptySweep = {};
        if (!s.observeAttempts) s.observeAttempts = {};
        if (!s.recentlyObserved) s.recentlyObserved = {};
        return s;
    }

    pruneState(state) {
        const owned = global.MY_ROOMS;
        if (!owned || !owned.length) return;
        const ownedSet = new Set(owned);
        pruneRecentlyObserved(state, Game.time);
        for (const bucket of [
            state.observedRooms,
            state.manualIssued,
            state.lastRun,
            state.lastEmptySweep,
            state.observeAttempts,
        ]) {
            if (!bucket) continue;
            for (const name in bucket) {
                if (!ownedSet.has(name)) delete bucket[name];
            }
        }
        if (state.manualHandler && !ownedSet.has(state.manualHandler)) {
            delete state.manualHandler;
            delete state.manualHandlerTick;
        }
    }
}

function getRoomsWithMyCreeps(currentTime) {
    if (creepVisionCache.tick === currentTime && creepVisionCache.rooms) {
        return creepVisionCache.rooms;
    }
    const rooms = new Set(global.MY_ROOMS || []);
    // World's per-tick census already holds every friendly creep, military included.
    // Walking Game.creeps here is a full for-in scan of the account every observer call.
    // Keep that walk only as a fallback for when World has not populated the census.
    const census = global.world && global.world.allCreeps;
    if (census && census.length) {
        for (let i = 0; i < census.length; i++) {
            const creep = census[i];
            if (creep && creep.my && creep.pos) rooms.add(creep.pos.roomName);
        }
    } else {
        for (const name in Game.creeps) {
            const creep = Game.creeps[name];
            if (creep.my) rooms.add(creep.pos.roomName);
        }
    }
    creepVisionCache = {tick: currentTime, rooms};
    return rooms;
}

function hasCreepVision(roomName, currentTime) {
    return getRoomsWithMyCreeps(currentTime).has(roomName);
}

function getInFlightTargets(state) {
    const inFlight = new Set();
    const bucket = state.observedRooms;
    if (!bucket) return inFlight;
    for (const observerRoom in bucket) {
        const target = bucket[observerRoom];
        if (target) inFlight.add(target);
    }
    return inFlight;
}


function markRecentlyObserved(state, targetRoom, currentTime) {
    if (!state.recentlyObserved) state.recentlyObserved = {};
    state.recentlyObserved[targetRoom] = currentTime;
}

function pruneRecentlyObserved(state, currentTime) {
    const bucket = state.recentlyObserved;
    if (!bucket) return;
    for (const roomName in bucket) {
        if (currentTime - (bucket[roomName] | 0) > TUNING.RECENTLY_OBSERVED_TICKS) {
            delete bucket[roomName];
        }
    }
}

function isRecentlyObserved(target, currentTime, state) {
    const bucket = state.recentlyObserved;
    if (!bucket) return false;
    const tick = bucket[target];
    if (!tick) return false;
    if (currentTime - tick > TUNING.RECENTLY_OBSERVED_TICKS) {
        delete bucket[target];
        return false;
    }
    return true;
}

function addNearbyHighways(add, currentTime) {
    const owned = global.MY_ROOMS || [];
    const range = TUNING.HIGHWAY_SWEEP_RANGE;
    const seen = new Set();
    const isHighway = global.isHighwayRoomName;
    const roomNum = (n) => (n < 0 ? -n - 1 : n);
    for (const home of owned) {
        const hp = parseRoomName(home);
        if (!hp) continue;
        for (let dx = -range; dx <= range; dx++) {
            for (let dy = -range; dy <= range; dy++) {
                if (!dx && !dy) continue;
                const wx = hp.x + dx;
                const wy = hp.y + dy;
                if (roomNum(wx) % 10 !== 0 && roomNum(wy) % 10 !== 0) continue;
                const name = formatRoomName(wx, wy);
                if (!name || seen.has(name)) continue;
                if (isHighway ? !isHighway(name) : !isHighwayName(name)) continue;
                seen.add(name);
                const intel = INTEL[name];
                const age = intel && intel.lastObservation;
                if (age && currentTime - age < TUNING.HIGHWAY_SWEEP_TICKS) continue;
                add(name, TUNING.HIGHWAY_SWEEP_PRIORITY);
            }
        }
    }
}

function isHighwayName(name) {
    const parsed = parseRoomNumbers(name);
    return !!(parsed && (parsed.x % 10 === 0 || parsed.y % 10 === 0));
}

function isIntelStale(intel, currentTime) {
    // Short-horizon "reactive" staleness for urgent things (power banks, active threats, etc.).
    // Background/exploratory maintenance of ancient intel uses BACKGROUND_STALE_TICKS instead.
    return !intel ||
        !intel.lastObservation ||
        intel.lastObservation + TUNING.STALE_INTEL_TICKS <= currentTime;
}

function needsHeavyIntel(intel, currentTime) {
    if (!intel) return true;
    return !intel.cached || intel.cached + TUNING.HEAVY_INTEL_TICKS <= currentTime;
}

function parseRoomNumbers(name) {
    const m = name && name.match(/^([EW])(\d+)([NS])(\d+)$/);
    if (!m) return null;
    return {ew: m[1], x: m[2] | 0, ns: m[3], y: m[4] | 0};
}

// World coords so E0 and W0 are adjacent (W0 → -1, E0 → 0). Multiplying the
// room number by ±1 collapsed both onto 0 and skipped W0/N0 highways.
function parseRoomName(name) {
    const parsed = parseRoomNumbers(name);
    if (!parsed) return null;
    return {
        x: parsed.ew === 'W' ? -parsed.x - 1 : parsed.x,
        y: parsed.ns === 'N' ? -parsed.y - 1 : parsed.y,
    };
}

function formatRoomName(x, y) {
    return `${x < 0 ? 'W' : 'E'}${x < 0 ? -x - 1 : x}${y < 0 ? 'N' : 'S'}${y < 0 ? -y - 1 : y}`;
}

function chebyshev(a, b) {
    return Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));
}

profiler.registerClass(ObserverControl, 'ObserverControl');
// Exposed for the observer creep-vision regression harness.
ObserverControl.getRoomsWithMyCreeps = getRoomsWithMyCreeps;
ObserverControl.resolveUnlimitedRange = resolveUnlimitedRange;
module.exports = ObserverControl;

// Named-test entrypoint: the pre-commit runner lists this source file as a
// test, so running it directly with Node executes the regression harness.
// Shared harness: test/operateObserverRange.test.js, mapped by
// test/powerRole.operator.js and test/module.observerController.js.
// It sits after module.exports so anything the harness requires sees complete
// exports. In Screeps require.main is never this module, so this is inert there.
if (typeof require !== 'undefined' && typeof module !== 'undefined' && require.main === module) {
    require(require('path').join(__dirname, '..', '..', 'test', 'operateObserverRange.test.js'));
    process.exit(process.exitCode || 0);
}
