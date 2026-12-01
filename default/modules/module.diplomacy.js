/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Refactored & Deep-Dived by Grok (xAI) - May 2026
 *
 * Version 2.9 - threat standing recovers after combat peace; trespass-only
 *               threats are not locked.
 *               v2.8 - HOSTILES join worthy pool; generateThreat no longer rewrites
 *               standing; strength bonus inverted (prefer weaker targets).
 *               v2.7 - WAR_TARGETS: seed INTEL owners; lastAggression is combat-only;
 *               drop per-tick intel standing melt.
 *               v2.6: markHostile/clearHostile/listHostile console helpers; temp-hostiles now
 *               persist in Memory.tempHostiles and push onto THREATS.
 *               v2.5: MY_STRENGTH baseline exposed as global; diplomacyReport plain text.
 *               v2.4: precomputed owner→rooms map; grouped WAR_PRIORITY
 *               constants; composite userStrength mixed into war target priority.
 */

'use strict';

const profiler = require("tools.profiler");

let diplomacyCache = {};

// Hysteresis & smoothing constants for war target stability.
const THREAT_ADD = -25;          // standing must reach this to join THREATS
const THREAT_REMOVE = -5;        // ...and rise above this to leave
const ENEMY_ADD = -300;
const ENEMY_REMOVE = -200;
const THREAT_PEACE_TICKS = 20000; // no combat damage from them for this long → allow recovery
const WAR_TARGETS_MAX = 3;
const WAR_TARGETS_REBUILD_COOLDOWN = 25; // recompute list at most this often
const WAR_TARGETS_EMA_ALPHA = 0.15;      // smoothing factor on per-user priority
const WAR_TARGETS_STICKY_BONUS = 30;     // score nudge for users already on the list

// War-target qualification — what makes a user "deserve" attack.
// The pool is built in two tiers: we only fall through to the opportunistic
// tier when the worthy tier is empty (peace mode → pick on weaker neighbours
// we can actually handle). When BOTH tiers are empty, WAR_TARGETS is empty
// and the bot focuses on economy.
const AGGRESSOR_RECENCY_TICKS = 5000;        // we took combat damage from them within this window
const ENCROACH_DISTANCE = 2;                 // their rooms within this many of ours = encroachment
const ENCROACH_MIN_THREAT_LEVEL = 2;         // ...and they need at least this much hostile signal
const OPPORTUNISTIC_DISTANCE = 3;            // peace-mode targets must be within this distance
const OPPORTUNISTIC_STRENGTH_RATIO = 0.7;    // ...and at this fraction of our strength or weaker
const MANUAL_WAR_TARGET_PRIORITY = 9999;     // synthetic priority for config-declared targets

// Raw-priority weights for buildWarTargets — grouped so tuning is one place.
const WAR_PRIORITY = {
    standingDivisor: 10,         // negative standing / 10 contributes to raw
    lastActionBase: 50,          // bonus that decays over 500 ticks from lastAggression
    lastActionDecayTicks: 500,
    intelCombatBase: 80,         // recent combat in their room
    intelCombatDecayTicks: 300,
    intelArmedBase: 60,          // recent armed hostile sighting
    intelArmedDecayTicks: 200,
    intelThreatHigh: 40,         // threatLevel >= 3 in their room
    intelClose: 70,              // their room within 3 of one of mine
    intelTowers: 30,             // they have towers in this room
    strengthPerLevel: 8,         // subtracted so weaker targets we can handle rank higher
    strengthCap: 60              // ...capped so a 0-strength nobody doesn't drown out a close aggressor
};

// trackThreat gate: at most one standing hit per user per this many ticks.
// Without it, a single 50-tick engagement compounds into 50 standing hits.
const TRACK_THREAT_COOLDOWN = 20;
const STANDING_FLOOR = -1500;

let hostileTowerTick = -1;
const hostileTowerSeen = Object.create(null);
let ownedStandingTick = -1;
const ownedStandingSeen = Object.create(null);

