/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Refactored & Deep-Dived by Grok (xAI) - May 2026
 *
 * Version 2.0 - Major CPU + Intel Collection Improvements
 *
 * CPU Wins:
 * - Expensive areExitsReachable now runs only on ownership change or force (biggest win)
 * - Single-pass resource counting in getRoomResource
 * - towerData is n×600 + operateMult (no 50×50 open-tile grid)
 * - Attack-route damage is chebyshev on tower coordinates (no RoomPosition)
 * - Reduced find/filter calls in invaderCheck and cacheRoomIntel
 * - Combined structure scans where possible
 *
 * Intel Collection Focus:
 * - Much lighter micro-updates
 * - Expensive pathfinding heavily throttled
 * - Remote source data only refreshed when needed
 * - Cleaner separation of light vs heavy intel
 */

'use strict';

function getRemoteMining() {
    return require('remoteMining');
}

function safeOwnerName(creep) {
    try {
        return creep.owner && creep.owner.username;
    } catch (e) {
        return undefined;
    }
}

function safeIsMy(creep) {
    try {
        return !!creep.my;
    } catch (e) {
        return false;
    }
}

function safeStructureOwner(structure) {
    if (!structure || !(structure instanceof OwnedStructure)) return undefined;
    try {
        return structure.owner && structure.owner.username;
    } catch (e) {
        return undefined;
    }
}

function safeStructureMy(structure) {
    if (!structure || !(structure instanceof OwnedStructure)) return false;
    try {
        return !!structure.my;
    } catch (e) {
        return false;
    }
}

function safeStructureIsActive(structure) {
    try {
        return structure.isActive();
    } catch (e) {
        return false;
    }
}

function armedTowers(room) {
    const list = room.towers || [];
    const out = [];
    let energy = 0;
    for (let i = 0; i < list.length; i++) {
        const s = list[i];
        try {
            const held = s.store[RESOURCE_ENERGY] || 0;
            energy += held;
            if (held >= TOWER_ENERGY_COST && safeStructureIsActive(s)) out.push(s);
        } catch (err) { /* inaccessible */
        }
    }
    room._towerEnergySum = energy;
    return out;
}

function boostTier(boost) {
    if (!boost) return 0;
    if (boost.charAt(0) === 'X' && boost.length >= 5) return 3;
    if (boost.length >= 4) return 2;
    return 1;
}

function creepBoostTier(creep) {
    const body = creep && creep.body;
    if (!body) return 0;
    let best = 0;
    const n = body.length < 50 ? body.length : 50;
    for (let i = 0; i < n; i++) {
        const tier = boostTier(body[i] && body[i].boost);
        if (tier > best) best = tier;
        if (best === 3) return 3;
    }
    return best;
}

// One pass over hostiles already in the room. Armed means attack or ranged,
// matching the old some() check. Boost tier is the owner's defenders only.
function notePlayerBoost(user, now) {
    try {
        require('playerIntel').noteBoost(user, now);
    } catch (err) { /* player intel optional */
    }
}

function noteEnemyDefense(room, roomIntel, now, prevArmed) {
    const creeps = room.hostileCreeps || [];
    const owner = roomIntel.owner;
    let armed = false;
    let tier = 0;
    let raid = false;
    let bodies = 0;
    let extra = 0;
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        if (!c) continue;
        let atk = false;
        let combat = false;
        try {
            atk = !!(c.hasActiveBodyparts(ATTACK) || c.hasActiveBodyparts(RANGED_ATTACK));
            combat = atk || !!c.hasActiveBodyparts(HEAL);
        } catch (err) {
            continue;
        }
        if (!combat) {
            if (armed && ++extra >= 4) break;
            continue;
        }
        if (atk) armed = true;
        const user = c.owner && c.owner.username;
        if (atk && user && user !== owner) raid = true;
        if (bodies < 6) {
            const t = creepBoostTier(c);
            if (t && user) notePlayerBoost(user, now);
            if (t > tier && (!user || user === owner)) tier = t;
        }
        bodies++;
        if ((raid && tier === 3) || bodies >= 6) break;
    }
    room._piBoostTick = now;
    if (tier) roomIntel.boostedDefense = tier;
    else if (roomIntel.boostedDefense) delete roomIntel.boostedDefense;
    if (raid) roomIntel.raidAt = now;
    if (armed && !(prevArmed && now - prevArmed < 1000)) {
        roomIntel.defSeen = Math.min(15, (roomIntel.defSeen || 0) + 1);
    }
    return armed;
}

// Cost to crack versus loot on the table. Not a target score.
// easeC / easeV are current as of the light scan (microUpdate).
// Face damage is current as of attackAt. Breach hits are current as of
// breachAt, otherwise the weakest rampart is current as of cached.
function attackEase(intel, now) {
    if (!intel || !intel.owner) return null;
    const t = now || 0;
    const towers = intel.towers || 0;
    let cost = towers * 4;
    if (towers && intel.towerEnergy != null) {
        const per = intel.towerEnergy / towers;
        if (per < 150) cost -= 6;
        else if (per < 400) cost -= 3;
    }
    if (intel.attackAt && t - intel.attackAt < 2000 && intel.attackTowerDmg > 0) {
        cost += Math.min(24, Math.round(intel.attackTowerDmg / 200));
    }
    const breachAge = intel.breachAt ? t - intel.breachAt : Infinity;
    const heavyAge = intel.cached ? t - intel.cached : Infinity;
    let hp = 0;
    if (intel.breach != null && breachAge <= heavyAge) hp = intel.breach;
    else if (intel.rampartMinHP != null) hp = intel.rampartMinHP;
    else if (intel.breach != null) hp = intel.breach;
    if (hp > 0) cost += Math.min(30, Math.round(hp / 1000000));
    const rcl = intel.level || 0;
    if (rcl >= 7) cost += 4;
    else if (rcl > 0 && rcl <= 3) cost -= 4;
    if (intel.safemode > t) cost += 20;
    else if ((intel.safeModeAvailable || 0) > 0 && !(intel.safeModeCooldown > t)) cost += 8;
    if (intel.boostedDefense) cost += 6 + Math.min(6, intel.boostedDefense | 0);
    else if (intel.activeDefenders) cost += 4;
    if ((intel.defSeen || 0) >= 4) cost += 3;
    if (cost < 0) cost = 0;
    const loot = (intel.storageEnergy || 0) + (intel.terminalEnergy || 0);
    const value = Math.min(40, Math.round(loot / 25000)) + (intel.spawns || 0) * 3;
    return {c: cost, v: value};
}

function writeAttackEase(roomIntel, now) {
    const ease = attackEase(roomIntel, now);
    if (!ease) return;
    if (roomIntel.easeC !== ease.c) roomIntel.easeC = ease.c;
    if (roomIntel.easeV !== ease.v) roomIntel.easeV = ease.v;
}

function clearAttackEase(roomIntel) {
    delete roomIntel.easeC;
    delete roomIntel.easeV;
    delete roomIntel.towerEnergy;
    delete roomIntel.boostedDefense;
    delete roomIntel.breach;
    delete roomIntel.breachAt;
    delete roomIntel.defSeen;
    delete roomIntel.raidAt;
    delete roomIntel.rampartMinHP;
    delete roomIntel.activeDefenders;
}

let hubCache = {};

// The exit key path cache is keyed by hub position. A moved hub leaves the old
// entries unreachable, so drop them. Lazy require: the planner is not loaded
// on a normal tick, only when a hub really moves.
function dropExitPathCaches(roomName) {
    try {
        require('planGeomRoads').clearExitKeyPathCache(roomName);
    } catch (e) { /* planner optional */
    }
}

Object.defineProperty(Room.prototype, 'hub', {
    get: function () {
        // Stored plan/bunker hub only. Searching here re-ran findHub on every
        // link tick in a room that had no hub yet (~50 CPU, billed as lk).
        let xy = null;
        try {
            xy = require('planDoc').getHub(this);
        } catch (e) {
            xy = this.memory && this.memory.bunkerHub;
        }
        if (!xy || typeof xy.x !== 'number' || typeof xy.y !== 'number') return undefined;
        if (!this._hub) {
            const key = xy.x + ',' + xy.y;
            if (!hubCache[this.name] || hubCache[this.name] !== key) {
                if (hubCache[this.name]) dropExitPathCaches(this.name);
                hubCache[this.name] = key;
            }
            this._hub = new RoomPosition(xy.x, xy.y, this.name);
        } else if (this._hub.x !== xy.x || this._hub.y !== xy.y) {
            this._hub = new RoomPosition(xy.x, xy.y, this.name);
            dropExitPathCaches(this.name);
            hubCache[this.name] = xy.x + ',' + xy.y;
        }
        return this._hub;
    },
    enumerable: false,
    configurable: true
});

Object.defineProperty(Room.prototype, 'user', {
    get: function () {
        if (!this._user) {
            if (!this.controller) this._user = undefined;
            else if (this.controller.owner) this._user = this.controller.owner.username;
            else if (this.controller.reservation) this._user = this.controller.reservation.username;
            else this._user = undefined;
        }
        return this._user;
    },
    enumerable: false,
    configurable: true
});

let sourceCache = {};
Object.defineProperty(Room.prototype, 'sources', {
    get: function () {
        if (!this._sources) {
            if (!sourceCache[this.name]) sourceCache[this.name] = this.find(FIND_SOURCES).map(source => source.id);
            this._sources = sourceCache[this.name].map(id => Game.getObjectById(id));
        }
        return this._sources;
    },
    enumerable: false,
    configurable: true
});

Object.defineProperty(Room.prototype, 'deposits', {
    get: function () {
        if (!this._deposits) this._deposits = this.find(FIND_DEPOSITS);
        return this._deposits;
    },
    enumerable: false,
    configurable: true
});

Object.defineProperty(Room.prototype, 'nukes', {
    get: function () {
        if (!this._nukes) this._nukes = this.find(FIND_NUKES);
        return this._nukes;
    },
    enumerable: false,
    configurable: true
});

let mineralCache = {};
Object.defineProperty(Room.prototype, 'mineral', {
    get: function () {
        if (!this._mineral) {
            const t = (typeof IS_SEASON !== 'undefined' && IS_SEASON)
                ? (typeof RESOURCE_THORIUM !== 'undefined' ? RESOURCE_THORIUM : 'T')
                : null;
            let id = mineralCache[this.name];
            let obj = id ? Game.getObjectById(id) : null;
            if (!obj || (t && obj.mineralType === t)) {
                const minerals = this.find(FIND_MINERALS);
                obj = null;
                for (let i = 0; i < minerals.length; i++) {
                    if (t && minerals[i].mineralType === t) continue;
                    obj = minerals[i];
                    break;
                }
                mineralCache[this.name] = obj ? obj.id : undefined;
            }
            this._mineral = obj;
        }
        return this._mineral;
    },
});

Object.defineProperty(Room.prototype, 'thorium', {
    get: function () {
        if (!(typeof IS_SEASON !== 'undefined' && IS_SEASON)) return null;
        if (this._thorium === undefined) {
            const t = typeof RESOURCE_THORIUM !== 'undefined' ? RESOURCE_THORIUM : 'T';
            const minerals = this.find(FIND_MINERALS);
            let found = null;
            for (let i = 0; i < minerals.length; i++) {
                if (minerals[i].mineralType === t) {
                    found = minerals[i];
                    break;
                }
            }
            this._thorium = found;
        }
        return this._thorium;
    },
});

Object.defineProperty(Room.prototype, 'structures', {
    get: function () {
        if (!this._structures || this._structures_ts !== Game.time) {
            this._structures = global.roomStructuresFromGame
                ? global.roomStructuresFromGame(this)
                : this.find(FIND_STRUCTURES);
            this._structures_ts = Game.time;
        }
        return this._structures;
    },
    enumerable: false,
    configurable: true
});

Object.defineProperty(Room.prototype, 'barriers', {
    get: function () {
        if (!this._barriers || this._barriers_ts !== Game.time) {
            this._barriers = global.collectRoomBarriers
                ? global.collectRoomBarriers(this)
                : this.ramparts.concat(this.constructedWalls || []).filter(Boolean);
            this._barriers_ts = Game.time;
        }
        return this._barriers;
    },
    enumerable: false,
    configurable: true
});

Object.defineProperty(Room.prototype, 'downgraded', {
    get: function () {
        if (this._downgraded === undefined) {
            try {
                const structs = global.roomStructuresFromGame
                    ? global.roomStructuresFromGame(this)
                    : this.find(FIND_STRUCTURES);
                this._downgraded = structs.some(s => !safeStructureIsActive(s));
            } catch (e) {
                this._downgraded = true;
            }
        }
        return this._downgraded;
    },
    enumerable: false,
    configurable: true
});

Object.defineProperty(Room.prototype, 'impassibleStructures', {
    get: function () {
        if (!this._impassibleStructures || this._impassibleStructures_ts !== Game.time) {
            this._impassibleStructures = _.filter(this.structures, s => {
                if (OBSTACLE_OBJECT_TYPES.includes(s.structureType)) return true;
                if (s.structureType !== STRUCTURE_RAMPART) return false;
                const owner = safeStructureOwner(s);
                return !owner || !FRIENDLIES.includes(owner);
            });
            this._impassibleStructures_ts = Game.time;
        }
        return this._impassibleStructures;
    },
    enumerable: false,
    configurable: true
});

