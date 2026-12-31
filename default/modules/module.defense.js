/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */
const profiler = require("tools.profiler");
const towers = require('module.towerController');
const {addToMad} = require('hcNukes');
const {notify, formatElapsed, compactNumber} = require('module.notifications');
const {readThreat, threatHolds, threatClear, assistStillNeeded, ASSIST_UNSEEN_TICKS} = require('module.threatDecay');
const homeDefense = require('module.homeDefense');
const {getColonyRole} = require('module.colonyProfile');
const ROOM_STATE_CACHE = {};

// Re-send an "ongoing attack" reminder at most this often (~3 hours real time)
const ALERT_REMINDER_TICKS = CREEP_LIFE_TIME * 2;
// Only email once a situation is actually dangerous (matches all-clear threshold)
const NOTIFY_MIN_THREAT = 3;
const NOTIFY_CRITICAL_RANGE = 10;
const NOTIFY_MIN_COMBAT_POWER = 25;
const NOTIFY_MAJOR_COMBAT_POWER = 100;
const NOTIFY_COMBAT_PARTS = [ATTACK, RANGED_ATTACK, HEAL, WORK];
const NOTIFY_CRITICAL_STRUCTURES = [
    STRUCTURE_SPAWN, STRUCTURE_STORAGE, STRUCTURE_TERMINAL, STRUCTURE_FACTORY,
    STRUCTURE_POWER_SPAWN, STRUCTURE_EXTENSION, STRUCTURE_TOWER,
];
const SAFEMODE_TIER1_STRUCTURES = [
    STRUCTURE_SPAWN, STRUCTURE_STORAGE, STRUCTURE_TERMINAL, STRUCTURE_FACTORY, STRUCTURE_POWER_SPAWN,
];
const SAFEMODE_CRISIS_MIN_URGENCY = 50;
const SAFEMODE_MIN_RESERVE = 1;
// track attackstate for each room
const ALERT_STATE_TRACKING = {};

class DefenseManager {
    constructor(room) {
        this.room = room;
    }

    run() {
        if (Game.time % 1000 === 0) this._pruneRoomStateCache();

        const t0 = Game.cpu.getUsed();
        const mark = (tag, start) => {
            if (typeof noteHot === 'function') {
                noteHot('df.' + tag, this.room.name, Game.cpu.getUsed() - start);
            }
        };

        const nukeEtaEarly = this.room.memory.nuke;
        if (typeof nukeEtaEarly === 'number' && nukeEtaEarly <= 20) {
            towers.noteIncomingDamage(this.room.name);
        }

        const tTw = t0;
        towers.towerController(this.room);
        mark('tw', tTw);

        const tInv = Game.cpu.getUsed();
        this.room.invaderCheck();
        mark('inv', tInv);

        const intel = INTEL[this.room.name];
        const hostiles = this.room.hostileCreeps;
        const armedHostiles = [];
        const playerArmed = [];
        for (let i = 0; i < hostiles.length; i++) {
            const hostile = hostiles[i];
            const profile = towers.combatProfile(hostile);
            if (!(profile.attack || profile.ranged || profile.work || profile.claim)) continue;
            armedHostiles.push(hostile);
            if (hostile.owner && hostile.owner.username !== 'Invader') playerArmed.push(hostile);
        }
        const underAttack = armedHostiles.length > 0;

        // towerController used to set this — labTech, shuttle, terminal, and spawn still read it
        if (underAttack) {
            ALERT_STATE_TRACKING[this.room.name] = Game.time;
            if (!this.room.memory.dangerousAttack) this.room.memory.dangerousAttack = true;
            this.alertHostileAttack();
            if (playerArmed.length) {
                this.safeModeManager();
                if (intel && !intel.requestingSupport) intel.requestingSupport = true;
            }
        } else {
            if (this.room.memory.dangerousAttack) this.room.memory.dangerousAttack = undefined;
            if (intel && intel.requestingSupport) intel.requestingSupport = undefined;
            if (!ALERT_STATE_TRACKING[this.room.name] || Game.time - ALERT_STATE_TRACKING[this.room.name] > ALERT_REMINDER_TICKS) {
                clearHostileAlert(this.room);
                delete ALERT_STATE_TRACKING[this.room.name];
            }
            // A one-tick gap used to forget a deferred safe-mode bid. Hold it
            // while the decayed level is still a player-scale contact.
            const cooled = threatClear(INTEL[this.room.name], Game.time, 3);
            if (this.room.memory.safeModeDeferred && cooled) delete this.room.memory.safeModeDeferred;
        }

        // Only armed hostiles can justify a rambo or exit camp. Unarmed scouts cannot.
        considerHomeDefense(this.room, armedHostiles);

        if (!global.RAMPARTS_SET || RAMPART_ACCESS) {
            const tRm = Game.cpu.getUsed();
            this.rampartManager();
            mark('rm', tRm);
        }

        const nukeEta = this.room.memory.nuke;
        if (Game.time % 100 === 0 || (typeof nukeEta === 'number' && nukeEta <= 200)) {
            this.handleNukeAttack(Game.time % 100 === 0);
        }

        const tPr = Game.cpu.getUsed();
        this.applyPressure();
        mark('pr', tPr);

        if (Game.time % 10 === 0) {
            const exits = (typeof global.roomExits === 'function' ? global.roomExits(this.room.name) : Game.map.describeExits(this.room.name)) || {};
            let warn;
            for (const dir in exits) {
                const intel = INTEL[exits[dir]];
                if (!intel) continue;
                // Other players' rooms always look "hot" (their own garrison).
                // Only unowned/ours staging next door is an incoming attack.
                if (intel.owner && intel.owner !== MY_USERNAME) continue;
                if (intel.reservation && intel.reservation !== MY_USERNAME) continue;
                // Same floor as spawnEssential intelIncomingNeighborThreat.
                // An invader (threat 2) in the next room is that room's
                // towers or its remote patrol, not a warning here. The
                // 200-tick tail still holds a player warning for the market
                // and the observer. Defender spawn uses a shorter tail.
                if (threatHolds(intel, Game.time, 3)) {
                    warn = true;
                    break;
                }
            }
            if (this.room.memory.earlyWarning !== warn) {
                this.room.memory.earlyWarning = warn || undefined;
            }
        }
        const spent = Game.cpu.getUsed() - t0;
        if (typeof noteHot === 'function') {
            noteHot('df', this.room.name, spent);
        }
    }

    _pruneRoomStateCache() {
        for (const name of Object.keys(ROOM_STATE_CACHE)) {
            if (!Game.rooms[name]) delete ROOM_STATE_CACHE[name];
        }
    }

