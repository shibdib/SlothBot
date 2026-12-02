
'use strict';
/**
 * Thin official-runtime facade: Game, Room, RoomPosition, Room.Terrain, PathFinder.
 * Placement goes through engine utils.checkConstructionSite / checkControllerAvailability
 * and Room.createConstructionSite return codes from engine/src/game/rooms.js.
 * PathFinder.search is the official native driver PathFinder.
 */
const {load} = require('./officialEngine');

const USER_ID = 'bot';
const USERNAME = 'dojo-bot';

function isValidRoomName(name) {
    return typeof name === 'string' && /^[WE]\d+[NS]\d+$/.test(name);
}

// Generated layouts in terrains.js all reuse room name W0N1. PathFinder.init
// and INTEL are keyed by room name, so a batch run would keep the first
// generated map's terrain/intel and under-place later ones (isolated
// gen-tiny-buildable placed 58 extensions; the same SHA in a 24-layout
// batch placed 5). Give each layout a stable unique official room name.
function roomNameFor(layout) {
    const id = String((layout && layout.id) || '');
    const raw = layout && layout.room;
    if (id.startsWith('gen-') || (raw === 'W0N1' && id)) {
        let h = 2166136261;
        for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619) >>> 0;
        return 'W' + (h % 80 + 10) + 'N' + ((h >>> 8) % 80 + 10);
    }
    if (isValidRoomName(raw)) return raw;
    return 'W1N1';
}

function encodeTerrain(layoutTerrain) {
    // Official encoding: 2500-char string, index y*50+x, digits 0/1/2/3 (masks).
    if (!layoutTerrain) return '0'.repeat(2500);
    if (typeof layoutTerrain === 'string' && layoutTerrain.length >= 2500) {
        return layoutTerrain.slice(0, 2500);
    }
    let s = '';
    for (let y = 0; y < 50; y++) {
        for (let x = 0; x < 50; x++) {
            const ch = layoutTerrain[y * 50 + x];
            if (typeof ch === 'number') s += String(ch & 3);
            else if (ch === 'wall' || ch === '1') s += '1';
            else if (ch === 'swamp' || ch === '2') s += '2';
            else if (ch === '3') s += '3';
            else s += '0';
        }
    }
    return s.padEnd(2500, '0').slice(0, 2500);
}

function hitsMaxFor(type, C) {
    const map = {
        spawn: C.SPAWN_HITS,
        extension: C.EXTENSION_HITS,
        road: C.ROAD_HITS,
        constructedWall: C.WALL_HITS,
        rampart: C.RAMPART_HITS,
        link: C.LINK_HITS,
        storage: C.STORAGE_HITS,
        tower: C.TOWER_HITS,
        observer: C.OBSERVER_HITS,
        powerSpawn: C.POWER_SPAWN_HITS,
        extractor: C.EXTRACTOR_HITS,
        lab: C.LAB_HITS,
        terminal: C.TERMINAL_HITS,
        container: C.CONTAINER_HITS,
        nuker: C.NUKER_HITS,
        factory: C.FACTORY_HITS,
        controller: 0,
    };
    return map[type] || 1000;
}

function storeCapacity(type, C) {
    const map = {
        spawn: C.SPAWN_ENERGY_CAPACITY,
        extension: C.EXTENSION_ENERGY_CAPACITY,
        tower: C.TOWER_CAPACITY,
        link: C.LINK_CAPACITY,
        storage: C.STORAGE_CAPACITY,
        terminal: C.TERMINAL_CAPACITY,
        container: C.CONTAINER_CAPACITY,
        lab: C.LAB_MINERAL_CAPACITY,
        factory: C.FACTORY_CAPACITY,
        powerSpawn: C.POWER_SPAWN_ENERGY_CAPACITY,
        nuker: 0,
    };
    return map[type] != null ? map[type] : 0;
}

function makeLog(errors) {
    const rec = (level, args) => {
        const text = args.map((a) => (typeof a === 'string' ? a : (a && a.stack) || JSON.stringify(a))).join(' ');
        if (level === 'e') errors.push(text);
    };
    const fn = (level) => function () { rec(level, Array.from(arguments)); };
    return {e: fn('e'), a: fn('a'), d: fn('d'), i: fn('i'), n: fn('n'), v: fn('v'), t: fn('t'), w: fn('w'), alert: fn('e')};
}

function makeStore(capacity, energy) {
    const s = {energy: energy || 0};
    s.getCapacity = () => capacity;
    s.getFreeCapacity = () => Math.max(0, capacity - (s.energy || 0));
    s.getUsedCapacity = () => s.energy || 0;
    return s;
}