function warehouseResource(room, resource) {
    if (!room.storage && !room.terminal) {
        return room.store(resource, true) || 0;
    }
    try {
        return require('termKeep').warehouseAmount(room, resource) || 0;
    } catch (e) {
        return ((room.storage && room.storage.store[resource]) || 0)
            + ((room.terminal && room.terminal.store[resource]) || 0)
            + ((room.factory && room.factory.store[resource]) || 0);
    }
}

// FIND_MY_SPAWNS (or the already-filled spawn bucket). Do not call
// roomMySpawns here: that walks every structure to filter spawns, and
// energyState used to pay that on the first read of every owned room.
function firstMySpawn(room) {
    if (!room) return null;
    const byType = room._structuresByType;
    if (byType && room._structuresByType_ts === Game.time && byType[STRUCTURE_SPAWN]) {
        return byType[STRUCTURE_SPAWN][0] || null;
    }
    if (typeof room.find === 'function' && typeof FIND_MY_SPAWNS !== 'undefined') {
        try {
            const found = room.find(FIND_MY_SPAWNS);
            if (Array.isArray(found)) return found[0] || null;
        } catch (e) { /* corrupt find */
        }
    }
    if (typeof global !== 'undefined' && global.roomMySpawns) {
        const mine = global.roomMySpawns(room);
        return (mine && mine[0]) || null;
    }
    if (room.spawns) return _.find(room.spawns, s => safeStructureMy(s));
    return null;
}

function warehouseEnergyAndBatteries(room) {
    try {
        const bag = require('termKeep').warehouseBag(room);
        return {
            energy: (bag && bag[RESOURCE_ENERGY]) || 0,
            battery: (bag && bag[RESOURCE_BATTERY]) || 0,
        };
    } catch (e) {
        return {
            energy: warehouseResource(room, RESOURCE_ENERGY),
            battery: warehouseResource(room, RESOURCE_BATTERY),
        };
    }
}

// Wealth grade for the HUD and barrier targets. Counts batteries against the
// stockpile. Sends, burns, packing, and upgrade sizing use the liquid spend
// grade instead, so this value must not authorize one.
const ENERGY_STATE_CACHE = {};
const ENERGY_STATE_CACHE_TTL = 25;
Object.defineProperty(Room.prototype, 'energyState', {
    get: function () {
        if (this._spawnEnergyState !== undefined && this._spawnEnergyStateTick === Game.time) {
            return this._spawnEnergyState;
        }
        if (this._energyStateTick === Game.time) return this._energyStateCached;

        const spawn = firstMySpawn(this);
        if (!this.controller || !spawn) {
            this._energyStateTick = Game.time;
            this._energyStateCached = 2;
            return 2;
        }
        if (ENERGY_STATE_CACHE[this.name] && ENERGY_STATE_CACHE[this.name].tick + ENERGY_STATE_CACHE_TTL > Game.time) {
            this._energyStateTick = Game.time;
            this._energyStateCached = ENERGY_STATE_CACHE[this.name].state;
            return this._energyStateCached;
        }

        // Pre-storage rooms cannot hit the 125k stockpile target. Score spawn fill
        // so shuttles/upgraders are not reboot-capped the tick 20 extensions finish.
        // Do this before warehouse/store so a 26-room shuffle does not scan creeps.
        if (!this.storage && !this.terminal) {
            const cap = this.energyCapacityAvailable || SPAWN_ENERGY_CAPACITY;
            const avail = this.energyAvailable || 0;
            if (avail >= cap * 0.9 || cap <= SPAWN_ENERGY_CAPACITY) this._energyState = 3;
            else if (avail >= cap * 0.5) this._energyState = 2;
            else if (avail >= SPAWN_ENERGY_CAPACITY) this._energyState = 1;
            else this._energyState = 0;
        } else {
            let yieldPer = 10;
            try {
                yieldPer = require('module.energyGovernor').batteryUnpackYield();
            } catch (e) { /* unpack yield is 10 energy */
            }
            const wealth = warehouseEnergyAndBatteries(this);
            const batteryEquiv = Math.floor((wealth.battery || 0) * yieldPer);
            let energy = wealth.energy + batteryEquiv;
        let target;
        try {
            target = require('module.colonyProfile').stockpileTarget(this);
        } catch (e) {
            const upgradeCost = this.level === 8 ? 400000 : constructionCost(this.controller.level + 1) - constructionCost(this.controller.level);
            const progressFraction = this.controller.progressTotal
                ? this.controller.progress / this.controller.progressTotal : 0;
            target = this.level === 8 ? 400000
                : Math.max(this.level * 31250, Math.min(Math.round(upgradeCost * progressFraction) * 0.7, STORAGE_CAPACITY * 0.5));
        }

            if (energy > target * 1.5) this._energyState = 3;
            else if (energy >= target) this._energyState = 2;
            else if (energy > target * 0.5) this._energyState = 1;
            else this._energyState = 0;
        }

        ENERGY_STATE_CACHE[this.name] = {state: this._energyState, tick: Game.time};
        this._energyStateTick = Game.time;
        this._energyStateCached = this._energyState;
        return this._energyState;
    },
    enumerable: false,
    configurable: true
});

Object.defineProperty(Room.prototype, 'hostileStructures', {
    get: function () {
        if (!this._hostileStructures || this._hostileStructures_ts !== Game.time) {
            this._hostileStructures = _.filter(this.structures, s => {
                if ([STRUCTURE_CONTROLLER, STRUCTURE_KEEPER_LAIR, STRUCTURE_POWER_BANK, STRUCTURE_ROAD].includes(s.structureType)) return false;
                const owner = safeStructureOwner(s);
                if (!owner || safeStructureMy(s) || owner === MY_USERNAME) return false;
                return !FRIENDLIES.includes(owner);
            });
            this._hostileStructures_ts = Game.time;
        }
        return this._hostileStructures;
    },
    enumerable: false,
    configurable: true
});

// One FIND_DROPPED_RESOURCES per room per Game.time. droppedResources and
// droppedEnergy both read this, so mixed energy/mineral reads share one find.
// An empty array is a valid cache entry, so test for null/undefined explicitly.
// droppedEnergy (below) excludes piles near hostiles/keepers, so consumers
// such as grafana droppedEnergy read low during attacks by design.
function droppedRawForTick(room) {
    if (room._droppedRaw == null || room._droppedRawTick !== Game.time) {
        room._droppedRaw = room.find(FIND_DROPPED_RESOURCES);
        room._droppedRawTick = Game.time;
    }
    return room._droppedRaw;
}

Object.defineProperty(Room.prototype, 'droppedRaw', {
    get: function () {
        return droppedRawForTick(this);
    },
    enumerable: false,
    configurable: true
});

Object.defineProperty(Room.prototype, 'droppedResources', {
    get: function () {
        if (!this._droppedResources) {
            const raw = droppedRawForTick(this);
            const out = [];
            for (let i = 0; i < raw.length; i++) {
                if (raw[i].resourceType !== RESOURCE_ENERGY) out.push(raw[i]);
            }
            this._droppedResources = out;
        }
        return this._droppedResources;
    },
    enumerable: false,
    configurable: true
});

Object.defineProperty(Room.prototype, 'droppedEnergy', {
    get: function () {
        if (this._droppedEnergy == null) {
            const hostiles = this.hostileCreeps;
            if (this._skCreepsTick !== Game.time) classifyRoomCreeps(this);
            const keepers = this._skCreeps || [];
            const raw = droppedRawForTick(this);
            const out = [];
            const avoid = hostiles.length || keepers.length;
            for (let i = 0; i < raw.length; i++) {
                const r = raw[i];
                if (r.resourceType !== RESOURCE_ENERGY) continue;
                if (avoid && (rangeToAny(r.pos, hostiles, 3) || rangeToAny(r.pos, keepers, 3))) continue;
                out.push(r);
            }
            this._droppedEnergy = out;
        }
        return this._droppedEnergy;
    },
    enumerable: false,
    configurable: true
});

Object.defineProperty(Room.prototype, 'creeps', {
    get: function () {
        if (!this._creeps) this._creeps = this.find(FIND_CREEPS);
        return this._creeps;
    },
    // Allow assignment (tests and callers may seed the per-tick cache). A
    // getter-only accessor throws in strict mode on `room.creeps = [...]`.
    set: function (value) {
        this._creeps = value;
    },
    enumerable: false,
    configurable: true
});

Object.defineProperty(Room.prototype, 'myCreeps', {
    get: function () {
        if (!this._myCreeps) {
            this._myCreeps = this.creeps.filter(c => {
                try {
                    return c instanceof Creep && !!c.my;
                } catch (e) {
                    return false;
                }
            });
        }
        return this._myCreeps;
    },
    enumerable: false,
    configurable: true
});

Object.defineProperty(Room.prototype, 'powerCreeps', {
    get: function () {
        if (!this._powerCreeps) this._powerCreeps = this.find(FIND_POWER_CREEPS);
        return this._powerCreeps;
    },
    enumerable: false,
    configurable: true
});

function nameInList(name, set, list) {
    if (!name) return false;
    if (set && set.has) return set.has(name);
    return !!(list && list.includes(name));
}

function rangeToAny(pos, list, maxRange) {
    for (let i = 0; i < list.length; i++) {
        if (pos.getRangeTo(list[i]) <= maxRange) return true;
    }
    return false;
}

// One walk of room.creeps fills hostile / friendly / allied / SK. Power creeps
// still join hostiles only, matching the previous getters.
function classifyRoomCreeps(room) {
    if (room._creepClassified) return;
    room._creepClassified = true;
    const hostiles = [];
    const friendly = [];
    const allied = [];
    const sk = [];
    const friendSet = typeof FRIENDLIES_SET !== 'undefined' ? FRIENDLIES_SET : null;
    const hostileSet = typeof HOSTILES_SET !== 'undefined' ? HOSTILES_SET : null;
    const friendList = typeof FRIENDLIES !== 'undefined' ? FRIENDLIES : null;
    const hostileList = typeof HOSTILES !== 'undefined' ? HOSTILES : null;
    const threatList = typeof THREATS !== 'undefined' ? THREATS : null;
    const creeps = room.creeps;
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        const owner = safeOwnerName(c);
        if (owner === 'Source Keeper') sk.push(c);
        const mine = safeIsMy(c);
        const isFriend = nameInList(owner, friendSet, friendList);
        const isThreat = nameInList(owner, null, threatList);
        const isHostileName = nameInList(owner, hostileSet, hostileList);
        if (owner && !mine && owner !== 'Source Keeper'
            && !(isFriend && !isHostileName)) {
            hostiles.push(c);
        }
        if ((isFriend || mine) && (!owner || !isThreat)) friendly.push(c);
        if (owner && !mine && isFriend && !isThreat) allied.push(c);
    }
    const power = room.powerCreeps;
    for (let i = 0; i < power.length; i++) {
        const c = power[i];
        const owner = safeOwnerName(c);
        if (!owner || safeIsMy(c)) continue;
        if (nameInList(owner, friendSet, friendList)
            && !nameInList(owner, hostileSet, hostileList)) continue;
        hostiles.push(c);
    }
    room._Hostilecreeps = hostiles;
    room._friendlyCreeps = friendly;
    room._alliedCreeps = allied;
    room._skCreeps = sk;
    room._skCreepsTick = Game.time;
}

Object.defineProperty(Room.prototype, 'hostileCreeps', {
    get: function () {
        if (!this._Hostilecreeps) classifyRoomCreeps(this);
        return this._Hostilecreeps;
    },
    enumerable: false,
    configurable: true
});

Object.defineProperty(Room.prototype, 'friendlyCreeps', {
    get: function () {
        if (!this._friendlyCreeps) classifyRoomCreeps(this);
        return this._friendlyCreeps;
    },
    enumerable: false,
    configurable: true
});

Object.defineProperty(Room.prototype, 'alliedCreeps', {
    get: function () {
        if (!this._alliedCreeps) classifyRoomCreeps(this);
        return this._alliedCreeps;
    },
    enumerable: false,
    configurable: true
});

// The find fallback returns every site, not only ours. Consumers that sum our
// progress (grafana siteProgress) must skip sites with my === false.
// Sites with my === undefined (neutral / test fixtures) still count as ours
// here; only an explicit my === false is skipped by grafana roomExtras.
Object.defineProperty(Room.prototype, 'constructionSites', {
    get: function () {
        if (this._constructionSites == null || this._constructionSites_ts !== Game.time) {
            this._constructionSites = global.roomConstructionSitesFromGame
                ? global.roomConstructionSitesFromGame(this)
                : this.find(FIND_CONSTRUCTION_SITES);
            this._constructionSites_ts = Game.time;
        }
        return this._constructionSites;
    },
    enumerable: false,
    configurable: true
});

Object.defineProperty(Room.prototype, 'tombstones', {
    get: function () {
        if (!this._tombstones) {
            const hostiles = this.hostileCreeps;
            const raw = this.find(FIND_TOMBSTONES);
            if (!hostiles.length) {
                this._tombstones = raw;
            } else {
                const out = [];
                for (let i = 0; i < raw.length; i++) {
                    if (!rangeToAny(raw[i].pos, hostiles, 3)) out.push(raw[i]);
                }
                this._tombstones = out;
            }
        }
        return this._tombstones;
    },
    enumerable: false,
    configurable: true
});

