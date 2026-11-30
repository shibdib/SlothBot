/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Bunker/core/lab layout templates.
 */

let protectedStructureTypes = [
    STRUCTURE_SPAWN,
    STRUCTURE_STORAGE,
    STRUCTURE_TERMINAL,
    STRUCTURE_TOWER
];

let bunkerTemplate = [
    {
        "structureType": STRUCTURE_SPAWN,
        "pos": [{"x": -1, "y": -1}, {"x": 0, "y": -1}, {"x": 1, "y": -1}]
    },
    {
        "structureType": STRUCTURE_OBSERVER,
        "pos": [{"x": 5, "y": 5}]
    },
    {
        "structureType": STRUCTURE_FACTORY,
        "pos": [{"x": 0, "y": 2}]
    },
    {
        "structureType": STRUCTURE_TERMINAL,
        "pos": [{"x": -1, "y": 0}]
    },
    {
        "structureType": STRUCTURE_STORAGE,
        "pos": [{"x": 1, "y": 0}]
    },
    {
        "structureType": STRUCTURE_POWER_SPAWN,
        "pos": [{"x": -1, "y": 1}]
    },
    {
        "structureType": STRUCTURE_NUKER,
        "pos": [{"x": 1, "y": 1}]
    },
    {
        "structureType": STRUCTURE_LINK,
        "pos": [{"x": 0, "y": 1}]
    },
    {
        "structureType": STRUCTURE_EXTENSION,
        "pos": [{"x": 5, "y": 0}, {"x": -5, "y": 0}, {"x": 2, "y": 0}, {"x": -2, "y": 0},
            {"x": 3, "y": 1}, {"x": 4, "y": 1}, {"x": -3, "y": 1}, {"x": -4, "y": 1},
            {"x": 2, "y": 2}, {"x": 3, "y": 2}, {"x": 5, "y": 2}, {"x": -2, "y": 2}, {"x": -3, "y": 2}, {
                "x": -5,
                "y": 2
            },
            {"x": 1, "y": 3}, {"x": -1, "y": 3}, {"x": 4, "y": 3}, {"x": -4, "y": 3},
            {"x": 1, "y": 4}, {"x": 2, "y": 4}, {"x": 3, "y": 4}, {"x": 5, "y": 4}, {"x": -1, "y": 4}, {
                "x": -2,
                "y": 4
            }, {"x": -3, "y": 4}, {"x": -5, "y": 4},
            {"x": 1, "y": 5}, {"x": 2, "y": 5}, {"x": 4, "y": 5}, {"x": -1, "y": 5}, {"x": -2, "y": 5}, {
                "x": -4,
                "y": 5
            },
            {"x": 3, "y": -1}, {"x": 4, "y": -1}, {"x": -3, "y": -1}, {"x": -4, "y": -1},
            {"x": 2, "y": -2}, {"x": 3, "y": -2}, {"x": 5, "y": -2}, {"x": -2, "y": -2}, {"x": -3, "y": -2}, {
                "x": -5,
                "y": -2
            },
            {"x": 1, "y": -3}, {"x": -1, "y": -3}, {"x": 4, "y": -3}, {"x": -4, "y": -3},
            {"x": 1, "y": -4}, {"x": 2, "y": -4}, {"x": 3, "y": -4}, {"x": 5, "y": -4}, {"x": -1, "y": -4}, {
                "x": -2,
                "y": -4
            }, {"x": -3, "y": -4}, {"x": -5, "y": -4},
            {"x": 1, "y": -5}, {"x": 2, "y": -5}, {"x": 4, "y": -5}, {"x": -1, "y": -5}, {"x": -2, "y": -5}, {
                "x": -4,
                "y": -5
            }]
    },
    {
        "structureType": STRUCTURE_ROAD,
        "pos": [{"x": 3, "y": 0}, {"x": 4, "y": 0}, {"x": -3, "y": 0}, {"x": -4, "y": 0},
            {"x": 2, "y": 1}, {"x": 5, "y": 1}, {"x": -2, "y": 1}, {"x": -5, "y": 1},
            {"x": 1, "y": 2}, {"x": 4, "y": 2}, {"x": -1, "y": 2}, {"x": -4, "y": 2},
            {"x": 0, "y": 3}, {"x": 2, "y": 3}, {"x": 3, "y": 3}, {"x": 5, "y": 3}, {"x": -2, "y": 3}, {
                "x": -3,
                "y": 3
            }, {"x": -5, "y": 3},
            {"x": 0, "y": 4}, {"x": 4, "y": 4}, {"x": -4, "y": 4},
            {"x": 0, "y": 5}, {"x": 3, "y": 5}, {"x": -3, "y": 5},
            {"x": 2, "y": -1}, {"x": 5, "y": -1}, {"x": -2, "y": -1}, {"x": -5, "y": -1},
            {"x": 0, "y": -2}, {"x": 1, "y": -2}, {"x": 4, "y": -2}, {"x": -1, "y": -2}, {"x": -4, "y": -2},
            {"x": 0, "y": -3}, {"x": 2, "y": -3}, {"x": 3, "y": -3}, {"x": 5, "y": -3}, {"x": -2, "y": -3}, {
                "x": -3,
                "y": -3
            }, {"x": -5, "y": -3},
            {"x": 0, "y": -4}, {"x": 4, "y": -4}, {"x": -4, "y": -4},
            {"x": 0, "y": -5}, {"x": 3, "y": -5}, {"x": -3, "y": -5},]
    },
]