function createWorld(layout, engine, opts) {
    const {C, utils, pathFinder, initTerrain, makeCostMatrix} = engine;
    const errors = [];
    const roomName = roomNameFor(layout);
    const terrainStr = encodeTerrain(layout.terrain);
    const terrainBytes = new Uint8Array(2500);
    for (let i = 0; i < 2500; i++) terrainBytes[i] = Number(terrainStr[i]) & 3;

    initTerrain([{room: roomName, terrain: terrainStr}]);

    let idSeq = 1;
    function nextId(prefix) { return prefix + '_' + (idSeq++); }

    const objects = []; // raw engine-shaped objects
    const byId = new Map();
    let Memory = {
        rooms: {},
        creeps: {},
        flags: {},
        planner: true,
        constructionCheck: true,
        constructionCpuLimit: (opts && opts.cpuLimit) || 300,
    };
    Memory.rooms[roomName] = Memory.rooms[roomName] || {};

    const CostMatrix = makeCostMatrix();
    let tickStartNs = process.hrtime.bigint();
    let tickStartCpu = process.cpuUsage();
    let gameTime = 1;

    // Reset immediately before planner.buildRoom(). Game.cpu.getUsed and the
    // harness planner-cpu metric share this clock (process.cpuUsage, ms).
    // beginTick/jumpTime reindex first, then reset, so reindex is not billed
    // to the bot or to cpuMs.
    function resetPlannerCpu() {
        tickStartNs = process.hrtime.bigint();
        tickStartCpu = process.cpuUsage();
    }

    let jitterCalls = 0;
    function cpuUsed() {
        const cpu = process.cpuUsage(tickStartCpu);
        return (cpu.user + cpu.system) / 1000;
    }
    // Scheduling must not read this. The jitter test adds 0..N ms per call
    // so a getUsed() branch cannot stay hidden. The harness clock stays real.
    function getUsedForGame() {
        let ms = cpuUsed();
        const seed = Number(process.env.PLANNER_CPU_JITTER_SEED || 0);
        if (seed) {
            jitterCalls++;
            let x = (Math.imul(seed, 1000003) + Math.imul(jitterCalls, 9973)) >>> 0;
            x ^= x << 13; x >>>= 0;
            x ^= x >> 17; x >>>= 0;
            x ^= x << 5; x >>>= 0;
            const max = Number(process.env.PLANNER_CPU_JITTER_MAX || 60);
            ms += (x % (max * 1000)) / 1000;
        }
        return ms;
    }

    function wallUsed() {
        return Number(process.hrtime.bigint() - tickStartNs) / 1e6;
    }

    function rawObjects() { return objects; }

    function objectsForChecks() {
        return objects.map((o) => Object.assign({}, o));
    }

    // ---- RoomPosition ----
    function RoomPosition(x, y, rm) {
        this.x = x | 0;
        this.y = y | 0;
        this.roomName = rm || roomName;
    }
    RoomPosition.prototype.getRangeTo = function (x, y) {
        if (x && typeof x === 'object') { y = x.y != null ? x.y : (x.pos && x.pos.y); x = x.x != null ? x.x : (x.pos && x.pos.x); }
        return Math.max(Math.abs(this.x - x), Math.abs(this.y - y));
    };
    RoomPosition.prototype.inRangeTo = function (x, y, range) {
        if (x && typeof x === 'object') {
            if (typeof y === 'number' && range == null) { range = y; y = x.y != null ? x.y : x.pos && x.pos.y; x = x.x != null ? x.x : x.pos && x.pos.x; }
            else { y = x.y != null ? x.y : x.pos && x.pos.y; x = x.x != null ? x.x : x.pos && x.pos.x; }
        }
        return this.getRangeTo(x, y) <= range;
    };
    RoomPosition.prototype.isNearTo = function (x, y) { return this.inRangeTo(x, y, 1); };
    RoomPosition.prototype.isEqualTo = function (x, y) {
        if (x && typeof x === 'object') { y = x.y != null ? x.y : x.pos && x.pos.y; x = x.x != null ? x.x : x.pos && x.pos.x; }
        return this.x === x && this.y === y;
    };
    RoomPosition.prototype.getDirectionTo = function (x, y) {
        if (x && typeof x === 'object') { y = x.y != null ? x.y : x.pos && x.pos.y; x = x.x != null ? x.x : x.pos && x.pos.x; }
        return utils.getDirection(x - this.x, y - this.y);
    };
    RoomPosition.prototype.lookFor = function (lookType) {
        const room = Game.rooms[this.roomName];
        return room ? room.lookForAt(lookType, this.x, this.y) : [];
    };
    RoomPosition.prototype.look = function () {
        const room = Game.rooms[this.roomName];
        return room ? room.lookAt(this.x, this.y) : [];
    };
    RoomPosition.prototype.findInRange = function (t, range, opts) {
        const room = Game.rooms[this.roomName];
        if (!room) return [];
        const list = Array.isArray(t) ? t : room.find(t, opts);
        return list.filter((o) => this.inRangeTo(o, range));
    };
    RoomPosition.prototype.findClosestByRange = function (t, opts) {
        const room = Game.rooms[this.roomName];
        if (!room) return null;
        const list = Array.isArray(t) ? t : room.find(t, opts);
        let best = null, bd = Infinity;
        for (const o of list) {
            const d = this.getRangeTo(o);
            if (d < bd) { bd = d; best = o; }
        }
        return best;
    };
    RoomPosition.prototype.findClosestByPath = function (t, opts) {
        // Official would use PathFinder; closest-by-path among in-room targets.
        const room = Game.rooms[this.roomName];
        if (!room) return null;
        const list = Array.isArray(t) ? t : room.find(t, opts);
        let best = null, bd = Infinity;
        for (const o of list) {
            const pos = o.pos || o;
            const res = PathFinder.search(this, {pos: pos.x != null ? new RoomPosition(pos.x, pos.y, this.roomName) : pos, range: 1}, {maxRooms: 1, maxOps: 2000});
            if (!res || res.incomplete) continue;
            const cost = res.cost != null ? res.cost : (res.path ? res.path.length : Infinity);
            if (cost < bd) { bd = cost; best = o; }
        }
        return best;
    };
    RoomPosition.prototype.findPathTo = function (x, y, opts) {
        if (x && typeof x === 'object') { y = x.y != null ? x.y : x.pos && x.pos.y; x = x.x != null ? x.x : x.pos && x.pos.x; }
        const goal = new RoomPosition(x, y, this.roomName);
        const res = PathFinder.search(this, {pos: goal, range: (opts && opts.range) || 1}, {
            maxRooms: 1,
            plainCost: (opts && opts.plainCost) || 2,
            swampCost: (opts && opts.swampCost) || 10,
            maxOps: (opts && opts.maxOps) || 2000,
            roomCallback: opts && opts.roomCallback,
        });
        return (res && res.path) || [];
    };
    RoomPosition.prototype.createConstructionSite = function (type, name) {
        const room = Game.rooms[this.roomName];
        return room ? room.createConstructionSite(this.x, this.y, type, name) : C.ERR_INVALID_ARGS;
    };
    RoomPosition.prototype.inRangeToXY = RoomPosition.prototype.inRangeTo;

    pathFinder.make({RoomPosition});

    const PathFinder = Object.create(Object.prototype, {
        CostMatrix: {enumerable: true, value: CostMatrix},
        search: {
            enumerable: true,
            value: function (origin, goal, options) {
                if (!goal || (Array.isArray(goal) && !goal.length)) return {path: [], ops: 0, cost: 0, incomplete: true};
                return pathFinder.search(origin, goal, options);
            },
        },
        use: {enumerable: true, value: function () {}},
    });

    function RoomTerrain() {}
    RoomTerrain.prototype.get = function (x, y) {
        if (x < 0 || y < 0 || x > 49 || y > 49) return C.TERRAIN_MASK_WALL;
        return terrainBytes[y * 50 + x];
    };

    function makeVisual() {
        const n = () => n;
        return {text: n, line: n, circle: n, rect: n, poly: n, structure: n, connectRoads: n, clear: n, export: () => '', import: n};
    }


    function makeCtor(name, Parent) {
        const fn = function () {};
        Object.defineProperty(fn, 'name', {value: name});
        fn.prototype = Object.create((Parent || function () {}).prototype);
        fn.prototype.constructor = fn;
        return fn;
    }
    const RoomObjectCtor = makeCtor('RoomObject', null);
    const StructureCtor = makeCtor('Structure', RoomObjectCtor);
    const OwnedStructureCtor = makeCtor('OwnedStructure', StructureCtor);
    const ctorsByType = {
        constructionSite: makeCtor('ConstructionSite', RoomObjectCtor),
        controller: makeCtor('StructureController', OwnedStructureCtor),
        spawn: makeCtor('StructureSpawn', OwnedStructureCtor),
        extension: makeCtor('StructureExtension', OwnedStructureCtor),
        road: makeCtor('StructureRoad', StructureCtor),
        constructedWall: makeCtor('StructureWall', StructureCtor),
        rampart: makeCtor('StructureRampart', OwnedStructureCtor),
        link: makeCtor('StructureLink', OwnedStructureCtor),
        storage: makeCtor('StructureStorage', OwnedStructureCtor),
        tower: makeCtor('StructureTower', OwnedStructureCtor),
        observer: makeCtor('StructureObserver', OwnedStructureCtor),
        powerSpawn: makeCtor('StructurePowerSpawn', OwnedStructureCtor),
        extractor: makeCtor('StructureExtractor', OwnedStructureCtor),
        lab: makeCtor('StructureLab', OwnedStructureCtor),
        terminal: makeCtor('StructureTerminal', OwnedStructureCtor),
        container: makeCtor('StructureContainer', StructureCtor),
        nuker: makeCtor('StructureNuker', OwnedStructureCtor),
        factory: makeCtor('StructureFactory', OwnedStructureCtor),
        keeperLair: makeCtor('StructureKeeperLair', StructureCtor),
        portal: makeCtor('StructurePortal', StructureCtor),
        powerBank: makeCtor('StructurePowerBank', StructureCtor),
        invaderCore: makeCtor('StructureInvaderCore', OwnedStructureCtor),
        source: makeCtor('Source', RoomObjectCtor),
        mineral: makeCtor('Mineral', RoomObjectCtor),
        deposit: makeCtor('Deposit', RoomObjectCtor),
        nuke: makeCtor('Nuke', RoomObjectCtor),
        tombstone: makeCtor('Tombstone', RoomObjectCtor),
        ruin: makeCtor('Ruin', RoomObjectCtor),
        creep: makeCtor('Creep', RoomObjectCtor),
        powerCreep: makeCtor('PowerCreep', RoomObjectCtor),
        flag: makeCtor('Flag', RoomObjectCtor),
        resource: makeCtor('Resource', RoomObjectCtor),
    };
    function ctorFor(raw) {
        return ctorsByType[raw.type] || (C.CONSTRUCTION_COST[raw.type] ? StructureCtor : RoomObjectCtor);
    }
    const globalCtorNames = {
        RoomObject: RoomObjectCtor,
        Structure: StructureCtor,
        OwnedStructure: OwnedStructureCtor,
        ConstructionSite: ctorsByType.constructionSite,
        StructureController: ctorsByType.controller,
        StructureSpawn: ctorsByType.spawn,
        StructureExtension: ctorsByType.extension,
        StructureRoad: ctorsByType.road,
        StructureWall: ctorsByType.constructedWall,
        StructureRampart: ctorsByType.rampart,
        StructureLink: ctorsByType.link,
        StructureStorage: ctorsByType.storage,
        StructureTower: ctorsByType.tower,
        StructureObserver: ctorsByType.observer,
        StructurePowerSpawn: ctorsByType.powerSpawn,
        StructureExtractor: ctorsByType.extractor,
        StructureLab: ctorsByType.lab,
        StructureTerminal: ctorsByType.terminal,
        StructureContainer: ctorsByType.container,
        StructureNuker: ctorsByType.nuker,
        StructureFactory: ctorsByType.factory,
        StructureKeeperLair: ctorsByType.keeperLair,
        StructurePortal: ctorsByType.portal,
        StructurePowerBank: ctorsByType.powerBank,
        StructureInvaderCore: ctorsByType.invaderCore,
        Source: ctorsByType.source,
        Mineral: ctorsByType.mineral,
        Deposit: ctorsByType.deposit,
        Nuke: ctorsByType.nuke,
        Tombstone: ctorsByType.tombstone,
        Ruin: ctorsByType.ruin,
        Creep: ctorsByType.creep,
        PowerCreep: ctorsByType.powerCreep,
        Flag: ctorsByType.flag,
        Resource: ctorsByType.resource,
        RoomVisual: function RoomVisual() { return makeVisual(); },
    };


    function wrapObject(raw) {
        if (raw._wrap) return raw._wrap;
        const obj = {
            id: raw.id,
            type: raw.type,
            structureType: raw.structureType || (C.CONSTRUCTION_COST[raw.type] || raw.type === 'controller' ? raw.type : undefined),
            name: raw.name,
            x: raw.x, y: raw.y,
            room: undefined,
            hits: raw.hits,
            hitsMax: raw.hitsMax,
            my: raw.user === USER_ID || raw.my === true,
            owner: raw.user ? {username: USERNAME} : undefined,
            progress: raw.progress,
            progressTotal: raw.progressTotal,
            level: raw.level,
            ticksToDowngrade: raw.ticksToDowngrade,
            safeMode: raw.safeMode,
            safeModeAvailable: raw.safeModeAvailable,
            safeModeCooldown: raw.safeModeCooldown,
            reservation: raw.reservation,
            mineralType: raw.mineralType,
            density: raw.density,
            energy: raw.energy,
            energyCapacity: raw.energyCapacity,
            store: raw.store,
            _raw: raw,
        };
        Object.setPrototypeOf(obj, ctorFor(raw).prototype);
        Object.defineProperty(obj, 'pos', {get() { return new RoomPosition(raw.x, raw.y, roomName); }, enumerable: true});
        Object.defineProperty(obj, 'room', {get() { return Game.rooms[roomName]; }, enumerable: true});
        // Bot prototypes add .memory on Source/Lab/etc. Own it on the wrap so it
        // works even if a prototype install is skipped.
        Object.defineProperty(obj, 'memory', {
            configurable: true,
            enumerable: false,
            get() {
                const rm = (Game.rooms[roomName] && Game.rooms[roomName].memory) || (Memory.rooms && Memory.rooms[roomName]) || {};
                if (!rm._structureMemory) rm._structureMemory = {};
                if (!rm._structureMemory[raw.id]) rm._structureMemory[raw.id] = {};
                return rm._structureMemory[raw.id];
            },
            set(v) {
                const rm = (Game.rooms[roomName] && Game.rooms[roomName].memory) || (Memory.rooms && Memory.rooms[roomName]) || {};
                if (!rm._structureMemory) rm._structureMemory = {};
                rm._structureMemory[raw.id] = v || {};
            },
        });
        obj.destroy = function () {
            if (raw.type === 'controller' || raw.type === 'source' || raw.type === 'mineral') return C.ERR_INVALID_TARGET;
            removeObject(raw.id);
            return C.OK;
        };
        obj.remove = function () {
            if (raw.type !== 'constructionSite') return C.ERR_INVALID_TARGET;
            removeObject(raw.id);
            return C.OK;
        };
        obj.isActive = function () {
            if (!raw.user) return true;
            const ctrl = objects.find((o) => o.type === 'controller');
            return utils.checkStructureAgainstController(raw, objectsByIdDict(), ctrl);
        };
        raw._wrap = obj;
        return obj;
    }

    function objectsByIdDict() {
        const d = {};
        for (const o of objects) d[o.id] = o;
        return d;
    }

    function removeObject(id) {
        const i = objects.findIndex((o) => o.id === id);
        if (i >= 0) {
            const o = objects[i];
            if (o._wrap) delete o._wrap;
            objects.splice(i, 1);
            byId.delete(id);
        }
        refreshRoomPointers();
    }

    function addRaw(raw) {
        if (!raw.id) raw.id = nextId(raw.type || 'obj');
        raw.room = roomName;
        objects.push(raw);
        byId.set(raw.id, raw);
        return wrapObject(raw);
    }

    function lookAt(x, y) {
        const out = [];
        const code = terrainBytes[y * 50 + x];
        if (code & C.TERRAIN_MASK_WALL) out.push({type: 'terrain', terrain: 'wall'});
        else if (code & C.TERRAIN_MASK_SWAMP) out.push({type: 'terrain', terrain: 'swamp'});
        else out.push({type: 'terrain', terrain: 'plain'});
        for (const o of objects) {
            if (o.x !== x || o.y !== y) continue;
            const w = wrapObject(o);
            if (o.type === 'constructionSite') out.push({type: 'constructionSite', constructionSite: w});
            else if (o.type === 'source') out.push({type: 'source', source: w});
            else if (o.type === 'mineral') out.push({type: 'mineral', mineral: w});
            else if (o.type === 'controller' || C.CONSTRUCTION_COST[o.type] || o.type === 'rampart' || o.type === 'constructedWall' || o.type === 'road' || o.type === 'container') {
                out.push({type: 'structure', structure: w});
            } else out.push({type: o.type, [o.type]: w});
        }
        return out;
    }

    function lookForAt(lookType, x, y) {
        const looks = lookAt(x, y);
        const key = lookType;
        const out = [];
        for (const row of looks) {
            if (row.type !== key && !(key === 'structure' && row.structure) && !(key === 'terrain' && row.terrain)) continue;
            if (key === 'terrain') out.push(row.terrain);
            else if (key === 'structure') out.push(row.structure);
            else if (key === 'constructionSite') out.push(row.constructionSite);
            else if (key === 'source') out.push(row.source);
            else if (key === 'mineral') out.push(row.mineral);
            else out.push(row[key] || row);
        }
        return out;
    }

    const roomMem = Memory.rooms[roomName];

    const room = {
        name: roomName,
        visual: makeVisual(),
        get memory() { return Memory.rooms[roomName]; },
        set memory(v) { Memory.rooms[roomName] = v || {}; },
        getTerrain() { return new RoomTerrain(); },
        getPositionAt(x, y) { return new RoomPosition(x, y, roomName); },
        lookAt(x, y) {
            if (x && typeof x === 'object') { y = x.y; x = x.x; }
            return lookAt(x, y);
        },
        lookForAt(t, x, y) {
            if (x && typeof x === 'object') { y = x.y; x = x.x; }
            return lookForAt(t, x, y);
        },
        lookAtArea(top, left, bottom, right, asArray) {
            const arr = [];
            const grid = {};
            for (let y = top; y <= bottom; y++) {
                grid[y] = grid[y] || {};
                for (let x = left; x <= right; x++) {
                    const hits = lookAt(x, y);
                    grid[y][x] = hits;
                    if (asArray) for (const h of hits) arr.push(Object.assign({x, y}, h));
                }
            }
            return asArray ? arr : grid;
        },
        lookForAtArea(t, top, left, bottom, right, asArray) {
            const arr = [];
            const grid = {};
            for (let y = top; y <= bottom; y++) {
                grid[y] = grid[y] || {};
                for (let x = left; x <= right; x++) {
                    const hits = lookForAt(t, x, y);
                    grid[y][x] = hits;
                    if (asArray) for (const h of hits) arr.push({x, y, [t]: hits[0], list: hits});
                }
            }
            return asArray ? arr : grid;
        },
        find(type, opts) {
            let list = [];
            const F = C;
            if (type === F.FIND_STRUCTURES || type === F.FIND_MY_STRUCTURES || type === F.FIND_HOSTILE_STRUCTURES) {
                list = objects.filter((o) => o.type !== 'constructionSite' && o.type !== 'source' && o.type !== 'mineral' && o.type !== 'creep' && o.type !== 'flag' && (C.CONSTRUCTION_COST[o.type] || o.type === 'controller' || o.type === 'keeperLair' || o.type === 'portal' || o.type === 'powerBank' || o.type === 'invaderCore')).map(wrapObject);
                if (type === F.FIND_MY_STRUCTURES) list = list.filter((s) => s.my);
                if (type === F.FIND_HOSTILE_STRUCTURES) list = list.filter((s) => s.owner && !s.my && s.structureType !== 'controller');
            } else if (type === F.FIND_CONSTRUCTION_SITES || type === F.FIND_MY_CONSTRUCTION_SITES) {
                list = objects.filter((o) => o.type === 'constructionSite').map(wrapObject);
                if (type === F.FIND_MY_CONSTRUCTION_SITES) list = list.filter((s) => s.my);
            } else if (type === F.FIND_SOURCES) {
                list = objects.filter((o) => o.type === 'source').map(wrapObject);
            } else if (type === F.FIND_MINERALS) {
                list = objects.filter((o) => o.type === 'mineral').map(wrapObject);
            } else if (type === F.FIND_MY_SPAWNS) {
                list = objects.filter((o) => o.type === 'spawn' && o.user === USER_ID).map(wrapObject);
            } else if (type === F.FIND_FLAGS) {
                list = [];
            } else if (type === F.FIND_CREEPS || type === F.FIND_MY_CREEPS || type === F.FIND_HOSTILE_CREEPS) {
                list = objects.filter((o) => o.type === 'creep').map(wrapObject);
                if (type === F.FIND_MY_CREEPS) list = list.filter((s) => s.my);
                if (type === F.FIND_HOSTILE_CREEPS) list = list.filter((s) => !s.my);
            } else if (type === F.FIND_NUKES || type === F.FIND_DEPOSITS || type === F.FIND_TOMBSTONES || type === F.FIND_RUINS) {
                const typ = type === F.FIND_NUKES ? 'nuke' : type === F.FIND_DEPOSITS ? 'deposit' : type === F.FIND_TOMBSTONES ? 'tombstone' : 'ruin';
                list = objects.filter((o) => o.type === typ).map(wrapObject);
            } else if (type === F.FIND_EXIT || type === F.FIND_EXIT_TOP || type === F.FIND_EXIT_RIGHT || type === F.FIND_EXIT_BOTTOM || type === F.FIND_EXIT_LEFT) {
                const tiles = [];
                const walk = (x, y) => !(terrainBytes[y * 50 + x] & C.TERRAIN_MASK_WALL);
                if (type === F.FIND_EXIT || type === F.FIND_EXIT_TOP) for (let x = 0; x < 50; x++) if (walk(x, 0)) tiles.push(new RoomPosition(x, 0, roomName));
                if (type === F.FIND_EXIT || type === F.FIND_EXIT_BOTTOM) for (let x = 0; x < 50; x++) if (walk(x, 49)) tiles.push(new RoomPosition(x, 49, roomName));
                if (type === F.FIND_EXIT || type === F.FIND_EXIT_LEFT) for (let y = 0; y < 50; y++) if (walk(0, y)) tiles.push(new RoomPosition(0, y, roomName));
                if (type === F.FIND_EXIT || type === F.FIND_EXIT_RIGHT) for (let y = 0; y < 50; y++) if (walk(49, y)) tiles.push(new RoomPosition(49, y, roomName));
                list = tiles;
            } else if (Array.isArray(type)) {
                list = type;
            }
            if (opts && opts.filter) {
                const f = opts.filter;
                if (typeof f === 'function') list = list.filter(f);
                else if (typeof f === 'object') list = list.filter((o) => Object.keys(f).every((k) => (o[k] === f[k]) || (o.structureType === f[k] && k === 'structureType') || (o._raw && o._raw[k] === f[k])));
            }
            return list;
        },
        findPath(from, to, opts) {
            const a = from.x != null ? from : new RoomPosition(from.x, from.y, roomName);
            const b = to.x != null ? to : new RoomPosition(to.x, to.y, roomName);
            return a.findPathTo(b, opts);
        },
        createConstructionSite(firstArg, secondArg, structureType, name) {
            // Official engine/src/game/rooms.js Room.prototype.createConstructionSite
            const xy = utils.fetchXYArguments(firstArg, secondArg, {RoomPosition});
            let x = xy[0], y = xy[1];
            if (x === undefined || y === undefined || x < 0 || x > 49 || y < 0 || y > 49) return C.ERR_INVALID_ARGS;
            if (typeof secondArg === 'string' && structureType === undefined) structureType = secondArg;
            if (!C.CONSTRUCTION_COST[structureType]) return C.ERR_INVALID_ARGS;
            if (this.controller && this.controller.level > 0 && !this.controller.my) return C.ERR_NOT_OWNER;
            if (!utils.checkControllerAvailability(structureType, objects, objects.find((o) => o.type === 'controller'))) {
                return C.ERR_RCL_NOT_ENOUGH;
            }
            if (!utils.checkConstructionSite(objects, structureType, x, y) ||
                !utils.checkConstructionSite(terrainStr, structureType, x, y)) {
                return C.ERR_INVALID_TARGET;
            }
            const siteCount = objects.filter((o) => o.type === 'constructionSite').length;
            if (siteCount >= C.MAX_CONSTRUCTION_SITES) return C.ERR_FULL;
            const progressTotal = (function () {
                let t = C.CONSTRUCTION_COST[structureType];
                if (structureType === 'road') {
                    if (utils.checkTerrain(terrainStr, x, y, C.TERRAIN_MASK_SWAMP)) t *= C.CONSTRUCTION_COST_ROAD_SWAMP_RATIO;
                    if (utils.checkTerrain(terrainStr, x, y, C.TERRAIN_MASK_WALL)) t *= C.CONSTRUCTION_COST_ROAD_WALL_RATIO;
                }
                return t;
            })();
            if (structureType === 'spawn' && typeof name !== 'string') {
                let cnt = 1;
                do { name = 'Spawn' + cnt; cnt++; }
                while (objects.some((o) => o.type === 'spawn' && o.name === name) || objects.some((o) => o.type === 'constructionSite' && o.structureType === 'spawn' && o.name === name));
            }
            addRaw({
                type: 'constructionSite',
                structureType,
                x, y,
                user: USER_ID,
                progress: 0,
                progressTotal,
                name: structureType === 'spawn' ? name : undefined,
            });
            return C.OK;
        },
    };

    function refreshRoomPointers() {
        const ctrl = objects.find((o) => o.type === 'controller');
        const storage = objects.find((o) => o.type === 'storage');
        const terminal = objects.find((o) => o.type === 'terminal');
        room.controller = ctrl ? wrapObject(ctrl) : undefined;
        room.storage = storage ? wrapObject(storage) : undefined;
        room.terminal = terminal ? wrapObject(terminal) : undefined;
        const extCap = objects.filter((o) => o.type === 'extension' || o.type === 'spawn').reduce((s, o) => s + (storeCapacity(o.type, C) || 0), 0);
        room.energyCapacityAvailable = extCap;
        room.energyAvailable = extCap;
        // Clear bot prototype tick caches
        delete room._structures;
        delete room._structures_ts;
        delete room._impassibleStructures;
        delete room._impassibleStructures_ts;
        delete room._layoutPending;
        delete room._layoutPendingTick;
        delete room._deposits;
        delete room._nukes;
    }

    // Seed natural objects from the layout.
    const ctrlPos = layout.controller || {x: 25, y: 25};
    addRaw({
        type: 'controller', x: ctrlPos.x, y: ctrlPos.y,
        level: (opts && opts.rcl) || 1,
        user: USER_ID, my: true,
        progress: 0, progressTotal: 200,
        ticksToDowngrade: 20000,
        safeMode: 0, safeModeAvailable: 0, safeModeCooldown: 0,
        owner: {username: USERNAME},
    });
    for (const s of layout.sources || []) {
        addRaw({type: 'source', x: s.x, y: s.y, energy: 3000, energyCapacity: 3000, ticksToRegeneration: 300});
    }
    if (layout.mineral) {
        addRaw({type: 'mineral', x: layout.mineral.x, y: layout.mineral.y, mineralType: layout.mineral.type || 'H', density: 3, mineralAmount: 100000});
    }
    // Live replan pre-seeds built structures the same way live-plan-diff.js does:
    // they exist before the first planner tick.
    for (const s of layout.seedStructures || []) {
        if (!s || s.x == null) continue;
        const typ = s.type;
        addRaw({
            type: typ, x: s.x, y: s.y, user: USER_ID, my: true,
            hits: hitsMaxFor(typ, C), hitsMax: hitsMaxFor(typ, C),
        });
    }
    refreshRoomPointers();
    // Keep controller.my / level live (wrap was a snapshot of fields).
    const ctrlRaw = objects.find((o) => o.type === 'controller');
    const ctrlWrap = wrapObject(ctrlRaw);
    Object.defineProperty(ctrlWrap, 'level', {get() { return ctrlRaw.level; }, set(v) { ctrlRaw.level = v; }, enumerable: true});
    Object.defineProperty(ctrlWrap, 'my', {get() { return true; }, enumerable: true});
    Object.defineProperty(ctrlWrap, 'owner', {get() { return {username: USERNAME}; }, enumerable: true});
    room.controller = ctrlWrap;

    const Game = {
        time: gameTime,
        rooms: {[roomName]: room},
        creeps: {},
        flags: {},
        spawns: {},
        structures: {},
        constructionSites: {},
        resources: {},
        map: {
            getRoomTerrain(name) { return name === roomName ? new RoomTerrain() : new RoomTerrain(); },
            getTerrainAt(x, y, name) {
                const t = (new RoomTerrain()).get(x, y);
                if (t & C.TERRAIN_MASK_WALL) return 'wall';
                if (t & C.TERRAIN_MASK_SWAMP) return 'swamp';
                return 'plain';
            },
            describeExits() {
                const encoded = layout.terrain || '';
                const wall = (C && C.TERRAIN_MASK_WALL) || 1;
                const at = (x, y) => {
                    if (!encoded || encoded.length < 2500) return wall;
                    return +encoded[y * 50 + x];
                };
                const out = {};
                for (let i = 0; i < 50; i++) {
                    if (at(i, 0) !== wall) out[1] = 'N';
                    if (at(i, 49) !== wall) out[5] = 'S';
                    if (at(0, i) !== wall) out[7] = 'W';
                    if (at(49, i) !== wall) out[3] = 'E';
                }
                return out;
            },
            getWorldSize() { return 202; },
        },
        cpu: {
            limit: (opts && opts.cpuLimit) || 300,
            tickLimit: 500,
            bucket: 10000,
            shardLimits: {},
            getUsed: getUsedForGame,
            getHeapStatistics: () => undefined,
            setShardLimits() { return C.OK; },
        },
        shard: {name: 'direct', type: 'normal', ptr: false},
        getObjectById(id) {
            const raw = byId.get(id);
            return raw ? wrapObject(raw) : null;
        },
        notify() {},
        market: {
            orders: {},
            incomingTransactions: [],
            outgoingTransactions: [],
            credits: 0,
            getAllOrders() { return []; },
            getHistory() { return []; },
            deal() { return C.ERR_NOT_ENOUGH_RESOURCES; },
            createOrder() { return C.ERR_INVALID_ARGS; },
            cancelOrder() { return C.ERR_INVALID_ARGS; },
            changeOrderPrice() { return C.ERR_INVALID_ARGS; },
            extendOrder() { return C.ERR_INVALID_ARGS; },
        },
    };

    function reindexGameCollections() {
        Game.structures = {};
        Game.constructionSites = {};
        Game.spawns = {};
        for (const o of objects) {
            const w = wrapObject(o);
            if (o.type === 'constructionSite') Game.constructionSites[o.id] = w;
            else if (C.CONSTRUCTION_COST[o.type] || o.type === 'controller') Game.structures[o.id] = w;
            if (o.type === 'spawn') Game.spawns[o.name || o.id] = w;
        }
        Game.time = gameTime;
        Game.rooms[roomName] = room;
        refreshRoomPointers();
    }

    function beginTick() {
        gameTime += 1;
        Game.time = gameTime;
        reindexGameCollections();
        resetPlannerCpu();
    }

    function jumpTime(to) {
        const t = to | 0;
        if (t > gameTime) gameTime = t;
        Game.time = gameTime;
        reindexGameCollections();
        resetPlannerCpu();
    }

    function completeSites() {
        // Instant-complete every site that still passes official placement rules.
        const sites = objects.filter((o) => o.type === 'constructionSite');
        let n = 0;
        for (const site of sites) {
            // Convert to structure. Walls/ramparts complete at 1 hit (official).
            const typ = site.structureType;
            const hitsMax = hitsMaxFor(typ, C);
            const hits = (typ === 'constructedWall' || typ === 'rampart') ? 1 : hitsMax;
            const cap = storeCapacity(typ, C);
            site.type = typ;
            delete site.structureType;
            delete site.progress;
            delete site.progressTotal;
            site.hits = hits;
            site.hitsMax = hitsMax;
            if (cap) {
                site.store = makeStore(cap, typ === 'spawn' || typ === 'extension' ? cap : 0);
                site.energy = site.store.energy;
                site.energyCapacity = cap;
            }
            if (site._wrap) delete site._wrap;
            n++;
        }
        reindexGameCollections();
        return n;
    }

    function applyNukeAt(x, y) {
        const dmgMap = C.NUKE_DAMAGE || {0: 10000000, 2: 5000000};
        const keep = new Set(['controller', 'source', 'mineral', 'deposit']);
        const removed = [];
        for (const o of objects.slice()) {
            if (keep.has(o.type)) continue;
            const d = Math.max(Math.abs(o.x - x), Math.abs(o.y - y));
            let dmg = 0;
            if (d === 0) dmg = dmgMap[0] || 0;
            else if (d <= 2) dmg = dmgMap[2] || dmgMap[1] || 0;
            else continue;
            const hits = o.hits != null ? o.hits : 1;
            if (dmg >= hits) {
                removed.push({type: o.type, x: o.x, y: o.y});
                removeObject(o.id);
            }
        }
        reindexGameCollections();
        return removed;
    }

    function installGlobals() {
        const g = global;
        g.Game = Game;
        g.Memory = Memory;
        g.Room = function Room() {};
        // Bot prototypes extend Room.prototype; the live instance is `room`.
        // Copy methods onto the instance after prototypes load via Object.setPrototypeOf.
        Object.setPrototypeOf(room, g.Room.prototype);
        g.RoomPosition = RoomPosition;
        g.Room.Terrain = RoomTerrain;
        g.PathFinder = PathFinder;
        g.log = makeLog(errors);
        const _ = require('lodash');
        g._ = _;
        // Official runtime constructors (engine/src/game/*.js). Methods are
        // filled in by the bot prototypes after this install.
        for (const [name, ctor] of Object.entries(globalCtorNames)) {
            if (g[name] === undefined) g[name] = ctor;
        }
        // Install official constants as globals (same as the engine runtime).
        for (const [k, v] of Object.entries(C)) {
            if (g[k] === undefined) g[k] = v;
        }
        g.USER_ID = USER_ID;
        g.MY_USERNAME = USERNAME;
        // Always replace INTEL. A leftover entry for a reused room name
        // (or a previous suite in --all) poisons later layouts.
        g.INTEL = {};
        g.INTEL[roomName] = {name: roomName, owner: USERNAME};
        if (g.GLOBAL_CONSTRUCTION_SITE_LIMIT == null) g.GLOBAL_CONSTRUCTION_SITE_LIMIT = C.MAX_CONSTRUCTION_SITES || 100;
        // Official RawMemory (engine runtime). Profiler and Memory serializers read it at load.
        if (g.RawMemory === undefined) {
            g.RawMemory = {
                segments: {},
                foreignSegment: undefined,
                interShardSegment: '',
                get() { try { return JSON.stringify(Memory); } catch (e) { return '{}'; } },
                set() {},
                setActiveSegments() {},
                setActiveForeignSegment() {},
                setDefaultPublicSegment() {},
                setPublicSegments() {},
            };
        }
        if (g.InterShardMemory === undefined) {
            g.InterShardMemory = {getLocal() { return ''; }, setLocal() {}, getRemote() { return undefined; }};
        }
        if (g.Store === undefined) {
            g.Store = function Store() {};
        }
        reindexGameCollections();
        return {Game, Memory, Room: g.Room, RoomPosition, PathFinder, C};
    }

    function setRcl(level) {
        ctrlRaw.level = level;
        // Official progress totals aren't required for placement; keep a non-zero bar.
        ctrlRaw.progress = 0;
        ctrlRaw.progressTotal = 1000;
        refreshRoomPointers();
        room.controller = wrapObject(ctrlRaw);
    }

    function snapshotObjects() {
        return objects.filter((o) => o.type !== 'constructionSite').map((o) => ({
            type: o.type,
            structureType: o.structureType || o.type,
            x: o.x, y: o.y,
            user: o.user,
            hits: o.hits,
            hitsMax: o.hitsMax,
            room: roomName,
            name: o.name,
        }));
    }

    return {
        roomName, room, Game, get Memory() { return Memory; },
        objects, C, utils, errors,
        installGlobals, beginTick, jumpTime, completeSites, applyNukeAt, setRcl,
        resetPlannerCpu, cpuUsed, wallUsed,
        snapshotObjects, rawObjects, reindexGameCollections, USER_ID,
        get time() { return gameTime; },
        encodeTerrain: terrainStr,
    };
}

module.exports = {createWorld, encodeTerrain, isValidRoomName, roomNameFor, USER_ID, USERNAME};