    rampartManager() {
        const room = this.room;
        const ramparts = room.ramparts;
        if (!ramparts.length) return;

        if (!RAMPART_ACCESS) {
            global.RAMPARTS_SET = true;
            setRampartsPublic(room, ramparts, false);
            return;
        }

        global.RAMPARTS_SET = false;
        const hostiles = room.hostileCreeps;
        if (!hostiles.length) {
            setRampartsPublic(room, ramparts, true);
            return;
        }

        if (!roomHasFriendlyVisitor(room)) {
            setRampartsPublic(room, ramparts, false);
            return;
        }

        // Allies + hostiles: close ramparts next to a hostile. Do not
        // findClosestByRange on every rampart (that was 40–50 CPU in a bunker).
        let fp = ramparts.length + ':';
        for (let i = 0; i < hostiles.length; i++) {
            fp += hostiles[i].pos.x + 'x' + hostiles[i].pos.y + ',';
        }
        const store = rampartAccessStore(room);
        const layoutFp = rampartLayoutFp(room, ramparts);
        if (store.state === 'mixed' && store.mixedFp === fp && store.fp === layoutFp) {
            return;
        }
        store.state = 'mixed';
        store.mixedFp = fp;
        store.fp = layoutFp;
        store.at = Game.time;
        const close = new Set();
        const rampMap = towers.structurePosMap(ramparts, room, '_rampartPosMap');
        for (let i = 0; i < hostiles.length; i++) {
            const near = towers.structuresNearPos(rampMap, hostiles[i].pos, 1);
            for (let j = 0; j < near.length; j++) close.add(near[j].id);
        }
        for (let i = 0; i < ramparts.length; i++) {
            const rampart = ramparts[i];
            const wantPublic = !close.has(rampart.id);
            if (rampart.isPublic !== wantPublic) rampart.setPublic(wantPublic);
            if (wantPublic && rampartCoversObstacle(room, rampart)) rampart.setPublic(false);
        }
    }

    handleNukeAttack(placeRamparts) {
        const currentTick = Game.time;
        const roomName = this.room.name;
        const flow = require('spawnFlow');
        const nukes = this.room._nukes || this.room.find(FIND_NUKES);
        this.room._nukes = nukes;
        if (!nukes.length) {
            this.room.memory.nuke = undefined;
            flow.clearNukeRepair(this.room);
            return false;
        }

        let soonest = nukes[0].timeToLand;
        for (let i = 1; i < nukes.length; i++) {
            if (nukes[i].timeToLand < soonest) soonest = nukes[i].timeToLand;
        }
        this.room.memory.nuke = soonest;
        flow.noteNukeRepair(this.room, nukes);
        if (soonest <= 20) towers.noteIncomingDamage(roomName);

        const launchRoom = nukes[0].launchRoomName;
        const launchIntel = INTEL[launchRoom];
        if (launchIntel && launchIntel.owner) addToMad(launchIntel.owner);

        // A 100-tick poll can step over the whole flee window (seen at 90,
        // next look after impact). Once a nuke is inside 200 ticks the caller
        // checks every tick; rampart sites stay on the slow pass.
        if (soonest <= 75) {
            const creeps = this.room.myCreeps || [];
            for (let c = 0; c < creeps.length; c++) {
                creeps[c].memory.fleeNukeTime = currentTick + soonest + 2;
                creeps[c].memory.fleeNukeRoom = roomName;
            }
            return true;
        }
        if (!placeRamparts) return true;

        const criticalStructures = [];
        const addCrit = (s) => {
            if (s) criticalStructures.push(s);
        };
        addCrit(this.room.storage);
        addCrit(this.room.terminal);
        addCrit(this.room.factory);
        addCrit(this.room.powerSpawn);
        const spawns = this.room.spawns || [];
        for (let i = 0; i < spawns.length; i++) addCrit(spawns[i]);
        const labs = this.room.labs || [];
        for (let i = 0; i < labs.length; i++) addCrit(labs[i]);
        const roomTowers = this.room.towers || [];
        for (let i = 0; i < roomTowers.length; i++) addCrit(roomTowers[i]);

        const covered = new Set();
        const ramparts = this.room.ramparts || [];
        for (let i = 0; i < ramparts.length; i++) {
            const r = ramparts[i];
            if (r && r.pos) covered.add(r.pos.x + 'x' + r.pos.y);
        }
        const sites = this.room.constructionSites || [];
        for (let i = 0; i < sites.length; i++) {
            const s = sites[i];
            if (s && s.pos) covered.add(s.pos.x + 'x' + s.pos.y);
        }

        const {nukeRampartTargets} = require('module.nukeTargets');
        const targets = nukeRampartTargets(nukes, criticalStructures, covered);
        const {tryCreateConstructionSite} = require('planUtils');
        for (let t = 0; t < targets.length; t++) {
            const target = targets[t];
            const pos = new RoomPosition(target.x, target.y, roomName);
            const result = tryCreateConstructionSite(pos, STRUCTURE_RAMPART);
            if (result === OK) {
                covered.add(target.x + 'x' + target.y);
            } else if (result === ERR_FULL) {
                break;
            }
        }
        return true;
    }

    applyPressure() {
        const flow = require('spawnFlow');
        const due = flow.noteRampartPressure(this.room, readThreat(INTEL[this.room.name], Game.time));
        if (!due || !due.length) return;
        let createSite;
        try {
            createSite = require('planUtils').tryCreateConstructionSite;
        } catch (e) {
            return;
        }
        const room = this.room;
        let terrain;
        try {
            terrain = Game.map.getRoomTerrain(room.name);
        } catch (e) {
            return;
        }
        const anchor = flow.roomAnchorXY(room);
        const taken = Object.create(null);
        const ramparts = room.ramparts || [];
        for (let i = 0; i < ramparts.length; i++) {
            const rampart = ramparts[i];
            if (rampart && rampart.pos) taken[rampart.pos.x + ',' + rampart.pos.y] = 1;
        }
        const sites = room.constructionSites || [];
        for (let i = 0; i < sites.length; i++) {
            const site = sites[i];
            if (site && site.pos) taken[site.pos.x + ',' + site.pos.y] = 1;
        }
        const wallBit = typeof TERRAIN_MASK_WALL === 'number' ? TERRAIN_MASK_WALL : 1;
        for (let i = 0; i < due.length; i++) {
            const rampart = due[i];
            if (!rampart || !rampart.pos) continue;
            const tile = flow.innerRampartTile(rampart.pos.x, rampart.pos.y, anchor.x, anchor.y, (x, y) => {
                if (terrain.get(x, y) & wallBit) return true;
                return !!taken[x + ',' + y];
            });
            if (!tile) {
                flow.markPressurePlaced(room, rampart.id);
                continue;
            }
            const pos = new RoomPosition(tile.x, tile.y, room.name);
            const result = createSite(pos, STRUCTURE_RAMPART);
            if (result === OK || result === ERR_INVALID_TARGET) {
                flow.markPressurePlaced(room, rampart.id);
                taken[tile.x + ',' + tile.y] = 1;
            }
        }
    }

    alertHostileAttack() {
        const hostiles = this.room.hostileCreeps;
        const threatening = [];
        for (let i = 0; i < hostiles.length; i++) {
            const creep = hostiles[i];
            if (!creep.owner || creep.owner.username === 'Invader') continue;
            const profile = towers.combatProfile(creep);
            // Attack, ranged, or dismantle. A lone CLAIM or a bare healer is not an email.
            if (!(profile.attack || profile.ranged || profile.work)) continue;
            threatening.push(creep);
        }
        if (!threatening.length) return;

        const hostileOwners = _.uniq(threatening.map(c => c.owner.username)).sort();
        sendHostileNotification(this.room, hostileOwners, threatening);
    }