Object.defineProperty(Room.prototype, 'ruins', {
    get: function () {
        if (!this._ruins) {
            const hostiles = this.hostileCreeps;
            const raw = this.find(FIND_RUINS);
            if (!hostiles.length) {
                this._ruins = raw;
            } else {
                const out = [];
                for (let i = 0; i < raw.length; i++) {
                    if (!rangeToAny(raw[i].pos, hostiles, 3)) out.push(raw[i]);
                }
                this._ruins = out;
            }
        }
        return this._ruins;
    },
    enumerable: false,
    configurable: true
});

Object.defineProperty(Room.prototype, 'level', {
    get: function () {
        if (this._levelTick !== Game.time) {
            this._level = getLevel(this);
            this._levelTick = Game.time;
        }
        return this._level;
    },
    enumerable: false,
    configurable: true
});

Object.defineProperty(Room.prototype, 'energy', {
    get: function () {
        if (this._energyTick !== Game.time) {
            this._energyTick = Game.time;
            this._energy = warehouseResource(this, RESOURCE_ENERGY)
                + ((warehouseResource(this, RESOURCE_BATTERY) / 50) * 600);
        }
        return this._energy;
    },
    enumerable: false,
    configurable: true
});

Object.defineProperty(Room.prototype, 'rawEnergy', {
    get: function () {
        if (this._rawEnergyTick !== Game.time) {
            this._rawEnergyTick = Game.time;
            this._rawEnergy = warehouseResource(this, RESOURCE_ENERGY);
        }
        return this._rawEnergy;
    },
    enumerable: false,
    configurable: true
});

function roomHeapField(room) {
    if (global.roomHeap) return global.roomHeap(room.name);
    if (!global.ROOM_HEAP) global.ROOM_HEAP = {};
    return global.ROOM_HEAP[room.name] || (global.ROOM_HEAP[room.name] = {});
}

Object.defineProperty(Room.prototype, 'energyInfo', {
    get: function () {
        const heap = global.ROOM_HEAP && global.ROOM_HEAP[this.name];
        return heap && heap.energyInfo;
    },
    set: function (v) {
        const heap = roomHeapField(this);
        if (v === undefined) delete heap.energyInfo;
        else heap.energyInfo = v;
        if (this.memory && this.memory.energyInfo !== undefined) delete this.memory.energyInfo;
    },
    enumerable: false,
    configurable: true
});

Object.defineProperty(Room.prototype, 'energyDiag', {
    get: function () {
        const heap = global.ROOM_HEAP && global.ROOM_HEAP[this.name];
        return heap && heap.energyDiag;
    },
    set: function (v) {
        const heap = roomHeapField(this);
        if (v === undefined) delete heap.energyDiag;
        else heap.energyDiag = v;
        if (this.memory && this.memory.energyDiag !== undefined) delete this.memory.energyDiag;
    },
    enumerable: false,
    configurable: true
});

Object.defineProperty(Room.prototype, 'energyIncome', {
    get: function () {
        // Authoritative net flow from stateManager (event log + spawn amortization). Falls
        // back to the raw tracker only until energyInfo has been populated.
        if (this._energyIncome === undefined) {
            const ei = this.energyInfo;
            if (ei && typeof ei.spareIncome === 'number') {
                this._energyIncome = _.round(ei.spareIncome, 0);
            } else {
                const tracker = require('module.energyTracker');
                this._energyIncome = _.round(tracker.colonySnapshot(this.name).spareIncome, 0);
            }
        }
        return this._energyIncome;
    },
    enumerable: false,
    configurable: true
});

const STORE_SKIP_NORMAL = new Set([STRUCTURE_NUKER, STRUCTURE_TOWER, STRUCTURE_SPAWN, STRUCTURE_EXTENSION]);
const STORE_COUNTS_UNUSED = new Set([STRUCTURE_STORAGE, STRUCTURE_TERMINAL, STRUCTURE_CONTAINER, STRUCTURE_FACTORY]);
// Store-bearing types only. Walking Game.structures / owned lists used to
// touch every wall, rampart, and road in the room (~500 intents) per scan.
const STORE_SCAN_TYPES = [
    STRUCTURE_STORAGE, STRUCTURE_TERMINAL, STRUCTURE_FACTORY, STRUCTURE_LAB,
    STRUCTURE_CONTAINER, STRUCTURE_LINK, STRUCTURE_POWER_SPAWN,
];

let creepStoreTick = -1;
let creepStoreByRoom = null;

function myCreepsByRoom() {
    if (creepStoreTick === Game.time) return creepStoreByRoom;
    creepStoreTick = Game.time;
    creepStoreByRoom = Object.create(null);
    const creeps = Game.creeps;
    for (const name in creeps) {
        const c = creeps[name];
        if (!c || !c.my || !c.pos) continue;
        const rn = c.pos.roomName;
        let list = creepStoreByRoom[rn];
        if (!list) list = creepStoreByRoom[rn] = [];
        list.push(c);
    }
    return creepStoreByRoom;
}

function structuresForStore(room) {
    if (typeof room._structuresOfType === 'function') {
        const out = [];
        for (let t = 0; t < STORE_SCAN_TYPES.length; t++) {
            const list = room._structuresOfType(STORE_SCAN_TYPES[t]);
            for (let i = 0; i < list.length; i++) out.push(list[i]);
        }
        return out;
    }
    return room.impassibleStructures;
}

function ensureRoomResourceScan(room) {
    if (room._resourceScanTick === Game.time) return;
    room._resourceScanTick = Game.time;
    room._resourceStore = Object.create(null);
    room._resourceStoreUnused = Object.create(null);
    // Only invalidate the filtered dropped lists when the shared raw find
    // is stale. Clearing them while _droppedRawTick is current discarded
    // a list already computed this tick (e.g. store() between
    // droppedEnergy and droppedResources) and forced a recompute.
    // A tick marker without a raw snapshot is not a usable cache entry, so
    // that counts as stale too. Every derived view is cleared together so all
    // consumers share one new find. Any new dropped consumer must read
    // droppedRawForTick(room) and never call room.find(FIND_DROPPED_RESOURCES).
    // Regression test: test/dropped-resources-shared-find-prototype-harness.js
    // (mixed energy+mineral piles, both getter orders, and store() before /
    // between the getters must share exactly one FIND_DROPPED_RESOURCES).
    // An empty raw snapshot is a valid cache entry, so test for undefined
    // explicitly instead of truthiness.
    const droppedRawCurrent = room._droppedRawTick === Game.time && room._droppedRaw !== undefined;
    if (!droppedRawCurrent) {
        // Let droppedRawForTick refresh the shared snapshot. Derived views
        // must be cleared only when that snapshot is stale, not on every store().
        room._droppedResources = undefined;
        room._droppedEnergy = undefined;
    }

    const add = (map, resource, amount) => {
        map[resource] = (map[resource] || 0) + amount;
    };

    const structures = structuresForStore(room);
    for (let i = 0; i < structures.length; i++) {
        const s = structures[i];
        if (!s.store) continue;
        const structType = s.structureType;
        const skipNormal = STORE_SKIP_NORMAL.has(structType);
        const countsUnused = STORE_COUNTS_UNUSED.has(structType);

        for (const resource in s.store) {
            const amount = s.store[resource];
            if (!amount) continue;
            if (!skipNormal) add(room._resourceStore, resource, amount);
            if (countsUnused) add(room._resourceStoreUnused, resource, amount);
        }
    }

    const creeps = (room.controller && room.controller.my)
        ? (myCreepsByRoom()[room.name] || [])
        : room.myCreeps;
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        for (const resource in c.store) {
            const amount = c.store[resource];
            if (!amount) continue;
            add(room._resourceStore, resource, amount);
        }
    }

    const dropped = droppedRawForTick(room);
    for (let i = 0; i < dropped.length; i++) {
        const r = dropped[i];
        if (r.resourceType === RESOURCE_ENERGY) continue;
        add(room._resourceStore, r.resourceType, r.amount);
        add(room._resourceStoreUnused, r.resourceType, r.amount);
    }

    return room._resourceStore;
}

Room.prototype.store = function (resource, unused = false) {
    if (!resource) return undefined;
    ensureRoomResourceScan(this);
    return (unused ? this._resourceStoreUnused : this._resourceStore)[resource] || 0;
};

function clearPowerBankIntel(roomIntel) {
    if (!roomIntel.power && !roomIntel.powerAmount && !roomIntel.powerHits &&
        roomIntel.powerSpace == null && !roomIntel.powerMined &&
        roomIntel.powerX == null && roomIntel.powerY == null) {
        return false;
    }
    roomIntel.power = undefined;
    roomIntel.powerAmount = undefined;
    roomIntel.powerHits = undefined;
    roomIntel.powerSpace = undefined;
    roomIntel.powerMined = undefined;
    roomIntel.powerX = undefined;
    roomIntel.powerY = undefined;
    return true;
}

function isPowerBankMinedByOthers(room, powerBank) {
    const creeps = room.creeps;
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        if (!c || c.my) continue;
        if (!c.hasActiveBodyparts(ATTACK) && !c.hasActiveBodyparts(HEAL)) continue;
        if (c.pos.getRangeTo(powerBank) <= 1) return true;
    }
    return false;
}

function findStructuresOfType(room, type) {
    // Skip-heavy intel (unowned SK/highway) must not issue a FIND_STRUCTURES
    // scan, filtered or unfiltered, per structure type or via the shared
    // per-tick list helper (which scans the room). Filter Game.structures
    // (already loaded by the engine) or the cached per-tick list instead.
    // This check must come before _structuresOfType: that path fills every
    // structure type through roomStructuresFromGame, which is exactly the
    // unfiltered scan cacheRoomIntel must avoid on skip-heavy rooms.
    if (room._intelSkipHeavy) {
        let list = null;
        if (room._structures && typeof Game !== 'undefined' && room._structures_ts === Game.time) {
            list = room._structures;
        } else if (typeof Game !== 'undefined' && Game.structures) {
            list = [];
            for (const id in Game.structures) {
                const s = Game.structures[id];
                if (s && s.room && s.room.name === room.name) list.push(s);
            }
        }
        if (!list) list = [];
        return list.filter(s => s && s.structureType === type);
    }
    if (typeof room._structuresOfType === 'function') {
        return room._structuresOfType(type);
    }
    const native = room.__nativeFind || room.find;
    return native.call(room, FIND_STRUCTURES, {filter: {structureType: type}}) || [];
}

function collectInvaderCoreIntel(room, roomIntel) {
    if (room._coreIntelTick === Game.time) return false;
    room._coreIntelTick = Game.time;
    const owned = !!(room.controller && room.controller.my);
    const prevCore = roomIntel.invaderCore;
    const prevLevel = roomIntel.invaderCoreLevel;
    const prevInvuln = roomIntel.invaderCoreInvuln;
    if (owned) {
        roomIntel.invaderCore = undefined;
        roomIntel.invaderCoreInvuln = undefined;
        roomIntel.invaderCoreLevel = undefined;
        return prevCore != null || prevLevel != null || prevInvuln != null;
    }
    const coreType = typeof STRUCTURE_INVADER_CORE !== 'undefined' ? STRUCTURE_INVADER_CORE : 'invaderCore';
    const invaderCore = (room.invaderCore && room.invaderCore.structureType === coreType)
        ? room.invaderCore
        : findStructuresOfType(room, coreType)[0];
    if (invaderCore) {
        const effects = invaderCore.effects || [];
        const collapse = effects.find(e => e.effect === EFFECT_COLLAPSE_TIMER);
        const invuln = effects.find(e => e.effect === EFFECT_INVULNERABILITY);
        roomIntel.invaderCoreLevel = invaderCore.level || 0;
        if (collapse) {
            roomIntel.invaderCore = Game.time + collapse.ticksRemaining;
            roomIntel.invaderCoreInvuln = undefined;
        } else if (invuln) {
            roomIntel.invaderCore = Game.time + 50000 + invuln.ticksRemaining;
            roomIntel.invaderCoreInvuln = Game.time + invuln.ticksRemaining;
        } else {
            roomIntel.invaderCore = Game.time + CREEP_LIFE_TIME;
            roomIntel.invaderCoreInvuln = undefined;
        }
    } else {
        roomIntel.invaderCore = undefined;
        roomIntel.invaderCoreInvuln = undefined;
        roomIntel.invaderCoreLevel = undefined;
    }
    return prevCore !== roomIntel.invaderCore
        || prevLevel !== roomIntel.invaderCoreLevel
        || prevInvuln !== roomIntel.invaderCoreInvuln;
}

function isWorkedRemote(roomName) {
    if (!roomName) return false;
    const intel = typeof INTEL !== 'undefined' && INTEL[roomName];
    if (intel) {
        if (intel.remoteRoom && intel.remoteRoom.length) return true;
        if (intel.activeRemote && intel.activeRemote + 500 > Game.time) return true;
    }
    if (typeof ROOM_REMOTE_TARGETS === 'undefined' || !ROOM_REMOTE_TARGETS) return false;
    for (const home in ROOM_REMOTE_TARGETS) {
        const list = ROOM_REMOTE_TARGETS[home];
        if (!list) continue;
        for (let i = 0; i < list.length; i++) {
            if (list[i] && list[i].room === roomName) return true;
        }
    }
    return false;
}

