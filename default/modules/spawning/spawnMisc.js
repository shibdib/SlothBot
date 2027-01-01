/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Support creeps: labTech, explorers, mineral harvester, border patrol.
 */

const spawnState = require('spawnState');
const {getFlowContext, spawnEnergyState} = require('spawnFlow');
const {getCreepCount, getBodyAbilityPower} = require('spawnCounts');
const {queueCreepIfNeeded, clearRoomRoleQueue, clearOpQueueRole} = require('spawnQueue');
const militaryBudget = require('militaryBudget');
const {roomHasStableWorkingSet, roomInSpawnRecovery, roomSpawnStarved} = require('bodyHelpers');

function liveExtractorContainer(room, mineralPos) {
    if (!room || !mineralPos) return null;
    let container = Game.getObjectById(room.memory && room.memory.extractorContainer);
    if (container && container.structureType === STRUCTURE_CONTAINER
        && container.pos.getRangeTo(mineralPos) === 1) {
        return container;
    }
    const containers = room.containers || [];
    for (let i = 0; i < containers.length; i++) {
        const c = containers[i];
        if (c && c.pos && c.pos.getRangeTo(mineralPos) === 1) {
            room.memory.extractorContainer = c.id;
            return c;
        }
    }
    return null;
}

/** Built extractor sitting on a deposit that still has resources, plus its pad. */
function extractorOnDeposit(room, mineral) {
    if (!room || !mineral || !(mineral.mineralAmount > 0)) return false;
    const extractor = room.extractor;
    if (!extractor || !extractor.pos.isEqualTo(mineral.pos)) return false;
    return !!liveExtractorContainer(room, mineral.pos);
}

function pickHarvestableDeposit(room, thorium, mineral) {
    if (extractorOnDeposit(room, thorium)) return thorium;
    if (extractorOnDeposit(room, mineral)) return mineral;
    return null;
}

function queueMineralHarvester(room, deposit, isThorium) {
    const other = isThorium
        ? {assignedMineral: deposit.id, thorium: true, source: deposit.id}
        : {assignedMineral: deposit.id, source: deposit.id};
    // Ahead of remotes so a ready pad is never parked behind remote staffing.
    queueCreepIfNeeded({
        room, role: 'mineralHarvester',
        priority: PRIORITIES.remoteHarvester - 0.5,
        numberNeeded: 1,
        misc: {boosts: [WORK]},
        assignment: deposit.id,
        other
    });
}

function colonyIntelFresh(room) {
    if (room._intelFreshTick === Game.time) return room._intelFresh;
    const exits = (typeof global.roomExits === 'function' ? global.roomExits(room.name) : Game.map.describeExits(room.name)) || {};
    let fresh = true;
    for (const dir in exits) {
        const r = exits[dir];
        const intel = INTEL[r];
        // tickDetected is only stamped on hostiles. Peaceful exits never
        // have it, so lastObservation is the actual "we looked" signal.
        if (!intel || !intel.lastObservation || intel.lastObservation + CREEP_LIFE_TIME < Game.time) {
            fresh = false;
            break;
        }
        if (intel.sources == null && !(global.isHighwayRoomName && isHighwayRoomName(r))
            && !(global.isSectorCenterRoomName && isSectorCenterRoomName(r))) {
            fresh = false;
            break;
        }
        // Source count from a cheap observer stamp is not enough to staff remotes.
        // SK rooms skip explorers; the attacker fills those IDs.
        if (intel.sources && !intel.owner && !(intel.remoteSourceData && intel.remoteSourceData.length)
            && !(global.isSourceKeeperRoomName && isSourceKeeperRoomName(r))) {
            fresh = false;
            break;
        }
    }
    room._intelFreshTick = Game.time;
    room._intelFresh = fresh;
    return fresh;
}