    safeModeManager() {
        const room = this.room;
        const intel = INTEL[room.name];
        addThreat(room);

        if (room.controller.safeMode) {
            room.memory.defenseCooldown = undefined;
            if (room.controller.safeMode < 750 && room.level >= 5) {
                room.memory.defenseCooldown = Game.time + room.controller.safeMode + CREEP_LIFE_TIME * 0.5;
            }
            delete room.memory.safeModeDeferred;
            return;
        }

        if (!room.controller.safeModeAvailable) return;

        const threatening = mergeHostiles(getThreateningPlayerHostiles(room), getClaimHostiles(room));
        if (!threatening.length) return;

        const decision = evaluateSafeModeActivation(room, threatening);
        if (!decision.activate) {
            if (decision.deferSupport) {
                room.memory.safeModeDeferred = {
                    tick: Game.time,
                    reason: decision.reason,
                    holder: decision.holder,
                    winner: decision.winner,
                    bid: decision.bid,
                    urgency: decision.crisis && decision.crisis.urgency,
                };
            } else {
                delete room.memory.safeModeDeferred;
            }
            return;
        }

        const crisis = decision.crisis;
        delete room.memory.safeModeDeferred;
        const result = activateSafeMode(room, crisis);
        if (result !== OK) return;
        room.memory.safeModeInfo = {
            tick: Game.time,
            attackers: intel && intel.hostileOwners,
            level: intel && intel.threatLevel,
            reasons: crisis.reasons,
            vitality: crisis.vitality,
            urgency: crisis.urgency,
            bid: decision.bid,
        };
    }
}

const RAMPART_ACCESS_REFRESH = 50;

function rampartAccessStore(room) {
    const heap = (typeof global.roomHeap === 'function') ? global.roomHeap(room.name) : null;
    if (!heap) return room._rampartAccessStore || (room._rampartAccessStore = {});
    return heap.rampartAccess || (heap.rampartAccess = {});
}

function rampartLayoutFp(room, ramparts) {
    const structs = room.structures;
    const sites = room.constructionSites;
    return (ramparts ? ramparts.length : 0) + ':' + (structs ? structs.length : 0) + ':' + (sites ? sites.length : 0);
}

function roomHasFriendlyVisitor(room) {
    if (typeof FRIENDLIES === 'undefined' || !FRIENDLIES || !FRIENDLIES.length) return false;
    const creeps = room.creeps;
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        if (c && c.owner && !c.my && FRIENDLIES.includes(c.owner.username)) return true;
    }
    return false;
}

function obstaclePosSet(room) {
    const store = rampartAccessStore(room);
    const structs = room.structures || [];
    const sites = room.constructionSites || [];
    const fp = structs.length + ':' + sites.length;
    if (store.obsFp === fp && store.obsSet) return store.obsSet;
    const set = new Set();
    for (let i = 0; i < structs.length; i++) {
        const s = structs[i];
        if (!s || !s.pos) continue;
        if (OBSTACLE_OBJECT_TYPES.includes(s.structureType)) set.add(s.pos.x + 'x' + s.pos.y);
    }
    for (let i = 0; i < sites.length; i++) {
        const s = sites[i];
        if (!s || !s.pos) continue;
        if (OBSTACLE_OBJECT_TYPES.includes(s.structureType)) set.add(s.pos.x + 'x' + s.pos.y);
    }
    store.obsFp = fp;
    store.obsSet = set;
    return set;
}

function rampartCoversObstacle(room, rampart) {
    return obstaclePosSet(room).has(rampart.pos.x + 'x' + rampart.pos.y);
}

function setRampartsPublic(room, ramparts, wantPublic) {
    const state = wantPublic ? 'open' : 'closed';
    const store = rampartAccessStore(room);
    const fp = rampartLayoutFp(room, ramparts);
    if (store.state === state && store.fp === fp && store.at && store.at + RAMPART_ACCESS_REFRESH > Game.time) {
        return;
    }
    for (let i = 0; i < ramparts.length; i++) {
        const rampart = ramparts[i];
        let publicNow = wantPublic;
        if (publicNow && rampartCoversObstacle(room, rampart)) publicNow = false;
        if (rampart.isPublic !== publicNow) rampart.setPublic(publicNow);
    }
    store.state = state;
    store.fp = fp;
    store.at = Game.time;
    store.mixedFp = undefined;
}

profiler.registerClass(DefenseManager, 'DefenseManager');
module.exports = DefenseManager;
module.exports.ramboAlreadySent = ramboAlreadySent;
module.exports.homeUnderBreach = homeUnderBreach;
// Lazy so loading this module does not pull in module.nukeTargets until needed.
Object.defineProperty(module.exports, 'nukeRampartTargets', {
    enumerable: true,
    get() {
        return require('module.nukeTargets').nukeRampartTargets;
    },
});

const RAMBO_STAMP = 50;
const PICKET_ORDER_TTL = 12;
const HEAL_BOOSTS = ['LO', 'LHO2', 'XLHO2'];
const ATTACK_BOOSTS = ['UH', 'UH2O', 'XUH2O'];
const RANGED_BOOSTS = ['KO', 'KHO2', 'XKHO2'];

function borderNeedsALook(room, hostiles) {
    if (hostiles.length) return true;
    if (room.memory._rambo || room.memory._picketOrder) return true;
    if (!Game.map || !Game.map['describeExits']) return false;
    // Exits are stable; use the shared roomExits cache when available.
    const exits = (typeof global.roomExits === 'function' ? global.roomExits(room.name) : Game.map.describeExits(room.name)) || {};
    for (const dir in exits) {
        const neighbor = Game.rooms[exits[dir]];
        if (neighbor && neighbor.hostileCreeps && neighbor.hostileCreeps.length) return true;
    }
    return false;
}

function considerHomeDefense(room, hostiles) {
    if (!room || !room.controller || !room.controller.my) return;
    const list = hostiles || [];
    if (Game.time % 5 !== 0) return;
    if (!borderNeedsALook(room, list)) return;
    considerNeighborRambo(room, list);
    considerExitCamp(room, list);
}

function claimSafeModeIntent(room, hostiles) {
    const controller = room.controller;
    if (!controller) return {activate: false, reason: 'no_controller'};
    let best = null;
    let bestRange = Infinity;
    let parts = 0;
    let hits = 0;
    const list = hostiles || [];
    for (let i = 0; i < list.length; i++) {
        const hostile = list[i];
        if (!hostile || !hostile.pos) continue;
        const profile = towers.combatProfile(hostile);
        if (!profile.claim) continue;
        const range = controller.pos.getRangeTo(hostile);
        if (range < bestRange) {
            bestRange = range;
            best = hostile;
            parts = profile.claim;
            hits = hostile.hits || 0;
        }
    }
    if (!best) return {activate: false, reason: 'no_claim'};
    const open = openClaimTiles(room, controller.pos);
    const guard = homeDefense.controllerGuardState(
        rampartHitsAt(controller.pos),
        open,
        bestRange
    );
    const volley = towers.towerVolleyPower(room.towers, [best]);
    const ticksToRange = Math.max(0, bestRange - 1);
    const ticksToKill = homeDefense.ticksToLoss(hits, volley);
    const canKillFirst = ticksToKill < Infinity && ticksToKill <= ticksToRange && bestRange > 1;
    return homeDefense.claimSafeModeDecision({
        safeMode: controller.safeMode,
        safeModeAvailable: controller.safeModeAvailable,
        safeModeCooldown: controller.safeModeCooldown,
        claimParts: parts,
        claimRange: bestRange,
        exposed: guard.exposed,
        breached: guard.breached,
        walled: guard.walled,
        canKillFirst,
    });
}

function rampartHitsAt(pos) {
    if (!pos || !pos.checkForRampart) return 0;
    const rampart = pos.checkForRampart();
    return rampart && rampart.hits || 0;
}