function collectPowerBankIntel(room, roomIntel) {
    if (room._powerIntelTick === Game.time) return false;
    room._powerIntelTick = Game.time;

    if (room.sources.length > 0) return clearPowerBankIntel(roomIntel);

    const powerBank = findStructuresOfType(room, STRUCTURE_POWER_BANK)[0];
    if (!powerBank) return clearPowerBankIntel(roomIntel);

    roomIntel.power = Game.time + powerBank.ticksToDecay;
    roomIntel.powerAmount = powerBank.power;
    roomIntel.powerHits = powerBank.hits;
    roomIntel.powerSpace = powerBank.pos.countOpenTerrainAround(false, true);
    roomIntel.powerX = powerBank.pos.x;
    roomIntel.powerY = powerBank.pos.y;
    // Others currently cracking it. Hits-below-full is stored separately so our
    // own mining does not look like a contest.
    roomIntel.powerMined = isPowerBankMinedByOthers(room, powerBank) || undefined;
    return true;
}

function rampartsAroundNuke(room, pos) {
    const top = Math.max(0, pos.y - 2);
    const bottom = Math.min(49, pos.y + 2);
    const left = Math.max(0, pos.x - 2);
    const right = Math.min(49, pos.x + 2);
    let listed = null;
    if (room.lookForAtArea && typeof LOOK_STRUCTURES !== 'undefined') {
        try {
            const looked = room.lookForAtArea(LOOK_STRUCTURES, top, left, bottom, right, true);
            if (Array.isArray(looked)) listed = looked;
        } catch (e) { /* fall through to rampart list */
        }
    }
    let hits = 0;
    let n = 0;
    if (listed) {
        for (let i = 0; i < listed.length; i++) {
            const row = listed[i];
            const s = row && (row.structure || row[LOOK_STRUCTURES] || row);
            if (!s || s.structureType !== STRUCTURE_RAMPART) continue;
            hits += s.hits || 0;
            n++;
        }
        return {avg: n ? Math.round(hits / n) : 0, n: n};
    }
    const ramparts = room.ramparts || [];
    for (let i = 0; i < ramparts.length; i++) {
        const r = ramparts[i];
        if (!r || !r.pos) continue;
        if (Math.max(Math.abs(r.pos.x - pos.x), Math.abs(r.pos.y - pos.y)) > 2) continue;
        hits += r.hits || 0;
        n++;
    }
    return {avg: n ? Math.round(hits / n) : 0, n: n};
}

// One nuke per hostile room. First look is the baseline; a later look that
// gained rampart hits or ramparts marks the owner as a repairer.
function noteHostileNuke(room, roomIntel) {
    const nukes = room.nukes;
    if (!nukes || !nukes.length) {
        if (roomIntel.nukeWatch) delete roomIntel.nukeWatch;
        return;
    }
    let nuke = nukes[0];
    for (let i = 1; i < nukes.length; i++) {
        if (nukes[i] && nukes[i].timeToLand < nuke.timeToLand) nuke = nukes[i];
    }
    if (!nuke || !nuke.pos) return;
    const face = rampartsAroundNuke(room, nuke.pos);
    const land = Game.time + nuke.timeToLand;
    const watch = roomIntel.nukeWatch;
    if (!watch || watch.id !== nuke.id) {
        roomIntel.nukeWatch = {id: nuke.id, land: land, hits0: face.avg, n0: face.n, seen: Game.time};
        return;
    }
    if (watch.seen === Game.time) return;
    watch.hits = face.avg;
    watch.n = face.n;
    watch.land = land;
    const flight = typeof NUKE_LAND_TIME !== 'undefined' ? NUKE_LAND_TIME : 50000;
    if (nuke.timeToLand < flight * 0.95) {
        const adapt = require('hcCombatAdapt');
        if (adapt.classifyNukeRepair(watch)) {
            if (!Memory._nukeFix) Memory._nukeFix = {};
            if (!Memory._nukeFix[roomIntel.owner]) Memory._nukeFix[roomIntel.owner] = 1;
        }
    }
    watch.seen = Game.time;
}

function siegeIntelTicks(roomName) {
    const op = typeof Memory !== 'undefined' && Memory.targetRooms && Memory.targetRooms[roomName];
    if (op && (op.type === 'roomDenial' || op.type === 'stronghold')) return 100;
    return CREEP_LIFE_TIME * 5;
}