function noteHostileTowers(room) {
    if (hostileTowerTick !== Game.time) {
        hostileTowerTick = Game.time;
        for (const key in hostileTowerSeen) delete hostileTowerSeen[key];
    }
    if (hostileTowerSeen[room.name]) return;
    hostileTowerSeen[room.name] = true;

    const intel = INTEL[room.name];
    if (intel && intel.towers) return;
    const towers = room.towers || [];
    if (!towers.length) return;
    let n = 0;
    for (let i = 0; i < towers.length; i++) {
        if (towers[i] && !towers[i].my) n++;
    }
    if (!n) return;
    if (!INTEL[room.name]) INTEL[room.name] = {name: room.name};
    INTEL[room.name].towers = n;
    purgeBadRoute(room.name);
}

function applyOwnedHostileStanding(room, currentTime) {
    if (ownedStandingTick !== Game.time) {
        ownedStandingTick = Game.time;
        for (const key in ownedStandingSeen) delete ownedStandingSeen[key];
    }
    if (ownedStandingSeen[room.name]) return;
    ownedStandingSeen[room.name] = true;

    const intel = INTEL[room.name];
    if (!intel || intel.user !== MY_USERNAME || intel.isHighway) return;

    const neutrals = _.uniq(room.hostileCreeps.map(c => c.owner.username));
    for (const user of neutrals) {
        if (user === MY_USERNAME || user === 'Invader' || user === 'Source Keeper' ||
            FRIENDLIES.includes(user)) continue;

        if (!Memory._userList) Memory._userList = {};
        const cache = Memory._userList;
        const userEntry = cache[user] || {standing: 0};

        if ((userEntry.lastAction || 0) + 50 > currentTime) continue;

        userEntry.standing = Math.max((userEntry.standing || 0) - 0.75, STANDING_FLOOR);
        userEntry.lastAction = currentTime;
        userEntry.lastChange = currentTime;
        cache[user] = userEntry;
    }
}

// Stale-user prune: how often, and how old/inactive a user must be to drop.
const USERLIST_PRUNE_INTERVAL = 5000;
const USERLIST_PRUNE_INACTIVE_TICKS = 50000;
const NPC_USERS = {Invader: true, 'Source Keeper': true};

function skipWarCandidate(name, manualSet) {
    if (!name || name === MY_USERNAME || name === 'undefined' || name.length < 2) return true;
    if (NPC_USERS[name]) return true;
    if (FRIENDLIES.includes(name) || NO_DIRECT_ATTACKS.includes(name)) return true;
    if (manualSet && manualSet.has(name)) return true;
    return false;
}

function ownerHasOwnedRoom(rooms, name) {
    if (!rooms) return false;
    for (let i = 0; i < rooms.length; i++) {
        if (rooms[i] && rooms[i].owner === name) return true;
    }
    return false;
}

function collectWarCandidateNames(ownerToRooms, manualSet) {
    const names = [];
    const seen = new Set();
    for (const name in Memory._userList) {
        if (skipWarCandidate(name, manualSet)) continue;
        seen.add(name);
        names.push(name);
    }
    // Scouted INTEL owners are eligible even with no standing history (opportunistic /
    // encroachment). Reservations-only names stay out — no owned room to prosecute.
    for (const name in ownerToRooms) {
        if (seen.has(name) || skipWarCandidate(name, manualSet)) continue;
        if (!ownerHasOwnedRoom(ownerToRooms[name], name)) continue;
        seen.add(name);
        names.push(name);
    }
    // Config HOSTILES are already unioned into ENEMIES; they must still enter this
    // list or they never get scored (they may have no _userList row and no INTEL yet).
    const hostiles = HOSTILES || [];
    for (let i = 0; i < hostiles.length; i++) {
        const name = hostiles[i];
        if (seen.has(name) || skipWarCandidate(name, manualSet)) continue;
        seen.add(name);
        names.push(name);
    }
    return names;
}

