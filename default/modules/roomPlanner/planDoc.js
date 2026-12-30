/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Versioned RoomPlan document (planner V2).
 *
 * Lives at room.memory.plan.
 *
 * Chunk 8–9 / C5: plan is authoritative for anchors (hub / towers / lab).
 *   - Readers: getHub / getTowerHubs / getLabHub (legacy fallback).
 *   - Anchor writes: plan only (no bunkerHub/towerHubs/labHub dual-write).
 *   - Packed layers live only on plan (legacy dynamic* packs are a one-way import).
 *   - ensurePlan resync: fill empty plan anchors/packs from leftover legacy once.
 *   - clearPlan + remigratePlan / migrateFromLegacy still rebuild from legacy.
 */

const PLAN_DOC_SCHEMA_VERSION = 1;
const PLAN_MEMORY_KEY = 'plan';
const MAX_FAILURES = 20;

/** Machine-readable skip / failure codes (closed set; extend carefully). */
const FailureCodes = {
    NO_HUB: 'NO_HUB',
    NO_SPAWN_ANCHOR: 'NO_SPAWN_ANCHOR',
    SITE_BUDGET_GLOBAL: 'SITE_BUDGET_GLOBAL',
    SITE_BUDGET_ROOM: 'SITE_BUDGET_ROOM',
    BUDGET_RESERVED_FOR_HIGHER: 'BUDGET_RESERVED_FOR_HIGHER',
    TILE_BLOCKED: 'TILE_BLOCKED',
    PLAN_EMPTY: 'PLAN_EMPTY',
    ACCESS_FAILED: 'ACCESS_FAILED',
    RCL_GATE: 'RCL_GATE',
    BOOTSTRAP_GATE: 'BOOTSTRAP_GATE',
    COOLDOWN: 'COOLDOWN',
    MODE_MISMATCH: 'MODE_MISMATCH',
    NOT_IMPLEMENTED: 'NOT_IMPLEMENTED',
};

const LAYER_NAMES = [
    'spawn',
    'extensions',
    'corridors',
    'specials',
    'towers',
    'core',
    'sources',
    'controller',
    'links',
    'labs',
    'mineral',
    'roads',
    'ramparts',
];

function emptyLayer() {
    return {
        packed: null,
        rev: 0,
        access: null,
        extra: null,
    };
}

/**
 * @param {{mode?: 'bunker'|'dynamic'|'fastfill'}} [options]
 */
function createEmptyPlan(options) {
    const layers = {};
    for (let i = 0; i < LAYER_NAMES.length; i++) {
        layers[LAYER_NAMES[i]] = emptyLayer();
    }
    return {
        schema: PLAN_DOC_SCHEMA_VERSION,
        mode: (options && options.mode) || 'bunker',
        anchors: {
            hub: null,
            towers: [],
            lab: null,
            labPartial: false,
            labCap: null,
            labRole: null,
        },
        layers,
        meta: {
            migratedFrom: null,
            migratedTick: null,
            lastSyncTick: null,
            lastRun: null,
            layoutVersions: {},
            legacyVersions: {},
        },
    };
}

function isValidHub(hub) {
    return !!(hub && typeof hub.x === 'number' && typeof hub.y === 'number'
        && hub.x >= 0 && hub.x <= 49 && hub.y >= 0 && hub.y <= 49);
}

function cloneHub(hub) {
    if (!isValidHub(hub)) return null;
    return {x: hub.x, y: hub.y};
}

function cloneTowers(list) {
    if (!list || !list.length) return [];
    const out = [];
    for (let i = 0; i < list.length; i++) {
        const t = list[i];
        if (isValidHub(t)) out.push({x: t.x, y: t.y});
    }
    return out;
}

function assignIfChanged(obj, key, value) {
    if (obj[key] !== value) {
        obj[key] = value;
        return true;
    }
    return false;
}

function isPlanDocValid(plan) {
    if (!plan || typeof plan !== 'object') return false;
    if (plan.schema !== PLAN_DOC_SCHEMA_VERSION) return false;
    if (plan.mode !== 'bunker' && plan.mode !== 'dynamic' && plan.mode !== 'fastfill') return false;
    if (!plan.anchors || !plan.layers || !plan.meta) return false;
    return true;
}

function getPlan(room) {
    if (!room || !room.memory) return null;
    const plan = room.memory[PLAN_MEMORY_KEY];
    return isPlanDocValid(plan) ? plan : null;
}

/**
 * Pack {x,y}[] as Screeps-common x + y*50 integers (matches planExtensions).
 * @param {{x:number,y:number}[]} tiles
 */
function packTiles(tiles) {
    if (!tiles || !tiles.length) return [];
    return tiles.map(p => p.x + p.y * 50);
}

/**
 * @param {number[]} packed
 * @returns {{x:number,y:number}[]}
 */
function unpackTiles(packed) {
    if (!packed || !packed.length) return [];
    return packed.map(n => ({x: n % 50, y: Math.floor(n / 50)}));
}

function setLayerPacked(layer, packed, rev, access) {
    layer.packed = packed && packed.length ? packed.slice() : (packed && packed.length === 0 ? [] : null);
    layer.rev = typeof rev === 'number' ? rev : 0;
    if (access !== undefined) layer.access = access;
}

// ---------------------------------------------------------------------------
// Authoritative anchor readers (Chunk 8) — plan first, legacy fallback
// ---------------------------------------------------------------------------

/**
 * @param {Room} room
 * @returns {{x:number,y:number}|null}
 */
function getHub(room) {
    if (!room || !room.memory) return null;
    const plan = getPlan(room);
    if (plan && isValidHub(plan.anchors.hub)) return cloneHub(plan.anchors.hub);
    return cloneHub(room.memory.bunkerHub);
}

/** @param {Room} room @returns {boolean} */
function hasHub(room) {
    return !!getHub(room);
}

/**
 * @param {Room} room
 * @returns {{x:number,y:number}[]}
 */
function getTowerHubs(room) {
    if (!room || !room.memory) return [];
    const plan = getPlan(room);
    if (plan && plan.anchors.towers && plan.anchors.towers.length) {
        return cloneTowers(plan.anchors.towers);
    }
    // getPlan() rejects invalid docs; Memory still has anchors.towers.
    const raw = room.memory.plan && room.memory.plan.anchors && room.memory.plan.anchors.towers;
    if (raw && raw.length) return cloneTowers(raw);
    return cloneTowers(room.memory.towerHubs);
}

function inferLabCapRole(room, hub, partial) {
    const plan = room && getPlan(room);
    const anchors = plan && plan.anchors;
    let cap = anchors && anchors.labCap != null ? (anchors.labCap | 0) : null;
    let role = anchors && (anchors.labRole === 'boost' || anchors.labRole === 'cook')
        ? anchors.labRole : null;
    // A partial hub is a cook stamp still growing toward 10, whatever its
    // padded tile count (plans written before labCap existed carry <10 tiles).
    if (cap == null && partial) {
        cap = 10;
        if (role == null) role = 'cook';
    }
    if (cap == null) {
        const cache = room && room.memory && room.memory.labClusterCache;
        if (cache && cache.tiles && cache.tiles.length) cap = cache.tiles.length | 0;
    }
    if (role == null && cap != null && cap < 10) role = 'boost';
    if (role == null && hub && !partial) role = 'cook';
    if (cap == null && role === 'cook') cap = 10;
    if (cap == null && role === 'boost') cap = 4;
    return {cap: cap, role: role};
}

/**
 * @param {Room} room
 * @returns {{hub:{x:number,y:number}|null, partial:boolean, cap:number|null, role:string|null}}
 */
function getLabHub(room) {
    if (!room || !room.memory) return {hub: null, partial: false, cap: null, role: null};
    const plan = getPlan(room);
    if (plan && isValidHub(plan.anchors.lab)) {
        const hub = cloneHub(plan.anchors.lab);
        const partial = !!plan.anchors.labPartial;
        const meta = inferLabCapRole(room, hub, partial);
        return {hub: hub, partial: partial, cap: meta.cap, role: meta.role};
    }
    const hub = cloneHub(room.memory.labHub);
    const partial = !!room.memory.labHubPartial;
    const meta = inferLabCapRole(room, hub, partial);
    return {hub: hub, partial: partial, cap: meta.cap, role: meta.role};
}

/**
 * Layout mode from plan, else legacy dynamicLayout flag.
 * @param {Room} room
 * @returns {'bunker'|'dynamic'|'fastfill'}
 */
function getPlanMode(room) {
    const plan = getPlan(room);
    if (plan && (plan.mode === 'bunker' || plan.mode === 'dynamic' || plan.mode === 'fastfill')) {
        return plan.mode;
    }
    if (room && room.memory && room.memory.dynamicLayout) return 'dynamic';
    return 'bunker';
}

function planHasPackedTiles(plan) {
    if (!plan || !plan.layers) return false;
    const layers = plan.layers;
    for (const name in layers) {
        const packed = layers[name] && layers[name].packed;
        if (packed && packed.length) return true;
    }
    return false;
}

/**
 * A real layout choice, not the empty bunker doc ensurePlan writes before
 * the first hub search. Fastfill may still be selected on that bootstrap doc.
 */
function planIsCommittedLayout(plan) {
    if (!plan || typeof plan !== 'object') return false;
    if (plan.mode === 'fastfill' || plan.mode === 'dynamic') return true;
    if (isValidHub(plan.anchors && plan.anchors.hub)) return true;
    if (planHasPackedTiles(plan)) return true;
    return false;
}

function roomForcedFastfill(room) {
    return !!(room && room.memory && room.memory.forceFastfill);
}