Room.prototype.cacheRoomIntel = function (force = false) {
    const t0 = Game.cpu.getUsed();
    let intelHot = '';
    let intelHotCpu = 0;
    let tHvy = 0;
    const watchPart = (tag, start) => {
        const part = Game.cpu.getUsed() - start;
        if (part > intelHotCpu) {
            intelHotCpu = part;
            intelHot = tag;
        }
    };
    try {
    const currentTime = Game.time;
    if (!INTEL[this.name]) INTEL[this.name] = {name: this.name};
    const roomIntel = INTEL[this.name];
    roomIntel.lastObservation = currentTime;
    roomIntel.safemode = this.controller && this.controller.safeMode ? currentTime + this.controller.safeMode : undefined;
    if (this.controller && this.controller.safeModeCooldown) {
        const until = currentTime + this.controller.safeModeCooldown;
        if (roomIntel.safeModeCooldown !== until) roomIntel.safeModeCooldown = until;
    } else if (roomIntel.safeModeCooldown) {
        delete roomIntel.safeModeCooldown;
    }
    if (this.controller && this.controller.safeModeAvailable != null) {
        const charges = this.controller.safeModeAvailable || 0;
        if (roomIntel.safeModeAvailable !== charges) roomIntel.safeModeAvailable = charges;
    } else if (roomIntel.safeModeAvailable) {
        delete roomIntel.safeModeAvailable;
    }

    // Season: stamp Thorium on first vision so claim scoring is not guessing.
    // Light/heavy paths refresh it; this covers the early-return cadence too.
    if (typeof IS_SEASON !== 'undefined' && IS_SEASON && roomIntel.thoriumAmount == null
        && (this.controller || (global.isSectorCenterRoomName && isSectorCenterRoomName(this.name)))) {
        try {
            require('module.season').stampThoriumIntel(this, roomIntel);
        } catch (e) { /* season optional */
        }
    }

    // Power banks decay in 5k ticks and can be claimed by another player in
    // tens of ticks. Record them on every vision, not only the 150-tick light cadence.
    const powerIntelChanged = collectPowerBankIntel(this, roomIntel);
    // Invader cores appear and die on the same clock as a remote wave. A
    // 150-tick light wait left E36S14 blocked after the core was already gone.
    const coreIntelChanged = collectInvaderCoreIntel(this, roomIntel);

    const owned = !!(this.controller && this.controller.my);
    // First vision always stamps source count. Light/heavy cadence must not
    // delay remote ranking (keeper rooms default to 3 until this lands).
    if (!(roomIntel.sources > 0) && this.sources) {
        roomIntel.sources = this.sources.length;
    }
    if (!force) {
        const lightDue = !roomIntel.microUpdate || roomIntel.microUpdate + 150 < currentTime;
        const heavyTTL = owned ? CREEP_LIFE_TIME : siegeIntelTicks(this.name);
        const heavyDue = !roomIntel.cached || roomIntel.cached + heavyTTL < currentTime;
        if (!lightDue && !heavyDue) {
            INTEL[this.name] = roomIntel;
            if ((powerIntelChanged || coreIntelChanged) && global.updateIntelIndex) {
                global.updateIntelIndex(this.name, roomIntel, roomIntel);
            }
            return;
        }
    }

    // SK rooms — lairs in vision, or the 8-room ring around the sector center.
    // Name-based detection must stick: structure caches on some servers omit
    // keeper lairs and were clearing sk, which let civilians walk in unguarded.
    // Owned rooms cannot be SK; skip the structure walk.
    const nameIsSk = !owned && global.isSourceKeeperRoomName && global.isSourceKeeperRoomName(this.name);
        let keeperLairs = null;
        if (!owned) {
            if (nameIsSk && global._intelSkipHeavy && roomIntel.skDangerPoints) {
                keeperLairs = [];
            } else {
                keeperLairs = findStructuresOfType(this, STRUCTURE_KEEPER_LAIR);
            }
        }
        const hasKeeperLairs = !!(keeperLairs && keeperLairs.length);
    roomIntel.sk = hasKeeperLairs || nameIsSk;
    if (roomIntel.sk) {
        const seen = new Set();
        const points = [];
        const addPoint = (x, y) => {
            const key = x + ',' + y;
            if (seen.has(key)) return;
            seen.add(key);
            points.push({x, y});
        };
        if (keeperLairs) {
            for (let i = 0; i < keeperLairs.length; i++) addPoint(keeperLairs[i].pos.x, keeperLairs[i].pos.y);
        }
        for (const src of this.sources) addPoint(src.pos.x, src.pos.y);
        if (this.mineral) addPoint(this.mineral.pos.x, this.mineral.pos.y);
        if (points.length) roomIntel.skDangerPoints = points;
    } else {
        delete roomIntel.skDangerPoints;
    }
    INTEL[this.name] = roomIntel;

    // === LIGHT UPDATE (every ~150 ticks) ===
    if (!roomIntel.microUpdate || roomIntel.microUpdate + 150 < currentTime) {
        // Native type filter — full this.structures FIND_STRUCTURES billed 30–55
        // to observer light intel on SK/highway rooms.
        const structuresOf = (type) => findStructuresOfType(this, type);
        // Remote eligibility / unownedSources key off INTEL.sources. Heavy intel
        // is 1 slot/tick and 7500 TTL for unowned rooms — stamp it here.
        roomIntel.sources = this.sources.length;
        roomIntel.isHighway = roomIntel.sources === 0;
        if (typeof IS_SEASON !== 'undefined' && IS_SEASON) {
            try {
                require('module.season').stampThoriumIntel(this, roomIntel);
            } catch (e) { /* season optional */
            }
        }
        const deposits = roomIntel.sources === 0 ? this.find(FIND_DEPOSITS) : [];

        // Invader cores stamp on every vision (collectInvaderCoreIntel above).

        // User / Controller
        roomIntel.user = this.user;
        if (this.controller) {
            const newOwner = this.controller.owner?.username;
            if (newOwner !== roomIntel.owner) roomIntel.ownerChanged = true;
            roomIntel.owner = newOwner;
            if (roomIntel.owner && !isFriendlyOwner(roomIntel.owner)) {
                const towerList = structuresOf(STRUCTURE_TOWER);
                const towerCount = towerList.length;
                const attackFresh = roomIntel.attackAt && roomIntel.attackAt + 750 > currentTime
                    && roomIntel.attackTowers === towerCount;
                if (!attackFresh) {
                    const usedNow = Game.cpu.getUsed();
                    const limitNow = Game.cpu.limit || 20;
                    const remainNow = ((Game.cpu && Game.cpu.tickLimit) || 500) - usedNow;
                    // Keep a previous face if the tick is already over the GCL limit.
                    // Observer light path must not PathFind attack routes.
                    if (global._intelSkipHeavy) {
                        /* leave previous attackDirection */
                    } else if ((usedNow > limitNow || remainNow < 80) && roomIntel.attackDirection) {
                        /* leave attackAt stale so a cooler observe refreshes */
                    } else {
                        const tAtk = usedNow;
                        const attack = pickAttackRoute(this, undefined, remainNow < 80 ? 6 : 12, towerList, true);
                        watchPart('atk', tAtk);
                        roomIntel.attackAt = currentTime;
                        roomIntel.attackTowers = towerCount;
                        if (attack) {
                            roomIntel.attackDirection = attack.staging;
                            delete roomIntel.attackDirectionOrigin;
                            roomIntel.attackTowerDmg = attack.towerDmg;
                            if (attack.breachSampled) {
                                roomIntel.breach = attack.barrierHits || 0;
                                roomIntel.breachAt = currentTime;
                            }
                        } else {
                            delete roomIntel.attackDirection;
                            delete roomIntel.attackDirectionOrigin;
                            delete roomIntel.attackTowerDmg;
                        }
                    }
                }
            } else {
                delete roomIntel.attackDirection;
                delete roomIntel.attackDirectionOrigin;
                delete roomIntel.attackTowerDmg;
                clearAttackEase(roomIntel);
            }
            roomIntel.reservation = this.controller.reservation?.username;
            if (this.controller.reservation) {
                roomIntel.reservationExpires = currentTime + (this.controller.reservation.ticksToEnd || 0);
            } else if (roomIntel.reservationExpires) {
                delete roomIntel.reservationExpires;
            }

            // Fast-changing strength signals — refreshed every light update (~150 ticks) so
            // MY_STRENGTH and enemy strength scores stay current as storage/terminal levels move.
            if (roomIntel.owner) {
                roomIntel.lastOwnedAt = currentTime;
                // Observers skip heavy intel, which was the only place RCL landed.
                if (roomIntel.owner !== MY_USERNAME) {
                    const lvl = this.controller.level || 0;
                    if (roomIntel.level !== lvl) roomIntel.level = lvl;
                }
                // 0 is empty. Omitting the key means the structure is not there,
                // which scoring must not treat as a drained room.
                if (this.storage) {
                    const storE = this.storage.store[RESOURCE_ENERGY] || 0;
                    if (roomIntel.storageEnergy !== storE) roomIntel.storageEnergy = storE;
                } else if (roomIntel.storageEnergy != null) {
                    delete roomIntel.storageEnergy;
                }
                if (this.terminal) {
                    const termE = this.terminal.store[RESOURCE_ENERGY] || 0;
                    if (roomIntel.terminalEnergy !== termE) roomIntel.terminalEnergy = termE;
                } else if (roomIntel.terminalEnergy != null) {
                    delete roomIntel.terminalEnergy;
                }
                roomIntel.ticksToDowngrade = this.controller.ticksToDowngrade;
                roomIntel.controllerProgress = this.controller.progressTotal
                    ? Math.round((this.controller.progress / this.controller.progressTotal) * 100) / 100
                    : undefined;
            } else {
                delete roomIntel.lastOwnedAt;
                delete roomIntel.storageEnergy;
                delete roomIntel.terminalEnergy;
                delete roomIntel.ticksToDowngrade;
                delete roomIntel.controllerProgress;
            }

            if (roomIntel.ownerChanged) {
                // Same rule as heavy intel: foreign rooms are not claim candidates.
                // areExitsReachable here was a dozen PathFinder searches on first vision.
                const foreign = roomIntel.owner && roomIntel.owner !== MY_USERNAME;
                if (foreign) {
                    roomIntel.obstacles = true;
                    roomIntel.ownerChanged = undefined;
                } else if (global._intelSkipHeavy) {
                    /* observer: keep ownerChanged so a creep visit can PathFind */
                } else {
                    const tEx = Game.cpu.getUsed();
                    roomIntel.obstacles = !areExitsReachable(this);
                    watchPart('ex', tEx);
                    roomIntel.ownerChanged = undefined;
                }
            }
        }

        // Highway intel (power banks are collected on every vision above)
        if (this.sources.length === 0) {
            const commodityDeposit = _.max(deposits.filter(d => d.ticksToDecay >= 2000), d => d.ticksToDecay);
            roomIntel.commodity = commodityDeposit?.depositType;
            roomIntel.commodityCooldown = commodityDeposit?.lastCooldown;
            roomIntel.commodityUntil = commodityDeposit && commodityDeposit.ticksToDecay != null
                ? Game.time + commodityDeposit.ticksToDecay
                : undefined;
            const portal = structuresOf(STRUCTURE_PORTAL)[0];
            if (!portal) roomIntel.portal = undefined;
            else if (portal.ticksToDecay != null) {
                roomIntel.portal = JSON.stringify({
                    destination: portal.destination,
                    until: Game.time + portal.ticksToDecay
                });
            } else {
                roomIntel.portal = JSON.stringify({destination: portal.destination});
            }
        } else {
            roomIntel.commodity = undefined;
            roomIntel.commodityCooldown = undefined;
            roomIntel.commodityUntil = undefined;
            roomIntel.portal = undefined;
        }

        // Armed hostiles. Enemy rooms record boost tier and a third-party raid
        // in the same walk. Other rooms keep the short-circuit check.
        const prevArmed = roomIntel.armedHostile;
        if (roomIntel.owner && !isFriendlyOwner(roomIntel.owner)) {
            const armed = noteEnemyDefense(this, roomIntel, currentTime, prevArmed);
            roomIntel.armedHostile = armed ? currentTime : undefined;
            if (armed) roomIntel.activeDefenders = true;
            else if (roomIntel.activeDefenders) delete roomIntel.activeDefenders;
            noteHostileNuke(this, roomIntel);
        } else {
            roomIntel.armedHostile = this.hostileCreeps.length && this.hostileCreeps.some(c => c && (c.hasActiveBodyparts(ATTACK) || c.hasActiveBodyparts(RANGED_ATTACK))) ? Game.time : undefined;
        }

        // SK towers
        if (roomIntel.sk) {
            const towers = structuresOf(STRUCTURE_TOWER);
            if (towers.length) {
                purgeBadRoute(this.name);
                roomIntel.towers = towers.length;
                roomIntel.towerData = this.towerData(towers);
            } else {
                roomIntel.towers = undefined;
                roomIntel.towerData = undefined;
            }
        } else if (roomIntel.owner && !isFriendlyOwner(roomIntel.owner)) {
            // Spawn and siege vs occupy key off INTEL.towers. Leaving this on
            // the heavy cadence left the count stale for a full creep life
            // after we knocked towers down. operateMult still lives on heavy.
            const towers = armedTowers(this);
            if (towers.length) {
                purgeBadRoute(this.name);
                roomIntel.towers = towers.length;
            } else {
                roomIntel.towers = undefined;
                roomIntel.towerData = undefined;
            }
            // armedTowers already walked every tower's store. Spawns are in
            // that same structure bucket, so the count is not a second find.
            if (this.towers.length) roomIntel.towerEnergy = this._towerEnergySum || 0;
            else if (roomIntel.towerEnergy != null) delete roomIntel.towerEnergy;
            const spawnN = this.spawns.length;
            if (spawnN) roomIntel.spawns = spawnN;
            else if (roomIntel.spawns) delete roomIntel.spawns;
            writeAttackEase(roomIntel, currentTime);
        }

        if (roomIntel.owner && !isFriendlyOwner(roomIntel.owner)) {
            try {
                require('playerIntel').observe(this, roomIntel, currentTime);
            } catch (e) { /* player intel optional */
            }
        }

        if (this.sources.length && !roomIntel.owner && !global._intelSkipHeavy) {
            const usedBoot = Game.cpu.getUsed();
            const limitBoot = Game.cpu.limit || 20;
            const remainBoot = ((Game.cpu && Game.cpu.tickLimit) || 500) - usedBoot;
            if (usedBoot <= limitBoot * 0.85 && remainBoot >= 80) {
                const tBoot = usedBoot;
                getRemoteMining().bootstrapRemoteRoomOnVision(this);
                watchPart('boot', tBoot);
            }
        }

        // Remote source data — register new sources or refresh stale distance scores.
        // Do NOT rescore every micro-intel tick merely because we appear in
        // ROOM_REMOTE_TARGETS — that re-PathFind'd every assigned remote ~every 150
        // ticks and stamped refreshRemotes on parents (spawn cascade).
        if (this.sources.length && roomIntel.remoteRoom) {
            // Drop colonies that no longer target this room before any pathfind.
            getRemoteMining().pruneRemoteRoomParents(this.name);
        }
        if (this.sources.length && roomIntel.remoteRoom && roomIntel.remoteRoom.length) {
            const staleScores = Game.time - (roomIntel.activeRemote || 0) > 500;
            // Force scoring when bootstrap set remoteRoom but source data never landed
            // (path fail / incomplete first visit) so nearby remotes can still be claimed.
            // Partial lists used to stick: one SK source scoring successfully skipped
            // the other two until the 500-tick stale window.
            const haveSourceData = roomIntel.remoteSourceData ? roomIntel.remoteSourceData.length : 0;
            const missingSourceData = haveSourceData < this.sources.length;
            const needsUpdate = staleScores || missingSourceData;
            if (needsUpdate && !global._intelSkipHeavy) {
                const tSrc = Game.cpu.getUsed();
                if (!roomIntel.remoteSourceData) roomIntel.remoteSourceData = [];
                let filledNew = false;

                const parents = [];
                for (const colony of roomIntel.remoteRoom) {
                    const ownedColony = (typeof MY_ROOM_SET !== 'undefined' && MY_ROOM_SET)
                        ? MY_ROOM_SET.has(colony)
                        : (MY_ROOMS && MY_ROOMS.includes(colony));
                    if (ownedColony) parents.push(colony);
                }
                const rm = getRemoteMining();
                const lowestRoom = rm.pickColonyForRemote(this.name, parents) || parents[0];

                if (lowestRoom) {
                    for (const source of this.sources) {
                        const lowestScore = calculateDistanceToHub(this, source, lowestRoom);
                        if (lowestScore < Infinity) {
                            updateRemoteSourceData(this, lowestRoom, source, lowestScore);
                            const existing = roomIntel.remoteSourceData.find(s => s.source === source.id);
                            if (existing) {
                                existing.colony = lowestRoom;
                                existing.score = lowestScore;
                            } else {
                                roomIntel.remoteSourceData.push({
                                    colony: lowestRoom,
                                    source: source.id,
                                    score: lowestScore
                                });
                                filledNew = true;
                            }
                        }
                    }
                }
                // Only force colony remote refresh when we newly filled data or did a
                // stale recompute — not on every routine micro update.
                if (filledNew || (staleScores && roomIntel.remoteSourceData.length)) {
                    for (const colony of roomIntel.remoteRoom) {
                        if (INTEL[colony]) INTEL[colony].refreshRemotes = true;
                    }
                    roomIntel.activeRemote = Game.time;
                }
                watchPart('src', tSrc);
            }
        }

        roomIntel.microUpdate = currentTime;
        const oldLight = INTEL[this.name];
        INTEL[this.name] = roomIntel;
        if (global.updateIntelIndex) global.updateIntelIndex(this.name, oldLight, roomIntel);
    }
    INTEL[this.name] = roomIntel;

        if (global._intelSkipHeavy) return;

    // === HEAVY UPDATE (forced, or by cadence) ===
    // My rooms refresh on CREEP_LIFE_TIME so rampart/spawn data stays fresh for MY_STRENGTH
    // and siege-defense decisions. Other players' rooms stay on the 5x cadence — they're
    // observed opportunistically and the heavy work (areExitsReachable) is expensive.
    const heavyTTL = this.controller?.my ? CREEP_LIFE_TIME : siegeIntelTicks(this.name);
    if (!force && INTEL[this.name] && INTEL[this.name].cached + heavyTTL > currentTime) return;

    // On global reset the .cached values are old, so *every* owned room would do heavy work
        // (including rampart sorts + hubChecks) on early ticks.
    // For first 2 ticks after reset do ONLY light updates (no heavy). Then spread remaining heavy over next ticks.
    if (!force) {
        const since = global.ticksSinceLastGlobalReset ? global.ticksSinceLastGlobalReset() : 99;
        if (since < 3 && this.controller && this.controller.my) {
            return;  // no heavy intel (areExitsReachable PathFinders, rampart sorts, hubChecks) on first 2 ticks after reset -- light only is enough
        }
        const spreadTicks = global.POST_RESET_HEAVY_INTEL_SPREAD || 150;
        if (since < spreadTicks && this.controller && this.controller.my) {
            // One owned room per tick slot — never burst all rooms when the danger window ends.
            if (since < 6) return;
            const hash = (this.name.charCodeAt(1) || 0) + (this.name.charCodeAt(3) || 0);
            const slot = 6 + (hash % Math.max(1, spreadTicks - 6));
            if (since !== slot) return;
        }
        // Cap PathFinder / hubCheck / towerData bursts. Observer + colony can otherwise
        // stack several first-visit heavies on one tick (~10 CPU each).
        const usedNow = Game.cpu.getUsed();
        const limitNow = Game.cpu.limit || 20;
        const remainNow = ((Game.cpu && Game.cpu.tickLimit) || 500) - usedNow;
        // Do not stamp `cached` — the next observe retries heavy work.
        if (usedNow > limitNow || remainNow < 80) return;
        if (!consumeHeavyIntelSlot()) return;
    }

    tHvy = Game.cpu.getUsed();
    roomIntel.cached = currentTime;
    roomIntel.sources = this.sources.length;

        // Exit PathFinder is for claim candidates. Foreign-owned rooms are not claims;
        // up to 12 searches here was billed as observer intel with no pf counter.
        if (roomIntel.obstacles === undefined || roomIntel.ownerChanged) {
        const foreign = roomIntel.owner && roomIntel.owner !== MY_USERNAME;
        if (foreign) roomIntel.obstacles = true;
        else roomIntel.obstacles = !areExitsReachable(this);
        roomIntel.ownerChanged = undefined;
    }

    if (roomIntel.swampRoom === undefined) roomIntel.swampRoom = swampRoom(this.name);

    // Minerals
    const mineral = this.mineral;
    if (mineral) {
        roomIntel.mineral = mineral.mineralType;
        roomIntel.mineralAmount = mineral.mineralAmount;
    } else {
        delete roomIntel.mineral;
        delete roomIntel.mineralAmount;
    }
    if (typeof IS_SEASON !== 'undefined' && IS_SEASON) {
        const season = require('module.season');
        season.stampThoriumIntel(this, roomIntel);
        const reactors = season.findReactors(this);
        if (reactors.length) {
            const r = reactors[0];
            roomIntel.reactor = true;
            roomIntel.reactorOwner = r.owner && r.owner.username;
            roomIntel.reactorMy = !!r.my;
            roomIntel.reactorStore = (r.store && r.store[season.thoriumType()]) || 0;
            roomIntel.reactorWork = r.continuousWork || 0;
        } else if (global.isSectorCenterRoomName && isSectorCenterRoomName(this.name)) {
            roomIntel.reactor = false;
            delete roomIntel.reactorOwner;
            delete roomIntel.reactorMy;
            delete roomIntel.reactorStore;
            delete roomIntel.reactorWork;
        }
    }

    // Controller data
    const controller = this.controller;
    roomIntel.user = this.user;
    if (controller) {
        roomIntel.level = controller.level;
        roomIntel.owner = controller.owner?.username;
        roomIntel.reservation = controller.reservation?.username;
        if (controller.reservation) {
            roomIntel.reservationExpires = currentTime + (controller.reservation.ticksToEnd || 0);
        } else if (roomIntel.reservationExpires) {
            delete roomIntel.reservationExpires;
        }
        roomIntel.safemode = controller.safeMode ? currentTime + controller.safeMode : undefined;

        // Explorers stamp hubCheck. Observer/creep intel must not findHub
        // (50–150 CPU when the bunker scan fails on a 2-source room).

        // NCP signage
        if (controller.sign?.text) {
            const signText = controller.sign.text.toLowerCase();
            if (["overmind", "tooangel", "quorum", "ᴏᴠᴇʀᴍɪɴᴅ", "jln"].some(word => signText.includes(word))) {
                if (!Memory.ncpArray) Memory.ncpArray = [];
                Memory.ncpArray = _.uniq(Memory.ncpArray.concat([controller.sign.username]));
            }
        }

        // Towers
        const towers = armedTowers(this);
        if (towers.length) {
            purgeBadRoute(this.name);
            roomIntel.towers = towers.length;
            roomIntel.towerData = this.towerData(towers);
        } else {
            roomIntel.towers = undefined;
            roomIntel.towerData = undefined;
        }

        // Compact impact tile for unattended launches. Prefer a tower in the
        // densest cluster so splash can strip the bunker, not room-center.
        const impact = this.pickNukeImpact();
        if (impact) roomIntel.nukeTarget = {x: impact.x, y: impact.y};
        else delete roomIntel.nukeTarget;

        // Loot — unguarded storage/terminal worth a haul, plus high-value ruins and tombstones.
        // this.structures walked every wall, so stores stay the two buildings.
        const lootValue = require('lootValue');
        const lootOf = (s) => s && s.store && _.sum(s.store) > 0 && !s.pos.checkForRampart()
            && lootValue.storeWorthMarking(s.store);
        const unguarded = !this.hostileCreeps.length;
        let loot = unguarded && (lootOf(this.storage) || lootOf(this.terminal));
        if (!loot && unguarded && !this.controller.my && !roomIntel.sk) {
            loot = lootValue.roomHasHighValueLoose(this.ruins, this.tombstones);
        }
        roomIntel.loot = loot ? true : undefined;

        // Heavier strength signals — counts and rampart sort. Light-update path handles
        // the fast-changing storage/terminal/controller fields.
        if (roomIntel.owner) {
            roomIntel.spawns = this.spawns.length || undefined;
            if (roomIntel.extensions != null) delete roomIntel.extensions;

            const ramparts = this.ramparts;
            const rampartHits = [];
            let rampartMin = -1;
            for (let i = 0; i < ramparts.length; i++) {
                const hits = ramparts[i].hits || 0;
                rampartHits.push(hits);
                if (rampartMin < 0 || hits < rampartMin) rampartMin = hits;
            }
            if (rampartHits.length) {
                rampartHits.sort((a, b) => a - b);
                roomIntel.rampartMedHP = rampartHits[Math.floor(rampartHits.length / 2)];
                roomIntel.rampartMaxHP = rampartHits[rampartHits.length - 1];
                if (roomIntel.owner && !isFriendlyOwner(roomIntel.owner)) roomIntel.rampartMinHP = rampartMin;
                else if (roomIntel.rampartMinHP != null) delete roomIntel.rampartMinHP;
            } else {
                roomIntel.rampartMedHP = undefined;
                roomIntel.rampartMaxHP = undefined;
                if (roomIntel.rampartMinHP != null) delete roomIntel.rampartMinHP;
            }
            if (roomIntel.owner && !isFriendlyOwner(roomIntel.owner)) writeAttackEase(roomIntel, currentTime);
        } else {
            delete roomIntel.spawns;
            delete roomIntel.extensions;
            delete roomIntel.rampartMedHP;
            delete roomIntel.rampartMaxHP;
        }
    } else {
        delete roomIntel.level;
        delete roomIntel.attackDirection;
        delete roomIntel.attackDirectionOrigin;
        delete roomIntel.attackTowerDmg;
        delete roomIntel.owner;
        delete roomIntel.reservation;
        delete roomIntel.safemode;
        delete roomIntel.hubCheck;
        delete roomIntel.hubCheckAt;
        delete roomIntel.nukeTarget;
        delete roomIntel.loot;
        delete roomIntel.lastOwnedAt;
        delete roomIntel.spawns;
        delete roomIntel.extensions;
        delete roomIntel.storageEnergy;
        delete roomIntel.terminalEnergy;
        delete roomIntel.ticksToDowngrade;
        delete roomIntel.controllerProgress;
        delete roomIntel.rampartMedHP;
        delete roomIntel.rampartMaxHP;
        clearAttackEase(roomIntel);
    }

    // Room type flags (sk + skDangerPoints are set at the top of cacheRoomIntel)
    roomIntel.isHighway = roomIntel.sources === 0;

    const oldHeavy = INTEL[this.name];
    INTEL[this.name] = roomIntel;
    if (global.updateIntelIndex) global.updateIntelIndex(this.name, oldHeavy, roomIntel);
    } finally {
        if (tHvy) watchPart('hvy', tHvy);
        const spent = Game.cpu.getUsed() - t0;
        if (spent >= 15 && typeof noteIntelCpu === 'function') {
            const tag = intelHotCpu >= 8 ? ' ' + intelHot + Math.round(intelHotCpu) : '';
            noteIntelCpu(this.name, spent, tag);
        }
    }
};