// Interior labs (0,0) and (0,1) have one stand tile each: (-1,-1) and (1,2).
let labTemplate = [{"x": 0, "y": 0}, {"x": 0, "y": 1}, {"x": 1, "y": 0}, {"x": -1, "y": 0}, {"x": 0, "y": -1}, {
    "x": 1,
    "y": -1
}, {"x": 1, "y": 1}, {"x": 0, "y": 2}, {"x": -1, "y": 1}, {"x": -1, "y": 2}];

/** 8-adjacent collar around labTemplate (18 tiles). labTech is half-move. */
function offsetsAround(tiles) {
    const inner = new Set();
    for (let i = 0; i < tiles.length; i++) inner.add(tiles[i].x + ',' + tiles[i].y);
    const ring = [];
    const seen = new Set();
    for (let i = 0; i < tiles.length; i++) {
        const t = tiles[i];
        for (let dx = -1; dx <= 1; dx++) {
            for (let dy = -1; dy <= 1; dy++) {
                if (!dx && !dy) continue;
                const x = t.x + dx;
                const y = t.y + dy;
                const key = x + ',' + y;
                if (inner.has(key) || seen.has(key)) continue;
                seen.add(key);
                ring.push({x, y});
            }
        }
    }
    return ring;
}

const labRoadTemplate = offsetsAround(labTemplate);

// Compact core used when the full bunker template cannot fit.
// Extensions, towers, labs, and late-game singles (factory, power spawn, nuker, observer)
// are placed dynamically — see ensureDynamicSpecialStructures (reserved hub ring).
// Hub (0,0) stays empty for the 0-MOVE hubManager; (0,1) is the hub link
// (same offset as the bunker stamp). Observer is a dynamic special.
const hubLinkOffset = {x: 0, y: 1};

const coreTemplate = [
    {structureType: STRUCTURE_SPAWN, pos: [{x: -1, y: -1}, {x: 0, y: -1}, {x: 1, y: -1}]},
    {structureType: STRUCTURE_TERMINAL, pos: [{x: -1, y: 0}]},
    {structureType: STRUCTURE_STORAGE, pos: [{x: 1, y: 0}]},
    {structureType: STRUCTURE_LINK, pos: [hubLinkOffset]},
];

function reservedHubTileKeys(hub) {
    if (!hub || hub.x === undefined || hub.y === undefined) return new Set();
    return new Set([
        `${hub.x},${hub.y}`,
        `${hub.x + hubLinkOffset.x},${hub.y + hubLinkOffset.y}`,
    ]);
}

// ---------------------------------------------------------------------------
// Fastfill stamp — two link-centered squares flanking a 10-lab pack, plus a
// storage-adjacent hub fill. Hub (0,0) stays empty for the 0-MOVE hub manager.
// Squares work from early RCL on their containers; square-center links wait
// for leftover link slots after hub / sources / controller.
// ---------------------------------------------------------------------------

const FASTFILL_EXT_CAP = [0, 0, 5, 10, 20, 30, 40, 50, 60];
const FASTFILL_EXTENSION_LIMIT = 60;
const FASTFILL_STANDOFF_CORE = 4;
const FASTFILL_STANDOFF_OUTER = 3;
const FASTFILL_HAULER_WALK_MAX = 12;
const FASTFILL_PERIMETER_PAD = 4;
const FASTFILL_HUB_OFFSET = {x: 0, y: 0};

const FASTFILL_CORE_KINDS = {
    [STRUCTURE_SPAWN]: 1,
    [STRUCTURE_STORAGE]: 1,
    [STRUCTURE_TERMINAL]: 1,
    [STRUCTURE_FACTORY]: 1,
    [STRUCTURE_NUKER]: 1,
    [STRUCTURE_LAB]: 1,
    [STRUCTURE_OBSERVER]: 1,
    [STRUCTURE_LINK]: 1,
};
const FASTFILL_OUTER_KINDS = {
    [STRUCTURE_TOWER]: 1,
    [STRUCTURE_POWER_SPAWN]: 1,
    ext: 1,
};

function fastfillKey(x, y) {
    return x + ',' + y;
}

function fastfillCheby(ax, ay, bx, by) {
    return Math.max(Math.abs(ax - bx), Math.abs(ay - by));
}

function rotXY(x, y, r) {
    if (r === 1) return {x: -y, y: x};
    if (r === 2) return {x: -x, y: -y};
    if (r === 3) return {x: y, y: -x};
    return {x, y};
}

function rotPt(p, r) {
    const q = rotXY(p.x, p.y, r);
    const out = {x: q.x, y: q.y};
    if (p.structureType) out.structureType = p.structureType;
    if (p.kind) out.kind = p.kind;
    if (p.group) out.group = p.group;
    if (p.role) out.role = p.role;
    return out;
}