function evaluateWarSignals(name, user, userRooms, currentTime) {
    let minDistance = 99;
    let encroachingHostile = false;
    for (let i = 0; i < userRooms.length; i++) {
        const intel = userRooms[i];
        if (!intel || !intel.name) continue;
        const dist = findClosestOwnedRoom(intel.name, true, 1, false, true) || 99;
        if (dist < minDistance) minDistance = dist;
        if (dist <= ENCROACH_DISTANCE) {
            const hostileSignal = intel.lastCombat || intel.armedHostile
                || (intel.threatLevel || 0) >= ENCROACH_MIN_THREAT_LEVEL || intel.towers;
            if (hostileSignal) encroachingHostile = true;
        }
    }

    const strength = userStrength(name);
    const isHostile = (HOSTILES || []).includes(name);
    const isEnemy = ENEMIES.includes(name);
    const isAggressor = !!(user.lastAggression
        && (currentTime - user.lastAggression) < AGGRESSOR_RECENCY_TICKS);
    const closeEnough = minDistance <= OPPORTUNISTIC_DISTANCE;
    const weakEnough = strength < (global.MY_STRENGTH || 1) * OPPORTUNISTIC_STRENGTH_RATIO;

    if (isHostile) return {tier: 'worthy', reason: 'HOSTILES', minDistance, strength};
    if (isEnemy) return {tier: 'worthy', reason: 'ENEMY', minDistance, strength};
    if (isAggressor) return {tier: 'worthy', reason: 'combat', minDistance, strength};
    if (encroachingHostile) return {tier: 'worthy', reason: `encroach d${minDistance}`, minDistance, strength};
    if (closeEnough && weakEnough) {
        return {tier: 'opportunistic', reason: `weak d${minDistance} s${strength.toFixed(1)}`, minDistance, strength};
    }
    if (!closeEnough && !weakEnough) {
        return {tier: null, reason: `far d${minDistance} strong s${strength.toFixed(1)}`, minDistance, strength};
    }
    if (!closeEnough) return {tier: null, reason: `far d${minDistance}`, minDistance, strength};
    return {tier: null, reason: `strong s${strength.toFixed(1)}`, minDistance, strength};
}

function skipWarReason(name, manualSet) {
    if (!name || name === MY_USERNAME || name === 'undefined' || name.length < 2) return 'invalid';
    if (NPC_USERS[name]) return 'npc';
    if (FRIENDLIES.includes(name)) return 'friend';
    if (NO_DIRECT_ATTACKS.includes(name)) return 'no-direct';
    if (manualSet && manualSet.has(name)) return 'manual';
    return null;
}

class DiplomacyControl {
    static refreshFriendlies() {
        if (!global.LOAN_LIST) global.LOAN_LIST = [];
        if (!global.MANUAL_FRIENDS) global.MANUAL_FRIENDS = [];
        if (!Memory.tempHostiles) Memory.tempHostiles = {};

        const currentTime = Game.time;
        for (const name in Memory.tempHostiles) {
            if (Memory.tempHostiles[name].tick <= currentTime) delete Memory.tempHostiles[name];
        }

        global.FRIENDLIES = _.union(
            LOAN_LIST,
            MY_USERNAME ? [MY_USERNAME] : [],
            ['Shibdib'],
            MANUAL_FRIENDS
        ).filter(u => u && !Memory.tempHostiles[u]);
        global.FRIENDLIES_SET = new Set(global.FRIENDLIES);
        global.HOSTILES_SET = new Set(HOSTILES || []);

        return global.FRIENDLIES;
    }