const NUKE_IMPACT_WEIGHT = {
    [STRUCTURE_TOWER]: 10,
    [STRUCTURE_SPAWN]: 8,
    [STRUCTURE_STORAGE]: 6,
    [STRUCTURE_TERMINAL]: 6,
    [STRUCTURE_NUKER]: 6,
    [STRUCTURE_POWER_SPAWN]: 5,
    [STRUCTURE_FACTORY]: 5,
    [STRUCTURE_LAB]: 3,
};

function collectNukeValuedStructures(room) {
    const valued = [];
    const add = (item, type) => {
        if (!item) return;
        const list = Array.isArray(item) ? item : [item];
        const weight = NUKE_IMPACT_WEIGHT[type] || 1;
        for (const s of list) {
            if (s && s.pos) valued.push({pos: s.pos, weight});
        }
    };
    add(room.towers, STRUCTURE_TOWER);
    add(room.spawns, STRUCTURE_SPAWN);
    add(room.storage, STRUCTURE_STORAGE);
    add(room.terminal, STRUCTURE_TERMINAL);
    add(room.nuker, STRUCTURE_NUKER);
    add(room.powerSpawn, STRUCTURE_POWER_SPAWN);
    add(room.factory, STRUCTURE_FACTORY);
    add(room.labs, STRUCTURE_LAB);
    return valued;
}

Room.prototype.pickNukeImpact = function () {
    const valued = collectNukeValuedStructures(this);
    if (!valued.length) return this.controller ? this.controller.pos : undefined;
    let best = valued[0];
    let bestScore = -1;
    for (const cand of valued) {
        let score = cand.weight;
        for (const other of valued) {
            if (other === cand) continue;
            if (cand.pos.getRangeTo(other.pos) <= 2) score += other.weight;
        }
        if (score > bestScore) {
            bestScore = score;
            best = cand;
        }
    }
    return best.pos;
};

function swampRoom(roomName) {
    const terrain = Game.map.getRoomTerrain(roomName);
    let swampCount = 0, plainsCount = 0;
    for (let x = 0; x < 50; x++) {
        for (let y = 0; y < 50; y++) {
            const tile = terrain.get(x, y);
            if (tile === TERRAIN_MASK_SWAMP) swampCount++;
            else if (tile === 0) plainsCount++;
        }
    }
    return swampCount > plainsCount;
}

function calculateDistanceToHub(room, source, targetRoom) {
    return getRemoteMining().calculateRemoteSourceScore(room, source, targetRoom);
}

function updateRemoteSourceData(room, roomName, source, distance) {
    if (!getRemoteMining().isRemoteSourceScoreAcceptable(roomName, room.name, distance)) return;

    const remoteTargets = ROOM_REMOTE_TARGETS[roomName] || [];
    const existing = remoteTargets.find(s => s.source === source.id);
    if (existing) {
        existing.room = room.name;
        existing.score = distance;
    } else {
        // First source for a new remote used to return here, so vision never
        // claimed a room — ingest on the 150-tick refresh was the only path.
        remoteTargets.push({room: room.name, source: source.id, score: distance});
    }
    ROOM_REMOTE_TARGETS[roomName] = remoteTargets;

    const colonyRoom = Game.rooms[roomName];
    if (colonyRoom) {
        getRemoteMining().claimRemoteForColony(roomName, room.name);
        // Do not prune here. cacheRoomIntel runs from creeps/observers; a full
        // prune walks every target × every colony (isExitNeighbor timeout).
        // remoteCreepQueue already prunes on its cadence.
    }
}

const MAX_HEAVY_INTEL_PER_TICK = 1;

function consumeHeavyIntelSlot() {
    if (global._heavyIntelTick !== Game.time) {
        global._heavyIntelTick = Game.time;
        global._heavyIntelUsed = 0;
    }
    const cap = global.MAX_HEAVY_INTEL_PER_TICK || MAX_HEAVY_INTEL_PER_TICK;
    if (global._heavyIntelUsed >= cap) return false;
    global._heavyIntelUsed++;
    return true;
}

function areExitsReachable(room) {
    // Observer skip-heavy path never PathFinds. Report unreachable (conservative:
    // obstacles=true keeps the room out of claim candidates) rather than guessing.
    if (global._intelSkipHeavy) return false;
    if (!room.controller) return true;
    const exits = Object.values((typeof roomExits === 'function' ? roomExits(room.name) : Game.map.describeExits(room.name)) || {});
    if (!exits.length) return true;

    let costs = null;
    const roomCallback = function (roomName) {
        if (roomName !== room.name) return false;
        if (costs) return costs;
        costs = new PathFinder.CostMatrix();
        const structs = room.structures;
        for (let i = 0; i < structs.length; i++) {
            const s = structs[i];
            if (OBSTACLE_OBJECT_TYPES.includes(s.structureType) || s.structureType === STRUCTURE_RAMPART) {
                costs.set(s.pos.x, s.pos.y, Infinity);
            }
        }
        return costs;
    };

    const origin = room.controller.pos;
    for (let e = 0; e < exits.length; e++) {
        const exitDir = room.findExitTo(exits[e]);
        const exitPositions = room.find(exitDir);
        if (!exitPositions.length) continue;
        // Midpoint plus ends — one successful path means this edge is reachable.
        // Walking every exit tile was up to ~50 PathFinder searches per edge.
        const samples = [exitPositions[exitPositions.length >> 1]];
        if (exitPositions.length > 2) {
            samples.push(exitPositions[0], exitPositions[exitPositions.length - 1]);
        }
        let pathsFound = false;
        for (let i = 0; i < samples.length; i++) {
            const path = pfSearch(origin, {pos: samples[i], range: 0}, {
                maxOps: 2000,
                maxRooms: 1,
                plainCost: 1,
                swampCost: 1,
                roomCallback
            });
            if (!global._cpuWatchHooks && typeof notePathFinderSearch === 'function') {
                notePathFinderSearch(path, 0);
            }
            if (!path.incomplete) {
                pathsFound = true;
                break;
            }
        }
        if (!pathsFound) return false;
    }
    return true;
}

function isFriendlyOwner(owner) {
    if (!owner) return true;
    if (owner === MY_USERNAME) return true;
    return typeof FRIENDLIES !== 'undefined' && FRIENDLIES.includes(owner);
}

// Extra hops past the closest staging neighbor that we still score. Cooler
// faces beyond this are still kept if they beat the lowest dump by >300.
global.ATTACK_ROUTE_MAX_EXTRA_HOPS = 2;

function attackRouteHops(from, to) {
    if (!from || !to) return Infinity;
    if (from === to) return 0;
    return Game.map.getRoomLinearDistance(from, to);
}

function attackRouteOrigin(dest) {
    const op = (typeof Memory !== 'undefined' && Memory.targetRooms && Memory.targetRooms[dest])
        || (typeof Memory !== 'undefined' && Memory.auxiliaryTargets && Memory.auxiliaryTargets[dest]);
    if (op && op.assignedRoom) return op.assignedRoom;
    if (typeof findClosestOwnedRoom === 'function') return findClosestOwnedRoom(dest, false, 1, false, true);
    return undefined;
}

function isViableStagingRoom(roomName) {
    const intel = INTEL[roomName];
    if (!intel) return true;
    if (intel.owner && !isFriendlyOwner(intel.owner)) return false;
    return true;
}

function stagingCost(roomName) {
    const intel = INTEL[roomName];
    if (!intel) return 50;
    let cost = 0;
    if (intel.sk) cost += 300;
    if (intel.towers) cost += 400;
    if (intel.threatLevel) cost += 80 * intel.threatLevel;
    return cost;
}

