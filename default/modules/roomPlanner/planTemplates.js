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
// Fastfill stamp — fresh claims only.
//
// A compact battery east of the same hub core the 0-MOVE hub manager already
// uses (empty (0,0), storage/terminal/spawns/hub link). Four seats stand on a
// lane of roads, each next to a container or the battery link, with extensions
// packed into the seats' range-1 tiles. Roads never land on a seat. Outer
// extensions (up to 60 total) sit around that cluster and the hub link; source
// and controller links still take their own adjacent extensions later.
// The battery link tile is reserved immediately and built only when the link
// cap has a spare, so it does not steal the hub/source/controller slots.
// ---------------------------------------------------------------------------

const FASTFILL_HUB_OFFSET = {x: 0, y: 0};

const FASTFILL_SEAT_OFFSETS = [
    {x: 4, y: 2},
    {x: 4, y: 4},
    {x: 4, y: 6},
    {x: 4, y: 8},
];

const FASTFILL_ROAD_OFFSETS = [
    {x: 2, y: -1}, {x: 2, y: 0}, {x: 2, y: 1}, {x: 2, y: 2},
    {x: 2, y: 3}, {x: 2, y: 4}, {x: 2, y: 5}, {x: 2, y: 6},
    {x: 2, y: 7}, {x: 2, y: 8},
    {x: 3, y: 2}, {x: 3, y: 4}, {x: 3, y: 6}, {x: 3, y: 8},
];

const FASTFILL_CORE_OFFSETS = [
    {x: -1, y: -1, structureType: STRUCTURE_SPAWN},
    {x: 0, y: -1, structureType: STRUCTURE_SPAWN},
    {x: 1, y: -1, structureType: STRUCTURE_SPAWN},
    {x: -1, y: 0, structureType: STRUCTURE_TERMINAL},
    {x: 1, y: 0, structureType: STRUCTURE_STORAGE},
    {x: 0, y: 1, structureType: STRUCTURE_LINK},
];

// Containers from RCL 0. The link buffer waits for a spare link slot.
const FASTFILL_BUFFER_OFFSETS = [
    {x: 5, y: 3, structureType: STRUCTURE_CONTAINER},
    {x: 5, y: 7, structureType: STRUCTURE_CONTAINER},
    {x: 5, y: 5, structureType: STRUCTURE_LINK},
];

const FASTFILL_EXT_CAP = [0, 0, 5, 10, 20, 30, 40, 50, 60];
const FASTFILL_EXTENSION_LIMIT = 60;

function fastfillKey(x, y) {
    return x + ',' + y;
}

function fastfillCheby(ax, ay, bx, by) {
    return Math.max(Math.abs(ax - bx), Math.abs(ay - by));
}