function buildFastfillBase() {
    const reserved = new Map();
    const hold = (x, y, kind, extra) => {
        const k = fastfillKey(x, y);
        if (reserved.has(k)) return false;
        reserved.set(k, Object.assign({x, y, kind}, extra || {}));
        return true;
    };

    hold(0, 0, 'hub');
    hold(-1, -1, STRUCTURE_STORAGE);
    hold(-1, 0, STRUCTURE_LINK, {role: 'hubLink'});
    hold(-1, 1, STRUCTURE_TERMINAL);
    hold(1, 0, STRUCTURE_FACTORY);
    hold(1, 1, STRUCTURE_SPAWN, {role: 'hubSpawn'});

    const hubSeats = [{x: -2, y: -2}, {x: 0, y: -2}];
    hold(hubSeats[0].x, hubSeats[0].y, 'seat', {group: 'hub'});
    hold(hubSeats[1].x, hubSeats[1].y, 'seat', {group: 'hub'});
    hold(-3, -2, STRUCTURE_TOWER, {group: 'hub'});
    hold(1, -2, STRUCTURE_TOWER, {group: 'hub'});
    hold(0, 2, STRUCTURE_POWER_SPAWN);
    hold(2, 1, STRUCTURE_NUKER);
    hold(2, 2, STRUCTURE_OBSERVER);

    const labHub = {x: 0, y: -6};
    for (let i = 0; i < labTemplate.length; i++) {
        hold(labHub.x + labTemplate[i].x, labHub.y + labTemplate[i].y, STRUCTURE_LAB);
    }

    function addSquare(cx, cy, name, cornerKinds) {
        hold(cx, cy, STRUCTURE_LINK, {role: 'square', group: name});
        hold(cx - 1, cy - 1, 'seat', {group: name});
        hold(cx + 1, cy - 1, 'seat', {group: name});
        hold(cx - 1, cy + 1, 'seat', {group: name});
        hold(cx + 1, cy + 1, 'seat', {group: name});
        hold(cx, cy - 2, STRUCTURE_CONTAINER, {group: name});
        hold(cx, cy + 2, STRUCTURE_CONTAINER, {group: name});
        const corners = [
            {x: cx - 2, y: cy - 2}, {x: cx + 2, y: cy - 2},
            {x: cx - 2, y: cy + 2}, {x: cx + 2, y: cy + 2},
        ];
        for (let i = 0; i < 4; i++) hold(corners[i].x, corners[i].y, cornerKinds[i], {group: name});
        for (let dy = -2; dy <= 2; dy++) {
            for (let dx = -2; dx <= 2; dx++) {
                hold(cx + dx, cy + dy, 'ext', {group: name});
            }
        }
        for (let dy = -3; dy <= 3; dy++) {
            for (let dx = -3; dx <= 3; dx++) {
                if (Math.max(Math.abs(dx), Math.abs(dy)) !== 3) continue;
                hold(cx + dx, cy + dy, 'road', {group: name});
            }
        }
    }

    addSquare(-5, -6, 'sq0', [STRUCTURE_SPAWN, STRUCTURE_TOWER, STRUCTURE_TOWER, 'ext']);
    addSquare(5, -6, 'sq1', [STRUCTURE_SPAWN, STRUCTURE_TOWER, STRUCTURE_TOWER, 'ext']);

    for (let s = 0; s < hubSeats.length; s++) {
        const seat = hubSeats[s];
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (!dx && !dy) continue;
                hold(seat.x + dx, seat.y + dy, 'ext', {group: 'hub'});
            }
        }
    }

    const labKeys = [];
    reserved.forEach(v => { if (v.kind === STRUCTURE_LAB) labKeys.push(v); });
    for (let i = 0; i < labKeys.length; i++) {
        const t = labKeys[i];
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (!dx && !dy) continue;
                hold(t.x + dx, t.y + dy, 'road', {group: 'lab'});
            }
        }
    }
    const apron = [[0, 1], [-2, 0], [-2, 1], [0, -3], [-2, -3], [2, -3]];
    for (let i = 0; i < apron.length; i++) hold(apron[i][0], apron[i][1], 'road', {group: 'hub'});

    const sq0Ext = [];
    const hubExt = [];
    const sq1Ext = [];
    reserved.forEach(v => {
        if (v.kind !== 'ext') return;
        if (v.group === 'sq0') sq0Ext.push(v);
        else if (v.group === 'hub') hubExt.push(v);
        else if (v.group === 'sq1') sq1Ext.push(v);
    });
    const byPos = (a, b) => a.y - b.y || a.x - b.x;
    sq0Ext.sort(byPos);
    hubExt.sort(byPos);
    sq1Ext.sort(byPos);
    const cluster = sq0Ext.concat(hubExt, sq1Ext).map(p => ({x: p.x, y: p.y, group: p.group}));

    let x1 = 50, y1 = 50, x2 = -50, y2 = -50;
    reserved.forEach(v => {
        if (v.x < x1) x1 = v.x;
        if (v.y < y1) y1 = v.y;
        if (v.x > x2) x2 = v.x;
        if (v.y > y2) y2 = v.y;
    });
    const extras = [];
    const cands = [];
    for (let y = y1 - 2; y <= y2 + 2; y++) {
        for (let x = x1 - 2; x <= x2 + 2; x++) {
            if (reserved.has(fastfillKey(x, y))) continue;
            if (fastfillCheby(x, y, -1, -1) > 10) continue;
            let near = false;
            for (let dy = -1; dy <= 1 && !near; dy++) {
                for (let dx = -1; dx <= 1; dx++) {
                    const n = reserved.get(fastfillKey(x + dx, y + dy));
                    if (n && (n.kind === 'road' || n.kind === 'seat')) near = true;
                }
            }
            if (near) cands.push({x, y, d: fastfillCheby(x, y, -1, -1)});
        }
    }
    cands.sort((a, b) => a.d - b.d || a.y - b.y || a.x - b.x);
    const want = FASTFILL_EXTENSION_LIMIT - cluster.length;
    for (let i = 0; i < cands.length && extras.length < want; i++) {
        const c = cands[i];
        hold(c.x, c.y, 'ext', {group: 'extra'});
        extras.push({x: c.x, y: c.y});
    }

    const list = (kind) => {
        const out = [];
        reserved.forEach(v => { if (v.kind === kind) out.push({x: v.x, y: v.y, group: v.group, role: v.role}); });
        out.sort(byPos);
        return out;
    };

    const seats = list('seat');
    const core = [];
    reserved.forEach(v => {
        if (v.kind === STRUCTURE_SPAWN || v.kind === STRUCTURE_STORAGE || v.kind === STRUCTURE_TERMINAL
            || v.kind === STRUCTURE_FACTORY || (v.kind === STRUCTURE_LINK && v.role === 'hubLink')) {
            core.push({x: v.x, y: v.y, structureType: v.kind, role: v.role});
        }
    });
    core.sort(byPos);

    const buffers = [];
    reserved.forEach(v => {
        if (v.kind === STRUCTURE_CONTAINER || (v.kind === STRUCTURE_LINK && v.role === 'square')) {
            buffers.push({x: v.x, y: v.y, structureType: v.kind, group: v.group, role: v.role});
        }
    });
    buffers.sort((a, b) => (a.group === 'sq0' ? 0 : a.group === 'sq1' ? 1 : 2)
        - (b.group === 'sq0' ? 0 : b.group === 'sq1' ? 1 : 2) || a.y - b.y || a.x - b.x);

    const specials = [
        {x: 1, y: 0, structureType: STRUCTURE_FACTORY, minRcl: 7},
        {x: 0, y: 2, structureType: STRUCTURE_POWER_SPAWN, minRcl: 8},
        {x: 2, y: 1, structureType: STRUCTURE_NUKER, minRcl: 8},
        {x: 2, y: 2, structureType: STRUCTURE_OBSERVER, minRcl: 8},
    ];

    const required = [];
    reserved.forEach(v => {
        if (v.kind === 'ext' && v.group === 'extra') return;
        required.push({x: v.x, y: v.y, kind: v.kind === 'ext' ? 'extension' : v.kind});
    });

    return {
        seats,
        roads: list('road'),
        core,
        buffers,
        cluster,
        outer: extras,
        towers: list(STRUCTURE_TOWER),
        labs: list(STRUCTURE_LAB),
        lab: labHub,
        specials,
        required,
        hubLink: {x: -1, y: 0},
        squareLinks: buffers.filter(b => b.structureType === STRUCTURE_LINK),
    };
}