function openClaimTiles(room, pos) {
    if (!pos || !Game.map || !Game.map.getRoomTerrain) return 1;
    const terrain = Game.map.getRoomTerrain(room.name);
    const wallBit = typeof TERRAIN_MASK_WALL === 'number' ? TERRAIN_MASK_WALL : 1;
    const steps = [[-1, -1], [-1, 0], [-1, 1], [0, -1], [0, 1], [1, -1], [1, 0], [1, 1]];
    let open = 0;
    for (let i = 0; i < steps.length; i++) {
        const x = pos.x + steps[i][0];
        const y = pos.y + steps[i][1];
        if (x < 1 || x > 48 || y < 1 || y > 48) continue;
        if (terrain.get(x, y) & wallBit) continue;
        const tile = new RoomPosition(x, y, room.name);
        if (tile.checkForBuiltWall && tile.checkForBuiltWall()) continue;
        const cover = tile.checkForRampart && tile.checkForRampart();
        if (cover && cover.hits >= homeDefense.RAMPART_SAFE_HITS) continue;
        open++;
    }
    return open;
}

function fightNumbers(creeps) {
    let dps = 0;
    let heal = 0;
    for (let i = 0; i < creeps.length; i++) {
        const creep = creeps[i];
        if (!creep) continue;
        const threat = homeDefense.combatThreat({parts: creep.body, boosted: false});
        dps += threat.dps + threat.dismantle;
        heal += threat.healPower;
    }
    return {dps, heal};
}

function boostedOnBreach(room, hostiles) {
    const ramparts = room.ramparts || [];
    const cores = [];
    if (room.storage) cores.push(room.storage);
    if (room.terminal) cores.push(room.terminal);
    const spawns = room.spawns || [];
    for (let i = 0; i < spawns.length; i++) cores.push(spawns[i]);
    for (let i = 0; i < hostiles.length; i++) {
        const hostile = hostiles[i];
        if (!hostile || !hostile.pos) continue;
        const threat = homeDefense.combatThreat({parts: hostile.body});
        if (!threat.boosted || !(threat.attack || threat.ranged || threat.work)) continue;
        if (structureNear(hostile.pos, ramparts, 2) || structureNear(hostile.pos, cores, 5)) return true;
    }
    return false;
}

let breachTick = -1;
let breachCache = Object.create(null);

/**
 * Room-level breach predicate, computed once per tick per room.
 * True when a boosted armed hostile is at a rampart or core, or when the
 * spawn or storage is taking damage while armed hostiles are present.
 */
function homeUnderBreach(room) {
    if (!room) return false;
    const now = Game.time;
    if (breachTick !== now) {
        breachTick = now;
        breachCache = Object.create(null);
    }
    const hit = breachCache[room.name];
    if (hit !== undefined) return hit;
    const value = computeHomeUnderBreach(room);
    breachCache[room.name] = value;
    return value;
}

function computeHomeUnderBreach(room) {
    const hostiles = room.hostileCreeps || [];
    let armed = false;
    for (let i = 0; i < hostiles.length; i++) {
        const profile = towers.combatProfile(hostiles[i]);
        if (profile.attack || profile.ranged || profile.work) {
            armed = true;
            break;
        }
    }
    if (!armed) return false;

    const spawns = room.spawns || [];
    for (let i = 0; i < spawns.length; i++) {
        const spawn = spawns[i];
        if (spawn && spawn.hits < spawn.hitsMax) return true;
    }
    if (room.storage && room.storage.hits < room.storage.hitsMax) return true;
    return boostedOnBreach(room, hostiles);
}

function structureNear(pos, list, range) {
    for (let i = 0; i < list.length; i++) {
        const obj = list[i];
        if (obj && obj.pos && pos.getRangeTo(obj) <= range) return true;
    }
    return false;
}

function spawnsArePressured(room) {
    const spawns = room.spawns || [];
    if (!spawns.length) return true;
    let busy = 0;
    for (let i = 0; i < spawns.length; i++) {
        const spawn = spawns[i];
        if (!spawn) continue;
        if (spawn.spawning) busy++;
        if (spawn.hitsMax && spawn.hits < spawn.hitsMax * 0.5) return true;
    }
    if (busy >= spawns.length) return true;
    const cap = room.energyCapacityAvailable || 0;
    const have = room.energyAvailable || 0;
    return cap >= 300 && have < 200;
}

function roomInRecovery(room) {
    try {
        return !!require('module.energyGovernor').roomInEnergyRecovery(room);
    } catch (e) {
        return !!(typeof Memory !== 'undefined' && Memory._energyRecovery && Memory._energyRecovery[room.name]);
    }
}

function stockOf(room, names) {
    let total = 0;
    const stores = [];
    if (room.storage && room.storage.store) stores.push(room.storage.store);
    if (room.terminal && room.terminal.store) stores.push(room.terminal.store);
    const labs = room.labs || [];
    for (let i = 0; i < labs.length; i++) {
        if (labs[i] && labs[i].store) stores.push(labs[i].store);
    }
    for (let s = 0; s < stores.length; s++) {
        for (let n = 0; n < names.length; n++) total += stores[s][names[n]] || 0;
    }
    return total;
}

function combatBoostsReady(room) {
    const heal = stockOf(room, HEAL_BOOSTS);
    if (heal < homeDefense.BOOST_STOCK) return false;
    const weapon = stockOf(room, ATTACK_BOOSTS) + stockOf(room, RANGED_BOOSTS);
    return weapon >= homeDefense.BOOST_STOCK;
}

function neighborViews(room) {
    const names = typeof MY_ROOMS !== 'undefined' ? MY_ROOMS : [];
    const out = [];
    for (let i = 0; i < names.length; i++) {
        if (names[i] === room.name) continue;
        const other = Game.rooms[names[i]];
        if (!other) continue;
        const rcl = (other.controller && other.controller.level) || other.level || 0;
        if (rcl < 7 || rcl > 8) continue;
        const distance = Game.map.getRoomLinearDistance(room.name, other.name);
        if (distance > homeDefense.NEIGHBOR_RAMBO_RANGE) continue;
        const intel = typeof INTEL !== 'undefined' ? INTEL[other.name] : null;
        out.push({
            name: other.name,
            rcl,
            distance,
            energyRecovery: roomInRecovery(other),
            boostsReady: combatBoostsReady(other),
            underAttack: !!(other.memory && other.memory.dangerousAttack) || !!(intel && intel.threatLevel >= 2),
            hasSpawn: !!(other.spawns && other.spawns.length),
        });
    }
    return out;
}

let ramboDestTick = -1;
let ramboDestinations = null;

function ramboDestinationSet() {
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    if (ramboDestTick === now && ramboDestinations) return ramboDestinations;
    const dest = Object.create(null);
    const creeps = typeof Game !== 'undefined' && Game.creeps;
    if (creeps) {
        for (const name in creeps) {
            const creep = creeps[name];
            if (!creep || !creep.memory || creep.memory.operation !== 'rambo') continue;
            if (creep.memory.destination) dest[creep.memory.destination] = 1;
        }
    }
    ramboDestTick = now;
    ramboDestinations = dest;
    return dest;
}

function ramboAlreadySent(room) {
    if (!room || !room.name) return false;
    return !!ramboDestinationSet()[room.name];
}

function spawnQueue() {
    return require('spawnQueue');
}