function wipePackedLayoutLayers(plan) {
    if (!plan || !plan.layers) return plan;
    for (let i = 0; i < LAYER_NAMES.length; i++) {
        const layer = plan.layers[LAYER_NAMES[i]];
        if (!layer) continue;
        layer.packed = null;
        layer.rev = (layer.rev || 0) + 1;
        layer.access = null;
        layer.extra = null;
    }
    return plan;
}

function applyFastfillConvert(room, hub) {
    if (!room || !room.memory || !isValidHub(hub)) return null;
    room.memory.forceFastfill = true;
    delete room.memory.dynamicLayout;
    let plan = getPlan(room);
    if (!plan) {
        plan = createEmptyPlan({mode: 'fastfill'});
        room.memory[PLAN_MEMORY_KEY] = plan;
    }
    plan.mode = 'fastfill';
    plan.anchors.hub = {x: hub.x, y: hub.y};
    let seats;
    let buffers;
    try {
        const templates = require('planTemplates');
        const rot = plan.anchors.fastfillRot;
        templates.applyFastfillAnchors(plan, hub, rot);
        seats = plan.anchors.seats;
        buffers = plan.anchors.buffers;
    } catch (e) {
        const templates = require('planTemplates');
        const geom = templates.geomFor(0);
        seats = geom.seats.map(o => ({x: hub.x + o.x, y: hub.y + o.y}));
        buffers = geom.buffers.map(o => ({
            x: hub.x + o.x, y: hub.y + o.y, structureType: o.structureType,
        }));
        plan.anchors.seats = seats;
        plan.anchors.buffers = buffers;
    }
    plan.meta.authority = 'plan';
    wipePackedLayoutLayers(plan);
    try {
        syncToLegacy(room, plan);
    } catch (e) { /* optional at convert time */ }
    return plan;
}

function chebyPos(a, b) {
    if (!a || !b || a.x == null || b.x == null) return 99;
    return Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));
}

function isControllerAreaKeep(room, obj) {
    if (!obj || (obj.structureType !== STRUCTURE_CONTAINER && obj.structureType !== 'container')) return false;
    const ctrl = room && room.controller && room.controller.pos;
    if (!ctrl) return false;
    return chebyPos(obj.pos, ctrl) <= 2;
}

function hasOnPlanCore(room, structureType) {
    const hub = getHub(room);
    if (!hub) return false;
    let isOn = null;
    let rot = 0;
    let variant = 0;
    try {
        const templates = require('planTemplates');
        isOn = templates.isOnFastfillStamp;
        rot = templates.fastfillRotationOf(room);
        variant = templates.fastfillVariantOf(room);
    } catch (e) {
        return false;
    }
    if (structureType === STRUCTURE_SPAWN || structureType === 'spawn') {
        const spawns = room.spawns || [];
        for (let i = 0; i < spawns.length; i++) {
            if (spawns[i] && isOn(hub, spawns[i].pos, STRUCTURE_SPAWN || 'spawn', rot, variant)) return true;
        }
        const sites = room.constructionSites || [];
        for (let i = 0; i < sites.length; i++) {
            const s = sites[i];
            if (s && (s.structureType === STRUCTURE_SPAWN || s.structureType === 'spawn')
                && isOn(hub, s.pos, STRUCTURE_SPAWN || 'spawn', rot, variant)) return true;
        }
        return false;
    }
    if (structureType === STRUCTURE_STORAGE || structureType === 'storage') {
        const storage = room.storage;
        return !!(storage && isOn(hub, storage.pos, STRUCTURE_STORAGE || 'storage', rot, variant));
    }
    if (structureType === STRUCTURE_TERMINAL || structureType === 'terminal') {
        const terminal = room.terminal;
        return !!(terminal && isOn(hub, terminal.pos, STRUCTURE_TERMINAL || 'terminal', rot, variant));
    }
    return false;
}

/**
 * During a force-fastfill rebuild, do not destroy the last spawn, the storage,
 * the terminal, or the controller container until a stamp replacement exists.
 * `fastfill-replace` is the staged swap that places the new tile next.
 */
function shouldKeepEconomyAnchor(room, obj, reason) {
    if (!room || !obj || !room.memory) return false;
    if (rebuildActive(room) && obj.my !== false) {
        const t = obj.structureType;
        if (t === STRUCTURE_SPAWN || t === 'spawn' || t === STRUCTURE_STORAGE || t === 'storage'
            || t === STRUCTURE_TERMINAL || t === 'terminal' || t === STRUCTURE_TOWER || t === 'tower'
            || REBUILD_SPECIALS.indexOf(t) !== -1) {
            // Every reason goes through the gate, fastfill-replace included.
            // Towers are charged where the removal is granted (planRoads
            // mayRemoveBuilt), not here, so a refused removal costs nothing.
            const isTower = t === STRUCTURE_TOWER || t === 'tower';
            return !rebuildGate(room, obj, reason, isTower ? {dry: true} : undefined).ok;
        }
    }
    if (!room.memory.forceFastfill) return false;
    if (reason === 'fastfill-replace') return false;
    const type = obj.structureType;
    if (type === STRUCTURE_SPAWN || type === 'spawn') {
        if (hasOnPlanCore(room, STRUCTURE_SPAWN || 'spawn')) return false;
        return true;
    }
    if (type === STRUCTURE_STORAGE || type === 'storage') {
        if (hasOnPlanCore(room, STRUCTURE_STORAGE || 'storage')) return false;
        return true;
    }
    if (type === STRUCTURE_TERMINAL || type === 'terminal') {
        if (hasOnPlanCore(room, STRUCTURE_TERMINAL || 'terminal')) return false;
        return true;
    }
    if (type === STRUCTURE_CONTAINER || type === 'container') {
        if (reason === 'controller-container' || reason === 'container-dup' || reason === 'source-link') return false;
        if (!isControllerAreaKeep(room, obj)) return false;
        const containers = room.containers || room.structures || [];
        let others = 0;
        for (let i = 0; i < containers.length; i++) {
            const c = containers[i];
            if (!c || c === obj || (obj.id && c.id === obj.id)) continue;
            if ((c.structureType === STRUCTURE_CONTAINER || c.structureType === 'container')
                && isControllerAreaKeep(room, c)) others++;
        }
        return others === 0;
    }
    return false;
}

// ── Staged rebuild (room.memory.rebuild) ────────────────────────────────────
// A staged rebuild moves a live room onto a new plan one safe step at a time.
// rebuildGate is the single decision: nothing the room needs to keep running
// comes down before its replacement is built.
const REBUILD_RETIRE_WINDOW = 50;   // ticks
const REBUILD_RETIRE_EXT_MAX = 6;   // off-plan extensions retired per window
const REBUILD_EXT_KEEP_FRAC = 0.6;  // built extensions kept vs. rebuild start
const REBUILD_TOWER_KEEP = 5;       // towers kept (or all, if fewer) until replaced; at a cap the swap itself costs one
const REBUILD_LAB_MAX = 2;          // off-plan labs retired per window
const REBUILD_LAB_RESIDUE = 100;    // per-mineral amount a lab may still hold (module.evacuate RESOURCE_MIN)

function rebuildActive(room) {
    return !!(room && room.memory && room.memory.rebuild && room.memory.rebuild.on);
}

function startRebuild(room, info) {
    if (!room || !room.memory) return null;
    const i = info || {};
    const cnt = (list) => (list && list.length) || 0;
    room.memory.rebuild = {
        on: 1,
        mode: i.mode || 'fastfill',
        at: typeof Game !== 'undefined' ? Game.time : 0,
        hub: i.hub ? {x: i.hub.x, y: i.hub.y} : null,
        variant: i.variant,
        rot: i.rot,
        stampExt: i.stampExt,
        ext0: cnt(room.extensions),
        towers0: cnt(room.towers),
        spawns0: cnt(room.spawns),
        win: 0,
        winN: 0,
    };
    // Sites the old layout left behind fill the per-room cap; cancel them now
    // (the rebuild beat repeats this once the new plan is known).
    try {
        room.memory.rebuild.swept = sweepOffPlanSites(room);
    } catch (e) { /* optional */
    }
    return room.memory.rebuild;
}

function endRebuild(room) {
    if (room && room.memory && room.memory.rebuild) room.memory.rebuild.on = 0;
    try {
        if (room && room.memory && room.memory.dynamicLayout) require('planAnchors').restampTowerSealKey(room);
    } catch (e) { /* optional */ }
}

function packedHas(room, layer, pos) {
    const packed = getLayerPacked(room, layer);
    if (!packed || !packed.length) return null;
    const n = pos.y * 50 + pos.x;
    for (let i = 0; i < packed.length; i++) if (packed[i] === n) return true;
    return false;
}

/**
 * Non-fastfill plans (dynamic, bunker). Core types from the room's core
 * stamp; towers from the committed tower anchors; extensions from the
 * extension layer. null while that part of the plan is not computed yet.
 */