function finalizeGeom(base, rot) {
    const mapList = (arr) => arr.map(p => rotPt(p, rot));
    const seats = mapList(base.seats);
    const roads = mapList(base.roads);
    const core = mapList(base.core);
    const buffers = mapList(base.buffers);
    const cluster = mapList(base.cluster);
    const outer = mapList(base.outer);
    const towers = mapList(base.towers);
    const labs = mapList(base.labs);
    const specials = mapList(base.specials);
    const required = mapList(base.required);
    const hubLink = rotPt(base.hubLink, rot);
    const squareLinks = mapList(base.squareLinks);
    const lab = rotPt(base.lab, rot);
    const cum = [];
    for (let i = 0; i < seats.length; i++) cum[i] = 0;
    for (let i = 0; i < cluster.length; i++) {
        const e = cluster[i];
        let best = 0;
        let bestD = 99;
        for (let s = 0; s < seats.length; s++) {
            const d = fastfillCheby(e.x, e.y, seats[s].x, seats[s].y);
            if (d < bestD) {
                bestD = d;
                best = s;
            }
        }
        if (bestD <= 1) cum[best]++;
    }
    for (let i = 1; i < cum.length; i++) cum[i] += cum[i - 1];

    const offsetsBy = (list, type) => {
        const pos = [];
        for (let i = 0; i < list.length; i++) {
            if (list[i].structureType === type) pos.push({x: list[i].x, y: list[i].y});
        }
        return pos;
    };
    const template = [
        {structureType: STRUCTURE_SPAWN, pos: offsetsBy(core, STRUCTURE_SPAWN)},
        {structureType: STRUCTURE_TERMINAL, pos: offsetsBy(core, STRUCTURE_TERMINAL)},
        {structureType: STRUCTURE_STORAGE, pos: offsetsBy(core, STRUCTURE_STORAGE)},
        {structureType: STRUCTURE_FACTORY, pos: offsetsBy(core, STRUCTURE_FACTORY)},
        {
            structureType: STRUCTURE_LINK,
            pos: offsetsBy(core, STRUCTURE_LINK).concat(offsetsBy(buffers, STRUCTURE_LINK)),
        },
        {structureType: STRUCTURE_CONTAINER, pos: offsetsBy(buffers, STRUCTURE_CONTAINER)},
        {structureType: STRUCTURE_TOWER, pos: towers.map(p => ({x: p.x, y: p.y}))},
        {structureType: STRUCTURE_POWER_SPAWN, pos: specials.filter(s => s.structureType === STRUCTURE_POWER_SPAWN).map(p => ({x: p.x, y: p.y}))},
        {structureType: STRUCTURE_NUKER, pos: specials.filter(s => s.structureType === STRUCTURE_NUKER).map(p => ({x: p.x, y: p.y}))},
        {structureType: STRUCTURE_OBSERVER, pos: specials.filter(s => s.structureType === STRUCTURE_OBSERVER).map(p => ({x: p.x, y: p.y}))},
        {structureType: STRUCTURE_EXTENSION, pos: cluster.concat(outer).map(p => ({x: p.x, y: p.y}))},
        {structureType: STRUCTURE_ROAD, pos: roads.map(p => ({x: p.x, y: p.y}))},
    ];
    return {
        rot, seats, roads, core, buffers, cluster, outer, towers, labs, specials, required,
        hubLink, squareLinks, lab, cumulative: cum, template,
    };
}