function getExplorerNeededCount(room) {
    if (!roomHasStableWorkingSet(room)) return 0;

    const rcl = (room.controller && room.controller.level) || room.level || 0;
    // A local observer covers adjacent snapshots. One RCL8 observer must not
    // zero explorers empire-wide — those rooms used to spawn a 1-MOVE scout
    // per unknown remote instead.
    if (room.observer && colonyIntelFresh(room)) return 0;
    if (room.observer) return 1;

    if (!room.storage && rcl <= 4) return 3;
    if (!room.storage || rcl <= 5) return 2;
    if (colonyIntelFresh(room)) return 1;
    return 2;
}

function ownedRoomNeedsHelp(other, intel) {
    if (!other) return false;
    if (intel && intel.requestingSupport) return true;
    if (other.memory.dangerousAttack) return true;
    return false;
}

let needyOwnedTick = -1;
let needyOwnedList = [];

function getNeedyOwnedRooms() {
    if (needyOwnedTick === Game.time) return needyOwnedList;
    needyOwnedTick = Game.time;
    const rooms = MY_ROOMS || [];
    const needy = [];
    for (let i = 0; i < rooms.length; i++) {
        const r = rooms[i];
        const other = Game.rooms[r];
        if (!ownedRoomNeedsHelp(other, INTEL[r])) continue;
        needy.push(r);
    }
    needyOwnedList = needy;
    return needy;
}

function findOwnedDefenseTarget(room) {
    const needy = getNeedyOwnedRooms();
    if (!needy.length) return null;
    const rows = [];
    for (let i = 0; i < needy.length; i++) {
        const r = needy[i];
        if (r === room.name) continue;
        const dist = Game.map.getRoomLinearDistance(room.name, r);
        if (dist > 15) continue;
        rows.push({name: r, dist});
    }
    if (!rows.length) return null;
    rows.sort((a, b) => a.dist - b.dist || (a.name < b.name ? -1 : 1));
    for (let i = 0; i < rows.length; i++) {
        if (room.routeSafe(rows[i].name, 3, 999, 15)) return rows[i].name;
    }
    return null;
}

function isClosestDefenseOrigin(room, dest) {
    const minLevel = Math.max(4, (typeof MAX_LEVEL === 'number' ? MAX_LEVEL : 1) - 1);
    let best = room.name;
    let bestDist = Game.map.getRoomLinearDistance(room.name, dest);
    const rooms = MY_ROOMS || [];
    for (let i = 0; i < rooms.length; i++) {
        const r = Game.rooms[rooms[i]];
        if (!r || r.name === room.name) continue;
        if (r.level < minLevel) continue;
        if (r.memory.dangerousAttack) continue;
        const dist = Game.map.getRoomLinearDistance(r.name, dest);
        if (dist < bestDist || (dist === bestDist && r.name < best)) {
            bestDist = dist;
            best = r.name;
        }
    }
    return best === room.name;
}

function longbowCombatPower(room) {
    if (room._longbowPowerTick === Game.time && room._longbowPower != null) return room._longbowPower;
    let power = 0;
    try {
        const ap = getBodyAbilityPower(room, 'longbow');
        power = (ap.attack || 0) + (ap.effectiveHeal || 0) + ((ap.defense || 0) / 100);
    } catch (e) {
        power = 0;
    }
    room._longbowPowerTick = Game.time;
    room._longbowPower = power;
    return power;
}

function patrolAlreadyThere(dest) {
    let power = 0;
    let n = 0;
    const note = (creep) => {
        if (!creep || !creep.my || !creep.memory) return;
        if (creep.memory.operation !== 'borderPatrol' || creep.memory.destination !== dest) return;
        n++;
        power += creep.combatPower || 0;
    };
    const pool = global.world && global.world.militaryCreeps;
    if (Array.isArray(pool)) {
        for (let i = 0; i < pool.length; i++) note(pool[i]);
        return {power, n};
    }
    if (typeof Game === 'undefined' || !Game.creeps) return {power: 0, n: 0};
    for (const name in Game.creeps) note(Game.creeps[name]);
    return {power, n};
}