function inwardDelta(dir) {
    if (dir === TOP) return {dx: 0, dy: 1};
    if (dir === BOTTOM) return {dx: 0, dy: -1};
    if (dir === LEFT) return {dx: 1, dy: 0};
    return {dx: -1, dy: 0};
}

function rangeChebyshev(x1, y1, x2, y2) {
    const dx = x1 > x2 ? x1 - x2 : x2 - x1;
    const dy = y1 > y2 ? y1 - y2 : y2 - y1;
    return dx > dy ? dx : dy;
}

function towerCoordPairs(towers) {
    const coords = [];
    for (let i = 0; i < towers.length; i++) {
        const p = towers[i] && towers[i].pos;
        if (!p) continue;
        coords.push(p.x, p.y);
    }
    return coords;
}

// Same-room getRangeTo is chebyshev. new RoomPosition per inland step was ~200 CPU
// on an open enemy perimeter (four edges × every exit tile × 3 steps × each tower).
function damageAt(x, y, coords, memo) {
    if (x < 0 || x > 49 || y < 0 || y > 49) return 0;
    const key = x + y * 50;
    const prev = memo[key];
    if (prev !== undefined) return prev;
    let dmg = 0;
    for (let i = 0; i < coords.length; i += 2) {
        dmg += TOWER_POWER_FROM_RANGE(rangeChebyshev(x, y, coords[i], coords[i + 1]), TOWER_POWER_ATTACK);
    }
    memo[key] = dmg;
    return dmg;
}

// Exit plus 3 tiles inland — that's the breach strip, not the portal line.
function approachDamageXY(x, y, dx, dy, coords, memo) {
    let worst = damageAt(x, y, coords, memo);
    for (let step = 1; step <= 3; step++) {
        const d = damageAt(x + dx * step, y + dy * step, coords, memo);
        if (d > worst) worst = d;
    }
    return worst;
}

function inlandBarrierHitsLook(room, x, y, dir) {
    const {dx, dy} = inwardDelta(dir);
    let hits = 0;
    for (let step = 1; step <= 2; step++) {
        const tx = x + dx * step;
        const ty = y + dy * step;
        if (tx < 1 || tx > 48 || ty < 1 || ty > 48) continue;
        const structs = room.lookForAt(LOOK_STRUCTURES, tx, ty);
        for (let i = 0; i < structs.length; i++) {
            const type = structs[i].structureType;
            if (type === STRUCTURE_WALL || type === STRUCTURE_RAMPART) hits += structs[i].hits || 0;
        }
    }
    return hits;
}

// Exit tiles cannot hold structures. Sample terrain-open edge tiles instead of
// room.find + a full-room obstacle/barrier walk (that was 200+ CPU on an RCL8).
function scoreExitEdge(room, dir, coords, memo, t0, budget) {
    const alongIsX = (dir === TOP || dir === BOTTOM);
    const terrain = Game.map.getRoomTerrain(room.name);
    const open = [];
    if (alongIsX) {
        const y = dir === TOP ? 0 : 49;
        for (let x = 1; x < 49; x++) {
            if (terrain.get(x, y) !== TERRAIN_MASK_WALL) open.push({x: x, y: y});
        }
    } else {
        const x = dir === LEFT ? 0 : 49;
        for (let y = 1; y < 49; y++) {
            if (terrain.get(x, y) !== TERRAIN_MASK_WALL) open.push({x: x, y: y});
        }
    }
    if (!open.length) return null;

    const {dx, dy} = inwardDelta(dir);
    const along = alongIsX ? (t) => t.x : (t) => t.y;
    const approach = new Array(open.length);
    for (let i = 0; i < open.length; i++) {
        if (budget && t0 != null && Game.cpu.getUsed() - t0 > budget) {
            open.length = i;
            break;
        }
        approach[i] = approachDamageXY(open[i].x, open[i].y, dx, dy, coords, memo);
    }
    if (!open.length) return null;

    const scorePair = (i, j) => {
        const a = open[i];
        const towerDmg = j == null ? approach[i] : Math.max(approach[i], approach[j]);
        let barrierHits = 0;
        // lookForAt on every exit tile is how observe still billed 194 CPU after
        // the scoring budget. Tower damage is enough on a hot tick.
        if (!budget) {
            barrierHits = inlandBarrierHitsLook(room, a.x, a.y, dir);
            if (j != null) barrierHits += inlandBarrierHitsLook(room, open[j].x, open[j].y, dir);
        }
        return {towerDmg, barrierHits, quadWidth: j != null ? 2 : 1};
    };

    let best = null;
    const consider = (scored) => {
        if (!best) {
            best = scored;
            return;
        }
        // Open tunnel (0 inland barriers) beats a walled 2-wide pair. A 1-wide
        // hole used to be hidden inside a pair with a walled neighbor.
        if (scored.barrierHits !== best.barrierHits) {
            if (scored.barrierHits < best.barrierHits) best = scored;
            return;
        }
        if (scored.towerDmg !== best.towerDmg) {
            if (scored.towerDmg < best.towerDmg) best = scored;
            return;
        }
        if (scored.quadWidth > best.quadWidth) best = scored;
    };
    for (let i = 0; i < open.length - 1; i++) {
        if (along(open[i + 1]) - along(open[i]) !== 1) continue;
        consider(scorePair(i, i + 1));
    }
    for (let i = 0; i < open.length; i++) consider(scorePair(i, null));
    return best;
}

function pickAttackRoute(room, origin, budget, towerList, sampleBreach) {
    const t0 = Game.cpu.getUsed();
    const cpuBudget = budget != null ? budget : 12;
    const exits = Game.map.describeExits(room.name);
    if (!exits) return null;

    const originRoom = origin || attackRouteOrigin(room.name);
    let towers = towerList;
    if (!towers) towers = room.towers || [];
    const armed = [];
    for (let i = 0; i < towers.length; i++) {
        const t = towers[i];
        try {
            if (t.store && t.store[RESOURCE_ENERGY] >= TOWER_ENERGY_COST) armed.push(t);
        } catch (e) { /* gone */
        }
    }

    const coords = towerCoordPairs(armed);
    const memo = Object.create(null);
    const candidates = [];
    const dirs = [TOP, RIGHT, BOTTOM, LEFT];
    for (let i = 0; i < dirs.length; i++) {
        if (Game.cpu.getUsed() - t0 > cpuBudget) break;
        const dir = dirs[i];
        const staging = exits[dir];
        if (!staging || !isViableStagingRoom(staging)) continue;
        const geom = scoreExitEdge(room, dir, coords, memo, t0, cpuBudget);
        if (!geom) continue;
        candidates.push({
            staging,
            dir: dir,
            hops: attackRouteHops(originRoom, staging),
            stagingCost: stagingCost(staging),
            towerDmg: geom.towerDmg,
            barrierHits: geom.barrierHits,
            quadWidth: geom.quadWidth
        });
    }
    if (!candidates.length) return null;

    let minHops = Infinity;
    let minDmg = Infinity;
    for (let i = 0; i < candidates.length; i++) {
        if (candidates[i].hops < minHops) minHops = candidates[i].hops;
        if (candidates[i].towerDmg < minDmg) minDmg = candidates[i].towerDmg;
    }

    const extraHopsCap = (typeof global.ATTACK_ROUTE_MAX_EXTRA_HOPS === 'number')
        ? global.ATTACK_ROUTE_MAX_EXTRA_HOPS : 2;

    let best = null;
    let bestScore = Infinity;
    for (let i = 0; i < candidates.length; i++) {
        const c = candidates[i];
        const extra = (c.hops < Infinity && minHops < Infinity) ? c.hops - minHops : 0;
        // Hop cap is a convenience, not a veto of a cooler face. 2 extra hops
        // used to cost 800 vs raw tower HP, so a range-16 vs range-20 face
        // (720 dmg) lost to the closest (hot) neighbor.
        if (extra > extraHopsCap && c.towerDmg > minDmg + 300) continue;
        const score = c.towerDmg * 4
            + (c.barrierHits > 0 ? 10000 + c.barrierHits / 50000 : 0)
            + extra * 80
            + (c.quadWidth >= 2 ? 0 : 50)
            + c.stagingCost;
        if (score < bestScore) {
            bestScore = score;
            best = c;
        }
    }
    if (!best) {
        for (let i = 0; i < candidates.length; i++) {
            if (candidates[i].hops === minHops) return candidates[i];
        }
        return candidates[0];
    }
    // One edge, two tiles inland. The full exit walk was ~200 CPU, so this
    // runs only when the caller asked and the face search finished inside budget.
    if (sampleBreach && cpuBudget && room._breachTick !== Game.time
        && (Game.cpu.getUsed() - t0) + 1.5 < cpuBudget) {
        room._breachTick = Game.time;
        best.barrierHits = edgeBreach(room, best.dir);
        best.breachSampled = true;
    }
    return best;
}

function edgeBreach(room, dir) {
    if (!room || !dir) return 0;
    const terrain = Game.map.getRoomTerrain(room.name);
    const alongX = dir === TOP || dir === BOTTOM;
    const fixed = (dir === TOP || dir === LEFT) ? 0 : 49;
    let count = 0;
    for (let i = 1; i < 49; i++) {
        const x = alongX ? i : fixed;
        const y = alongX ? fixed : i;
        if (terrain.get(x, y) !== TERRAIN_MASK_WALL) count++;
    }
    if (!count) return 0;
    const mid = (count + 1) >> 1;
    let seen = 0;
    for (let i = 1; i < 49; i++) {
        const x = alongX ? i : fixed;
        const y = alongX ? fixed : i;
        if (terrain.get(x, y) === TERRAIN_MASK_WALL) continue;
        if (++seen === mid) return inlandBarrierHitsLook(room, x, y, dir);
    }
    return 0;
}

function determineBestAttackRoute(room, origin) {
    const best = pickAttackRoute(room, origin);
    return best ? best.staging : undefined;
}

Room.prototype.determineBestAttackRoute = function (origin) {
    return determineBestAttackRoute(this, origin);
};

let invaderAlert = {};
let threatDecay;

function writeThreatAnchor(roomData, live) {
    if (!threatDecay) threatDecay = require('module.threatDecay');
    threatDecay.writeThreatAnchor(roomData, live, Game.time);
}

let nearbyOwnedTick = -1;
const nearbyOwnedResult = Object.create(null);

function ownedWithinLinear(roomName, maxDist) {
    if (typeof MY_ROOM_SET !== 'undefined' && MY_ROOM_SET && MY_ROOM_SET.has(roomName)) return true;
    if (nearbyOwnedTick !== Game.time) {
        nearbyOwnedTick = Game.time;
        for (const key in nearbyOwnedResult) delete nearbyOwnedResult[key];
    }
    if (roomName in nearbyOwnedResult) return nearbyOwnedResult[roomName];
    const owned = typeof MY_ROOMS !== 'undefined' ? MY_ROOMS : [];
    for (let i = 0; i < owned.length; i++) {
        if (Game.map.getRoomLinearDistance(roomName, owned[i]) <= maxDist) {
            return nearbyOwnedResult[roomName] = true;
        }
    }
    return nearbyOwnedResult[roomName] = false;
}

function intelThreatIndexDirty(prevThreat, nextThreat, prevSupport, nextSupport) {
    return (!!prevThreat !== !!nextThreat) || (!!prevSupport !== !!nextSupport);
}

function touchIntelIndex(roomName, oldData, newData, prevThreat, prevSupport) {
    if (!global.updateIntelIndex) return;
    if (!intelThreatIndexDirty(prevThreat, newData && newData.threatLevel, prevSupport, newData && newData.requestingSupport)) {
        return;
    }
    global.updateIntelIndex(roomName, oldData, newData);
}