const FASTFILL_BASE = buildFastfillBase();
const FASTFILL_GEOMS = [
    finalizeGeom(FASTFILL_BASE, 0),
    finalizeGeom(FASTFILL_BASE, 1),
    finalizeGeom(FASTFILL_BASE, 2),
    finalizeGeom(FASTFILL_BASE, 3),
];

function geomFor(rot) {
    return FASTFILL_GEOMS[(rot === 1 || rot === 2 || rot === 3) ? rot : 0];
}

function fastfillRotationOf(room) {
    const plan = room && room.memory && room.memory.plan;
    const rot = plan && plan.anchors && plan.anchors.fastfillRot;
    return (rot === 1 || rot === 2 || rot === 3) ? rot : 0;
}

function geomForRoom(room) {
    return geomFor(fastfillRotationOf(room));
}

const G0 = FASTFILL_GEOMS[0];
const FASTFILL_SEAT_OFFSETS = G0.seats;
const FASTFILL_ROAD_OFFSETS = G0.roads;
const FASTFILL_BUFFER_OFFSETS = G0.buffers;
const FASTFILL_CORE_OFFSETS = G0.core;
const FASTFILL_CLUSTER_OFFSETS = G0.cluster;
const FASTFILL_OUTER_OFFSETS = G0.outer;
const FASTFILL_CLUSTER_CUMULATIVE = G0.cumulative;
const FASTFILL_TOWER_OFFSETS = G0.towers;
const FASTFILL_LAB_OFFSET = G0.lab;
const FASTFILL_SPECIAL_OFFSETS = G0.specials;
const fastfillTemplate = G0.template;

function offsetsByType(list, structureType) {
    const pos = [];
    for (let i = 0; i < list.length; i++) {
        if (list[i].structureType === structureType) pos.push({x: list[i].x, y: list[i].y});
    }
    return pos;
}

function fastfillLinkBufferOffset(rot) {
    const links = geomFor(rot).squareLinks;
    return links.length ? links[0] : null;
}

function shiftOffset(hubX, hubY, off) {
    return {x: hubX + off.x, y: hubY + off.y};
}

function fastfillRequiredOffsets(rot) {
    return geomFor(rot).required;
}

function exitDistAt(x, y, exitDist) {
    if (typeof exitDist === 'function') return exitDist(x, y);
    if (exitDist && exitDist.length) return exitDist[y * 50 + x] || 0;
    return Math.min(x, y, 49 - x, 49 - y);
}

function tileStandoffOk(x, y, kind, exitDist) {
    const d = exitDistAt(x, y, exitDist);
    if (FASTFILL_CORE_KINDS[kind]) return d >= FASTFILL_STANDOFF_CORE;
    if (FASTFILL_OUTER_KINDS[kind] || kind === 'extension') return d >= FASTFILL_STANDOFF_OUTER;
    return true;
}

/**
 * True when the required stamp (squares, hub, labs, roads, cluster) sits
 * in-bounds on open terrain with exit standoff. Extra extensions may skip
 * a wall; the open cluster+outer set must still reach 60.
 */
function fastfillStampFits(terrain, hubX, hubY, tileOk, rot, exitDist, skipHop) {
    if (!terrain || typeof terrain.get !== 'function') return false;
    if (typeof hubX !== 'number' || typeof hubY !== 'number') return false;
    const geom = geomFor(rot);
    const wall = typeof TERRAIN_MASK_WALL === 'number' ? TERRAIN_MASK_WALL : 1;
    const open = (x, y, kind) => {
        if (x < 1 || x > 48 || y < 1 || y > 48) return false;
        if (terrain.get(x, y) === wall) return false;
        if (tileOk && !tileOk(x, y)) return false;
        if (!tileStandoffOk(x, y, kind, exitDist)) return false;
        return true;
    };
    for (let i = 0; i < geom.required.length; i++) {
        const t = geom.required[i];
        if (!open(hubX + t.x, hubY + t.y, t.kind)) return false;
    }
    const hopMap = skipHop ? null : fastfillHaulerHopMap(terrain, hubX, hubY, rot);
    let extra = 0;
    for (let i = 0; i < geom.outer.length; i++) {
        const t = geom.outer[i];
        const x = hubX + t.x;
        const y = hubY + t.y;
        if (!open(x, y, 'extension')) continue;
        if (hopMap && !fastfillHaulerWalkOk(x, y, hopMap)) continue;
        extra++;
    }
    if (geom.cluster.length + extra < FASTFILL_EXTENSION_LIMIT) return false;
    return true;
}

function fastfillFitRotation(terrain, hubX, hubY, tileOk, exitDist) {
    for (let rot = 0; rot < 4; rot++) {
        if (fastfillStampFits(terrain, hubX, hubY, tileOk, rot, exitDist)) return rot;
    }
    return -1;
}

function fastfillStorageOffset(rot) {
    const core = geomFor(rot).core;
    for (let i = 0; i < core.length; i++) {
        if (core[i].structureType === STRUCTURE_STORAGE) return core[i];
    }
    return {x: -1, y: -1};
}

/**
 * 8-connected hops from tiles adjacent to storage, treating stamp structures
 * (including planned extensions) as walls. Roads, seats, containers, and the
 * empty hub stand stay walkable.
 */
const FASTFILL_HAULER_BLOCK = {
    [STRUCTURE_SPAWN]: 1,
    [STRUCTURE_STORAGE]: 1,
    [STRUCTURE_TERMINAL]: 1,
    [STRUCTURE_FACTORY]: 1,
    [STRUCTURE_NUKER]: 1,
    [STRUCTURE_LAB]: 1,
    [STRUCTURE_OBSERVER]: 1,
    [STRUCTURE_LINK]: 1,
    [STRUCTURE_TOWER]: 1,
    [STRUCTURE_POWER_SPAWN]: 1,
    extension: 1,
    ext: 1,
};