    static trackThreat(creep) {
        const {room, hits, hitsMax, memory} = creep;
        const currentTime = Game.time;

        // Write only when hits change: the first sighting and every hit change still store.
        const prevHits = memory._lastHits;
        const damaged = hits < (prevHits || hitsMax);
        if (prevHits !== hits) memory._lastHits = hits;

        if (!INTEL[room.name]) INTEL[room.name] = {name: room.name};

        const owned = !!(room.controller && room.controller.my);
        if (!owned) noteHostileTowers(room);

        if (!damaged) {
            if (room._threatQuietTick === currentTime) return;
            if (!room.hostileCreeps.length) {
                room._threatQuietTick = currentTime;
                return;
            }
        } else {
            const intel = INTEL[room.name];
            intel.lastCombat = currentTime;
            intel.armedHostile = currentTime;

            const friendSet = typeof FRIENDLIES_SET !== 'undefined' ? FRIENDLIES_SET : null;
            const ownerIsFriend = intel.user && (friendSet ? friendSet.has(intel.user) : FRIENDLIES.includes(intel.user));
            const isHostileRoom = intel.user && !ownerIsFriend;
            if (isHostileRoom) purgeBadRoute(room.name);
            if (isHostileRoom && memory.destination !== room.name) return;

            const hostiles = room.hostileCreeps || [];
            const seen = Object.create(null);
            for (let i = 0; i < hostiles.length; i++) {
                const c = hostiles[i];
                const user = c.owner && c.owner.username;
                if (!user || user === MY_USERNAME || user === 'Invader' || user === 'Source Keeper') continue;
                if (seen[user]) continue;
                const ranged = c.hasActiveBodyparts(RANGED_ATTACK) && c.pos.inRangeTo(creep, 3);
                const melee = c.hasActiveBodyparts(ATTACK) && c.pos.isNearTo(creep);
                if (!ranged && !melee) continue;
                seen[user] = true;

                if (!Memory._userList) Memory._userList = {};
                const cache = Memory._userList;
                const userEntry = cache[user] || {standing: 0};

                if ((userEntry.lastAggression || 0) + TRACK_THREAT_COOLDOWN > currentTime) continue;

                const multiplier = intel.user === MY_USERNAME ? 3 : 1.0;
                const friendlyUser = friendSet ? friendSet.has(user) : FRIENDLIES.includes(user);
                let standing = userEntry.standing || 0;
                standing -= (friendlyUser ? 1.5 : 3.5) * multiplier;
                standing = Math.max(standing, STANDING_FLOOR);

                userEntry.standing = standing;
                userEntry.lastAggression = currentTime;
                userEntry.lastAction = currentTime;
                userEntry.lastChange = currentTime;
                cache[user] = userEntry;
                try {
                    const intelMod = require('playerIntel');
                    intelMod.noteHit(user, intel.user !== MY_USERNAME, currentTime);
                    if (c.body && intelMod.noteBoost) {
                        let boosted = false;
                        const body = c.body;
                        const parts = body.length < 50 ? body.length : 50;
                        for (let p = 0; p < parts; p++) {
                            if (body[p] && body[p].boost) {
                                boosted = true;
                                break;
                            }
                        }
                        if (boosted) intelMod.noteBoost(user, currentTime);
                    }
                } catch (e) { /* intel optional */
                }
            }
        }

        if (owned && room.hostileCreeps.length) applyOwnedHostileStanding(room, currentTime);
    }

    static isEnemy(username) {
        return ENEMIES.includes(username) || THREATS.includes(username);
    }

    run() {
        DiplomacyControl.refreshFriendlies();

        if (!Memory._userList || !(Memory._userList instanceof Object)) Memory._userList = {};
        if (!Memory.tempHostiles) Memory.tempHostiles = {};

        const currentTime = Game.time;

        if (!diplomacyCache.tick || diplomacyCache.tick !== currentTime) {
            const tempHostileNames = Object.keys(Memory.tempHostiles);

            // Standing decay does not need INTEL. War-target rebuild (every 25
            // ticks) is the only diplomacy path that walks byOwner. Forcing
            // getIntelIndexes here billed 20–50 as house every tick.
            const forceWarRebuild = !Memory.warTargets || !Memory._lastWarTargetsBuild
                || Memory._lastWarTargetsBuild + WAR_TARGETS_REBUILD_COOLDOWN <= currentTime;
            let ownerToRooms = {};
            if (forceWarRebuild) {
                const indexes = global.getIntelIndexes ? global.getIntelIndexes(currentTime) : {byOwner: {}};
                ownerToRooms = indexes.byOwner || {};
            }

            // Composite strength of our own empire — comparison baseline for highCommand
            // (siege feasibility, candidate filter, scoreTarget gap penalty).
            global.MY_STRENGTH = userStrength(MY_USERNAME);

            this._threatManager(ownerToRooms);

            // Temp-hostiles go onto THREATS so defenders engage them, but they're NOT pushed
            // onto ENEMIES — that would trigger sieges, which is too escalatory for a temporary
            // mark. Use the standing system if you want full enemy status.
            if (tempHostileNames.length) global.THREATS = _.union(global.THREATS, tempHostileNames);

            diplomacyCache = {tick: currentTime};
        }
    }

