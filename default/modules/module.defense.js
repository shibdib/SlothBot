/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */
const profiler = require("tools.profiler");
const towers = require('module.towerController');
const {addToMad} = require('hcNukes');
const {getFlowContext} = require('spawnFlow');
const {notify, formatElapsed, compactNumber} = require('module.notifications');
const {readThreat, threatHolds} = require('module.threatDecay');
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
            const cooling = threatHolds(INTEL[this.room.name], Game.time, 3);
            if (this.room.memory.safeModeDeferred && !cooling) delete this.room.memory.safeModeDeferred;
        }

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
                // Same floors as spawnEssential intelIncomingNeighborThreat.
                // threatHolds keeps the warning through the 200-tick tail.
                if (threatHolds(intel, Game.time, 3)
                    || (intel.owner === MY_USERNAME && threatHolds(intel, Game.time, 2))) {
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

        for (let n = 0; n < nukes.length; n++) {
            const nuke = nukes[n];
            for (let s = 0; s < criticalStructures.length; s++) {
                const structure = criticalStructures[s];
                if (nuke.pos.getRangeTo(structure.pos) > 5) continue;
                const key = structure.pos.x + 'x' + structure.pos.y;
                if (covered.has(key)) continue;
                const {tryCreateConstructionSite} = require('planUtils');
                if (tryCreateConstructionSite(structure.pos, STRUCTURE_RAMPART) === OK) {
                    covered.add(key);
                }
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

        const threatening = getThreateningPlayerHostiles(room);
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
        room.memory.safeModeInfo = {
            tick: Game.time,
            attackers: intel && intel.hostileOwners,
            level: intel && intel.threatLevel,
            reasons: crisis.reasons,
            vitality: crisis.vitality,
            urgency: crisis.urgency,
            bid: decision.bid,
        };
        delete room.memory.safeModeDeferred;
        activateSafeMode(room, crisis);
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

function scoreRoomVitality(room) {
    if (!room || !room.controller) return 0;

    const rcl = room.controller.level;
    const atWar = empireAtWar();
    const {flowStressed, trendOk, flowHealthy} = getFlowContext(room);
    const energyState = room.energyState;

    let score = rcl * 20;

    if (energyState >= 3 || flowHealthy) score *= 1.25;
    else if (energyState >= 2 && trendOk) score *= 1.0;
    else if (energyState === 1) score *= 0.75;
    else score *= 0.5;

    if (flowStressed) score *= 0.7;

    if (atWar) {
        if (rcl >= 8) score += 80;
        else if (rcl >= 7) score += 40;
        else if (rcl <= 4) score -= 40;

        if (rcl === 8 && (energyState <= 1 || flowStressed)) score -= 50;
        else if (rcl === 7 && energyState <= 1 && flowStressed) score -= 25;
    }

    if (room.terminal) score += 15;
    if (room.storage) score += 10;
    if (room.factory) score += 10;

    return Math.max(0, Math.round(score));
}

function assessStructureCrisis(room) {
    let worstRatio = 1;
    let worstType;
    const consider = (structure) => {
        if (!structure || !SAFEMODE_TIER1_STRUCTURES.includes(structure.structureType)) return;
        const max = structure.hitsMax || 1;
        const ratio = structure.hits / max;
        if (ratio < worstRatio) {
            worstRatio = ratio;
            worstType = structure.structureType;
        }
    };
    const spawns = room.spawns || [];
    for (let i = 0; i < spawns.length; i++) consider(spawns[i]);
    consider(room.storage);
    consider(room.terminal);
    consider(room.factory);
    consider(room.powerSpawn);

    const spawnDead = !spawns.length;
    const exts = room.extensions || [];
    let extensionDamage = false;
    for (let i = 0; i < exts.length; i++) {
        const s = exts[i];
        if (s && s.hits < s.hitsMax * 0.85) {
            extensionDamage = true;
            break;
        }
    }

    return {
        spawnDead,
        worstType,
        worstRatio,
        extensionOnly: extensionDamage && worstRatio >= 0.99 && !spawnDead,
        existential: spawnDead || worstRatio < 0.5,
        significant: spawnDead || worstRatio < 0.8,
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
        if (!creep.memory || creep.memory.role !== 'defender') continue;
        const profile = towers.combatProfile(creep);
        if (profile.attack || profile.ranged) defenders++;
    }

    if (structureCrisis.significant) return false;
    if (!threatening.length || hostilePower <= 0) return true;

    if (effectiveDefense > hostilePower * 1.25) return true;
    if (defenders >= threatening.length && effectiveDefense >= hostilePower) return true;
    if (activeTowers > 0 && threatAssessment.minRange > NOTIFY_CRITICAL_RANGE &&
        effectiveDefense >= hostilePower * 0.85) return true;

    return false;
}

function assessSafeModeCrisis(room, threatening) {
    const threatAssessment = assessNotificationThreat(room, threatening);
    const structureCrisis = assessStructureCrisis(room);
    const vitality = scoreRoomVitality(room);
    const canDefend = roomCanDefendWithoutSafeMode(room, threatening, threatAssessment, structureCrisis);
    const reasons = [];

    let urgency = 0;

    if (structureCrisis.existential) {
        urgency += 200;
        reasons.push(structureCrisis.spawnDead ? 'spawn_dead' : 'critical_sub_50');
    } else if (structureCrisis.significant) {
        urgency += 120;
        reasons.push('tier1_damage');
    } else if (structureCrisis.extensionOnly) {
        urgency += 15;
        reasons.push('extension_damage');
    }

    if (threatAssessment.threatLevel >= 4) urgency += 60;
    else if (threatAssessment.threatLevel >= 3) urgency += 30;

    if (threatAssessment.minRange !== undefined && threatAssessment.minRange <= 5) {
        urgency += 80;
        reasons.push('core_breach');
    } else if (threatAssessment.minRange !== undefined && threatAssessment.minRange <= NOTIFY_CRITICAL_RANGE) {
        urgency += 40;
        reasons.push('near_core');
    }

    if (threatAssessment.hostilePower >= NOTIFY_MAJOR_COMBAT_POWER) urgency += 50;
    if (threatening.length >= 2) urgency += 25;

    if (canDefend && !structureCrisis.significant) {
        urgency = Math.round(urgency * 0.3);
        reasons.push('self_defending');
    }

    if (structureCrisis.extensionOnly && urgency < SAFEMODE_CRISIS_MIN_URGENCY) {
        return {
            needed: false,
            urgency,
            reasons,
            vitality,
            canDefend,
            threatAssessment,
            structureCrisis,
        };
    }

    const needed = urgency >= SAFEMODE_CRISIS_MIN_URGENCY &&
        (structureCrisis.significant || threatAssessment.worthy || structureCrisis.spawnDead);

    return {
        needed,
        urgency,
        reasons,
        vitality,
        canDefend,
        threatAssessment,
        structureCrisis,
    };
}

function computeSafeModeBid(room, crisis) {
    const vitality = crisis.vitality || scoreRoomVitality(room);
    return crisis.urgency * (vitality / 100);
}

function evaluateSafeModeActivation(room, threatening) {
    const crisis = assessSafeModeCrisis(room, threatening);
    const bid = computeSafeModeBid(room, crisis);

    if (!crisis.needed) {
        return {activate: false, reason: 'not_needed', crisis, bid};
    }

    if (room.controller.safeModeAvailable <= SAFEMODE_MIN_RESERVE && !crisis.structureCrisis.existential) {
        return {activate: false, reason: 'reserving_charge', crisis, bid};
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

    let winner = room.name;
    let bestBid = bid;

    for (const name of MY_ROOMS) {
        if (name === room.name) continue;
        const other = Game.rooms[name];
        if (!other || !other.controller || !other.controller.my) continue;
        if (!isRoomUnderPlayerThreat(other)) continue;

        const otherThreatening = getThreateningPlayerHostiles(other);
        if (!otherThreatening.length) continue;

        const otherCrisis = assessSafeModeCrisis(other, otherThreatening);
        if (!otherCrisis.needed) continue;

        const otherBid = computeSafeModeBid(other, otherCrisis);
        if (otherBid > bestBid) {
            bestBid = otherBid;
            winner = name;
        }
    }

    if (winner !== room.name) {
        return {
            activate: false,
            reason: 'lower_priority',
            winner,
            crisis,
            bid,
            deferSupport: true,
        };
    }

    return {activate: true, crisis, bid: bestBid};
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

    if (INTEL[room.name]) INTEL[room.name].alertEmail = true;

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
        log.w(`${roomLink(room.name)} safe mode activation failed (${result}). Charges=${room.controller.safeModeAvailable}`, 'DEFENSE');
        return result;
    }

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