function towerPowerAgainst(vis, positions) {
    if (!vis || !vis.controller || !vis.controller.my || !positions || !positions.length) return 0;
    const towers = vis.towers || [];
    if (!towers.length) return 0;
    const base = typeof TOWER_POWER_ATTACK !== 'undefined' ? TOWER_POWER_ATTACK : 600;
    const optimal = typeof TOWER_OPTIMAL_RANGE !== 'undefined' ? TOWER_OPTIMAL_RANGE : 5;
    const falloffRange = typeof TOWER_FALLOFF_RANGE !== 'undefined' ? TOWER_FALLOFF_RANGE : 20;
    const falloff = typeof TOWER_FALLOFF !== 'undefined' ? TOWER_FALLOFF : 0.75;
    const shotCost = typeof TOWER_ENERGY_COST !== 'undefined' ? TOWER_ENERGY_COST : 10;
    const charged = towers.filter((tower) => tower && tower.pos && tower.store && tower.store.energy >= shotCost);
    if (!charged.length) return 0;
    // Towers focus one target at a time, so the wave is only as covered as
    // its hardest-to-hit member.
    let weakest = Infinity;
    for (let j = 0; j < positions.length; j++) {
        const p = positions[j];
        let total = 0;
        for (let i = 0; i < charged.length; i++) {
            const tp = charged[i].pos;
            const range = Math.max(Math.abs(p.x - tp.x), Math.abs(p.y - tp.y));
            let amount = base;
            if (range > optimal) {
                const capped = Math.min(range, falloffRange);
                amount -= amount * falloff * (capped - optimal) / (falloffRange - optimal);
            }
            total += Math.floor(amount);
        }
        if (total < weakest) weakest = total;
    }
    return weakest;
}