Room.prototype.invaderCheck = function () {
    if (!INTEL[this.name]) return false;
    const roomData = INTEL[this.name];
    const previousCheck = roomData.lastInvaderCheck || Game.time;

    // Live controller beats stale INTEL.owner — cacheRoomIntel may not have
    // run yet this tick, and a neighbor's garrison must not stamp threatLevel.
    const controller = this.controller;
    const owner = controller ? (controller.owner && controller.owner.username) : roomData.owner;
    const reservation = controller
        ? (controller.reservation && controller.reservation.username)
        : roomData.reservation;
    const homeDefense = require('module.homeDefense');
    const applies = homeDefense.remoteInvaderCheckApplies({
        owner: owner,
        reservation: reservation,
        myUser: typeof MY_USERNAME !== 'undefined' ? MY_USERNAME : undefined,
        owned: !!(controller && controller.my),
        assigned: isWorkedRemote(this.name),
        nearby: ownedWithinLinear(this.name, 2),
    });
    if (!applies.ok) {
        const oldSkip = INTEL[this.name];
        const prevThreat = roomData.threatLevel;
        const prevSupport = roomData.requestingSupport;
        Object.assign(roomData, {
            numberOfHostiles: undefined, friendlyPower: undefined,
            hostilePower: undefined, requestingSupport: undefined, invaderTTL: undefined,
            roomHeat: undefined, threatLevel: undefined, hostileOwners: undefined,
            hostileParts: undefined, hostileBoosted: undefined
        });
        delete roomData._tp;
        delete roomData._tt;
        roomData.lastInvaderCheck = Game.time;
        INTEL[this.name] = roomData;
        touchIntelIndex(this.name, oldSkip, roomData, prevThreat, prevSupport);
        return false;
    }

    const {hostileCreeps, friendlyCreeps} = this;
    const cooldown = homeDefense.invaderCheckCooldownTicks({
        hostiles: (hostileCreeps && hostileCreeps.length) || 0,
        numberOfHostiles: roomData.numberOfHostiles,
        threatLevel: roomData.threatLevel,
    });
    if (cooldown > 0 && roomData.lastInvaderCheck && roomData.lastInvaderCheck + cooldown > Game.time) return false;
    roomData.lastInvaderCheck = Game.time;

    if (!hostileCreeps.length) {
        if (roomData.lastInvaderSighting) roomData.lastInvaderSighting = undefined;
        // Hostiles are gone. Keep the peak anchor so defense can fall off
        // over 200 ticks. Live threatLevel still clears on the wait below.
        writeThreatAnchor(roomData, 0);
        if (!roomData.roomHeat && !roomData.threatLevel) {
            if (roomData.tickDetected) roomData.tickDetected = undefined;
            INTEL[this.name] = roomData;
            return false;
        }
        const prevThreat = roomData.threatLevel;
        const prevSupport = roomData.requestingSupport;
        roomData.roomHeat = Math.min(roomData.roomHeat || 0, 1000);
        const waitOut = 5;
        let reduction = Math.ceil((Game.time - previousCheck) / 5) * friendlyCreeps.length + 1;
        if (roomData.lastPlayerSighting + 500 > Game.time) reduction *= 25;

        if (roomData.tickDetected + waitOut < Game.time || roomData.user !== MY_USERNAME) {
            roomData.threatLevel = undefined;
            roomData.roomHeat = Math.max((roomData.roomHeat || 0) - reduction, 0) || undefined;
            Object.assign(roomData, {
                numberOfHostiles: undefined, friendlyPower: undefined,
                hostilePower: undefined, requestingSupport: undefined, invaderTTL: undefined, hostileOwners: undefined,
                hostileParts: undefined, hostileBoosted: undefined
            });
        }
        const old2 = INTEL[this.name];
        INTEL[this.name] = roomData;
        touchIntelIndex(this.name, old2, roomData, prevThreat, prevSupport);
        return false;
    }

    let hostileCombatPower = 0;
    let alliedCombatPower = 0;
    const armedInvaders = [];
    const ownerSeen = Object.create(null);
    const ownerArray = [];
    let bodyHeat = 0;
    for (let i = 0; i < hostileCreeps.length; i++) {
        const c = hostileCreeps[i];
        const armed = c.hasActiveBodyparts(ATTACK) || c.hasActiveBodyparts(RANGED_ATTACK);
        if (armed) hostileCombatPower += c.combatPower || 0;
        if (armed || c.hasActiveBodyparts(HEAL) || c.getActiveBodyparts(WORK)) armedInvaders.push(c);
        const owner = safeOwnerName(c);
        if (owner && !ownerSeen[owner]) {
            ownerSeen[owner] = true;
            ownerArray.push(owner);
        }
        bodyHeat += (c.body && c.body.length) || 0;
    }
    if (!hostileCombatPower) hostileCombatPower = 1;
    for (let i = 0; i < friendlyCreeps.length; i++) {
        const c = friendlyCreeps[i];
        if (c.hasActiveBodyparts(ATTACK) || c.hasActiveBodyparts(RANGED_ATTACK)) {
            alliedCombatPower += c.combatPower || 0;
        }
    }

    roomData.hostilePower = hostileCombatPower;
    roomData.friendlyPower = alliedCombatPower;

    roomData.tickDetected = Game.time;
    roomData.numberOfHostiles = Math.max(roomData.numberOfHostiles || 0, hostileCreeps.length);

    if (armedInvaders.length) {
        let maxTtl = 0;
        const parts = {attack: 0, ranged: 0, heal: 0, work: 0};
        let boosted = false;
        for (let i = 0; i < armedInvaders.length; i++) {
            const c = armedInvaders[i];
            const ttl = c.ticksToLive || 0;
            if (ttl > maxTtl) maxTtl = ttl;
            homeDefense.tallyCombatParts(c.body, parts);
            const body = c.body || [];
            for (let p = 0; p < body.length; p++) {
                if (body[p] && body[p].boost) boosted = true;
            }
        }
        roomData.invaderTTL = maxTtl + Game.time;
        roomData.hostileParts = parts;
        roomData.hostileBoosted = boosted || undefined;
        roomData.lastInvaderSighting = Game.time;
        if (invaderAlert[this.name] + 25 < Game.time) {
            invaderAlert[this.name] = Game.time;
            log.a(`Invaders detected in ${roomLink(this.name)}. ${hostileCreeps.length} creeps. (Hostile/Friendly: ${hostileCombatPower}/${alliedCombatPower})`, 'RESPONSE COMMAND');
        }
    } else {
        roomData.hostileParts = undefined;
        roomData.hostileBoosted = undefined;
    }

    const updateThreatLevel = () => {
        if (!armedInvaders.length) return 1;
        let boosted = false;
        for (let i = 0; i < armedInvaders.length; i++) {
            const c = armedInvaders[i];
            if (safeOwnerName(c) === 'Invader' || !c.body) continue;
            for (let p = 0; p < c.body.length; p++) {
                if (c.body[p].type === HEAL && c.body[p].boost) {
                    boosted = true;
                    break;
                }
            }
            if (boosted) break;
        }
        const leadOwner = safeOwnerName(armedInvaders[0]);
        if (armedInvaders.length > 1 && (leadOwner !== 'Invader' || ownerArray.length > 1)) {
            roomData.lastPlayerSighting = Game.time;
            roomData.lastMajorAttack = Game.time;
            roomData.hostileOwners = ownerArray;
            return boosted ? 5 : 4;
        } else if (leadOwner !== 'Invader' && ownerArray.length === 1) {
            roomData.lastPlayerSighting = Game.time;
            roomData.hostileOwners = ownerArray;
            return 3;
        } else if (leadOwner === 'Invader' && ownerArray.length === 1) return 2;
        return 0;
    };

    const prevThreat = roomData.threatLevel;
    const prevSupport = roomData.requestingSupport;
    roomData.threatLevel = updateThreatLevel();
    // Snap the decay anchor to this sighting. A lower live level replaces
    // the old peak the same tick; the line only runs once the room is empty.
    if (roomData.threatLevel > 0) writeThreatAnchor(roomData, roomData.threatLevel);
    else writeThreatAnchor(roomData, 0);
    if (roomData.threatLevel >= 3) roomData.roomHeat = (roomData.roomHeat || 0) + bodyHeat * 0.25;
    touchIntelIndex(this.name, roomData, roomData, prevThreat, prevSupport);

    return roomData.threatLevel > 0;
};

Room.prototype.towerData = function (towers) {
    if (!towers || !towers.length) return {maxDamage: 0, position: undefined, average: 0};

    let fp = '';
    for (let i = 0; i < towers.length; i++) {
        const t = towers[i];
        fp += t.id;
        const effects = t.effects;
        if (effects && effects.length) {
            for (let e = 0; e < effects.length; e++) {
                if (effects[e].effect === PWR_OPERATE_TOWER) fp += ':' + effects[e].level;
            }
        }
        fp += ',';
    }
    if (this._towerDataFp === fp && this._towerDataCache) return this._towerDataCache;

    // Siege bodies use n × 600 plus operateMult. The old 50×50 open-tile grid
    // was 130–180 CPU on an observed enemy room and was never read as a grid.
    const n = towers.length;
    let operated = false;
    let maxOperate = 1;
    let sx = 0;
    let sy = 0;
    for (let i = 0; i < n; i++) {
        sx += towers[i].pos.x;
        sy += towers[i].pos.y;
        const effects = towers[i].effects;
        if (effects && effects.length) {
            for (let e = 0; e < effects.length; e++) {
                if (effects[e].effect === PWR_OPERATE_TOWER && effects[e].level) {
                    const mult = 1 + (POWER_INFO[PWR_OPERATE_TOWER].effect[effects[e].level - 1] / 100);
                    if (mult > 1) operated = true;
                    if (mult > maxOperate) maxOperate = mult;
                    break;
                }
            }
        }
    }
    const rangeFn = typeof TOWER_POWER_FROM_RANGE === 'function' ? TOWER_POWER_FROM_RANGE : null;
    const atRange = (range) => {
        const base = rangeFn ? rangeFn(range, TOWER_POWER_ATTACK) : TOWER_POWER_ATTACK;
        return n * base * maxOperate;
    };
    const result = {
        maxDamage: atRange(TOWER_OPTIMAL_RANGE || 5),
        position: {x: Math.round(sx / n), y: Math.round(sy / n), roomName: this.name},
        average: atRange(10),
        operated: operated,
        operateMult: maxOperate > 1 ? maxOperate : undefined
    };
    this._towerDataFp = fp;
    this._towerDataCache = result;
    return result;
};

/* Typed structure accessors — one FIND_STRUCTURES per room per tick, then
 * bucket by type. Per-type native finds used to rescan the room for towers,
 * roads, ramparts, labs, … and bill 30–50 to whichever ran first. */
const multipleList = [STRUCTURE_SPAWN, STRUCTURE_EXTENSION, STRUCTURE_ROAD, STRUCTURE_WALL, STRUCTURE_RAMPART, STRUCTURE_KEEPER_LAIR, STRUCTURE_PORTAL, STRUCTURE_LINK, STRUCTURE_TOWER, STRUCTURE_LAB, STRUCTURE_CONTAINER, STRUCTURE_POWER_BANK];
const singleList = [STRUCTURE_OBSERVER, STRUCTURE_POWER_SPAWN, STRUCTURE_EXTRACTOR, STRUCTURE_NUKER, STRUCTURE_INVADER_CORE, STRUCTURE_FACTORY];
const unownedStructureTypes = new Set([
    STRUCTURE_ROAD, STRUCTURE_WALL, STRUCTURE_CONTAINER, STRUCTURE_PORTAL,
    STRUCTURE_KEEPER_LAIR, STRUCTURE_POWER_BANK, STRUCTURE_INVADER_CORE,
]);
Room.prototype._ensureStructuresByType = function _ensureStructuresByType() {
    if (!this._structuresByType || this._structuresByType_ts !== Game.time) {
        this._structuresByType = Object.create(null);
        this._structuresByType_ts = Game.time;
    }
    return this._structuresByType;
};

Room.prototype._fillStructuresByType = function _fillStructuresByType(byType) {
    if (byType._allFilled) return;
    byType._allFilled = true;
    let list;
    if (this._structures && this._structures_ts === Game.time) {
        list = this._structures;
    } else if (this._intelSkipHeavy) {
        // Skip-heavy (unowned SK/highway): never call roomStructuresFromGame
        // or room.find(FIND_STRUCTURES) here. That helper scans the whole
        // room unfiltered, which is the scan cacheRoomIntel must avoid on
        // these rooms. Filter the engine-loaded Game.structures instead.
        list = [];
        if (typeof Game !== 'undefined' && Game.structures) {
            for (const id in Game.structures) {
                const s = Game.structures[id];
                if (s && s.room && s.room.name === this.name) list.push(s);
            }
        }
        this._structures = list;
        this._structures_ts = Game.time;
    } else {
        list = global.roomStructuresFromGame ? global.roomStructuresFromGame(this) : [];
        this._structures = list;
        this._structures_ts = Game.time;
    }
    for (let i = 0; i < multipleList.length; i++) {
        if (byType[multipleList[i]] === undefined) byType[multipleList[i]] = [];
    }
    for (let i = 0; i < singleList.length; i++) {
        if (byType[singleList[i]] === undefined) byType[singleList[i]] = [];
    }
    const ownedRoom = this.controller && this.controller.my;
    if (!list || !list.length) return;
    for (let i = 0; i < list.length; i++) {
        const s = list[i];
        if (!s || !s.structureType) continue;
        const t = s.structureType;
        if (ownedRoom && !unownedStructureTypes.has(t) && !s.my) continue;
        let bucket = byType[t];
        if (!bucket) bucket = byType[t] = [];
        bucket.push(s);
    }
};

Room.prototype._structuresOfType = function _structuresOfType(type) {
    const byType = this._ensureStructuresByType();
    if (byType[type] !== undefined) return byType[type];
    this._fillStructuresByType(byType);
    if (byType[type] === undefined) byType[type] = [];
    return byType[type];
};

Room.prototype._invalidateStructureCaches = function _invalidateStructureCaches() {
    this._structures = undefined;
    this._structures_ts = undefined;
    this._structuresByType = undefined;
    this._structuresByType_ts = undefined;
};

multipleList.forEach(function (type) {
    Object.defineProperty(Room.prototype, type + 's', {
        get: function () {
            return this._structuresOfType(type);
        },
        set: function () {
        },
        enumerable: false,
        configurable: true,
    });
});

singleList.forEach(function (type) {
    Object.defineProperty(Room.prototype, type, {
        get: function () {
            const group = this._structuresOfType(type);
            return group.length ? group[0] : undefined;
        },
        set: function () {
        },
        enumerable: false,
        configurable: true,
    });
});