function rebuildOnPlanCore(room, hub, type, pos) {
    if (type === STRUCTURE_TOWER || type === 'tower') {
        const towers = getTowerHubs(room);
        if (!towers.length) return null;
        for (let i = 0; i < towers.length; i++) {
            if (towers[i].x === pos.x && towers[i].y === pos.y) return true;
        }
        return false;
    }
    if (type === STRUCTURE_EXTENSION || type === 'extension') {
        return packedHas(room, 'extensions', pos);
    }
    if (type === STRUCTURE_LAB || type === 'lab') {
        const plan = getPlan(room);
        const lab = plan && plan.anchors && plan.anchors.lab;
        if (!lab) return null;
        try {
            const tiles = require('planAnchors').labPlacementTiles(room, lab);
            for (let i = 0; i < tiles.length; i++) {
                if (tiles[i].x === pos.x && tiles[i].y === pos.y) return true;
            }
            return false;
        } catch (e) {
            return null;
        }
    }
    // Links belong to hub/source/controller plans this check does not model.
    if (type === STRUCTURE_LINK || type === 'link') return null;
    let tpl = null;
    try {
        tpl = require('planTemplates').stampForRoom(room);
    } catch (e) {
        return null;
    }
    if (!tpl) return null;
    let listed = false;
    for (let i = 0; i < tpl.length; i++) {
        const entry = tpl[i];
        if (!entry || entry.structureType !== type) continue;
        listed = true;
        const list = entry.pos || [];
        for (let p = 0; p < list.length; p++) {
            if (hub.x + list[p].x === pos.x && hub.y + list[p].y === pos.y) return true;
        }
    }
    if (listed) return false;
    // A dynamic core does not stamp every type; specials sit on their layer.
    return packedHas(room, 'specials', pos);
}

// Types the fastfill core stamp does not hold on its own: the lab anchor, the
// specials layer or the core stamp answer for them (rebuildOnPlanCore).
const FASTFILL_PLAN_SPECIALS = {lab: 1, factory: 1, powerSpawn: 1, nuker: 1, observer: 1};

/**
 * Fastfill verdict for labs and specials. true when any authoritative plan
 * source holds the tile, otherwise false from the stamp (never null, so
 * rebuildGate* cannot hold forever as 'plan-unknown').
 */
function rebuildOnPlanFastfillSpecial(room, hub, type, pos, t, rot, variant) {
    if (rebuildOnPlanCore(room, hub, type, pos) === true) return true;
    return !!t.isOnFastfillStamp(hub, pos, type, rot, variant);
}

function rebuildOnPlan(room, type, pos) {
    if (!room || !pos) return null;
    const hub = getHub(room);
    if (!hub) return null;
    if (getPlanMode(room) !== 'fastfill') return rebuildOnPlanCore(room, hub, type, pos);
    try {
        const t = require('planTemplates');
        const rot = t.fastfillRotationOf(room);
        const variant = t.fastfillVariantOf(room);
        if (type === STRUCTURE_TOWER || type === 'tower') {
            // Stamp towers carry no structureType in the geometry.
            const towers = t.geomFor(rot, variant).towers || [];
            for (let i = 0; i < towers.length; i++) {
                if (hub.x + towers[i].x === pos.x && hub.y + towers[i].y === pos.y) return true;
            }
            return false;
        }
        if (type === STRUCTURE_EXTENSION || type === 'extension') {
            // Stamp extension tiles plus whatever the extension layer planned
            // outside the stamp (backfill).
            const key = hub.x + ',' + hub.y + ',' + rot + ',' + variant + ',' + Game.time;
            let set = room._rbExtKeep && room._rbExtKeep.key === key ? room._rbExtKeep.set : null;
            if (!set) {
                set = new Set();
                const tiles = t.fastfillExtensionTiles(hub.x, hub.y, null, rot, Game.map.getRoomTerrain(room.name), variant) || [];
                for (let i = 0; i < tiles.length; i++) set.add(tiles[i].x + ',' + tiles[i].y);
                const packed = getLayerPacked(room, 'extensions') || [];
                for (let i = 0; i < packed.length; i++) set.add((packed[i] % 50) + ',' + Math.floor(packed[i] / 50));
                room._rbExtKeep = {key, set};
            }
            return set.has(pos.x + ',' + pos.y);
        }
        // Labs and specials are placed by the lab anchor / specials layer /
        // core stamp, not only by the fastfill core stamp. Answer true when
        // any authoritative plan source holds this tile; otherwise false
        // (the stamp answered), not null, or rebuildGate* holds forever
        // as 'plan-unknown'. A throw still falls to the outer catch -> null.
        if (FASTFILL_PLAN_SPECIALS[type]) {
            return rebuildOnPlanFastfillSpecial(room, hub, type, pos, t, rot, variant);
        }
        return !!t.isOnFastfillStamp(hub, pos, type, rot, variant);
    } catch (e) {
        return null;
    }
}

const REBUILD_DEMOLISH_RESIDUE = 2000; // module.evacuate.DEMOLISH_RESIDUE

function evacuateModule() {
    try {
        return require('module.evacuate');
    } catch (e) {
        return null;
    }
}

function storeUsed(obj) {
    const st = obj && obj.store;
    if (!st) return 0;
    if (typeof st.getUsedCapacity === 'function') return st.getUsedCapacity() || 0;
    let n = 0;
    for (const k in st) {
        if (typeof st[k] === 'number') n += st[k];
    }
    return n;
}

function builtList(list, exclude) {
    const out = [];
    for (let i = 0; i < (list || []).length; i++) {
        const o = list[i];
        if (!o || !o.pos || o === exclude || (exclude && exclude.id && o.id === exclude.id)) continue;
        if (o.my === false) continue;
        out.push(o);
    }
    return out;
}

function sameObj(a, b) {
    return a === b || !!(a && b && a.id && a.id === b.id);
}

/**
 * Safety gate for taking an existing structure down during a staged rebuild.
 * Returns {ok, why}. With opts.dry the retire-rate window is not charged.
 *  - spawn: only an off-plan spawn, only while another BUILT, active spawn
 *    that is on the new plan exists (a spawn site never counts).
 *  - storage/terminal: only off-plan, only when the store is empty.
 *  - tower: only off-plan, and not below min(start towers, 2) built towers
 *    while at least one built tower is on the new plan.
 *  - rampart: never during a rebuild (the seal stays up).
 *  - extension: only off-plan, keeping 60% of the start-of-rebuild count
 *    built, at most 6 per 50 ticks.
 * Unknown on-plan status (non-fastfill mode) denies: no guessing.
 */
function rebuildGate(room, obj, reason, opts) {
    if (!rebuildActive(room)) return {ok: true, why: 'no-rebuild'};
    const type = obj && (obj.structureType || obj.type);
    if (type === STRUCTURE_RAMPART || type === 'rampart' || type === STRUCTURE_WALL || type === 'constructedWall') {
        if (reason === 'hostile') return {ok: true, why: 'hostile'};
        return rebuildBarrierGate(room, obj);
    }
    if (REBUILD_SPECIALS.indexOf(type) !== -1) return rebuildGateSpecial(room, obj, type, opts);
    if (type === STRUCTURE_LAB || type === 'lab') return rebuildGateLab(room, obj, reason, opts);
    const watched = type === STRUCTURE_SPAWN || type === 'spawn'
        || type === STRUCTURE_STORAGE || type === 'storage'
        || type === STRUCTURE_TERMINAL || type === 'terminal'
        || type === STRUCTURE_TOWER || type === 'tower'
        || type === STRUCTURE_EXTENSION || type === 'extension';
    if (!watched) return {ok: true, why: 'unwatched'};
    const onPlan = rebuildOnPlan(room, type, obj.pos);
    if (onPlan === null) return {ok: false, why: 'plan-unknown'};
    if (onPlan) return {ok: false, why: 'on-plan'};
    const rb = room.memory.rebuild;
    if (type === STRUCTURE_SPAWN || type === 'spawn') {
        const others = builtList(room.spawns, obj);
        let ready = 0;
        for (let i = 0; i < others.length; i++) {
            const active = typeof others[i].isActive === 'function' ? others[i].isActive() : true;
            if (active && rebuildOnPlan(room, 'spawn', others[i].pos)) ready++;
        }
        if (ready) return {ok: true, why: 'replaced'};
        // At the controller cap no on-plan spawn can be built until a slot
        // frees: retire one off-plan spawn while another built working spawn
        // stays up. Below RCL7 (cap 1) that never holds, so the room waits.
        if (rebuildCapSwapOk(room, 'spawn', obj, others)) return {ok: true, why: 'cap-swap'};
        return {ok: false, why: 'no-built-replacement-spawn'};
    }
    if (type === STRUCTURE_STORAGE || type === 'storage' || type === STRUCTURE_TERMINAL || type === 'terminal') {
        // Stock leaves first. module.evacuate owns that: above its residue it
        // starts a 'rebuild' evacuation (keep 0) and refuses until the
        // structure is dust; allowDemolish overrides. Without the module the
        // gate itself requires an empty store.
        if (!rebuildExtensionsDone(room)) return {ok: false, why: 'extensions-first'};
        if ((type === STRUCTURE_STORAGE || type === 'storage') && !rebuildCoreBuilt(room, STRUCTURE_TERMINAL)) {
            return {ok: false, why: 'terminal-first'};
        }
        const used = storeUsed(obj);
        const ev = evacuateModule();
        if (ev && typeof ev.rebuildMayDemolish === 'function') {
            const em = room.memory.evacuate;
            if (used <= REBUILD_DEMOLISH_RESIDUE || (em && em.allowDemolish)) return {ok: true, why: 'drained'};
            // Stock above the residue: start the rebuild evacuation (the hook
            // does it) and hold. The hook alone would release a room that
            // cannot evacuate (no terminal); the gate keeps the stock unless
            // allowDemolish says it may go.
            if (!(opts && opts.dry)) ev.rebuildMayDemolish(room, obj);
            return {ok: false, why: 'evacuating'};
        }
        return used > 0 ? {ok: false, why: 'not-empty'} : {ok: true, why: 'empty'};
    }
    if (type === STRUCTURE_TOWER || type === 'tower') {
        const others = builtList(room.towers, obj);
        let ready = 0;
        for (let i = 0; i < others.length; i++) {
            if (rebuildOnPlan(room, 'tower', others[i].pos)) ready++;
        }
        // The floor is 5 of 6 (all, if fewer). At the controller cap a swap
        // has to take one down before its replacement can be placed, so the
        // floor never asks for more than cap-1 there.
        const towerCap = controllerCap(room, 'tower');
        const keep = Math.min(rb.towers0 || 0, REBUILD_TOWER_KEEP, towerCap > 0 ? Math.max(1, towerCap - 1) : Infinity);
        // Removals earlier in this same tick still show in room.towers, so
        // they are counted off here (several off-plan towers go in one pass).
        const nowT = typeof Game !== 'undefined' ? Game.time : 0;
        const goneNow = rb.twT === nowT ? (rb.twN || 0) : 0;
        if (others.length - goneNow < keep) return {ok: false, why: ready ? 'tower-floor' : 'no-built-replacement-tower'};
        let verdict = null;
        if (ready) verdict = {ok: true, why: 'replaced'};
        else if (rebuildCapSwapOk(room, 'tower', obj, others)) verdict = {ok: true, why: 'cap-swap'};
        if (!verdict) return {ok: false, why: 'no-built-replacement-tower'};
        return verdict;
    }
    // extension
    const exts = builtList(room.extensions, obj);
    const floor = Math.ceil((rb.ext0 || 0) * REBUILD_EXT_KEEP_FRAC);
    if (exts.length < floor) return {ok: false, why: 'ext-floor'};
    const now = typeof Game !== 'undefined' ? Game.time : 0;
    let used = rb.winN || 0;
    if (!rb.win || now - rb.win >= REBUILD_RETIRE_WINDOW) {
        used = 0;
        if (!(opts && opts.dry)) {
            rb.win = now;
            rb.winN = 0;
        }
    }
    if (used >= REBUILD_RETIRE_EXT_MAX) return {ok: false, why: 'rate'};
    if (!(opts && opts.dry)) rb.winN = used + 1;
    return {ok: true, why: 'bounded'};
}