function considerNeighborRambo(room, hostiles) {
    if (!hostiles.length) {
        const intel = typeof INTEL !== 'undefined' ? INTEL[room.name] : null;
        // A visible, empty room ends the rambo now. The decay tail only holds
        // a room we cannot see, matching RoleDefender.travelToAssist.
        if (assistStillNeeded(room, intel, Game.time, 3, ASSIST_UNSEEN_TICKS, hostiles)) return;
        try { spawnQueue().clearOpQueueRole('defender', room.name, 'rambo'); } catch (e) { /* queue not up */ }
        if (room.memory._rambo) delete room.memory._rambo;
        return;
    }
    const incoming = fightNumbers(hostiles);
    const defenders = [];
    const mine = room.myCreeps || [];
    for (let i = 0; i < mine.length; i++) {
        const creep = mine[i];
        if (creep && creep.memory && creep.memory.role === 'defender') defenders.push(creep);
    }
    const local = fightNumbers(defenders);
    let towerPower = 0;
    try {
        towerPower = towers.towerVolleyPower(room.towers, hostiles) || 0;
    } catch (e) {
        towerPower = 0;
    }
    const intel = typeof INTEL !== 'undefined' ? INTEL[room.name] : null;
    const heavy = !!(intel && intel.threatLevel >= 3) || hostiles.length >= 4 || incoming.dps >= 400;
    const breach = boostedOnBreach(room, hostiles);
    const plan = homeDefense.neighborRamboPlan({
        heavy,
        boostedBreach: breach,
        incomingDps: incoming.dps,
        incomingHeal: incoming.heal,
        localDps: local.dps,
        localHeal: local.heal,
        towerPower,
        spawnsPressured: spawnsArePressured(room),
        alreadyHandled: ramboAlreadySent(room),
        neighbors: (heavy || breach) ? neighborViews(room) : [],
    });
    if (!plan.dispatch) {
        if (plan.reason !== 'handled') {
            try { spawnQueue().clearOpQueueRole('defender', room.name, 'rambo'); } catch (e) { /* ignore */ }
            if (room.memory._rambo) delete room.memory._rambo;
        }
        return;
    }
    const origin = Game.rooms[plan.from];
    if (!origin) return;
    // Refuse to spawn for a destination that already reads quiet.
    if (!assistStillNeeded(room, intel, Game.time, 3, ASSIST_UNSEEN_TICKS, hostiles)) {
        console.log('rambo', room.name, 'dispatch refused reason=quiet');
        return;
    }
    const priority = (typeof PRIORITIES !== 'undefined' && PRIORITIES.hauler) || 2;
    try {
        spawnQueue().queueCreepIfNeeded({
            room: origin,
            role: 'defender',
            priority,
            numberNeeded: 1,
            destination: room.name,
            operation: 'rambo',
            misc: {boosts: [ATTACK, RANGED_ATTACK, HEAL], rambo: true},
        });
    } catch (e) {
        return;
    }
    const stamp = room.memory._rambo;
    if (!stamp || stamp.from !== plan.from || stamp.tick + RAMBO_STAMP < Game.time) {
        const label = typeof roomLink === 'function' ? roomLink(room.name) : room.name;
        const from = typeof roomLink === 'function' ? roomLink(plan.from) : plan.from;
        if (typeof log !== 'undefined' && log.a) log.a(from + ' sending a rambo to ' + label, 'DEFENSE');
    }
    room.memory._rambo = {from: plan.from, tick: Game.time};
}

function homeIsBusy(room, hostiles) {
    const intel = typeof INTEL !== 'undefined' ? INTEL[room.name] : null;
    if (intel && intel.threatLevel >= 4) return true;
    for (let i = 0; i < hostiles.length; i++) {
        const hostile = hostiles[i];
        if (!hostile || !hostile.pos) continue;
        const x = hostile.pos.x;
        const y = hostile.pos.y;
        if (x === 0 || x === 49 || y === 0 || y === 49) continue;
        const profile = towers.combatProfile(hostile);
        if (profile.attack || profile.ranged || profile.work) return true;
    }
    return false;
}

function camperContact(hostile, outside, exitX, exitY) {
    const threat = homeDefense.combatThreat({id: hostile.id, parts: hostile.body});
    return {
        id: hostile.id,
        room: hostile.pos.roomName,
        x: hostile.pos.x,
        y: hostile.pos.y,
        outside,
        exitX,
        exitY,
        owner: hostile.owner && hostile.owner.username,
        attack: threat.attack,
        ranged: threat.ranged,
        heal: threat.heal,
        work: threat.work,
        boosted: threat.boosted,
        power: threat.dps + threat.dismantle + threat.healPower,
    };
}

function exitFacing(dir, pos) {
    const d = String(dir);
    if (d === '1') return pos.y >= 47;
    if (d === '5') return pos.y <= 2;
    if (d === '7') return pos.x >= 47;
    if (d === '3') return pos.x <= 2;
    return false;
}

function homeExitTile(dir, pos) {
    const d = String(dir);
    const x = pos.x < 2 ? 2 : pos.x > 47 ? 47 : pos.x;
    const y = pos.y < 2 ? 2 : pos.y > 47 ? 47 : pos.y;
    if (d === '1') return {x, y: 0};
    if (d === '5') return {x, y: 49};
    if (d === '7') return {x: 0, y};
    if (d === '3') return {x: 49, y};
    return {x: pos.x, y: pos.y};
}

function gatherCampers(room, hostiles) {
    const contacts = [];
    for (let i = 0; i < hostiles.length; i++) {
        const hostile = hostiles[i];
        if (!hostile || !hostile.pos) continue;
        const x = hostile.pos.x;
        const y = hostile.pos.y;
        if (x !== 0 && x !== 49 && y !== 0 && y !== 49) continue;
        contacts.push(camperContact(hostile, false, x, y));
    }
    const describeExits = Game.map && Game.map['describeExits'];
    // Exits are stable; use the shared roomExits cache when available.
    const exits = describeExits
        ? (typeof global.roomExits === 'function' ? global.roomExits(room.name) : Game.map.describeExits(room.name))
        : null;
    if (!exits) return contacts;
    for (const dir in exits) {
        const neighbor = Game.rooms[exits[dir]];
        if (!neighbor || !neighbor.hostileCreeps) continue;
        const list = neighbor.hostileCreeps;
        for (let i = 0; i < list.length; i++) {
            const hostile = list[i];
            if (!hostile || !hostile.pos || !exitFacing(dir, hostile.pos)) continue;
            const tile = homeExitTile(dir, hostile.pos);
            contacts.push(camperContact(hostile, true, tile.x, tile.y));
        }
    }
    return contacts;
}

function clearPicket(room) {
    if (room.memory && room.memory._picketOrder) delete room.memory._picketOrder;
    const mine = room.myCreeps || [];
    for (let i = 0; i < mine.length; i++) {
        const creep = mine[i];
        if (creep && creep.memory && creep.memory.picket && creep.memory.operation !== 'rambo') {
            delete creep.memory.picket;
        }
    }
    try { spawnQueue().clearOpQueueRole('defender', room.name, 'picket'); } catch (e) { /* ignore */ }
}

function pickPicketCreep(room) {
    const mine = room.myCreeps || [];
    let best = null;
    let bestScore = -1;
    for (let i = 0; i < mine.length; i++) {
        const creep = mine[i];
        if (!creep || creep.spawning || !creep.memory || creep.memory.role !== 'defender') continue;
        if (creep.memory.operation === 'rambo') continue;
        const body = creep.body || [];
        let move = 0;
        let ranged = 0;
        for (let p = 0; p < body.length; p++) {
            const part = body[p];
            if (!part || !part.hits) continue;
            if (part.type === MOVE) move++;
            else if (part.type === RANGED_ATTACK) ranged++;
        }
        const score = move * 2 + ranged;
        if (score > bestScore) {
            bestScore = score;
            best = creep;
        }
    }
    return best;
}