    _threatManager(ownerToRooms) {
        const currentTime = Game.time;
        global.ENEMIES = [];
        global.THREATS = [];

        // Use last tick's classification for the at-war signal so decay rate isn't dependent
        // on the iteration order of Memory._userList.
        let isAtWar = false;
        for (const name in Memory._userList) {
            const u = Memory._userList[name];
            if (u && (u.isEnemy || u.isThreat)) {
                isAtWar = true;
                break;
            }
        }
        const decayRate = isAtWar ? 0.1 : 0.3;
        const recoveryRate = isAtWar ? 0.5 : 1.0;

        for (const name in Memory._userList) {
            if (!name || name === MY_USERNAME || name === 'undefined' || name.length < 2) continue;

            const user = Memory._userList[name];
            let currentRating = user.standing || 0;

            // Decay block — only skip when the user genuinely changed recently. Classification still runs.
            const decayEligible = (user.lastChange || 0) + 25 < currentTime
                && (user.lastAction || 0) + 25 < currentTime;
            if (decayEligible) {
                // Combat threats stay locked until they have not shot us for THREAT_PEACE_TICKS.
                // Trespass-only threats (no lastAggression) recover so THREATS is not a one-way door.
                const recentCombat = user.lastAggression
                    && (currentTime - user.lastAggression) < THREAT_PEACE_TICKS;
                const protectedFromDecay = user.isThreat && currentRating < THREAT_REMOVE && recentCombat;
                if (!protectedFromDecay) {
                    currentRating = (currentRating > 5)
                        ? currentRating - decayRate
                        : currentRating + recoveryRate;
                    currentRating = Math.max(STANDING_FLOOR, Math.min(100, currentRating));
                    user.lastChange = currentTime;
                }
            }

            // Hysteresis: separate add/remove thresholds so users don't flicker on/off the lists.
            const forcedEnemy = COMBAT_SERVER && !FRIENDLIES.includes(name);
            if (user.isEnemy) {
                if (forcedEnemy || currentRating < ENEMY_REMOVE) ENEMIES.push(name);
                else user.isEnemy = false;
            } else if (forcedEnemy || currentRating < ENEMY_ADD) {
                ENEMIES.push(name);
                user.isEnemy = true;
            }
            if (user.isThreat) {
                if (currentRating < THREAT_REMOVE) THREATS.push(name);
                else user.isThreat = false;
            } else if (currentRating < THREAT_ADD) {
                THREATS.push(name);
                user.isThreat = true;
            }

            user.standing = Math.round(currentRating * 100) / 100;
        }

        if (currentTime % USERLIST_PRUNE_INTERVAL === 0) this._pruneUserList(currentTime);

        global.ENEMIES = _.union(ENEMIES, HOSTILES || []);
        global.THREATS = _.union(THREATS, HOSTILES || []);

        // Throttle the WAR_TARGETS rebuild — it iterates INTEL per user (plus findClosest + userStrength per candidate).
        // In between rebuilds we simply re-publish the persisted list so the global stays consistent.
        const forceWarRebuild = !Memory.warTargets || !Memory._lastWarTargetsBuild
            || Memory._lastWarTargetsBuild + WAR_TARGETS_REBUILD_COOLDOWN <= currentTime;
        if (forceWarRebuild) {
            this._buildWarTargets(currentTime, ownerToRooms);
            Memory._lastWarTargetsBuild = currentTime;
        } else {
            global.WAR_TARGETS = Memory.warTargets;
        }
    }