/**
 * Barriers during a staged rebuild: once the new seal is planned, barriers that
 * are strays of it (not on the seal, not covering a structure, not a
 * walkway/trap/pad) retire right away, never with hostiles in the room. Seal
 * tiles and kept barriers stay. The new seal itself is built last (see
 * rebuildPhaseHold), so nothing waits on it to retire strays.
 */
function rebuildBarrierGate(room, obj) {
    let geom = null;
    try {
        geom = require('planGeomRamparts');
    } catch (e) {
        return {ok: false, why: 'seal-held'};
    }
    if (!geom.rebuildSealState || !geom.isRemovableStrayBarrier) return {ok: false, why: 'seal-held'};
    let st = null;
    try {
        st = geom.rebuildSealState(room);
    } catch (e) {
        return {ok: false, why: 'seal-held'};
    }
    if (!st.spots) return {ok: false, why: 'seal-unplanned'};
    if (st.set.has(obj.pos.x + ',' + obj.pos.y)) return {ok: false, why: 'on-seal'};
    if (hostilesPresent(room)) return {ok: false, why: 'hostiles'};
    let stray = false;
    try {
        stray = geom.isRemovableStrayBarrier(obj.pos, room, st.set);
    } catch (e) {
        stray = false;
    }
    return stray ? {ok: true, why: 'old-seal'} : {ok: false, why: 'kept-barrier'};
}

/** Site types whose place on the new plan rebuildOnPlan can answer. */
// Every type listed here has an authoritative answer in rebuildOnPlan for both
// fastfill and non-fastfill plans (stamp, tower/extension layers, lab anchor,
// specials layer). Do not add a type without that answer: null would be read
// as "not off plan" and a stray site would never be cancelled.
const REBUILD_SITE_TYPES = {spawn: 1, tower: 1, extension: 1, storage: 1, terminal: 1, lab: 1, factory: 1, powerSpawn: 1, nuker: 1, observer: 1};

/**
 * A construction site for a structure the new plan does not hold. Only while a
 * rebuild runs. Unknown plan status (null) is never off-plan: no guessing.
 */
function rebuildOffPlanSite(room, site) {
    if (!rebuildActive(room) || !site || !site.pos) return false;
    const type = site.structureType;
    // One site rule for both modes: a stray lab/factory/powerSpawn site
    // recreated off plan would refill the cap the retirement just freed.
    if (!REBUILD_SITE_TYPES[type]) return false;
    return rebuildOnPlan(room, type, site.pos) === false;
}

/**
 * Rebuild start: cancel sites the old layout left behind (off-plan structures
 * and stray barriers of the new seal). They fill the per-room site cap, so the
 * new layout's sites could never be placed. Returns the number removed.
 */
function sweepOffPlanSites(room) {
    if (!rebuildActive(room) || !room.constructionSites || !room.constructionSites.length) return 0;
    let geom = null;
    let st = null;
    try {
        geom = require('planGeomRamparts');
        st = geom.rebuildSealState(room);
    } catch (e) {
        geom = null;
    }
    const hostile = hostilesPresent(room);
    let n = 0;
    const sites = room.constructionSites.slice();
    for (let i = 0; i < sites.length; i++) {
        const s = sites[i];
        if (!s || !s.pos || s.my === false) continue;
        let off = rebuildOffPlanSite(room, s);
        if (!off && !hostile && geom && st && st.spots
            && (s.structureType === STRUCTURE_RAMPART || s.structureType === STRUCTURE_WALL)) {
            try {
                off = geom.isRemovableStrayBarrier(s.pos, room, st.set);
            } catch (e) {
                off = false;
            }
        }
        if (!off) continue;
        try {
            if (s.remove() === (typeof OK !== 'undefined' ? OK : 0)) n++;
        } catch (e) { /* ignore */ }
    }
    if (n) {
        try {
            require('planUtils').invalidateRoomConstructionSiteCache(room);
        } catch (e) { /* optional */ }
        if (room._invalidateStructureCaches) room._invalidateStructureCaches();
    }
    return n;
}

function rebuildOffPlanBuilt(room, list) {
    let n = 0;
    for (let i = 0; i < (list || []).length; i++) {
        if (list[i] && list[i].pos && rebuildOnPlan(room, 'extension', list[i].pos) === false) n++;
    }
    return n;
}

/** Every planned extension is built or sited and no off-plan one is left. */
function rebuildExtensionsDone(room) {
    try {
        if (require('planGeomExtensions').getExtensionDeficit(room) > 0) return false;
    } catch (e) {
        return true;
    }
    return rebuildOffPlanBuilt(room, room.extensions) === 0;
}

/** Storage / terminal stand on the new plan (or this RCL has none). */
function rebuildCoreBuilt(room, type) {
    if (!controllerCap(room, type)) return true;
    const obj = type === STRUCTURE_STORAGE ? room.storage : room.terminal;
    return !!(obj && rebuildOnPlan(room, type, obj.pos) !== false);
}

/**
 * Phase order of a staged rebuild: purge (strays, off-plan sites), spawns and
 * towers, extensions, terminal, storage last, then the new seal, then specials
 * and labs. Returns why a layer waits, or null when it may place. what is
 * 'terminal', 'storage', 'ramparts' (the new seal) or 'specials' (specials and
 * labs). Hostiles lift the seal hold so a fight is never run without walls.
 */
function rebuildPhaseHold(room, what) {
    if (!rebuildActive(room)) return null;
    if (what === 'terminal' || what === 'storage') {
        if (!rebuildExtensionsDone(room)) return 'extensions';
        if (what === 'storage' && !rebuildCoreBuilt(room, STRUCTURE_TERMINAL)) return 'terminal';
        return null;
    }
    if (what === 'ramparts') {
        if (hostilesPresent(room)) return null;
        if (!rebuildCoreBuilt(room, STRUCTURE_TERMINAL) || !rebuildCoreBuilt(room, STRUCTURE_STORAGE)) return 'core';
        return null;
    }
    if (what === 'specials') return 'rebuild';
    return null;
}

/**
 * Specials a staged rebuild moves; one of each, so the old one goes first.
 * Only these count toward rebuildStatus().remaining and are retired through
 * rebuildGate. Nuker and observer are deliberately not listed: their gate is
 * 'unwatched', so they never hold a rebuild open.
 */
const REBUILD_SPECIALS = ['factory', 'powerSpawn'];

function labMineralsHeld(lab) {
    const st = lab && lab.store;
    if (!st) return 0;
    let most = 0;
    for (const k in st) {
        if (k === 'energy' || typeof st[k] !== 'number') continue;
        if (st[k] > most) most = st[k];
    }
    return most;
}

/** A lab that is mid reaction or serving a boost claim is not free to move. */
function labOnDuty(room, lab) {
    const mem = lab && lab.memory;
    if (mem && mem.neededBoost) {
        try {
            if (require('module.boostClaim').isLocked(mem, room.name)) return 'boost-duty';
        } catch (e) {
            return 'boost-duty';
        }
    }
    if (room.memory.producingBoost && !room.memory.evacuate && (lab.cooldown | 0) > 0) return 'reaction-duty';
    return null;
}

/**
 * Labs (dynamic / bunker rebuilds). An off-plan lab may go when:
 *  - the new lab pack is planned and the new seal is fully built;
 *  - it holds no mineral above the residue (a rebuild evacuation moves it to
 *    the terminal/storage first; allowDemolish overrides) and is not on a
 *    reaction or boost duty, and no hostiles are in the room;
 *  - the new on-plan pack is built, or the room has a free lab slot that the
 *    new pack fills first, or (at the controller cap, where a whole new pack
 *    cannot stand beside the old one) no on-plan lab site is pending, so the
 *    pack migrates one lab at a time;
 *  - at most REBUILD_LAB_MAX per window.
 */