function fastfillHaulerHopMap(terrain, hubX, hubY, rot, maxHops) {
    const cap = maxHops != null ? maxHops : FASTFILL_HAULER_WALK_MAX;
    const geom = geomFor(rot);
    const blocked = new Set();
    const addObstacles = (list) => {
        for (let i = 0; i < list.length; i++) {
            const p = list[i];
            const kind = p.kind || p.structureType;
            if (!FASTFILL_HAULER_BLOCK[kind]) continue;
            blocked.add(fastfillKey(hubX + p.x, hubY + p.y));
        }
    };
    addObstacles(geom.required);
    addObstacles(geom.cluster);
    addObstacles(geom.core);
    addObstacles(geom.towers);
    addObstacles(geom.labs);
    addObstacles(geom.specials);
    addObstacles(geom.buffers);
    const st = fastfillStorageOffset(rot);
    const sx = hubX + st.x;
    const sy = hubY + st.y;
    const wall = typeof TERRAIN_MASK_WALL === 'number' ? TERRAIN_MASK_WALL : 1;
    const get = terrain && typeof terrain.get === 'function' ? terrain.get.bind(terrain) : () => 0;
    const dist = Object.create(null);
    const q = [];
    const tryStart = (x, y) => {
        if (x < 0 || x > 49 || y < 0 || y > 49) return;
        const k = fastfillKey(x, y);
        if (blocked.has(k) || dist[k] != null) return;
        if (get(x, y) === wall) return;
        dist[k] = 0;
        q.push(x, y);
    };
    for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
            if (!dx && !dy) continue;
            tryStart(sx + dx, sy + dy);
        }
    }
    let qi = 0;
    while (qi < q.length) {
        const x = q[qi++];
        const y = q[qi++];
        const d = dist[fastfillKey(x, y)];
        if (d >= cap) continue;
        for (let oy = -1; oy <= 1; oy++) {
            for (let ox = -1; ox <= 1; ox++) {
                if (!ox && !oy) continue;
                const nx = x + ox;
                const ny = y + oy;
                if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
                const k = fastfillKey(nx, ny);
                if (dist[k] != null || blocked.has(k)) continue;
                if (get(nx, ny) === wall) continue;
                dist[k] = d + 1;
                q.push(nx, ny);
            }
        }
    }
    return dist;
}

function fastfillHaulerWalkOk(x, y, hopMap, maxHops) {
    const cap = maxHops != null ? maxHops : FASTFILL_HAULER_WALK_MAX;
    for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
            const d = hopMap[fastfillKey(x + dx, y + dy)];
            if (d != null && d <= cap) return true;
        }
    }
    return false;
}

function fastfillExtensionTiles(hubX, hubY, tileOpen, rot, terrain) {
    const geom = geomFor(rot);
    const out = [];
    const hopMap = terrain ? fastfillHaulerHopMap(terrain, hubX, hubY, rot) : null;
    const pushCluster = (off) => {
        const x = hubX + off.x;
        const y = hubY + off.y;
        if (x < 1 || x > 48 || y < 1 || y > 48) return;
        if (hopMap && !fastfillHaulerWalkOk(x, y, hopMap)) return;
        if (out.length >= FASTFILL_EXTENSION_LIMIT) return;
        out.push({x, y});
    };
    const pushOuter = (off) => {
        const x = hubX + off.x;
        const y = hubY + off.y;
        if (x < 1 || x > 48 || y < 1 || y > 48) return;
        if (tileOpen && !tileOpen(x, y)) return;
        if (hopMap && !fastfillHaulerWalkOk(x, y, hopMap)) return;
        if (out.length >= FASTFILL_EXTENSION_LIMIT) return;
        out.push({x, y});
    };
    for (let i = 0; i < geom.cluster.length; i++) pushCluster(geom.cluster[i]);
    for (let i = 0; i < geom.outer.length; i++) pushOuter(geom.outer[i]);
    return out;
}

function fastfillFillerQuota(level, rot) {
    const cap = FASTFILL_EXT_CAP[level] || 0;
    if (cap <= 0) return 0;
    const geom = geomFor(rot);
    const taken = geom.cluster.concat(geom.outer);
    const n = Math.min(cap, taken.length);
    const keys = new Set();
    for (let i = 0; i < n; i++) keys.add(fastfillKey(taken[i].x, taken[i].y));
    let seats = 0;
    for (let s = 0; s < geom.seats.length; s++) {
        const seat = geom.seats[s];
        let hit = false;
        for (let dy = -1; dy <= 1 && !hit; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (!dx && !dy) continue;
                if (keys.has(fastfillKey(seat.x + dx, seat.y + dy))) {
                    hit = true;
                    break;
                }
            }
        }
        if (hit) seats++;
    }
    return seats;
}

function fastfillInteriorTiles(hubX, hubY, rot) {
    const geom = geomFor(rot);
    const tiles = [];
    const seen = new Set();
    const push = (off, kind) => {
        const x = hubX + off.x;
        const y = hubY + off.y;
        const k = fastfillKey(x, y);
        if (seen.has(k)) return;
        seen.add(k);
        tiles.push({x, y, kind: kind || off.kind || off.structureType});
    };
    push(FASTFILL_HUB_OFFSET, 'hub');
    const req = geom.required;
    for (let i = 0; i < req.length; i++) push(req[i], req[i].kind);
    for (let i = 0; i < geom.outer.length; i++) push(geom.outer[i], 'extension');
    return tiles;
}