function buildFastfillGeometry() {
    const reserved = new Map();
    const hold = (x, y, kind) => reserved.set(fastfillKey(x, y), kind);
    hold(FASTFILL_HUB_OFFSET.x, FASTFILL_HUB_OFFSET.y, 'hub');
    for (let i = 0; i < FASTFILL_SEAT_OFFSETS.length; i++) {
        hold(FASTFILL_SEAT_OFFSETS[i].x, FASTFILL_SEAT_OFFSETS[i].y, 'seat');
    }
    for (let i = 0; i < FASTFILL_ROAD_OFFSETS.length; i++) {
        hold(FASTFILL_ROAD_OFFSETS[i].x, FASTFILL_ROAD_OFFSETS[i].y, 'road');
    }
    for (let i = 0; i < FASTFILL_BUFFER_OFFSETS.length; i++) {
        const b = FASTFILL_BUFFER_OFFSETS[i];
        hold(b.x, b.y, 'buffer');
    }
    for (let i = 0; i < FASTFILL_CORE_OFFSETS.length; i++) {
        const c = FASTFILL_CORE_OFFSETS[i];
        hold(c.x, c.y, 'core');
    }

    const clustered = [];
    for (let s = 0; s < FASTFILL_SEAT_OFFSETS.length; s++) {
        const seat = FASTFILL_SEAT_OFFSETS[s];
        for (let dx = -1; dx <= 1; dx++) {
            for (let dy = -1; dy <= 1; dy++) {
                if (!dx && !dy) continue;
                const x = seat.x + dx;
                const y = seat.y + dy;
                if (reserved.has(fastfillKey(x, y))) continue;
                clustered.push({x, y, seat: s});
                reserved.set(fastfillKey(x, y), 'ext');
            }
        }
    }
    clustered.sort((a, b) => a.seat - b.seat || a.y - b.y || a.x - b.x);

    const cumulative = [];
    for (let i = 0; i < FASTFILL_SEAT_OFFSETS.length; i++) cumulative[i] = 0;
    for (let i = 0; i < clustered.length; i++) cumulative[clustered[i].seat]++;
    for (let i = 1; i < cumulative.length; i++) cumulative[i] += cumulative[i - 1];

    const outer = [];
    const consider = (x, y) => {
        const key = fastfillKey(x, y);
        if (reserved.has(key)) return;
        if (x < -8 || x > 16 || y < -6 || y > 16) return;
        reserved.set(key, 'outer');
        outer.push({x, y});
    };
    for (let s = 0; s < FASTFILL_SEAT_OFFSETS.length; s++) {
        const seat = FASTFILL_SEAT_OFFSETS[s];
        for (let dx = -2; dx <= 2; dx++) {
            for (let dy = -2; dy <= 2; dy++) {
                if (fastfillCheby(0, 0, dx, dy) !== 2) continue;
                consider(seat.x + dx, seat.y + dy);
            }
        }
    }
    const hubLink = FASTFILL_CORE_OFFSETS.find(c => c.structureType === STRUCTURE_LINK);
    for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
            if (!dx && !dy) continue;
            consider(hubLink.x + dx, hubLink.y + dy);
        }
    }
    for (let s = 0; s < FASTFILL_SEAT_OFFSETS.length; s++) {
        const seat = FASTFILL_SEAT_OFFSETS[s];
        for (let dx = -3; dx <= 3; dx++) {
            for (let dy = -3; dy <= 3; dy++) {
                if (fastfillCheby(0, 0, dx, dy) !== 3) continue;
                const x = seat.x + dx;
                const y = seat.y + dy;
                if (x < 1 && y < 2) continue;
                consider(x, y);
            }
        }
    }
    const linkBuf = FASTFILL_BUFFER_OFFSETS.find(b => b.structureType === STRUCTURE_LINK);
    outer.sort((a, b) => fastfillCheby(a.x, a.y, linkBuf.x, linkBuf.y)
        - fastfillCheby(b.x, b.y, linkBuf.x, linkBuf.y) || a.y - b.y || a.x - b.x);
    const roomLeft = FASTFILL_EXTENSION_LIMIT - clustered.length;
    if (outer.length > roomLeft) outer.length = roomLeft;

    return {
        cluster: clustered.map(p => ({x: p.x, y: p.y})),
        cumulative,
        outer: outer.map(p => ({x: p.x, y: p.y})),
    };
}

const FASTFILL_GEOM = buildFastfillGeometry();
const FASTFILL_CLUSTER_OFFSETS = FASTFILL_GEOM.cluster;
const FASTFILL_CLUSTER_CUMULATIVE = FASTFILL_GEOM.cumulative;
const FASTFILL_OUTER_OFFSETS = FASTFILL_GEOM.outer;

function offsetsByType(list, structureType) {
    const pos = [];
    for (let i = 0; i < list.length; i++) {
        if (list[i].structureType === structureType) pos.push({x: list[i].x, y: list[i].y});
    }
    return pos;
}