function considerExitCamp(room, hostiles) {
    const contacts = gatherCampers(room, hostiles);
    const plan = homeDefense.exitCampPlan(room.name, contacts, {homeBusy: homeIsBusy(room, hostiles)});
    if (!plan.deploy) {
        clearPicket(room);
        return;
    }
    const order = {
        room: plan.target.room,
        x: plan.target.x,
        y: plan.target.y,
        id: plan.target.id,
        home: room.name,
        hx: plan.hold.x,
        hy: plan.hold.y,
        until: Game.time + PICKET_ORDER_TTL,
    };
    room.memory._picketOrder = order;
    const creep = pickPicketCreep(room);
    if (creep) {
        creep.memory.picket = order;
        try { spawnQueue().clearOpQueueRole('defender', room.name, 'picket'); } catch (e) { /* ignore */ }
        return;
    }
    if (hostiles.length) return;
    const priority = (typeof PRIORITIES !== 'undefined' && PRIORITIES.defender) || 3;
    try {
        spawnQueue().queueCreepIfNeeded({
            room,
            role: 'defender',
            priority,
            numberNeeded: 1,
            destination: room.name,
            operation: 'picket',
            misc: {picket: true},
        });
    } catch (e) { /* spawn queue unavailable */ }
}

function empireAtWar() {
    return !!((global.WAR_TARGETS && WAR_TARGETS.length)
        || (global.THREATS && THREATS.length)
        || (Memory._campaign && Memory._campaign.user));
}

function getThreateningPlayerHostiles(room) {
    const hostiles = room.hostileCreeps || [];
    const out = [];
    for (let i = 0; i < hostiles.length; i++) {
        const creep = hostiles[i];
        if (!creep.owner || creep.owner.username === 'Invader') continue;
        const profile = towers.combatProfile(creep);
        if (profile.attack || profile.ranged || profile.heal || profile.work) out.push(creep);
    }
    return out;
}

function getClaimHostiles(room) {
    const hostiles = room.hostileCreeps || [];
    const out = [];
    for (let i = 0; i < hostiles.length; i++) {
        const creep = hostiles[i];
        if (!creep.owner || creep.owner.username === 'Invader') continue;
        const profile = towers.combatProfile(creep);
        if (profile.claim) out.push(creep);
    }
    return out;
}

function mergeHostiles(a, b) {
    const out = (a || []).slice();
    const extra = b || [];
    for (let i = 0; i < extra.length; i++) {
        if (out.indexOf(extra[i]) === -1) out.push(extra[i]);
    }
    return out;
}

function isRoomUnderPlayerThreat(room) {
    if (!room) return false;
    if (room.memory.dangerousAttack) return true;
    if (getThreateningPlayerHostiles(room).length) return true;
    const intel = INTEL[room.name];
    if (threatHolds(intel, Game.time, 3)) return true;
    if (room.memory.earlyWarning) return true;
    return false;
}

function getEmpireSafeModeHolder() {
    for (const name of MY_ROOMS) {
        const other = Game.rooms[name];
        if (other && other.controller && other.controller.safeMode) {
            return {roomName: name, room: other};
        }
    }
    return null;
}

function storedEnergyOf(room) {
    let n = 0;
    if (room.storage && room.storage.store) n += room.storage.store[RESOURCE_ENERGY] || 0;
    if (room.terminal && room.terminal.store) n += room.terminal.store[RESOURCE_ENERGY] || 0;
    return n;
}

function scoreRoomVitality(room) {
    if (!room || !room.controller) return 0;
    return homeDefense.scoreSafeModeVitality({
        level: room.controller.level,
        storedEnergy: storedEnergyOf(room),
        terminal: !!room.terminal,
        storage: !!room.storage,
        factory: !!room.factory,
        colonyRole: getColonyRole(room),
    });
}

function coveringRampartHits(pos) {
    if (!pos || !pos.checkForRampart) return 0;
    const rampart = pos.checkForRampart();
    return (rampart && rampart.hits) || 0;
}

function hostileDpsAt(pos, hostiles) {
    if (!pos || !hostiles || !hostiles.length) return 0;
    let dps = 0;
    const dismantle = typeof DISMANTLE_POWER === 'number' ? DISMANTLE_POWER : 50;
    for (let i = 0; i < hostiles.length; i++) {
        const hostile = hostiles[i];
        if (!hostile || !hostile.pos) continue;
        const range = hostile.pos.getRangeTo(pos);
        const profile = towers.combatProfile(hostile);
        if (profile.attack && range <= 1) dps += profile.attackPower || 0;
        if (profile.ranged && range <= 3) dps += profile.rangedPower || 0;
        if (profile.work && range <= 1) dps += profile.work * dismantle * (profile.boosted ? 4 : 1);
    }
    return dps;
}

function assessStructureCrisis(room, threatening) {
    const hostiles = threatening || [];
    let worstRatio = 1;
    let worstType;
    let beingHit = false;
    let imminentTicks = Infinity;
    const consider = (structure) => {
        if (!structure || !structure.pos) return;
        const dps = hostileDpsAt(structure.pos, hostiles);
        if (!(dps > 0)) return;
        beingHit = true;
        const max = structure.hitsMax || 1;
        const ratio = structure.hits / max;
        if (ratio < worstRatio) {
            worstRatio = ratio;
            worstType = structure.structureType;
        }
        const hits = (structure.hits || 0) + coveringRampartHits(structure.pos);
        const ticks = homeDefense.ticksToLoss(hits, dps);
        if (ticks < imminentTicks) imminentTicks = ticks;
    };
    const spawns = room.spawns || [];
    for (let i = 0; i < spawns.length; i++) consider(spawns[i]);
    const towersList = room.towers || [];
    for (let i = 0; i < towersList.length; i++) consider(towersList[i]);
    consider(room.storage);
    consider(room.terminal);
    consider(room.factory);
    consider(room.powerSpawn);

    const spawnDead = !spawns.length;
    const exts = room.extensions || [];
    let extensionDamage = false;
    for (let i = 0; i < exts.length; i++) {
        const s = exts[i];
        if (s && s.hits < s.hitsMax * 0.85 && hostileDpsAt(s.pos, hostiles) > 0) {
            extensionDamage = true;
            break;
        }
    }

    return {
        spawnDead,
        worstType,
        worstRatio,
        beingHit,
        imminentTicks,
        extensionOnly: extensionDamage && worstRatio >= 0.99 && !spawnDead,
        existential: (spawnDead && beingHit) || (beingHit && worstRatio < 0.5),
        significant: beingHit && (spawnDead || worstRatio < 0.8),
    };
}

function roomCanDefendWithoutSafeMode(room, threatening, threatAssessment, structureCrisis) {
    const hostilePower = threatAssessment.hostilePower || 0;
    const friendlyPower = threatAssessment.friendlyPower || 0;
    const activeTowers = (room.towers || []).filter(t =>
        t.store[RESOURCE_ENERGY] >= TOWER_ENERGY_COST
    ).length;
    // Flat 600 assumed every tower was in optimal range. Edge threats only eat
    // the falloff shot (~150), so that estimate held safe mode when it should fire.
    const towerPower = threatening.length ? towers.towerVolleyPower(room.towers, threatening) : 0;
    const effectiveDefense = friendlyPower + towerPower;
    const mine = room.myCreeps || [];
    let defenders = 0;
    for (let i = 0; i < mine.length; i++) {
        const creep = mine[i];
        if (!creep.memory || creep.spawning) continue;
        const profile = towers.combatProfile(creep);
        if (profile.attack || profile.ranged) defenders++;
    }

    if (!threatening.length || hostilePower <= 0) return true;

    if (effectiveDefense > hostilePower * 1.25) return true;
    if (defenders >= threatening.length && effectiveDefense >= hostilePower) return true;
    if (activeTowers > 0 && threatAssessment.minRange > NOTIFY_CRITICAL_RANGE &&
        effectiveDefense >= hostilePower * 0.85) return true;

    return false;
}