function fastfillProtectSeeds(hubX, hubY, rot) {
    return fastfillInteriorTiles(hubX, hubY, rot).map(t => ({x: t.x, y: t.y}));
}

function fastfillBlockedKeys(hubX, hubY, rot) {
    const keys = new Set();
    const tiles = fastfillInteriorTiles(hubX, hubY, rot);
    for (let i = 0; i < tiles.length; i++) {
        if (tiles[i].kind === 'extension' || tiles[i].kind === 'ext') continue;
        keys.add(fastfillKey(tiles[i].x, tiles[i].y));
    }
    return keys;
}

function fastfillInteriorKeys(hubX, hubY, rot) {
    const keys = new Set();
    const tiles = fastfillInteriorTiles(hubX, hubY, rot);
    for (let i = 0; i < tiles.length; i++) keys.add(fastfillKey(tiles[i].x, tiles[i].y));
    return keys;
}

function fastfillFloodCut(terrainGet, seeds) {
    const interior = new Set();
    const list = seeds || [];
    for (let i = 0; i < list.length; i++) {
        const s = list[i];
        if (!s) continue;
        interior.add(fastfillKey(s.x, s.y));
    }
    const wall = typeof TERRAIN_MASK_WALL === 'number' ? TERRAIN_MASK_WALL : 1;
    const get = typeof terrainGet === 'function' ? terrainGet : () => 0;
    const exterior = new Set();
    const q = [];
    const seedEdge = (x, y) => {
        if (x < 0 || x > 49 || y < 0 || y > 49) return;
        const k = fastfillKey(x, y);
        if (interior.has(k) || exterior.has(k)) return;
        if (get(x, y) === wall) return;
        exterior.add(k);
        q.push(x, y);
    };
    for (let i = 0; i < 50; i++) {
        seedEdge(i, 0);
        seedEdge(i, 49);
        seedEdge(0, i);
        seedEdge(49, i);
    }
    let qi = 0;
    while (qi < q.length) {
        const x = q[qi++];
        const y = q[qi++];
        for (let dx = -1; dx <= 1; dx++) {
            for (let dy = -1; dy <= 1; dy++) {
                if (!dx && !dy) continue;
                seedEdge(x + dx, y + dy);
            }
        }
    }
    const cut = [];
    const keys = [];
    exterior.forEach(k => keys.push(k));
    for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        const comma = k.indexOf(',');
        const x = Number(k.slice(0, comma));
        const y = Number(k.slice(comma + 1));
        let touch = false;
        for (let dx = -1; dx <= 1 && !touch; dx++) {
            for (let dy = -1; dy <= 1; dy++) {
                if (!dx && !dy) continue;
                if (interior.has(fastfillKey(x + dx, y + dy))) {
                    touch = true;
                    break;
                }
            }
        }
        if (touch) cut.push({x, y});
    }
    return {interior, exterior, cut};
}

function roomLayoutMode(room) {
    const mode = room && room.memory && room.memory.plan && room.memory.plan.mode;
    if (mode === 'fastfill' || mode === 'bunker' || mode === 'dynamic') return mode;
    if (room && room.memory && room.memory.dynamicLayout) return 'dynamic';
    return 'bunker';
}

function stampForRoom(room) {
    const mode = roomLayoutMode(room);
    if (mode === 'fastfill') return geomForRoom(room).template;
    if (mode === 'dynamic') return coreTemplate;
    return bunkerTemplate;
}

function hubLinkOffsetForRoom(room) {
    if (roomLayoutMode(room) === 'fastfill') return geomForRoom(room).hubLink;
    return hubLinkOffset;
}

function fastfillSeatsFromRoom(room) {
    const plan = room && room.memory && room.memory.plan;
    if (!plan || plan.mode !== 'fastfill') return null;
    const stored = plan.anchors && plan.anchors.seats;
    if (stored && stored.length) return stored;
    const hub = plan.anchors && plan.anchors.hub;
    if (!hub || hub.x == null || hub.y == null) return null;
    const geom = geomForRoom(room);
    const seats = [];
    for (let i = 0; i < geom.seats.length; i++) {
        seats.push(shiftOffset(hub.x, hub.y, geom.seats[i]));
    }
    return seats;
}

function fastfillBuffersFromRoom(room) {
    const plan = room && room.memory && room.memory.plan;
    if (!plan || plan.mode !== 'fastfill') return null;
    const stored = plan.anchors && plan.anchors.buffers;
    if (stored && stored.length) return stored;
    const hub = plan.anchors && plan.anchors.hub;
    if (!hub || hub.x == null || hub.y == null) return null;
    const geom = geomForRoom(room);
    const buffers = [];
    for (let i = 0; i < geom.buffers.length; i++) {
        const off = geom.buffers[i];
        buffers.push({
            x: hub.x + off.x,
            y: hub.y + off.y,
            structureType: off.structureType,
        });
    }
    return buffers;
}

function fastfillSquareLinkPositions(room) {
    const hub = room && room.hub;
    if (!hub || roomLayoutMode(room) !== 'fastfill') return [];
    const links = geomForRoom(room).squareLinks;
    const out = [];
    for (let i = 0; i < links.length; i++) {
        out.push(shiftOffset(hub.x, hub.y, links[i]));
    }
    return out;
}