const fastfillTemplate = [
    {structureType: STRUCTURE_SPAWN, pos: offsetsByType(FASTFILL_CORE_OFFSETS, STRUCTURE_SPAWN)},
    {structureType: STRUCTURE_TERMINAL, pos: offsetsByType(FASTFILL_CORE_OFFSETS, STRUCTURE_TERMINAL)},
    {structureType: STRUCTURE_STORAGE, pos: offsetsByType(FASTFILL_CORE_OFFSETS, STRUCTURE_STORAGE)},
    {
        structureType: STRUCTURE_LINK,
        pos: offsetsByType(FASTFILL_CORE_OFFSETS, STRUCTURE_LINK)
            .concat(offsetsByType(FASTFILL_BUFFER_OFFSETS, STRUCTURE_LINK)),
    },
    {structureType: STRUCTURE_CONTAINER, pos: offsetsByType(FASTFILL_BUFFER_OFFSETS, STRUCTURE_CONTAINER)},
    {
        structureType: STRUCTURE_EXTENSION,
        pos: FASTFILL_CLUSTER_OFFSETS.concat(FASTFILL_OUTER_OFFSETS),
    },
    {structureType: STRUCTURE_ROAD, pos: FASTFILL_ROAD_OFFSETS.map(p => ({x: p.x, y: p.y}))},
];

function fastfillLinkBufferOffset() {
    for (let i = 0; i < FASTFILL_BUFFER_OFFSETS.length; i++) {
        if (FASTFILL_BUFFER_OFFSETS[i].structureType === STRUCTURE_LINK) return FASTFILL_BUFFER_OFFSETS[i];
    }
    return null;
}

function shiftOffset(hubX, hubY, off) {
    return {x: hubX + off.x, y: hubY + off.y};
}

function fastfillRequiredOffsets() {
    const tiles = [{x: FASTFILL_HUB_OFFSET.x, y: FASTFILL_HUB_OFFSET.y, kind: 'hub'}];
    for (let i = 0; i < FASTFILL_CORE_OFFSETS.length; i++) {
        const c = FASTFILL_CORE_OFFSETS[i];
        tiles.push({x: c.x, y: c.y, kind: c.structureType});
    }
    for (let i = 0; i < FASTFILL_SEAT_OFFSETS.length; i++) {
        tiles.push({x: FASTFILL_SEAT_OFFSETS[i].x, y: FASTFILL_SEAT_OFFSETS[i].y, kind: 'seat'});
    }
    for (let i = 0; i < FASTFILL_ROAD_OFFSETS.length; i++) {
        tiles.push({x: FASTFILL_ROAD_OFFSETS[i].x, y: FASTFILL_ROAD_OFFSETS[i].y, kind: 'road'});
    }
    for (let i = 0; i < FASTFILL_BUFFER_OFFSETS.length; i++) {
        const b = FASTFILL_BUFFER_OFFSETS[i];
        tiles.push({x: b.x, y: b.y, kind: b.structureType});
    }
    for (let i = 0; i < FASTFILL_CLUSTER_OFFSETS.length; i++) {
        tiles.push({x: FASTFILL_CLUSTER_OFFSETS[i].x, y: FASTFILL_CLUSTER_OFFSETS[i].y, kind: 'extension'});
    }
    return tiles;
}

/**
 * True when every required fastfill tile is in-bounds and not a wall.
 * `tileOk(x, y)` can reject controller/source/mineral clearance. Outer
 * extensions are not required — a single blocked outer tile must not
 * reject the stamp.
 * @param {{get: function(number, number): number}} terrain
 */
function fastfillStampFits(terrain, hubX, hubY, tileOk) {
    if (!terrain || typeof terrain.get !== 'function') return false;
    if (typeof hubX !== 'number' || typeof hubY !== 'number') return false;
    const required = fastfillRequiredOffsets();
    const wall = typeof TERRAIN_MASK_WALL === 'number' ? TERRAIN_MASK_WALL : 1;
    for (let i = 0; i < required.length; i++) {
        const x = hubX + required[i].x;
        const y = hubY + required[i].y;
        if (x < 1 || x > 48 || y < 1 || y > 48) return false;
        if (terrain.get(x, y) === wall) return false;
        if (tileOk && !tileOk(x, y)) return false;
    }
    return true;
}