function rebuildGateLab(room, obj, reason, opts) {
    // Unified rule: fastfill labs retire through the same seal, duty,
    // evacuation and replacement-pack checks as dynamic labs. Exempting
    // fastfill left off-plan labs standing after the rebuild cleared.
    const onPlan = rebuildOnPlan(room, 'lab', obj.pos);
    if (onPlan === null) return {ok: false, why: 'plan-unknown'};
    if (onPlan) return {ok: false, why: 'on-plan'};
    if (hostilesPresent(room)) return {ok: false, why: 'hostiles'};
    try {
        const st = require('planGeomRamparts').rebuildSealState(room);
        if (!st.spots || !st.complete) return {ok: false, why: 'seal-held'};
    } catch (e) {
        return {ok: false, why: 'seal-held'};
    }
    const duty = labOnDuty(room, obj);
    if (duty) return {ok: false, why: duty};
    const em = room.memory.evacuate;
    if (labMineralsHeld(obj) >= REBUILD_LAB_RESIDUE && !(em && em.allowDemolish)) {
        const ev = evacuateModule();
        if (!em && ev && typeof ev.begin === 'function' && !(opts && opts.dry)) {
            try {
                ev.begin(room, {reason: 'rebuild'});
            } catch (e) { /* hold anyway */ }
        }
        return {ok: false, why: 'evacuating'};
    }
    const others = builtList(room.labs, obj);
    let packSize = 0;
    try {
        const plan = getPlan(room);
        packSize = require('planAnchors').labPlacementTiles(room, plan.anchors.lab).length;
    } catch (e) {
        return {ok: false, why: 'plan-unknown'};
    }
    let ready = 0;
    for (let i = 0; i < others.length; i++) {
        if (rebuildOnPlan(room, 'lab', others[i].pos)) ready++;
    }
    if (ready < packSize) {
        const cap = controllerCap(room, 'lab');
        if (cap > others.length + 1) return {ok: false, why: 'new-pack-pending'};
        const sites = room.constructionSites || [];
        for (let i = 0; i < sites.length; i++) {
            if (sites[i] && sites[i].structureType === STRUCTURE_LAB) return {ok: false, why: 'new-lab-site-pending'};
        }
    }
    const rb = room.memory.rebuild;
    const now = typeof Game !== 'undefined' ? Game.time : 0;
    let used = rb.winL || 0;
    if (!rb.winLAt || now - rb.winLAt >= REBUILD_RETIRE_WINDOW) {
        used = 0;
        if (!(opts && opts.dry)) {
            rb.winLAt = now;
            rb.winL = 0;
        }
    }
    if (used >= REBUILD_LAB_MAX) return {ok: false, why: 'rate'};
    if (!(opts && opts.dry)) rb.winL = used + 1;
    return {ok: true, why: 'bounded'};
}

/**
 * Factory / power spawn: off the committed specials plan, nothing above the
 * demolish residue inside, no hostiles. The new one is placed after the old
 * one is gone (controller cap 1), so the room loses it for one build.
 */
function rebuildGateSpecial(room, obj, type, opts) {
    // Unified rule: fastfill factory/powerSpawn retire through the same
    // on-plan and stock checks as dynamic specials. The specials pass
    // places the replacement once the cap slot frees.
    const onPlan = rebuildOnPlan(room, type, obj.pos);
    if (onPlan === null) return {ok: false, why: 'plan-unknown'};
    if (onPlan) return {ok: false, why: 'on-plan'};
    if (hostilesPresent(room)) return {ok: false, why: 'hostiles'};
    const used = storeUsed(obj);
    if (used > REBUILD_DEMOLISH_RESIDUE) {
        const em = room.memory.evacuate;
        if (!(em && em.allowDemolish)) return {ok: false, why: 'not-empty'};
    }
    return {ok: true, why: 'special-moved'};
}

function controllerCap(room, type) {
    const table = typeof CONTROLLER_STRUCTURES !== 'undefined' ? CONTROLLER_STRUCTURES[type] : null;
    const level = room && room.controller ? room.controller.level || 0 : 0;
    return table ? table[level] || 0 : 0;
}

function hostilesPresent(room) {
    if (typeof FIND_HOSTILE_CREEPS === 'undefined' || !room || typeof room.find !== 'function') return false;
    try {
        return (room.find(FIND_HOSTILE_CREEPS) || []).length > 0;
    } catch (e) {
        return false;
    }
}

/**
 * Cap swap: every slot is taken by built off-plan structures of this type, so
 * the on-plan one can never be placed. One goes when no on-plan site is
 * pending, no hostiles are in the room, at least one other built working one
 * stays, and the one leaving is not mid-spawn.
 */
function rebuildCapSwapOk(room, type, obj, others) {
    const cap = controllerCap(room, type);
    if (cap < 2 || others.length + 1 < cap) return false;
    if (hostilesPresent(room)) return false;
    if (type === 'spawn' && obj && obj.spawning) return false;
    let working = 0;
    for (let i = 0; i < others.length; i++) {
        const active = typeof others[i].isActive === 'function' ? others[i].isActive() : true;
        if (active) working++;
    }
    if (!working) return false;
    const sites = room.constructionSites || [];
    for (let i = 0; i < sites.length; i++) {
        if (sites[i] && sites[i].structureType === type) return false;
    }
    return true;
}

/** Off-plan leftovers and what is holding them, for the console. */
function rebuildStatus(room) {
    if (!room || !room.memory) return {error: 'no-room'};
    const rb = room.memory.rebuild;
    if (!rb) return {active: false};
    const out = {active: !!rb.on, mode: rb.mode, at: rb.at, hub: rb.hub, variant: rb.variant, stampExt: rb.stampExt};
    const groups = {
        spawn: room.spawns, storage: room.storage ? [room.storage] : [],
        terminal: room.terminal ? [room.terminal] : [], tower: room.towers, extension: room.extensions,
    };
    // One completion rule for both modes: labs and specials count toward
    // remaining in fastfill too, so finishRebuildIfDone cannot clear while
    // an off-plan lab/factory/powerSpawn still stands. Only the old-seal
    // stray-barrier accounting stays dynamic-only.
    {
        const structs = room.structures || [];
        if (getPlanMode(room) !== 'fastfill') {
            // old seal: barriers the new plan does not keep
            try {
                const geom = require('planGeomRamparts');
                const st = geom.rebuildSealState(room);
                if (st.spots) {
                    out.seal = {spots: st.spots, built: st.built, complete: st.complete};
                    groups.rampart = structs.filter((s) => s && s.pos
                        && (s.structureType === STRUCTURE_RAMPART || s.structureType === STRUCTURE_WALL)
                        && geom.isRemovableStrayBarrier(s.pos, room, st.set));
                }
            } catch (e) { /* optional */ }
        }
        for (let i = 0; i < REBUILD_SPECIALS.length; i++) {
            const t = REBUILD_SPECIALS[i];
            groups[t] = structs.filter((s) => s && s.structureType === t);
        }
        groups.lab = room.labs || [];
    }
    out.offPlan = {};
    out.onPlanBuilt = {};
    out.blocked = {};
    let remaining = 0;
    for (const type in groups) {
        const list = groups[type] || [];
        let off = 0;
        let on = 0;
        for (let i = 0; i < list.length; i++) {
            if (!list[i] || !list[i].pos) continue;
            const p = rebuildOnPlan(room, type, list[i].pos);
            if (p) on++;
            else {
                off++;
                if (!out.blocked[type]) {
                    const g = rebuildGate(room, list[i], 'fastfill-replace', {dry: true});
                    if (!g.ok) out.blocked[type] = g.why;
                }
            }
        }
        out.offPlan[type] = off;
        out.onPlanBuilt[type] = on;
        remaining += off;
    }
    out.remaining = remaining;
    const rcl = room.controller && room.controller.level;
    if (out.offPlan.spawn && rcl != null && rcl < 7 && (room.spawns || []).length >= 1
        && !out.onPlanBuilt.spawn) {
        out.blocked.spawnCap = 'RCL<7 allows one spawn: the off-plan spawn cannot be replaced while it stands';
    }
    return out;
}

/**
 * A tower removal was granted: count it for this tick. Removals earlier in
 * the same tick still show in room.towers, so the floor subtracts them.
 */
function rebuildChargeTower(room) {
    const rb = room && room.memory && room.memory.rebuild;
    if (!rb) return;
    const now = typeof Game !== 'undefined' ? Game.time : 0;
    rb.twN = (rb.twT === now ? (rb.twN || 0) : 0) + 1;
    rb.twT = now;
}

/** Close the rebuild once every watched off-plan structure is gone. */
function finishRebuildIfDone(room) {
    if (!rebuildActive(room)) return false;
    const st = rebuildStatus(room);
    if (st.remaining === 0 && (room.spawns || []).length) {
        endRebuild(room);
        return true;
    }
    return false;
}

/**
 * Built types that do not make a room a developed base. A single spawn is the
 * spawn-in collar; it must not push a bootstrap room off the fastfill default.
 */
const BOOTSTRAP_OK_TYPES = {
    spawn: 1, road: 1, rampart: 1, container: 1, wall: 1, constructedWall: 1,
};

function roomHasFastfillBlocker(room) {
    if (!room) return false;
    if (room.storage || room.terminal) return true;
    if (room.spawns && room.spawns.length > 1) return true;
    const structs = room.structures;
    if (structs && structs.length) {
        for (let i = 0; i < structs.length; i++) {
            const type = structs[i] && structs[i].structureType;
            if (!type) continue;
            if (type === 'storage' || type === 'terminal') return true;
            if (!BOOTSTRAP_OK_TYPES[type]) return true;
        }
    }
    return false;
}