function isOnFastfillStamp(hub, pos, structureType, rot) {
    if (!hub || !pos || pos.x == null || pos.y == null) return false;
    const geom = geomFor(rot);
    const dx = pos.x - hub.x;
    const dy = pos.y - hub.y;
    for (let i = 0; i < geom.core.length; i++) {
        const off = geom.core[i];
        if (off.x === dx && off.y === dy) {
            if (!structureType || off.structureType === structureType) return true;
        }
    }
    if (structureType === STRUCTURE_CONTAINER || structureType === STRUCTURE_LINK
        || structureType === STRUCTURE_TOWER || structureType === STRUCTURE_SPAWN
        || structureType === STRUCTURE_POWER_SPAWN || structureType === STRUCTURE_NUKER
        || structureType === STRUCTURE_OBSERVER || structureType === STRUCTURE_FACTORY) {
        const lists = [geom.buffers, geom.towers, geom.specials];
        for (let l = 0; l < lists.length; l++) {
            const list = lists[l];
            for (let i = 0; i < list.length; i++) {
                const off = list[i];
                if (off.x === dx && off.y === dy
                    && (!structureType || off.structureType === structureType || off.kind === structureType)) {
                    return true;
                }
            }
        }
    }
    return false;
}

function fillerOwnSeat(creep) {
    if (!creep || !creep.memory || creep.memory.role !== 'fastFiller') return null;
    const mem = creep.memory;
    if (mem.seat && mem.seat.x != null && mem.seat.y != null) return mem.seat;
    const other = mem.other;
    if (other && other.seatX != null && other.seatY != null) return {x: other.seatX, y: other.seatY};
    return null;
}

function fastfillSeatPathCost(seat, creep) {
    if (!seat || seat.x == null || seat.y == null) return null;
    const own = fillerOwnSeat(creep);
    if (own && own.x === seat.x && own.y === seat.y) {
        const pos = creep.pos;
        if (!pos || pos.x !== seat.x || pos.y !== seat.y) return null;
    }
    return 255;
}

function fastfillBatteryPos(room) {
    const list = fastfillSquareLinkPositions(room);
    return list.length ? list[0] : null;
}

function fastfillSquareLinkBudget(room) {
    if (!room || !room.controller) return 0;
    if (roomLayoutMode(room) !== 'fastfill') return 0;
    const level = room.controller.level || 0;
    const table = typeof CONTROLLER_STRUCTURES !== 'undefined' ? CONTROLLER_STRUCTURES[STRUCTURE_LINK] : null;
    const cap = table ? (table[level] || 0) : 0;
    const sources = (room.sources && room.sources.length) || 1;
    const essential = 1 + Math.min(sources, 2) + (level >= 5 ? 1 : 0);
    return Math.max(0, cap - essential);
}

function fastfillBatteryLinkAllowed(room) {
    return fastfillSquareLinkBudget(room) > 0;
}

function fastfillSquareLinkAllowed(room, index) {
    return fastfillSquareLinkBudget(room) > (index || 0);
}

function applyFastfillAnchors(plan, hub, rot) {
    const geom = geomFor(rot);
    plan.anchors.hub = {x: hub.x, y: hub.y};
    plan.anchors.fastfillRot = (rot === 1 || rot === 2 || rot === 3) ? rot : 0;
    plan.anchors.seats = geom.seats.map(o => ({x: hub.x + o.x, y: hub.y + o.y}));
    plan.anchors.buffers = geom.buffers.map(o => ({
        x: hub.x + o.x, y: hub.y + o.y, structureType: o.structureType,
    }));
    plan.anchors.lab = {x: hub.x + geom.lab.x, y: hub.y + geom.lab.y};
    plan.anchors.towers = geom.towers.map(o => ({x: hub.x + o.x, y: hub.y + o.y}));
    return plan;
}


module.exports = {
    bunkerTemplate,
    coreTemplate,
    hubLinkOffset,
    hubLinkOffsetForRoom,
    reservedHubTileKeys,
    labTemplate,
    labRoadTemplate,
    protectedStructureTypes,
    fastfillTemplate,
    FASTFILL_SEAT_OFFSETS,
    FASTFILL_ROAD_OFFSETS,
    FASTFILL_BUFFER_OFFSETS,
    FASTFILL_CORE_OFFSETS,
    FASTFILL_CLUSTER_OFFSETS,
    FASTFILL_OUTER_OFFSETS,
    FASTFILL_CLUSTER_CUMULATIVE,
    FASTFILL_TOWER_OFFSETS,
    FASTFILL_LAB_OFFSET,
    FASTFILL_SPECIAL_OFFSETS,
    FASTFILL_EXTENSION_LIMIT,
    FASTFILL_STANDOFF_CORE,
    FASTFILL_STANDOFF_OUTER,
    FASTFILL_HAULER_WALK_MAX,
    FASTFILL_PERIMETER_PAD,
    FASTFILL_EXT_CAP,
    geomFor,
    geomForRoom,
    fastfillRotationOf,
    fastfillRequiredOffsets,
    fastfillStampFits,
    fastfillFitRotation,
    fastfillStorageOffset,
    fastfillHaulerHopMap,
    fastfillHaulerWalkOk,
    fastfillExtensionTiles,
    fastfillFillerQuota,
    fastfillInteriorTiles,
    fastfillProtectSeeds,
    fastfillBlockedKeys,
    fastfillInteriorKeys,
    fastfillFloodCut,
    roomLayoutMode,
    stampForRoom,
    fastfillSeatsFromRoom,
    fastfillBuffersFromRoom,
    fastfillSquareLinkPositions,
    isOnFastfillStamp,
    fastfillSeatPathCost,
    fastfillLinkBufferOffset,
    fastfillBatteryPos,
    fastfillBatteryLinkAllowed,
    fastfillSquareLinkBudget,
    fastfillSquareLinkAllowed,
    applyFastfillAnchors,
};