/**
 * Cluster extensions first (range 1 of a seat), then the outer ring, capped
 * at 60. `tileOpen(x, y)` drops tiles the terrain cannot hold. Missing
 * predicate keeps the full planned set (absolute coordinates).
 */
function fastfillExtensionTiles(hubX, hubY, tileOpen) {
    const out = [];
    const push = (off) => {
        const x = hubX + off.x;
        const y = hubY + off.y;
        if (x < 1 || x > 48 || y < 1 || y > 48) return;
        if (tileOpen && !tileOpen(x, y)) return;
        if (out.length >= FASTFILL_EXTENSION_LIMIT) return;
        out.push({x, y});
    };
    for (let i = 0; i < FASTFILL_CLUSTER_OFFSETS.length; i++) push(FASTFILL_CLUSTER_OFFSETS[i]);
    for (let i = 0; i < FASTFILL_OUTER_OFFSETS.length; i++) push(FASTFILL_OUTER_OFFSETS[i]);
    return out;
}

/** How many stationary fillers this RCL needs to cover the cluster it can build. */
function fastfillFillerQuota(level) {
    const cap = FASTFILL_EXT_CAP[level] || 0;
    if (cap <= 0) return 0;
    const cum = FASTFILL_CLUSTER_CUMULATIVE;
    for (let i = 0; i < cum.length; i++) {
        if (cum[i] >= cap || i === cum.length - 1) return i + 1;
    }
    return cum.length;
}

function fastfillInteriorTiles(hubX, hubY) {
    const required = fastfillRequiredOffsets();
    const tiles = [];
    const seen = new Set();
    for (let i = 0; i < required.length; i++) {
        const x = hubX + required[i].x;
        const y = hubY + required[i].y;
        const key = fastfillKey(x, y);
        if (seen.has(key)) continue;
        seen.add(key);
        tiles.push({x, y, kind: required[i].kind});
    }
    return tiles;
}

/** Rampart seeds: the whole required footprint, including seats and the road lane. */
function fastfillProtectSeeds(hubX, hubY) {
    return fastfillInteriorTiles(hubX, hubY).map(t => ({x: t.x, y: t.y}));
}

/**
 * Tiles that must stay free of extensions (seats, roads, core, buffers, hub).
 */
function fastfillBlockedKeys(hubX, hubY) {
    const keys = new Set();
    const tiles = fastfillInteriorTiles(hubX, hubY);
    for (let i = 0; i < tiles.length; i++) {
        if (tiles[i].kind === 'extension') continue;
        keys.add(fastfillKey(tiles[i].x, tiles[i].y));
    }
    return keys;
}

function fastfillInteriorKeys(hubX, hubY) {
    const keys = new Set();
    const tiles = fastfillInteriorTiles(hubX, hubY);
    for (let i = 0; i < tiles.length; i++) keys.add(fastfillKey(tiles[i].x, tiles[i].y));
    return keys;
}

/**
 * Flood from the map edge around the seed set (8-connected, walls blocked).
 * The cut is the exterior tiles that touch a seed — the rampart ring the
 * min-cut is asked to cover. Seeds themselves are not exterior.
 */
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
        const key = fastfillKey(x, y);
        if (interior.has(key) || exterior.has(key)) return;
        if (get(x, y) === wall) return;
        exterior.add(key);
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
    exterior.forEach(key => keys.push(key));
    for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        const comma = key.indexOf(',');
        const x = Number(key.slice(0, comma));
        const y = Number(key.slice(comma + 1));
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
    if (mode === 'fastfill') return fastfillTemplate;
    if (mode === 'dynamic') return coreTemplate;
    return bunkerTemplate;
}