function remoteThreatView(room, dest, intel) {
    const vis = Game.rooms && Game.rooms[dest];
    const parts = {attack: 0, ranged: 0, heal: 0, work: 0};
    let armed = false;
    let player = false;
    let boosted = false;
    let unarmedPlayer = false;
    let unarmedTtl = 0;
    let hostilePower = intel.hostilePower || 0;
    let dps = 0;
    let healPower = 0;
    let ttl = (intel.invaderTTL || 0) > Game.time ? intel.invaderTTL - Game.time : 0;
    let edge = false;
    let towerPower = 0;
    const armedPositions = [];
    const unarmedPositions = [];
    if (vis && vis.hostileCreeps) {
        let livePower = 0;
        let liveTtl = 0;
        const list = vis.hostileCreeps;
        const homeDefense = require('module.homeDefense');
        for (let i = 0; i < list.length; i++) {
            const c = list[i];
            if (!c) continue;
            const owner = c.owner && c.owner.username;
            if (owner && owner !== 'Invader' && owner !== 'Source Keeper') player = true;
            const cls = homeDefense.classifyHostileBody(c.body, owner);
            if (cls.unarmedPlayer) {
                // Unarmed player creep: no parts to count, but its TTL still
                // decides whether a defender can get there in time.
                unarmedPlayer = true;
                if ((c.ticksToLive || 0) > unarmedTtl) unarmedTtl = c.ticksToLive;
                if (c.pos) {
                    unarmedPositions.push({x: c.pos.x, y: c.pos.y});
                    if (c.pos.x === 0 || c.pos.x === 49 || c.pos.y === 0 || c.pos.y === 49) edge = true;
                }
                continue;
            }
            if (!cls.armed) continue;
            homeDefense.tallyCombatParts(c.body, parts);
            // Boost-aware damage and heal from this creep's own parts.
            const threat = homeDefense.combatThreat({parts: c.body});
            dps += threat.dps;
            healPower += threat.healPower;
            const body = c.body || [];
            for (let p = 0; p < body.length; p++) {
                if (body[p] && body[p].boost) boosted = true;
            }
            armed = true;
            if (c.pos) {
                armedPositions.push({x: c.pos.x, y: c.pos.y});
                if (c.pos.x === 0 || c.pos.x === 49 || c.pos.y === 0 || c.pos.y === 49) edge = true;
            }
            if (c.combatPower) livePower += c.combatPower;
            if ((c.ticksToLive || 0) > liveTtl) liveTtl = c.ticksToLive;
        }
        towerPower = towerPowerAgainst(vis, armed ? armedPositions : unarmedPositions);
        if (armed) {
            if (livePower > 0) hostilePower = livePower;
            if (liveTtl > 0) ttl = liveTtl;
        } else if (unarmedPlayer) {
            // Only an unarmed player is here. No hostile power, but its TTL stays.
            hostilePower = 0;
            ttl = unarmedTtl;
        } else {
            // The room is empty. Stale threatLevel is not a wave.
            hostilePower = 0;
            ttl = 0;
        }
    } else if ((intel.threatLevel || 0) > 1 && ttl > 0) {
        armed = true;
        if (intel.threatLevel >= 3) player = true;
        // Civilians already fled. Size from the last invaderCheck stamp, not
        // a default solo — a healer group under 300 power used to get one
        // longbow that fled and never resumed.
        const stamped = intel.hostileParts;
        if (stamped) {
            parts.attack = stamped.attack || 0;
            parts.ranged = stamped.ranged || 0;
            parts.heal = stamped.heal || 0;
            parts.work = stamped.work || 0;
        }
        if (intel.hostileBoosted) boosted = true;
        edge = !!intel.edge;
        // Stamp has no per-part boost, so a boosted stamp uses the boost
        // of the lowest tier (x2) for every combat part as a conservative
        // estimate. Boosting only attack understated boosted ranged/heal
        // waves and sized them as a solo they could kill.
        const stampedBoost = intel.hostileBoosted ? 2 : 1;
        const stampedThreat = require('module.homeDefense').combatThreat({
            attack: parts.attack, ranged: parts.ranged, heal: parts.heal, work: parts.work,
            attackBoost: stampedBoost, rangedBoost: stampedBoost,
            healBoost: stampedBoost, workBoost: stampedBoost,
        });
        dps = stampedThreat.dps;
        healPower = stampedThreat.healPower;
    }
    const have = patrolAlreadyThere(dest);
    const distance = Game.map && Game.map.getRoomLinearDistance
        ? Game.map.getRoomLinearDistance(room.name, dest)
        : 1;
    return {
        armed,
        threatLevel: armed ? (intel.threatLevel || 0) : 0,
        unarmedPlayer: unarmedPlayer && !armed,
        hostilePower,
        hostileDps: dps,
        hostileHeal: healPower,
        parts,
        boosted,
        player,
        ttl,
        distance,
        existingPower: have.power,
        existingCreeps: have.n,
        towerPower,
        edge,
    };
}