    _buildWarTargets(currentTime, ownerToRooms) {
        if (!Memory.warTargets) Memory.warTargets = [];
        const previousMembers = new Set(Memory.warTargets.map(t => t && t.user).filter(Boolean));

        // Config-declared always-war list. Bypasses every qualification check below
        // and is always emitted into WAR_TARGETS even when we'd otherwise be at peace.
        const manualList = (global.MANUAL_WAR_TARGETS || []).filter(u =>
            u && u !== MY_USERNAME && !FRIENDLIES.includes(u)
        );
        const manualSet = new Set(manualList);

        // Two-tier candidate pools from _userList PLUS scouted INTEL owners.
        // We only fall through to opportunistic when worthy is empty (peace mode →
        // pick on weaker neighbours we can handle). When both tiers are empty, we
        // emit just the manual list and the bot stays on economy.
        const worthy = [];
        const opportunistic = [];
        const candidates = collectWarCandidateNames(ownerToRooms, manualSet);
        let playerIntel = null;
        try {
            playerIntel = require('playerIntel');
            playerIntel.prune(currentTime);
        } catch (e) { /* intel optional */
        }

        for (let i = 0; i < candidates.length; i++) {
            const name = candidates[i];
            const tracked = Memory._userList[name];
            const user = tracked || {};
            const userRooms = ownerToRooms[name] || [];
            const signals = evaluateWarSignals(name, user, userRooms, currentTime);

            if (!signals.tier) {
                if (tracked && user.warPriority) {
                    const decayed = Math.round(user.warPriority * (1 - WAR_TARGETS_EMA_ALPHA));
                    user.warPriority = decayed > 1 ? decayed : undefined;
                }
                continue;
            }

            // Raw priority — same formula as before; the difference is who's allowed
            // into this scoring step.
            let raw = user.standing < 0 ? -user.standing / WAR_PRIORITY.standingDivisor : 0;
            if (user.lastAggression) {
                raw += WAR_PRIORITY.lastActionBase
                    * Math.max(0, 1 - (currentTime - user.lastAggression) / WAR_PRIORITY.lastActionDecayTicks);
            }
            let ownedRooms = 0;
            let ownedEnergy = 0;
            let ownedEco = 0;
            const ownedLevels = [];
            for (const intel of userRooms) {
                const dist = findClosestOwnedRoom(intel.name, true, 1, false, true) || 99;
                if (intel.lastCombat) {
                    raw += WAR_PRIORITY.intelCombatBase
                        * Math.max(0, 1 - (currentTime - intel.lastCombat) / WAR_PRIORITY.intelCombatDecayTicks);
                }
                if (intel.armedHostile) {
                    raw += WAR_PRIORITY.intelArmedBase
                        * Math.max(0, 1 - (currentTime - intel.armedHostile) / WAR_PRIORITY.intelArmedDecayTicks);
                }
                if (intel.threatLevel >= 3) raw += WAR_PRIORITY.intelThreatHigh;
                if (dist <= 3) raw += WAR_PRIORITY.intelClose;
                if (intel.towers) raw += WAR_PRIORITY.intelTowers;
                if (intel.owner === name) {
                    ownedRooms++;
                    ownedLevels.push(intel.level || 0);
                    ownedEnergy += (intel.storageEnergy || 0) + (intel.terminalEnergy || 0);
                    ownedEco += (intel.sources || 1) * Math.max(1, intel.level || 1);
                }
            }
            if (playerIntel) {
                if (ownedRooms) {
                    playerIntel.seal(name, {
                        n: ownedRooms,
                        levels: ownedLevels,
                        energy: ownedEnergy,
                        eco: ownedEco,
                    }, currentTime);
                }
                raw += playerIntel.hateOf(name, currentTime);
                raw += playerIntel.economyNudge(name, currentTime);
            }

            const strength = userStrength(name);
            raw -= Math.min(strength * WAR_PRIORITY.strengthPerLevel, WAR_PRIORITY.strengthCap);
            raw = Math.round(raw);

            // EMA smoothing. Only persist on a real _userList row.
            const prevEMA = user.warPriority != null ? user.warPriority : raw;
            const smoothed = Math.round(prevEMA * (1 - WAR_TARGETS_EMA_ALPHA) + raw * WAR_TARGETS_EMA_ALPHA);
            if (tracked) user.warPriority = smoothed;

            const ranking = smoothed + (previousMembers.has(name) ? WAR_TARGETS_STICKY_BONUS : 0);
            const entry = {user: name, priority: smoothed, ranking, reason: signals.reason};
            if (signals.tier === 'worthy') worthy.push(entry); else opportunistic.push(entry);
        }

        // Manual targets always go on the list, with synthetic max priority. The
        // remaining slots are filled from the worthy pool, or from opportunistic
        // when worthy is empty (peace-mode aggression).
        const targets = manualList.map(name => ({
            user: name, priority: MANUAL_WAR_TARGET_PRIORITY, manual: true, reason: 'manual',
        }));
        const remainingSlots = WAR_TARGETS_MAX - targets.length;
        if (remainingSlots > 0) {
            const pool = worthy.length ? worthy : opportunistic;
            pool.sort((a, b) => b.ranking - a.ranking);
            for (let i = 0; i < remainingSlots && i < pool.length; i++) {
                targets.push({user: pool[i].user, priority: pool[i].priority});
            }
        }

        Memory.warTargets = targets;
        global.WAR_TARGETS = targets;
    }