/**
 * Fastfill is only for a room that has never been planned or built, unless
 * room.memory.forceFastfill is set (explicit staged rebuild).
 * An empty bootstrap plan (mode bunker, no hub, no packed layers) still qualifies.
 * Existing bunker/dynamic plans, bunkerHub, dynamicLayout, storage, terminal,
 * a second spawn, and any non-collar structure never qualify without that
 * flag. A lone spawn-in spawn does not freeze the room: fastfill is tried
 * first, then bunker, then dynamic.
 */
function roomEligibleForFastfill(room) {
    if (!room || !room.memory) return false;
    if (roomForcedFastfill(room)) return true;
    const mem = room.memory;
    if (isValidHub(mem.bunkerHub)) return false;
    if (mem.dynamicLayout) return false;
    if (roomHasFastfillBlocker(room)) return false;
    if (planIsCommittedLayout(mem.plan)) return false;
    return true;
}

/**
 * Mode to commit on a brand-new room. Frozen rooms keep their current mode
 * and are never moved to fastfill. Dual-square fastfill only; when both
 * squares cannot fit, skip bunker and use the dynamic extension layout.
 * @param {{fastfillFits?: boolean, bunkerFits?: boolean}} [fits]
 */
function selectFreshPlanMode(room, fits) {
    const flags = fits || {};
    if (!roomEligibleForFastfill(room)) {
        return {mode: getPlanMode(room), fresh: false, reason: 'frozen'};
    }
    if (flags.fastfillFits) return {mode: 'fastfill', fresh: true, reason: 'fastfill'};
    if (flags.bunkerFits) return {mode: 'bunker', fresh: true, reason: 'fallback-bunker'};
    return {mode: 'dynamic', fresh: true, reason: 'fallback-dynamic'};
}

/**
 * Packed layer tiles from plan first, then legacy dynamic packs where known (C3).
 * @param {Room} room
 * @param {string} layerName
 * @returns {number[]|null}
 */
function getLayerPacked(room, layerName) {
    const plan = getPlan(room);
    if (plan && plan.layers && plan.layers[layerName]
        && plan.layers[layerName].packed && plan.layers[layerName].packed.length) {
        // Prefer plan packs whose rev matches known layout version when present.
        const packed = plan.layers[layerName].packed;
        if (layerName === 'extensions' || layerName === 'corridors') {
            const rev = plan.layers[layerName].rev
                || (plan.meta && plan.meta.layoutVersions && plan.meta.layoutVersions.extensions);
            // If rev is missing, still return plan pack (authoritative after C3 writes).
            if (rev == null || rev > 0) return packed.slice();
        } else {
            return packed.slice();
        }
    }
    if (!room || !room.memory) return null;
    const mem = room.memory;
    if (layerName === 'extensions' && mem.dynamicExtensionsPacked) {
        return mem.dynamicExtensionsPacked.slice();
    }
    if (layerName === 'corridors' && mem.dynamicCorridorPacked) {
        return mem.dynamicCorridorPacked.slice();
    }
    if (layerName === 'specials' && mem.dynamicSpecialPacked) {
        return mem.dynamicSpecialPacked.slice();
    }
    return null;
}

/**
 * Push plan fields into legacy V1 keys where still needed.
 *
 * C5: anchors (hub / towers / lab) are NOT dual-written by default — plan is
 * sole authority; readers use getHub/getTowerHubs/getLabHub (legacy fallback).
 * Pass options.anchors === true only for disaster remigrate tools.
 *
 * Packed extension/corridor/special layers are plan-only. Leftover
 * dynamic* packs are imported once when the plan layer is empty.
 *
 * Does not delete legacy keys when plan field is empty (avoids wipe races).
 * @param {Room} room
 * @param {object} plan
 * @param {{anchors?: boolean}} [options]
 * @returns {object} plan
 */
function syncToLegacy(room, plan, options) {
    if (!room || !room.memory || !plan) return plan;
    const mem = room.memory;
    const opts = options || {};

    // C5: optional anchor mirror only (default off).
    if (opts.anchors) {
        if (isValidHub(plan.anchors.hub)) {
            mem.bunkerHub = cloneHub(plan.anchors.hub);
        }
        if (plan.anchors.towers && plan.anchors.towers.length) {
            mem.towerHubs = cloneTowers(plan.anchors.towers);
        }
        if (isValidHub(plan.anchors.lab)) {
            mem.labHub = cloneHub(plan.anchors.lab);
            if (plan.anchors.labPartial) mem.labHubPartial = true;
            else delete mem.labHubPartial;
            if (plan.anchors.labCap != null) mem.labCap = plan.anchors.labCap | 0;
            else delete mem.labCap;
            if (plan.anchors.labRole) mem.labRolePlan = plan.anchors.labRole;
            else delete mem.labRolePlan;
        }
    }

    let dirty = false;
    if (plan.mode === 'dynamic') {
        if (!mem.dynamicLayout) {
            mem.dynamicLayout = true;
            dirty = true;
        }
    } else if (mem.dynamicLayout) {
        // Bunker and fastfill are not the dynamic extension flood.
        delete mem.dynamicLayout;
        dirty = true;
    }

    if (plan.meta && plan.meta.layoutVersions && plan.meta.layoutVersions.towers != null) {
        if (assignIfChanged(mem, 'towerLayoutVersion', plan.meta.layoutVersions.towers)) dirty = true;
    }

    plan.meta = plan.meta || {};
    if (plan.meta.authority !== 'plan') {
        plan.meta.authority = 'plan';
        dirty = true;
    }
    // Stamp lastSyncTick only when something actually changed. Writing Game.time
    // every ensurePlan dirties room.memory.plan for the 2MB serialize.
    if (dirty) {
        const now = typeof Game !== 'undefined' ? Game.time : null;
        if (now != null) plan.meta.lastSyncTick = now;
    }
    return plan;
}

/**
 * V2 reconcile: fill empty plan fields from leftover legacy, then stamp plan authority.
 * Plan wins when both sides have a hub/towers/lab (authoritative).
 * C5: does not push anchors back into bunkerHub/towerHubs/labHub.
 * @param {Room} room
 * @param {object} plan
 * @returns {object} plan
 */
function reconcilePlanLegacy(room, plan) {
    if (!room || !room.memory || !plan) return plan;
    const mem = room.memory;

    // Fill plan gaps only from legacy (one-way upgrade path).
    if (!isValidHub(plan.anchors.hub) && isValidHub(mem.bunkerHub)) {
        plan.anchors.hub = cloneHub(mem.bunkerHub);
    }
    if (!(plan.anchors.towers && plan.anchors.towers.length) && mem.towerHubs && mem.towerHubs.length) {
        plan.anchors.towers = cloneTowers(mem.towerHubs);
    }
    if (!isValidHub(plan.anchors.lab) && isValidHub(mem.labHub)) {
        plan.anchors.lab = cloneHub(mem.labHub);
        plan.anchors.labPartial = !!mem.labHubPartial;
        if (plan.anchors.labCap == null && mem.labCap != null) plan.anchors.labCap = mem.labCap | 0;
        if (!plan.anchors.labRole && mem.labRolePlan) plan.anchors.labRole = mem.labRolePlan;
    }

    // Mode: prefer plan; if plan has no hub yet, adopt legacy dynamic flag.
    if (!isValidHub(plan.anchors.hub) && mem.dynamicLayout && plan.mode !== 'fastfill') {
        plan.mode = 'dynamic';
    } else if (plan.mode !== 'bunker' && plan.mode !== 'dynamic' && plan.mode !== 'fastfill') {
        plan.mode = mem.dynamicLayout ? 'dynamic' : 'bunker';
    }

    // Import packed layers only when plan layer empty.
    if (mem.dynamicExtensionsPacked
        && !(plan.layers.extensions.packed && plan.layers.extensions.packed.length)) {
        setLayerPacked(
            plan.layers.extensions,
            mem.dynamicExtensionsPacked,
            mem.dynamicExtensionsVersion || 0,
            {
                ok: mem.dynamicAccessOk,
                failed: mem.dynamicAccessFailed,
                skippedUnreachable: mem.dynamicAccessSkipped,
            }
        );
    }
    if (mem.dynamicCorridorPacked
        && !(plan.layers.corridors.packed && plan.layers.corridors.packed.length)) {
        setLayerPacked(
            plan.layers.corridors,
            mem.dynamicCorridorPacked,
            mem.dynamicExtensionsVersion || 0,
            null
        );
    }
    if (mem.dynamicSpecialPacked
        && !(plan.layers.specials.packed && plan.layers.specials.packed.length)) {
        setLayerPacked(
            plan.layers.specials,
            mem.dynamicSpecialPacked,
            mem.dynamicSpecialVersion || 0,
            null
        );
    }

    const nextLegacy = {
        extensionClearance: mem.extensionClearanceVersion,
        dynamicExtensions: mem.dynamicExtensionsVersion,
        dynamicSpecial: mem.dynamicSpecialVersion,
        towerLayout: mem.towerLayoutVersion,
    };
    const prevLegacy = plan.meta.legacyVersions;
    if (!prevLegacy
        || prevLegacy.extensionClearance !== nextLegacy.extensionClearance
        || prevLegacy.dynamicExtensions !== nextLegacy.dynamicExtensions
        || prevLegacy.dynamicSpecial !== nextLegacy.dynamicSpecial
        || prevLegacy.towerLayout !== nextLegacy.towerLayout) {
        plan.meta.legacyVersions = nextLegacy;
    }
    plan.meta.layoutVersions = plan.meta.layoutVersions || {};
    if (plan.meta.layoutVersions.extensions == null) {
        plan.meta.layoutVersions.extensions = mem.extensionClearanceVersion
            || mem.dynamicExtensionsVersion || 0;
    }
    if (plan.meta.layoutVersions.towers == null) {
        plan.meta.layoutVersions.towers = mem.towerLayoutVersion || 0;
    }

    absorbLegacySkip(plan, mem);
    return syncToLegacy(room, plan);
}