function queueBorderPatrol(room, dest, escalate) {
    const intel = (typeof INTEL !== 'undefined' && INTEL[dest]) || {};
    const one = longbowCombatPower(room);
    const view = remoteThreatView(room, dest, intel);
    view.soloPower = one;
    view.escalate = !!escalate;
    const plan = require('module.homeDefense').remoteResponsePlan(view);
    if (plan.queue === 'none') {
        // Nothing more will be queued while the towers hold, so a forming
        // group must not keep waiting for members.
        if (plan.reason === 'towers') {
            const {forming, committed} = militaryBudget.opCounts(dest, 'borderPatrol');
            const standDown = militaryBudget.borderDecision({suppressed: true, forming, committed});
            militaryBudget.noteWave('borderPatrol', dest, {queue: standDown.queue, reason: plan.reason});
            if (standDown.release) {
                const pool = global.world && global.world.militaryCreeps;
                militaryBudget.releaseForming(Array.isArray(pool) ? pool : Game.creeps, dest, standDown.waitFor);
            }
        }
        clearOpQueueRole('longbowSquad', dest, 'borderPatrol');
        clearOpQueueRole('longbow', dest, 'borderPatrol');
        return;
    }
    // Threat 2 used to queue up to four solos. They never pair, and each one
    // flees the fight the group was spawned to win. The plan sizes by threat:
    // one body when it can cover the room, else a duo, else a quad. A creep
    // asking for help only permits a response. The military gate still sends
    // the duo; a solo flees a healer.
    const needSquad = plan.queue !== 'solo';
    const wantQuad = plan.queue === 'quad';
    const counts = militaryBudget.opCounts(dest, 'borderPatrol');
    const decision = militaryBudget.borderDecision({
        needSquad: needSquad,
        wantQuad: wantQuad,
        gated: militaryBudget.blocked(),
        forming: counts.forming,
        committed: counts.committed,
    });
    militaryBudget.noteWave('borderPatrol', dest, {queue: decision.queue, waitFor: decision.waitFor});
    let released = 0;
    if (decision.release) {
        const pool = global.world && global.world.militaryCreeps;
        released = militaryBudget.releaseForming(Array.isArray(pool) ? pool : Game.creeps, dest, decision.waitFor);
    }
    // A released creep is the solo, so queuing another would double-spawn it.
    if (decision.queue === 'none' || (decision.queue === 'solo' && released > 0)) {
        clearOpQueueRole('longbowSquad', dest, 'borderPatrol');
        clearOpQueueRole('longbow', dest, 'borderPatrol');
        return;
    }
    if (decision.queue === 'squad') {
        const waitFor = decision.waitFor;
        if (waitFor < 4 && militaryBudget.blocked()) clearOpQueueRole('longbowSquad', dest, 'borderPatrol');
        clearOpQueueRole('longbow', dest, 'borderPatrol');
        queueCreepIfNeeded({
            room, role: 'longbowSquad',
            priority: PRIORITIES.borderPatrol,
            numberNeeded: waitFor,
            destination: dest,
            operation: 'borderPatrol',
            misc: {waitFor, boosts: [RANGED_ATTACK, HEAL, MOVE]}
        });
        return;
    }
    clearOpQueueRole('longbowSquad', dest, 'borderPatrol');
    queueCreepIfNeeded({
        room, role: 'longbow',
        priority: PRIORITIES.borderPatrol,
        numberNeeded: 1,
        destination: dest,
        operation: 'borderPatrol',
        // Unarmed player creep: the body generator builds one cheap ranged body.
        misc: view.unarmedPlayer ? {unarmed: true} : undefined,
    });
}

function findNeedyBorderPatrol(roomName) {
    const pool = global.world && global.world.militaryCreeps;
    if (Array.isArray(pool) && pool.length) {
        for (let i = 0; i < pool.length; i++) {
            const c = pool[i];
            if (!c || !c.my || !c.memory) continue;
            if (c.memory.operation !== 'borderPatrol') continue;
            if (!c.memory.needsMoreSquadMembers || !c.memory.destination) continue;
            if (c.memory.colony !== roomName) continue;
            return c;
        }
        return undefined;
    }
    for (const name in Game.creeps) {
        const c = Game.creeps[name];
        if (!c || !c.my || !c.memory) continue;
        if (c.memory.operation !== 'borderPatrol') continue;
        if (!c.memory.needsMoreSquadMembers || !c.memory.destination) continue;
        if (c.memory.colony !== roomName) continue;
        return c;
    }
    return undefined;
}

// A reserved lab that holds the wrong mineral, or not enough of the right
// one, still needs a haul. That tech has to exist before the wave fills
// the spawns.
function boostClaimNeedsHaul(room) {
    const labs = room && room.labs;
    if (!labs || !labs.length) return false;
    const mems = room.memory && room.memory._structureMemory;
    for (let i = 0; i < labs.length; i++) {
        const lab = labs[i];
        if (!lab) continue;
        const mem = (mems && mems[lab.id]) || lab.memory;
        if (!mem || !mem.neededBoost) continue;
        if (lab.mineralType && lab.mineralType !== mem.neededBoost) return true;
        const have = (lab.store && lab.store[mem.neededBoost]) || 0;
        if (have < (mem.amount || 30)) return true;
    }
    return false;
}