function assessSafeModeCrisis(room, threatening) {
    const threatAssessment = assessNotificationThreat(room, threatening);
    const structureCrisis = assessStructureCrisis(room, threatening);
    const vitality = scoreRoomVitality(room);
    const canDefend = roomCanDefendWithoutSafeMode(room, threatening, threatAssessment, structureCrisis);
    const claim = claimSafeModeIntent(room, threatening);
    const policy = homeDefense.safeModeNeeded({
        canDefend,
        spawnDead: structureCrisis.spawnDead,
        beingHit: structureCrisis.beingHit,
        worstRatio: structureCrisis.worstRatio,
        imminentTicks: structureCrisis.imminentTicks,
        claimImminent: !!(claim && claim.activate),
        canKillFirst: claim && claim.reason === 'defended',
    });
    return {
        needed: policy.needed,
        urgency: policy.urgency,
        reasons: [policy.reason],
        vitality,
        canDefend,
        threatAssessment,
        structureCrisis,
        claim,
    };
}

function downgradeFloorFor(controller) {
    if (!controller || typeof CONTROLLER_DOWNGRADE === 'undefined') return null;
    const max = CONTROLLER_DOWNGRADE[controller.level];
    if (max == null) return null;
    return max / 2 - 5000;
}

function roomSafeModeBid(room, threatening) {
    const controller = room.controller;
    if (!controller || !controller.my) {
        return {name: room.name, eligible: false, bid: 0, crisis: {needed: false, urgency: 0, reasons: []}};
    }
    const crisis = assessSafeModeCrisis(room, threatening || []);
    const lastCharge = (controller.safeModeAvailable || 0) <= SAFEMODE_MIN_RESERVE;
    const eligible = homeDefense.safeModeEligible({
        safeMode: controller.safeMode,
        safeModeAvailable: controller.safeModeAvailable,
        safeModeCooldown: controller.safeModeCooldown || 0,
        upgradeBlocked: controller.upgradeBlocked || 0,
        ticksToDowngrade: controller.ticksToDowngrade,
        downgradeFloor: downgradeFloorFor(controller),
        lastCharge,
        urgency: crisis.urgency,
    });
    const bid = homeDefense.computeSafeModeBid(crisis.urgency, crisis.vitality);
    return {
        name: room.name,
        eligible: !!(eligible.ok && crisis.needed),
        eligibleReason: eligible.reason,
        bid,
        crisis,
    };
}

function evaluateSafeModeActivation(room, threatening) {
    const self = roomSafeModeBid(room, threatening);
    const crisis = self.crisis;
    const bid = self.bid;

    if (!self.eligible) {
        const reason = !crisis.needed
            ? ((crisis.reasons && crisis.reasons[0]) || 'not_needed')
            : self.eligibleReason;
        return {activate: false, reason, crisis, bid};
    }

    const holder = getEmpireSafeModeHolder();
    if (holder && holder.roomName !== room.name) {
        return {
            activate: false,
            reason: 'empire_slot_taken',
            holder: holder.roomName,
            crisis,
            bid,
            deferSupport: true,
        };
    }

    const bids = [self];
    const names = typeof MY_ROOMS !== 'undefined' && MY_ROOMS ? MY_ROOMS : [];
    for (let i = 0; i < names.length; i++) {
        const name = names[i];
        if (name === room.name) continue;
        const other = Game.rooms[name];
        if (!other || !other.controller || !other.controller.my) continue;
        const otherThreat = getThreateningPlayerHostiles(other);
        const otherClaim = getClaimHostiles(other);
        if (!otherThreat.length && !otherClaim.length && !isRoomUnderPlayerThreat(other)) continue;
        const combined = mergeHostiles(otherThreat, otherClaim);
        if (!combined.length) continue;
        bids.push(roomSafeModeBid(other, combined));
    }
    const winner = homeDefense.pickSafeModeWinner(bids);
    if (!winner || winner.name !== room.name) {
        return {
            activate: false,
            reason: 'lower_priority',
            winner: winner && winner.name,
            crisis,
            bid,
            deferSupport: true,
        };
    }
    return {activate: true, crisis, bid: winner.bid};
}

function getCriticalDefenseTargets(room) {
    const targets = [];
    if (room.controller) targets.push({pos: room.controller.pos, label: 'controller'});
    for (const spawn of room.spawns) targets.push({pos: spawn.pos, label: 'spawn'});
    if (room.storage) targets.push({pos: room.storage.pos, label: 'storage'});
    if (room.terminal) targets.push({pos: room.terminal.pos, label: 'terminal'});
    return targets;
}

function assessNotificationThreat(room, threatening) {
    const intel = INTEL[room.name] || {};
    const threatLevel = intel.threatLevel || 0;
    const hostilePower = intel.hostilePower || 0;
    const friendlyPower = intel.friendlyPower || 0;
    const criticalTargets = getCriticalDefenseTargets(room);

    let nearestCritical;
    let minRange = Infinity;
    for (const creep of threatening) {
        for (const target of criticalTargets) {
            const range = creep.pos.getRangeTo(target.pos);
            if (range < minRange) {
                minRange = range;
                nearestCritical = target.label;
            }
        }
    }

    let structureDamage = false;
    const considerHit = (s) => {
        if (structureDamage || !s || s.hits >= s.hitsMax) return;
        if (NOTIFY_CRITICAL_STRUCTURES.includes(s.structureType)) structureDamage = true;
    };
    const nSpawns = room.spawns || [];
    for (let i = 0; i < nSpawns.length; i++) considerHit(nSpawns[i]);
    const nTowers = room.towers || [];
    for (let i = 0; i < nTowers.length; i++) considerHit(nTowers[i]);
    const nExts = room.extensions || [];
    for (let i = 0; i < nExts.length; i++) considerHit(nExts[i]);
    considerHit(room.storage);
    considerHit(room.terminal);
    considerHit(room.factory);
    considerHit(room.powerSpawn);

    const worthy = threatLevel >= 4 ||
        structureDamage ||
        (minRange <= NOTIFY_CRITICAL_RANGE) ||
        threatening.length >= 2 ||
        hostilePower >= NOTIFY_MAJOR_COMBAT_POWER ||
        (threatLevel >= NOTIFY_MIN_THREAT &&
            hostilePower >= NOTIFY_MIN_COMBAT_POWER &&
            hostilePower > friendlyPower);

    return {
        worthy,
        threatening,
        threatLevel,
        hostilePower,
        friendlyPower,
        hostileCount: intel.numberOfHostiles || threatening.length,
        nearestCritical,
        minRange: minRange === Infinity ? undefined : minRange,
        structureDamage,
    };
}

const HOSTILE_PART_LABELS = {
    [ATTACK]: 'ATK',
    [RANGED_ATTACK]: 'RNG',
    [HEAL]: 'HL',
    [WORK]: 'WRK',
    [CLAIM]: 'CLM',
};

const HOSTILE_PART_ORDER = NOTIFY_COMBAT_PARTS.concat([CLAIM]);
const MAX_NOTIFY_OWNERS = 4;