    _pruneUserList(currentTime) {
        // Drop users we haven't seen acting in a very long time, aren't classified, and whose
        // standing has decayed back to neutral. Keeps Memory._userList from growing forever.
        for (const name in Memory._userList) {
            const u = Memory._userList[name];
            if (!u) {
                delete Memory._userList[name];
                continue;
            }
            if (u.isEnemy || u.isThreat) continue;
            if (FRIENDLIES.includes(name)) continue;
            const inactive = !u.lastAction || (currentTime - u.lastAction) > USERLIST_PRUNE_INACTIVE_TICKS;
            const neutral = Math.abs(u.standing || 0) < 5;
            if (inactive && neutral) delete Memory._userList[name];
        }
    }
}

/**
 * Console helper — temporarily treat a user as hostile (drop from FRIENDLIES, add to THREATS)
 * for `ticks` ticks. Persists across global resets via Memory.tempHostiles. Does not modify
 * permanent standing — use for one-off retaliation or testing without burning the relationship.
 *
 * Usage: markHostile('PlayerName')           // 1500 ticks default
 *        markHostile('PlayerName', 5000)
 */
global.markHostile = function (username, ticks = 1500) {
    if (!username) {
        console.log('usage: markHostile(username, ticks=1500)');
        return;
    }
    if (!Memory.tempHostiles) Memory.tempHostiles = {};
    Memory.tempHostiles[username] = {tick: Game.time + ticks, added: Game.time};
    diplomacyCache = {};   // force re-evaluation on the next tick
    console.log(`Marked ${username} as temp-hostile for ${ticks} ticks (until tick ${Game.time + ticks}).`);
};

global.clearHostile = function (username) {
    if (!Memory.tempHostiles || !Memory.tempHostiles[username]) {
        console.log(`${username} is not in tempHostiles.`);
        return;
    }
    delete Memory.tempHostiles[username];
    diplomacyCache = {};
    console.log(`Cleared temp-hostile mark on ${username}.`);
};

global.listHostile = function () {
    const list = Memory.tempHostiles || {};
    const names = Object.keys(list);
    if (!names.length) {
        console.log('No active temp-hostile marks.');
        return;
    }
    console.log('\nActive temp-hostile marks:');
    for (const name of names) {
        const ticksLeft = list[name].tick - Game.time;
        console.log(`  ${name.padEnd(18)} ${ticksLeft} ticks remaining`);
    }
};

profiler.registerClass(DiplomacyControl, 'DiplomacyControl');
global.refreshFriendlies = DiplomacyControl.refreshFriendlies;
module.exports = DiplomacyControl;


// ============================================================
//                    CONSOLE COMMAND
// ============================================================