// A LabTech is worth a spawn slot only where boosts are made or claimed.
// Live claims go through module.boostClaim, the same owner the labs use.
function hasLiveBoostClaim(room) {
    const labs = room && room.labs;
    if (!labs || !labs.length) return false;
    const boostClaim = require('module.boostClaim');
    const mems = room.memory && room.memory._structureMemory;
    for (let i = 0; i < labs.length; i++) {
        const lab = labs[i];
        if (!lab) continue;
        const mem = (mems && mems[lab.id]) || lab.memory;
        if (mem && mem.neededBoost && boostClaim.isLocked(mem, room.name)) return true;
    }
    return false;
}

// Producing a boost, a lab that still needs its haul, or a live claim.
function roomHasBoostWork(room) {
    if (!room) return false;
    if (room.memory && room.memory.producingBoost) return true;
    if (boostClaimNeedsHaul(room)) return true;
    if (hasLiveBoostClaim(room)) return true;
    try {
        return require('module.labRole').standingFillNeeded(room);
    } catch (e) {
        return false;
    }
}

// Capacity only. The probe creep is never spawned or moved.
const LAB_DUTY_PROBE_CAPACITY = 800;

// Factory, power, nuker, cleanup, and overflow duties belong to a live colony
// hauler (#173). With no hauler alive, the same planner says whether a
// LabTech must do them, so labs, factory, power, and nuker do not starve.
function labTechWanted(room, harvestDeposit, miningThorium) {
    if (!room) return false;
    if (roomHasBoostWork(room)) return true;
    if (harvestDeposit && (room.storage || room.terminal)) return true;
    if (miningThorium && room.storage) return true;
    if (!room.storage) return false;
    const RoleLabTech = require('role.labTech');
    if (RoleLabTech.hasLiveColonyHauler(room)) return false;
    const probe = {store: {getCapacity: () => LAB_DUTY_PROBE_CAPACITY}};
    return !!RoleLabTech.planHaulerDuty(room, probe);
}