function describeHostileForces(hostiles) {
    const owners = {};
    for (const creep of hostiles) {
        const name = creep.owner && creep.owner.username;
        if (!name) continue;
        if (!owners[name]) owners[name] = {creeps: 0, parts: {}};
        owners[name].creeps++;
        for (const part of HOSTILE_PART_ORDER) {
            const n = creep.getActiveBodyparts(part);
            if (n) owners[name].parts[part] = (owners[name].parts[part] || 0) + n;
        }
    }

    const names = Object.keys(owners).sort();
    const shown = names.slice(0, MAX_NOTIFY_OWNERS).map((name) => {
        const entry = owners[name];
        const partStr = HOSTILE_PART_ORDER
            .filter((part) => entry.parts[part])
            .map((part) => `${entry.parts[part]}${HOSTILE_PART_LABELS[part] || part}`)
            .join('+');
        return partStr ? `${name} x${entry.creeps} [${partStr}]` : `${name} x${entry.creeps}`;
    });
    if (names.length > MAX_NOTIFY_OWNERS) shown.push(`+${names.length - MAX_NOTIFY_OWNERS}`);
    return shown.join(', ');
}

function buildHostileNotificationMessage(room, reason, assessment, firstAlert) {
    const lines = [`[${reason}]`];
    const forces = describeHostileForces(assessment.threatening);
    if (forces) lines.push(forces);

    if (assessment.nearestCritical && assessment.minRange !== undefined) {
        lines.push(`${assessment.nearestCritical} @${assessment.minRange}`);
    }
    if (assessment.structureDamage) lines.push('structure dmg');
    lines.push(`threat ${assessment.threatLevel}/5 ${compactNumber(assessment.hostilePower)}vs${compactNumber(assessment.friendlyPower)}`);

    if (room.controller && room.controller.safeMode) {
        lines.push(`safemode ${room.controller.safeMode}`);
    }

    const activeTowers = room.towers
        ? room.towers.filter(t => t.store[RESOURCE_ENERGY] >= TOWER_ENERGY_COST).length
        : 0;
    if (activeTowers) lines.push(`${activeTowers} tower${activeTowers === 1 ? '' : 's'}`);

    if (firstAlert && reason !== 'INITIAL') {
        lines.push(`elapsed ${formatElapsed(Game.time - firstAlert)}`);
    }

    return lines.join('. ');
}

function defenseNotify(roomName, message, extra = {}) {
    const live = typeof roomLink === 'function' ? roomLink(roomName) : roomName;
    const histLog = typeof roomHistoryLink === 'function' ? roomHistoryLink(roomName, 'hist') : undefined;
    const histMail = typeof roomHistoryNotifyLink === 'function' ? roomHistoryNotifyLink(roomName, 'hist') : undefined;
    notify(message, {
        channel: 'defense',
        immediate: extra.immediate !== false,
        logTag: extra.logTag || 'DEFENSE',
        logPrefix: histLog ? `${live} ${histLog}` : live,
        emailPrefix: histMail ? `${roomName} ${histMail}` : roomName,
    });
}

function sendHostileNotification(room, hostileOwners, threatening) {
    if (!global.DEFENSE_ALERTS) global.DEFENSE_ALERTS = {};
    const state = global.DEFENSE_ALERTS[room.name];
    const ownersKey = hostileOwners.join(',');
    const assessment = assessNotificationThreat(room, threatening);
    const threatLevel = assessment.threatLevel;
    const hostileCount = assessment.hostileCount;

    let reason;
    if (assessment.worthy) {
        if (!state || !state.notified) {
            reason = 'INITIAL';
        } else if (state.ownersKey !== ownersKey) {
            reason = 'NEW ATTACKER';
        } else if (threatLevel > (state.peakThreat || 0)) {
            reason = 'ESCALATION';
        } else if (Game.time - state.lastAlert >= ALERT_REMINDER_TICKS) {
            reason = 'ONGOING';
        }
    }

    global.DEFENSE_ALERTS[room.name] = {
        firstAlert: state ? state.firstAlert : Game.time,
        lastAlert: reason ? Game.time : (state && state.lastAlert) || Game.time,
        ownersKey,
        notified: !!(state && state.notified) || !!reason,
        peakThreat: Math.max(threatLevel, (state && state.peakThreat) || 0),
        peakHostiles: Math.max(hostileCount, (state && state.peakHostiles) || 0),
    };

    if (!reason) return;

    const firstAlert = (state && state.firstAlert) || Game.time;
    defenseNotify(room.name, buildHostileNotificationMessage(room, reason, assessment, firstAlert));
}

function clearHostileAlert(room) {
    if (!global.DEFENSE_ALERTS || !global.DEFENSE_ALERTS[room.name]) return;
    const state = global.DEFENSE_ALERTS[room.name];
    delete global.DEFENSE_ALERTS[room.name];

    if (!state.notified || (state.peakThreat || 0) < NOTIFY_MIN_THREAT) return;
    const duration = Game.time - (state.firstAlert || Game.time);
    defenseNotify(room.name, `[ALL CLEAR] ${formatElapsed(duration)}. peak ${state.peakHostiles} hostiles, threat ${state.peakThreat}/5, ${state.ownersKey}`);
}

function activateSafeMode(room, crisis = {}) {
    const result = room.controller.activateSafeMode();
    if (result !== OK) {
        const last = (room.memory && room.memory._smFailTick) || 0;
        if (Game.time - last >= 50) {
            if (room.memory) room.memory._smFailTick = Game.time;
            log.w(`${roomLink(room.name)} safe mode activation failed (${result}). Charges=${room.controller.safeModeAvailable}`, 'DEFENSE');
        }
        return result;
    }
    if (room.memory) delete room.memory._smFailTick;

    const ownerArray = _.uniq(room.hostileCreeps.map(c => c.owner && c.owner.username).filter(Boolean));
    const intel = INTEL[room.name] || {};
    const summary = [
        'SAFE MODE',
        (crisis.reasons || []).join(',') || 'unknown',
        `vit ${crisis.vitality || scoreRoomVitality(room)} urg ${crisis.urgency || 0}`,
        `threat ${intel.threatLevel || 0} ${compactNumber(intel.hostilePower || 0)}vs${compactNumber(intel.friendlyPower || 0)}`,
        `${room.controller.safeModeAvailable} charges`,
        ownerArray.join(',') || 'none',
    ].join('. ');

    defenseNotify(room.name, summary, {logTag: 'DEFENSE COMMAND'});
    return result;
}

function addThreat(room) {
    const neutrals = _.uniq(room.hostileCreeps
        .filter(c => c.owner && !FRIENDLIES.includes(c.owner.username) &&
            c.owner.username !== 'Invader' && c.owner.username !== 'Source Keeper')
        .map(c => c.owner.username));
    if (!neutrals.length) return;

    if (!Memory._userList) Memory._userList = {};
    const cache = Memory._userList;

    for (let i = 0; i < neutrals.length; i++) {
        const user = neutrals[i];
        if (user === MY_USERNAME || FRIENDLIES.includes(user)) continue;

        const entry = cache[user];
        if (!entry) {
            cache[user] = {standing: 0, lastAction: Game.time};
            log.w(roomLink(room.name) + ' has detected a neutral.' + user + ' has now been marked hostile for trespassing.', 'DIPLOMACY:');
            continue;
        }
        // Mutate in place — do not wipe lastAggression / isEnemy / isThreat / warPriority.
        entry.standing = (entry.standing || 0) - 0.25;
        entry.lastAction = Game.time;
        entry.lastChange = Game.time;
    }
}