/**
 * Pull anchors + known packed layers from V1 memory keys into `plan`.
 * Overwrites plan fields from legacy (migrate / authority:'legacy' path).
 * Does not delete legacy keys.
 * @param {Room} room
 * @param {object} plan
 * @returns {object} plan
 */
function syncFromLegacy(room, plan) {
    const mem = room.memory;
    plan.mode = mem.dynamicLayout ? 'dynamic' : 'bunker';
    plan.anchors.hub = cloneHub(mem.bunkerHub);
    plan.anchors.towers = cloneTowers(mem.towerHubs);
    plan.anchors.lab = cloneHub(mem.labHub);
    plan.anchors.labPartial = !!mem.labHubPartial;
    if (mem.labCap != null) plan.anchors.labCap = mem.labCap | 0;
    if (mem.labRolePlan) plan.anchors.labRole = mem.labRolePlan;

    // Extensions / corridors / specials (dynamic layout packs)
    if (mem.dynamicExtensionsPacked) {
        setLayerPacked(
            plan.layers.extensions,
            mem.dynamicExtensionsPacked,
            mem.dynamicExtensionsVersion || 0,
            {
                ok: mem.dynamicAccessOk,
                failed: mem.dynamicAccessFailed,
                skippedUnreachable: mem.dynamicAccessSkipped,
            }
        );
    }
    if (mem.dynamicCorridorPacked) {
        setLayerPacked(
            plan.layers.corridors,
            mem.dynamicCorridorPacked,
            mem.dynamicExtensionsVersion || 0,
            null
        );
    }
    if (mem.dynamicSpecialPacked) {
        setLayerPacked(
            plan.layers.specials,
            mem.dynamicSpecialPacked,
            mem.dynamicSpecialVersion || 0,
            null
        );
    }

    plan.meta.legacyVersions = {
        extensionClearance: mem.extensionClearanceVersion,
        dynamicExtensions: mem.dynamicExtensionsVersion,
        dynamicSpecial: mem.dynamicSpecialVersion,
        towerLayout: mem.towerLayoutVersion,
    };
    plan.meta.layoutVersions = {
        extensions: mem.extensionClearanceVersion || mem.dynamicExtensionsVersion || 0,
        towers: mem.towerLayoutVersion || 0,
    };
    plan.meta.authority = 'legacy';
    plan.meta.lastSyncTick = typeof Game !== 'undefined' ? Game.time : plan.meta.lastSyncTick;

    // Surface recent V1 skip breadcrumbs into the failure ring (best-effort).
    absorbLegacySkip(plan, mem);

    return plan;
}

function absorbLegacySkip(plan, mem) {
    const tick = typeof Game !== 'undefined' ? Game.time : 0;
    if (mem.plannerSpawnBlocked && mem.plannerSpawnBlocked.tick) {
        pushFailure(plan, {
            code: mem.plannerSpawnBlocked.reason === 'no-hub' ? FailureCodes.NO_HUB : FailureCodes.NO_SPAWN_ANCHOR,
            layer: 'spawn',
            detail: mem.plannerSpawnBlocked,
            tick: mem.plannerSpawnBlocked.tick,
            source: 'legacy.plannerSpawnBlocked',
        }, tick);
    }
    if (mem.plannerExtensionSkip && mem.plannerExtensionSkip.tick) {
        pushFailure(plan, {
            code: FailureCodes.PLAN_EMPTY,
            layer: 'extensions',
            detail: mem.plannerExtensionSkip,
            tick: mem.plannerExtensionSkip.tick,
            source: 'legacy.plannerExtensionSkip',
        }, tick);
    }
    if (mem.plannerLastSiteError && mem.plannerLastSiteError.tick) {
        pushFailure(plan, {
            code: FailureCodes.TILE_BLOCKED,
            layer: mem.plannerLastSiteError.structureType || 'unknown',
            detail: mem.plannerLastSiteError,
            tick: mem.plannerLastSiteError.tick,
            source: 'legacy.plannerLastSiteError',
        }, tick);
    }
}

// Planner failure log lives on the heap (diagnostic only; ~240 KB of Memory
// across 41 rooms before). Keyed by the plan object; lost on global reset.
const FAILURES = typeof WeakMap === 'function' ? new WeakMap() : null;

function failuresOf(plan, create) {
    if (!plan || typeof plan !== 'object') return [];
    if (!FAILURES) {
        if (!plan.meta) plan.meta = {};
        if (!plan.meta.lastFailures && create) plan.meta.lastFailures = [];
        return plan.meta.lastFailures || [];
    }
    let list = FAILURES.get(plan);
    if (!list) {
        list = [];
        if (create) FAILURES.set(plan, list);
    }
    return list;
}

/**
 * Move plan.meta.lastFailures from Memory to the heap. The Memory key is
 * deleted only after the heap copy is verified equal.
 * @returns {number} entries moved (0 when nothing to do or not verified)
 */
function migrateFailures(plan) {
    if (!FAILURES || !plan || !plan.meta || plan.meta.lastFailures === undefined) return 0;
    const old = plan.meta.lastFailures;
    if (!Array.isArray(old)) {
        delete plan.meta.lastFailures;
        return 0;
    }
    const list = failuresOf(plan, true);
    for (let i = 0; i < old.length; i++) list.push(old[i]);
    while (list.length > MAX_FAILURES) list.shift();
    const tail = old.slice(-Math.min(old.length, list.length));
    let ok = FAILURES.get(plan) === list;
    for (let i = 0; ok && i < tail.length; i++) {
        if (list[list.length - tail.length + i] !== tail[i]) ok = false;
    }
    if (!ok) return 0;
    delete plan.meta.lastFailures;
    return old.length;
}

/**
 * @param {object} plan
 * @param {{code:string, layer?:string, detail?:*, tick?:number, source?:string}} entry
 * @param {number} [now]
 */
function pushFailure(plan, entry, now) {
    const tick = entry.tick != null ? entry.tick : (now || 0);
    // Dedupe identical code+layer+source within same tick
    const list = failuresOf(plan, true);
    for (let i = list.length - 1; i >= 0 && i >= list.length - 5; i--) {
        const prev = list[i];
        if (prev.tick === tick && prev.code === entry.code && prev.layer === entry.layer
            && prev.source === entry.source) {
            return;
        }
    }
    list.push({
        code: entry.code,
        layer: entry.layer || null,
        detail: entry.detail,
        tick,
        source: entry.source || null,
    });
    while (list.length > MAX_FAILURES) list.shift();
}

/**
 * Build a plan from legacy memory (or empty if none). Writes room.memory.plan.
 * Non-destructive to V1 keys.
 * @param {Room} room
 * @returns {object} plan
 */
function migrateFromLegacy(room) {
    if (!room || !storeReady(room)) return null;
    const mode = room.memory && room.memory.dynamicLayout ? 'dynamic' : 'bunker';
    const plan = createEmptyPlan({mode});
    syncFromLegacy(room, plan);
    plan.meta.migratedFrom = 'legacy-v1';
    plan.meta.migratedTick = typeof Game !== 'undefined' ? Game.time : 0;
    room.memory[PLAN_MEMORY_KEY] = plan;
    return plan;
}

/**
 * Get existing valid plan or migrate from legacy. Optionally re-sync with legacy.
 * Chunk 9 default: plan authoritative (reconcile). Pass authority:'legacy' for remigrate.
 * @param {Room} room
 * @param {{resync?: boolean, forceMigrate?: boolean, authority?: 'plan'|'legacy'}} [options]
 * @returns {object|null}
 */
function storeReady(room) {
    try {
        const ps = require('planStore');
        if (ps.ready(room.name)) return true;
        ps.noteSkip(room.name, 'ensure');
        return false;
    } catch (e) {
        return true;
    }
}

const planDocStats = {reconcileCalls: 0, reconcileSkips: 0};

function resetPlanDocStats() {
    planDocStats.reconcileCalls = 0;
    planDocStats.reconcileSkips = 0;
}

function planRevisionKey(plan) {
    if (!plan || !plan.meta) return '';
    const lv = plan.meta.layoutVersions || {};
    const hub = plan.anchors && plan.anchors.hub;
    return (plan.mode || '') + '|' + (hub ? hub.x + ',' + hub.y : '') + '|'
        + (lv.extensions || 0) + '|' + (lv.towers || 0) + '|' + (lv.specials || 0)
        + '|' + (plan.meta.authority || '');
}

function legacyInputsMatch(room, plan) {
    const mem = room.memory;
    const prev = plan.meta && plan.meta.legacyVersions;
    if (!mem || !prev) return false;
    return prev.extensionClearance === mem.extensionClearanceVersion
        && prev.dynamicExtensions === mem.dynamicExtensionsVersion
        && prev.dynamicSpecial === mem.dynamicSpecialVersion
        && prev.towerLayout === mem.towerLayoutVersion;
}