function fastfillSeatsFromRoom(room) {
    const plan = room && room.memory && room.memory.plan;
    if (!plan || plan.mode !== 'fastfill') return null;
    const stored = plan.anchors && plan.anchors.seats;
    if (stored && stored.length) return stored;
    const hub = plan.anchors && plan.anchors.hub;
    if (!hub || hub.x == null || hub.y == null) return null;
    const seats = [];
    for (let i = 0; i < FASTFILL_SEAT_OFFSETS.length; i++) {
        seats.push(shiftOffset(hub.x, hub.y, FASTFILL_SEAT_OFFSETS[i]));
    }
    return seats;
}

function fastfillHubOf(room) {
    const plan = room && room.memory && room.memory.plan;
    const hub = (plan && plan.anchors && plan.anchors.hub) || (room && room.hub);
    if (!hub || hub.x == null || hub.y == null) return null;
    return hub;
}

function fastfillBuffersFromRoom(room) {
    const plan = room && room.memory && room.memory.plan;
    if (!plan || plan.mode !== 'fastfill') return null;
    const stored = plan.anchors && plan.anchors.buffers;
    if (stored && stored.length) return stored;
    const hub = fastfillHubOf(room);
    if (!hub) return null;
    const buffers = [];
    for (let i = 0; i < FASTFILL_BUFFER_OFFSETS.length; i++) {
        const off = FASTFILL_BUFFER_OFFSETS[i];
        buffers.push({
            x: hub.x + off.x,
            y: hub.y + off.y,
            structureType: off.structureType,
        });
    }
    return buffers;
}

function isOnFastfillStamp(hub, pos, structureType) {
    if (!hub || !pos || pos.x == null || pos.y == null) return false;
    const dx = pos.x - hub.x;
    const dy = pos.y - hub.y;
    for (let i = 0; i < FASTFILL_CORE_OFFSETS.length; i++) {
        const off = FASTFILL_CORE_OFFSETS[i];
        if (off.x === dx && off.y === dy) {
            if (!structureType || off.structureType === structureType) return true;
        }
    }
    if (structureType === STRUCTURE_CONTAINER || structureType === STRUCTURE_LINK) {
        for (let i = 0; i < FASTFILL_BUFFER_OFFSETS.length; i++) {
            const off = FASTFILL_BUFFER_OFFSETS[i];
            if (off.x === dx && off.y === dy
                && (!structureType || off.structureType === structureType)) return true;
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

/**
 * 255 blocks the seat. Null leaves the matrix alone so the assigned filler
 * can still walk onto an empty seat. Everyone else, including a filler that
 * is already seated, is blocked. Callers only invoke this in fastfill mode;
 * occupied tiles are also blocked by the creep cost pass.
 */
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
    if (!room || !room.hub || room.hub.x == null) return null;
    if (roomLayoutMode(room) !== 'fastfill') return null;
    const off = fastfillLinkBufferOffset();
    if (!off) return null;
    return shiftOffset(room.hub.x, room.hub.y, off);
}

/**
 * Spare link after hub, sources, and the controller (plus one remote exit
 * at RCL 8). Below that the battery tile stays empty and the containers
 * are the drop buffer.
 */
function fastfillBatteryLinkAllowed(room) {
    if (!room || !room.controller) return false;
    if (roomLayoutMode(room) !== 'fastfill') return false;
    const level = room.controller.level || 0;
    const table = typeof CONTROLLER_STRUCTURES !== 'undefined' ? CONTROLLER_STRUCTURES[STRUCTURE_LINK] : null;
    const cap = table ? (table[level] || 0) : 0;
    if (cap < 3) return false;
    const sources = (room.sources && room.sources.length) || 1;
    let essential = 1 + Math.min(sources, 2) + 1;
    if (level >= 8) essential += 1;
    return cap > essential;
}

module.exports = {
    bunkerTemplate,
    coreTemplate,
    hubLinkOffset,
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
    FASTFILL_EXTENSION_LIMIT,
    fastfillRequiredOffsets,
    fastfillStampFits,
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
    isOnFastfillStamp,
    fastfillSeatPathCost,
    fastfillLinkBufferOffset,
    fastfillBatteryPos,
    fastfillBatteryLinkAllowed,
};