global.diplomacyReport = function () {
    const currentTime = Game.time;
    const users = Memory._userList || {};

    console.log(`\nDIPLOMACY REPORT — tick ${currentTime}`);
    console.log(`MY_STRENGTH: ${(global.MY_STRENGTH || 0).toFixed(1)}  |  FRIENDLIES: ${FRIENDLIES.length}  THREATS: ${THREATS.length}  ENEMIES: ${ENEMIES.length}`);

    const sortedUsers = Object.keys(users)
        .filter(name => name && name !== MY_USERNAME && name !== 'undefined' && name.length > 1)
        .sort((a, b) => users[b].standing - users[a].standing)
        .slice(0, 12);

    console.log(`\nTop standings (12):`);
    console.log(`  ${'user'.padEnd(18)} ${'standing'.padStart(8)} ${'strength'.padStart(8)}  last action`);
    for (const name of sortedUsers) {
        const u = users[name];
        const strength = userStrength(name).toFixed(1);
        const lastAction = u.lastAction ? `${currentTime - u.lastAction} ticks ago` : '-';
        console.log(`  ${name.padEnd(18)} ${u.standing.toFixed(1).padStart(8)} ${strength.padStart(8)}  ${lastAction}`);
    }

    const idx = global.getIntelIndexes ? global.getIntelIndexes(currentTime) : {byOwner: {}};
    const ownerToRooms = idx.byOwner || {};
    const manualSet = new Set((global.MANUAL_WAR_TARGETS || []).filter(u =>
        u && u !== MY_USERNAME && !FRIENDLIES.includes(u)
    ));
    const onList = new Set((global.WAR_TARGETS || []).map(t => t && t.user).filter(Boolean));

    if (global.WAR_TARGETS && global.WAR_TARGETS.length) {
        console.log(`\nWar targets (${global.WAR_TARGETS.length}):`);
        console.log(`  ${'user'.padEnd(18)} ${'priority'.padStart(8)} ${'strength'.padStart(8)}  why`);
        for (const t of global.WAR_TARGETS) {
            const why = t.reason || (t.manual ? 'manual' : '-');
            console.log(`  ${t.user.padEnd(18)} ${String(t.priority).padStart(8)} ${userStrength(t.user).toFixed(1).padStart(8)}  ${why}`);
        }
    } else {
        console.log(`\nNo active war targets.`);
    }

    try {
        const rows = require('playerIntel').monitorRows(currentTime) || [];
        if (rows.length) {
            console.log('\nPlayer intel:');
            for (let i = 0; i < rows.length; i++) {
                const row = rows[i];
                console.log(`  ${String(row.u).padEnd(12)} hate ${String(row.h).padStart(3)}  rooms ${row.n || 0}  energy ${row.e || 0}k  boosts ${row.b || 0}  stuck ${row.x || 0}`);
            }
        }
    } catch (e) { /* intel optional */
    }

    const camp = Memory._campaign;
    if (camp && camp.user) {
        const age = camp.started != null ? currentTime - camp.started : '?';
        console.log(`\nCampaign: ${camp.user}  ${camp.sector || '-'}  ${camp.phase || 'hold'}  focus ${camp.focus || '-'}  [${camp.reason || '-'}]  age ${age}`);
        if (camp.rooms && camp.rooms.length) console.log(`  rooms: ${camp.rooms.join(', ')}`);
    } else {
        console.log(`\nNo active campaign.`);
    }

    const others = [];
    const candidates = collectWarCandidateNames(ownerToRooms, manualSet);
    for (let i = 0; i < candidates.length; i++) {
        const name = candidates[i];
        if (onList.has(name)) continue;
        const ev = evaluateWarSignals(name, users[name] || {}, ownerToRooms[name] || [], currentTime);
        others.push({name, tier: ev.tier || 'skip', reason: ev.reason});
    }
    others.sort((a, b) => {
        const rank = {worthy: 0, opportunistic: 1, skip: 2};
        return (rank[a.tier] - rank[b.tier]) || a.name.localeCompare(b.name);
    });
    if (others.length) {
        console.log(`\nOther candidates (not on list):`);
        console.log(`  ${'user'.padEnd(18)} ${'tier'.padStart(14)}  why`);
        const limit = Math.min(8, others.length);
        for (let i = 0; i < limit; i++) {
            const o = others[i];
            console.log(`  ${o.name.padEnd(18)} ${o.tier.padStart(14)}  ${o.reason}`);
        }
        if (others.length > limit) console.log(`  ... ${others.length - limit} more`);
    }

    const filtered = [];
    const seenFilter = new Set();
    const consider = Object.keys(users);
    for (const name in ownerToRooms) consider.push(name);
    for (let i = 0; i < consider.length; i++) {
        const name = consider[i];
        if (seenFilter.has(name) || onList.has(name)) continue;
        seenFilter.add(name);
        const why = skipWarReason(name, manualSet);
        if (why && why !== 'invalid' && why !== 'npc' && why !== 'manual') filtered.push({name, why});
    }
    if (filtered.length) {
        console.log(`\nFiltered:`);
        for (let i = 0; i < Math.min(6, filtered.length); i++) {
            console.log(`  ${filtered[i].name.padEnd(18)}  ${filtered[i].why}`);
        }
    }

    let recentOffenders = 0;
    let tracked = 0;
    for (const name in users) {
        if (!name || name === MY_USERNAME || name === 'undefined' || name.length < 2) continue;
        const u = users[name];
        if (u.lastAction && currentTime - u.lastAction < 500) recentOffenders++;
        tracked++;
    }

    console.log(`\nActive in last 500 ticks: ${recentOffenders}  |  users tracked: ${tracked}\n`);
};