function miscCreepQueue(room) {
    if (roomInSpawnRecovery(room)) return;
    if (!spawnState.throttleReady(spawnState.miscTick, room.name, spawnState.MISC_INTERVAL)) return;
    const t0 = Game.cpu.getUsed();
    const mark = (tag, start) => {
        if (typeof noteHot === 'function') noteHot('mq.' + tag, room.name, Game.cpu.getUsed() - start);
    };
    const energyState = spawnEnergyState(room);
    const rcl = (room.controller && room.controller.level) || room.level || 0;
    const season = typeof IS_SEASON !== 'undefined' && IS_SEASON;
    const thorium = season ? room.thorium : null;
    const miningThorium = !!(rcl >= 6 && thorium && thorium.mineralAmount > 0);
    const harvestDeposit = rcl >= 6 ? pickHarvestableDeposit(room, thorium, room.mineral) : null;

    // Labs, factory, terminal, and mineral pads all need a labTech. State 2
    // used to park it below stockpile (~400k at RCL8), which froze reactions,
    // packing, and boosts. Priority is already mineralHarvester so it still
    // loses to harvest/haul/remotes.
    clearRoomRoleQueue(room.name, 'labTech');
    // 25 CARRY is 2500 energy. Leave the slot empty until the bank can fill it.
    // Only boost work, a mineral or thorium need, or a moved duty with no live
    // hauler queues one (labTechWanted). Factory-only, power-only, nuker-only,
    // and warehouse-only rooms with a hauler alive get no LabTech.
    if (!roomSpawnStarved(room) && labTechWanted(room, harvestDeposit, miningThorium)) {
        // A siege wave floors near hauler+0.5 and used to spawn the whole
        // quad before the only creep that can fill the labs. The cheap lab
        // scan runs first so getCreepCount is only read when a haul is due.
        const techPri = (boostClaimNeedsHaul(room) && !getCreepCount(room, 'labTech'))
            ? PRIORITIES.hauler
            : PRIORITIES.mineralHarvester;
        queueCreepIfNeeded({room, role: 'labTech', priority: techPri, numberNeeded: 1});
    }

    if (room.level >= MAX_LEVEL - 1 && room.level >= 4 && !room.memory.dangerousAttack) {
        const tDef = Game.cpu.getUsed();
        const needsDefense = findOwnedDefenseTarget(room);
        if (needsDefense && isClosestDefenseOrigin(room, needsDefense)) {
            const destIntel = INTEL[needsDefense] || {};
            // Owned room under attack. The military gate does not apply.
            const waitFor = ((destIntel.threatLevel || 0) >= 4) ? 4 : 2;
            const {trendOk} = getFlowContext(room);
            const hot = destIntel.requestingSupport || (Game.rooms[needsDefense] && Game.rooms[needsDefense].memory.dangerousAttack);
            queueCreepIfNeeded({
                room,
                role: 'longbowSquad',
                priority: (hot || (energyState > 1 && room.storage && trendOk)) ? PRIORITIES.priority : PRIORITIES.secondary,
                numberNeeded: waitFor,
                destination: needsDefense,
                misc: {waitFor, boosts: [RANGED_ATTACK, HEAL, MOVE]},
                operation: 'guard'
            });
        }
        mark('def', tDef);
    }

    // Extractors unlock at RCL 6. A built extractor + pad on a deposit with
    // remaining resources must be harvested — energy, flow, and combat do not
    // park it. Thorium first when the extractor sits on it.
    clearRoomRoleQueue(room.name, 'mineralHarvester');
    if (harvestDeposit) {
        queueMineralHarvester(room, harvestDeposit, !!(thorium && harvestDeposit.id === thorium.id));
    }

    const noteMisc = () => {
        if (typeof noteHot === 'function') noteHot('mq', room.name, Game.cpu.getUsed() - t0);
    };

    if (room.memory.dangerousAttack) {
        noteMisc();
        return;
    }

    const tEx = Game.cpu.getUsed();
    const explorerCount = getExplorerNeededCount(room);
    if (explorerCount > 0) {
        // Season used to queue explorers at 1 and starve the RCL4–5 dump.
        // Incomplete neighbor intel used to be a high-priority scout per remote.
        const explorerPriority = (!colonyIntelFresh(room) || (season && rcl >= 4))
            ? PRIORITIES.high : PRIORITIES.medium;
        queueCreepIfNeeded({
            colony: room,
            role: 'explorer',
            priority: explorerPriority + getCreepCount(undefined, 'explorer', undefined, undefined, room),
            numberNeeded: explorerCount
        });
    }
    mark('ex', tEx);

    const tBp = Game.cpu.getUsed();
    const needyBorderPatrol = findNeedyBorderPatrol(room.name);
    let needsBorderResponse;
    const rooms = MY_ROOMS || [];
    for (let i = 0; i < rooms.length; i++) {
        const r = rooms[i];
        const other = Game.rooms[r];
        if (other && other.memory.requestingBorderResponse
            && Game.map.getRoomLinearDistance(room.name, r) <= 4) {
            needsBorderResponse = other.memory.requestingBorderResponse;
            break;
        }
    }

    // Beat remotes (haulers, harvesters, reservers, road builders). A foothold
    // in a remote is more expensive than delayed remote staffing.
    if (needyBorderPatrol) {
        queueBorderPatrol(room, needyBorderPatrol.memory.destination, true);
    } else if (room.memory.borderPatrol && INTEL[room.memory.borderPatrol]) {
        queueBorderPatrol(room, room.memory.borderPatrol);
        room.memory.requestingBorderResponse = undefined;
    } else if (energyState && needsBorderResponse && INTEL[needsBorderResponse]) {
        queueBorderPatrol(room, needsBorderResponse);
    } else if (room.memory.borderPatrol) {
        room.memory.requestingBorderResponse = room.memory.borderPatrol;
    } else {
        room.memory.requestingBorderResponse = undefined;
    }
    mark('bp', tBp);
    noteMisc();
}

module.exports = {miscCreepQueue, labTechWanted, roomHasBoostWork, queueBorderPatrol, remoteThreatView};