function ensurePlan(room, options) {
    if (!room || !room.memory) return null;
    const opts = options || {};
    let plan = getPlan(room);
    // Plan stored in a segment that is not on the heap yet: skip, never re-plan.
    if (!storeReady(room)) return plan || null;

    if (!plan || opts.forceMigrate) {
        plan = migrateFromLegacy(room);
        // Fresh migrate is legacy-sourced; dual-write reverse so legacy matches plan meta.
        plan.meta.authority = opts.authority === 'legacy' ? 'legacy' : 'plan';
        if (plan.meta.authority === 'plan') {
            syncToLegacy(room, plan);
        }
        plan.meta.planRev = planRevisionKey(plan);
        return plan;
    }

    if (opts.resync !== false) {
        if (opts.authority === 'legacy') {
            syncFromLegacy(room, plan);
            plan.meta.planRev = planRevisionKey(plan);
        } else if (legacyInputsMatch(room, plan) && plan.meta.planRev === planRevisionKey(plan)) {
            planDocStats.reconcileSkips++;
        } else {
            // Default + authority:'plan' — plan owns keys (Chunk 9).
            planDocStats.reconcileCalls++;
            reconcilePlanLegacy(room, plan);
            plan.meta.planRev = planRevisionKey(plan);
        }
    }
    return plan;
}

/**
 * Ensure plan docs for every visible owned room (Chunk 9: always).
 * @param {{forceAll?: boolean}} [options] forceAll kept for API compat (ignored; always all)
 * @returns {{synced: string[], skipped: number}}
 */
function ensurePlansForOwnedRooms(options) {
    const synced = [];
    const skipped = 0;
    const only = options && options.rooms;

    const names = only && only.length
        ? only
        : ((typeof MY_ROOMS !== 'undefined' && MY_ROOMS && MY_ROOMS.length)
            ? MY_ROOMS
            : null);
    if (names) {
        for (let i = 0; i < names.length; i++) {
            const room = Game.rooms[names[i]];
            if (!room || !room.controller || !room.controller.my) continue;
            ensurePlan(room, {resync: true});
            synced.push(names[i]);
        }
    } else {
        for (const name in Game.rooms) {
            const room = Game.rooms[name];
            if (!room.controller || !room.controller.my) continue;
            ensurePlan(room, {resync: true});
            synced.push(name);
        }
    }
    return {synced, skipped};
}

/**
 * Compact snapshot for console / status (no huge packed arrays).
 * @param {Room} room
 */
function inspectPlan(room) {
    const plan = getPlan(room) || (room && room.memory && room.memory[PLAN_MEMORY_KEY]) || null;
    if (!plan) {
        return {
            roomName: room && room.name,
            hasPlan: false,
            legacy: room && room.memory ? summarizeLegacy(room.memory) : null,
        };
    }
    const layerSummary = {};
    for (let i = 0; i < LAYER_NAMES.length; i++) {
        const name = LAYER_NAMES[i];
        const layer = plan.layers[name];
        if (!layer) continue;
        const n = layer.packed && layer.packed.length ? layer.packed.length : 0;
        if (n || layer.rev) {
            layerSummary[name] = {tiles: n, rev: layer.rev, access: layer.access};
        }
    }
    const resolvedHub = getHub(room);
    const resolvedTowers = getTowerHubs(room);
    const resolvedLab = getLabHub(room);
    return {
        roomName: room.name,
        hasPlan: true,
        schema: plan.schema,
        schemaCurrent: PLAN_DOC_SCHEMA_VERSION,
        schemaOk: plan.schema === PLAN_DOC_SCHEMA_VERSION,
        mode: plan.mode,
        authority: plan.meta.authority || null,
        anchors: {
            hub: plan.anchors.hub,
            towerCount: plan.anchors.towers ? plan.anchors.towers.length : 0,
            towers: plan.anchors.towers,
            lab: plan.anchors.lab,
            labPartial: plan.anchors.labPartial,
            labCap: plan.anchors.labCap,
            labRole: plan.anchors.labRole,
        },
        /** Effective values used by V2 placement (plan first). */
        resolved: {
            hub: resolvedHub,
            towers: resolvedTowers,
            lab: resolvedLab.hub,
            labPartial: resolvedLab.partial,
            labCap: resolvedLab.cap,
            labRole: resolvedLab.role,
            mode: getPlanMode(room),
        },
        layers: layerSummary,
        meta: {
            migratedFrom: plan.meta.migratedFrom,
            migratedTick: plan.meta.migratedTick,
            lastSyncTick: plan.meta.lastSyncTick,
            authority: plan.meta.authority,
            layoutVersions: plan.meta.layoutVersions,
            legacyVersions: plan.meta.legacyVersions,
            lastFailures: failuresOf(plan, false).slice(-5),
        },
        legacy: summarizeLegacy(room.memory),
    };
}

function summarizeLegacy(mem) {
    return {
        bunkerHub: mem.bunkerHub || null,
        dynamicLayout: !!mem.dynamicLayout,
        towerHubs: mem.towerHubs ? mem.towerHubs.length : 0,
        labHub: mem.labHub || null,
        hasDynamicExtensions: !!mem.dynamicExtensionsPacked,
        dynamicExtensionsVersion: mem.dynamicExtensionsVersion,
        extensionClearanceVersion: mem.extensionClearanceVersion,
        towerLayoutVersion: mem.towerLayoutVersion,
        plannerSpawnBlocked: mem.plannerSpawnBlocked || null,
        plannerExtensionSkip: mem.plannerExtensionSkip || null,
    };
}

/**
 * Remove plan doc only (does not touch V1 keys).
 * Remigrate via ensurePlan / migrateFromLegacy rebuilds from legacy.
 * @param {Room} room
 */
function clearPlan(room) {
    if (!room || !room.memory) return false;
    if (!storeReady(room)) return false;
    try {
        require('planStore').remove(room.name);
    } catch (e) { /* store optional */
    }
    delete room.memory[PLAN_MEMORY_KEY];
    return true;
}

/**
 * clearPlan + migrateFromLegacy — console helper for disaster recovery.
 * C5: anchors live only on plan; preserve plan anchors across remigrate when
 * legacy bunkerHub/towerHubs/labHub are empty or stale so remigrate still works
 * without dual-write.
 * @param {Room} room
 */
function remigratePlan(room) {
    const prior = getPlan(room);
    const saved = prior && prior.anchors ? {
        hub: cloneHub(prior.anchors.hub),
        towers: cloneTowers(prior.anchors.towers),
        lab: cloneHub(prior.anchors.lab),
        labPartial: !!prior.anchors.labPartial,
        labCap: prior.anchors.labCap != null ? prior.anchors.labCap : null,
        labRole: prior.anchors.labRole || null,
        mode: prior.mode,
        seats: prior.anchors.seats ? cloneTowers(prior.anchors.seats) : null,
        buffers: prior.anchors.buffers ? prior.anchors.buffers.map(b => ({
            x: b.x, y: b.y, structureType: b.structureType || null,
        })) : null,
    } : null;

    clearPlan(room);
    const plan = migrateFromLegacy(room);

    if (plan && saved) {
        if (!isValidHub(plan.anchors.hub) && isValidHub(saved.hub)) {
            plan.anchors.hub = saved.hub;
        }
        if (!(plan.anchors.towers && plan.anchors.towers.length) && saved.towers && saved.towers.length) {
            plan.anchors.towers = saved.towers;
        }
        if (!isValidHub(plan.anchors.lab) && isValidHub(saved.lab)) {
            plan.anchors.lab = saved.lab;
            plan.anchors.labPartial = saved.labPartial;
            if (saved.labCap != null) plan.anchors.labCap = saved.labCap;
            if (saved.labRole) plan.anchors.labRole = saved.labRole;
        }
        // Restore the mode the room already had. Never invent fastfill here:
        // a bunker or dynamic doc stays that mode, and legacy migrate cannot
        // produce fastfill on its own.
        if (saved.mode === 'dynamic' || saved.mode === 'bunker' || saved.mode === 'fastfill') {
            plan.mode = saved.mode;
        }
        if (saved.mode === 'fastfill') {
            if (saved.seats && saved.seats.length) plan.anchors.seats = saved.seats;
            if (saved.buffers && saved.buffers.length) plan.anchors.buffers = saved.buffers;
        }
        plan.meta.authority = 'plan';
    }
    return plan;
}

module.exports = {
    PLAN_DOC_SCHEMA_VERSION,
    PLAN_MEMORY_KEY,
    FailureCodes,
    LAYER_NAMES,
    createEmptyPlan,
    isPlanDocValid,
    isValidHub,
    getPlan,
    ensurePlan,
    planRevisionKey,
    planDocStats,
    resetPlanDocStats,
    migrateFromLegacy,
    syncFromLegacy,
    syncToLegacy,
    reconcilePlanLegacy,
    ensurePlansForOwnedRooms,
    inspectPlan,
    clearPlan,
    remigratePlan,
    pushFailure,
    failuresOf,
    migrateFailures,
    packTiles,
    unpackTiles,
    getHub,
    hasHub,
    getTowerHubs,
    getLabHub,
    getPlanMode,
    planIsCommittedLayout,
    roomEligibleForFastfill,
    roomForcedFastfill,
    wipePackedLayoutLayers,
    applyFastfillConvert,
    shouldKeepEconomyAnchor,
    rebuildActive,
    startRebuild,
    endRebuild,
    rebuildGate,
    rebuildStatus,
    rebuildOnPlan,
    rebuildOffPlanSite,
    sweepOffPlanSites,
    rebuildPhaseHold,
    finishRebuildIfDone,
    rebuildChargeTower,
    selectFreshPlanMode,
    getLayerPacked,
    cloneHub,
    cloneTowers,
};
