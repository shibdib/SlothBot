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
const FASTFILL_STANDOFF_TOWER = FASTFILL_STANDOFF_OUTER;
const FASTFILL_HAULER_WALK_MAX = 12;
/** Planned walk vs empty-room walk to a key dest may grow by this many hops. */
const FASTFILL_KEY_PATH_SLACK = 12;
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

function buildFastfillBase(mode) {
    const compact = mode === 1 || mode === 'compact';
    const ring = mode === 2 || mode === 'ring';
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
    // (0,2) is the south apron continuation. Parking powerSpawn there made
    // (0,1) a unique cut (gen-sources 21,24). Keep that tile a through-road.
    hold(0, 2, 'road', {group: 'hub'});
    hold(1, 2, STRUCTURE_POWER_SPAWN);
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

    if (ring) {
        // Hub fill + ring only. Tight maps keep labs via a separate pack.
        hold(3, 1, STRUCTURE_SPAWN, {role: 'hubSpawn2'});
        hold(-1, 3, STRUCTURE_SPAWN, {role: 'hubSpawn3'});
        hold(3, -2, STRUCTURE_TOWER, {group: 'hub'});
        hold(-3, 1, STRUCTURE_TOWER, {group: 'hub'});
        hold(2, 3, STRUCTURE_TOWER, {group: 'hub'});
        hold(-2, 1, STRUCTURE_TOWER, {group: 'hub'});
    } else if (compact) {
        addSquare(-5, -6, 'sq0', [STRUCTURE_SPAWN, STRUCTURE_TOWER, STRUCTURE_TOWER, 'ext']);
        hold(3, 1, STRUCTURE_SPAWN, {role: 'hubSpawn2'});
        hold(3, -2, STRUCTURE_TOWER, {group: 'hub'});
        hold(-3, 1, STRUCTURE_TOWER, {group: 'hub'});
    } else {
        addSquare(-5, -6, 'sq0', [STRUCTURE_SPAWN, STRUCTURE_TOWER, STRUCTURE_TOWER, 'ext']);
        addSquare(5, -6, 'sq1', [STRUCTURE_SPAWN, STRUCTURE_TOWER, STRUCTURE_TOWER, 'ext']);
    }

    for (let s = 0; s < hubSeats.length; s++) {
        const seat = hubSeats[s];
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (!dx && !dy) continue;
                hold(seat.x + dx, seat.y + dy, 'ext', {group: 'hub'});
            }
        }
    }
    const blocking = (v) => v && v.kind !== 'road' && v.kind !== 'seat' && v.kind !== 'hub'
        && v.kind !== STRUCTURE_CONTAINER;
    const cards = [[0, -2], [0, 2], [-2, 0], [2, 0]];
    const sidePairs = [
        [[-1, -2], [1, -2]],
        [[-1, 2], [1, 2]],
        [[-2, -1], [-2, 1]],
        [[2, -1], [2, 1]],
    ];
    for (let i = 0; i < 4; i++) {
        const c = reserved.get(fastfillKey(cards[i][0], cards[i][1]));
        if (blocking(c)) continue;
        const aKey = fastfillKey(sidePairs[i][0][0], sidePairs[i][0][1]);
        const bKey = fastfillKey(sidePairs[i][1][0], sidePairs[i][1][1]);
        const a = reserved.get(aKey);
        const b = reserved.get(bKey);
        if (!blocking(a) || !blocking(b)) continue;
        if (a && a.kind === 'ext') {
            reserved.delete(aKey);
            hold(sidePairs[i][0][0], sidePairs[i][0][1], 'road', {group: 'hub'});
        } else if (b && b.kind === 'ext') {
            reserved.delete(bKey);
            hold(sidePairs[i][1][0], sidePairs[i][1][1], 'road', {group: 'hub'});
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

    const extras = [];
    const storageCheby = 22;
    const want = Math.max(0, FASTFILL_EXTENSION_LIMIT - cluster.length);
    const poolCap = want + 24;
    const CARD = [[0, -1], [0, 1], [-1, 0], [1, 0]];
    function roadAdj(x, y) {
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (!dx && !dy) continue;
                const n = reserved.get(fastfillKey(x + dx, y + dy));
                if (n && n.kind === 'road') return true;
            }
        }
        return false;
    }
    // Extra hub spawns sit off the seat ring. One road toward the hub, and
    // do not pack extras on it — that walled the collar.
    reserved.forEach(v => {
        if (v.kind !== STRUCTURE_SPAWN) return;
        if (roadAdj(v.x, v.y)) return;
        const nbs = [];
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (!dx && !dy) continue;
                nbs.push({
                    x: v.x + dx,
                    y: v.y + dy,
                    d: fastfillCheby(v.x + dx, v.y + dy, 0, 0),
                });
            }
        }
        nbs.sort((a, b) => a.d - b.d || a.y - b.y || a.x - b.x);
        for (let i = 0; i < nbs.length; i++) {
            if (reserved.has(fastfillKey(nbs[i].x, nbs[i].y))) continue;
            hold(nbs[i].x, nbs[i].y, 'road', {group: 'spawnRoad'});
            break;
        }
    });
    function extraOk(x, y) {
        if (reserved.has(fastfillKey(x, y))) return false;
        if (fastfillCheby(x, y, -1, -1) > storageCheby) return false;
        // Hub sitters cannot reach extras packed against storage/terminal;
        // those tiles boxed collar roads into dead-end pockets.
        if (fastfillCheby(x, y, -1, -1) <= 1) return false;
        if (fastfillCheby(x, y, -1, 1) <= 1) return false;
        return roadAdj(x, y);
    }
    // Road-lined stamps: each road serves up to 4–6 extras (plus, then
    // diagonals). Loose seat-adjacent backfill is not a hauler stand.
    // Hub/apron roads stay through-roads: cluster extras already sit on
    // the seats. Packing more here enclosed the storage collar.
    function takeAroundRoad(rx, ry, cap) {
        const road = reserved.get(fastfillKey(rx, ry));
        if (road && (road.group === 'spawnRoad' || road.group === 'hub')) return 0;
        const around = [];
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (!dx && !dy) continue;
                const x = rx + dx;
                const y = ry + dy;
                if (!extraOk(x, y)) continue;
                around.push({x, y, d: fastfillCheby(x, y, -1, -1), diag: !!(dx && dy)});
            }
        }
        around.sort((a, b) => (a.diag - b.diag) || a.d - b.d || a.y - b.y || a.x - b.x);
        let n = 0;
        const limit = cap || 6;
        for (let i = 0; i < around.length && n < limit && extras.length < poolCap; i++) {
            const t = around[i];
            if (!extraOk(t.x, t.y)) continue;
            hold(t.x, t.y, 'ext', {group: 'extra'});
            extras.push({x: t.x, y: t.y});
            n++;
        }
        return n;
    }
    const roadList = [];
    reserved.forEach(v => { if (v.kind === 'road') roadList.push(v); });
    roadList.sort((a, b) => fastfillCheby(a.x, a.y, -1, -1) - fastfillCheby(b.x, b.y, -1, -1)
        || a.y - b.y || a.x - b.x);
    for (let i = 0; i < roadList.length && extras.length < poolCap; i++) {
        takeAroundRoad(roadList[i].x, roadList[i].y, 6);
    }
    // Plus-road spurs: one extra road + up to 4 cardinal extras, closer
    // to storage first, so the unfilled field stays on the road net.
    if (extras.length < want) {
        const spurs = [];
        for (let i = 0; i < roadList.length; i++) {
            const r = roadList[i];
            for (let c = 0; c < 4; c++) {
                const sx = r.x + CARD[c][0];
                const sy = r.y + CARD[c][1];
                if (reserved.has(fastfillKey(sx, sy))) continue;
                if (fastfillCheby(sx, sy, -1, -1) > storageCheby + 1) continue;
                let free = 0;
                for (let k = 0; k < 4; k++) {
                    const ex = sx + CARD[k][0];
                    const ey = sy + CARD[k][1];
                    if (reserved.has(fastfillKey(ex, ey))) continue;
                    if (fastfillCheby(ex, ey, -1, -1) > storageCheby) continue;
                    free++;
                }
                if (free >= 3) spurs.push({x: sx, y: sy, d: fastfillCheby(sx, sy, -1, -1)});
            }
        }
        spurs.sort((a, b) => a.d - b.d || a.y - b.y || a.x - b.x);
        for (let i = 0; i < spurs.length && extras.length < poolCap; i++) {
            const s = spurs[i];
            if (reserved.has(fastfillKey(s.x, s.y))) continue;
            if (!hold(s.x, s.y, 'road', {group: 'extra'})) continue;
            takeAroundRoad(s.x, s.y, 4);
        }
    }
    function rebuildExtras() {
        extras.length = 0;
        reserved.forEach(v => {
            if (v.kind === 'ext' && v.group === 'extra') extras.push({x: v.x, y: v.y});
        });
        extras.sort((a, b) => fastfillCheby(a.x, a.y, -1, -1) - fastfillCheby(b.x, b.y, -1, -1)
            || a.y - b.y || a.x - b.x);
    }
    // Every stamp road must 8-connect along roads to a storage-adjacent
    // road. Drop extra-group tiles that enclose a pocket, then drop extra
    // spur roads that still sit off the net.
    function pruneEnclosedRoadExtras() {
        const st = {x: -1, y: -1};
        for (let guard = 0; guard < 8; guard++) {
            const reached = new Set();
            const q = [];
            reserved.forEach(v => {
                if (v.kind !== 'road') return;
                if (fastfillCheby(v.x, v.y, st.x, st.y) !== 1) return;
                const k = fastfillKey(v.x, v.y);
                if (reached.has(k)) return;
                reached.add(k);
                q.push(v);
            });
            let qi = 0;
            while (qi < q.length) {
                const t = q[qi++];
                for (let dy = -1; dy <= 1; dy++) {
                    for (let dx = -1; dx <= 1; dx++) {
                        if (!dx && !dy) continue;
                        const n = reserved.get(fastfillKey(t.x + dx, t.y + dy));
                        if (!n || n.kind !== 'road') continue;
                        const k = fastfillKey(n.x, n.y);
                        if (reached.has(k)) continue;
                        reached.add(k);
                        q.push(n);
                    }
                }
            }
            const drop = [];
            reserved.forEach(v => {
                if (v.kind !== 'road') return;
                if (reached.has(fastfillKey(v.x, v.y))) return;
                // Stamp hub/lab/square roads are reached by walking the
                // hub stand. Spawn spur roads stay for hauler access.
                // Only extra spur pockets get extras dropped.
                if (v.group !== 'extra') return;
                drop.push(fastfillKey(v.x, v.y));
                for (let dy = -1; dy <= 1; dy++) {
                    for (let dx = -1; dx <= 1; dx++) {
                        if (!dx && !dy) continue;
                        const k = fastfillKey(v.x + dx, v.y + dy);
                        const n = reserved.get(k);
                        if (!n || n.kind !== 'ext' || n.group !== 'extra') continue;
                        drop.push(k);
                    }
                }
            });
            if (!drop.length) break;
            for (let i = 0; i < drop.length; i++) reserved.delete(drop[i]);
        }
        rebuildExtras();
    }
    pruneEnclosedRoadExtras();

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
        {x: 1, y: 2, structureType: STRUCTURE_POWER_SPAWN, minRcl: 8},
        {x: 2, y: 1, structureType: STRUCTURE_NUKER, minRcl: 8},
        {x: 2, y: 2, structureType: STRUCTURE_OBSERVER, minRcl: 8},
    ];

    const required = [];
    const requiredFit = [];
    reserved.forEach(v => {
        if (v.kind === 'ext' && v.group === 'extra') return;
        // Extra spur roads are optional. Putting them in requiredFit made
        // stamp-fit fail whenever a spur sat on a wall, so tight rooms
        // kept only pocket hubs.
        if (v.kind === 'road' && v.group === 'extra') return;
        const tile = {x: v.x, y: v.y, kind: v.kind === 'ext' ? 'extension' : v.kind};
        required.push(tile);
        if (v.kind === STRUCTURE_LAB || (v.kind === 'road' && v.group === 'lab')) return;
        if (v.kind === STRUCTURE_FACTORY || v.kind === STRUCTURE_POWER_SPAWN
            || v.kind === STRUCTURE_NUKER || v.kind === STRUCTURE_OBSERVER) return;
        requiredFit.push(tile);
    });

    return {
        seats,
        roads: list('road'),
        core,
        buffers,
        cluster,
        outer: extras.slice(0, want),
        outerPool: extras,
        towers: list(STRUCTURE_TOWER),
        labs: list(STRUCTURE_LAB),
        lab: labHub,
        specials,
        required,
        requiredFit,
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
    const outerPool = mapList(base.outerPool && base.outerPool.length ? base.outerPool : base.outer);
    const towers = mapList(base.towers);
    const labs = mapList(base.labs);
    const specials = mapList(base.specials);
    const required = mapList(base.required);
    const requiredFit = mapList(base.requiredFit);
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
    // Hub spawn (cheby 1) before square/ring spawns so an off-stamp bootstrap
    // spawn cannot consume the RCL cap and leave the hub-ring spawn tile as a
    // haul road — that opens a single collar exit after extras land.
    const spawnPos = offsetsBy(core, STRUCTURE_SPAWN);
    spawnPos.sort((a, b) => {
        const da = Math.max(Math.abs(a.x), Math.abs(a.y));
        const db = Math.max(Math.abs(b.x), Math.abs(b.y));
        return (da - db) || (a.y - b.y) || (a.x - b.x);
    });
    const template = [
        {structureType: STRUCTURE_SPAWN, pos: spawnPos},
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
        rot, seats, roads, core, buffers, cluster, outer, outerPool, towers, labs, specials, required,
        requiredFit, hubLink, squareLinks, lab, cumulative: cum, template,
    };
}

const FASTFILL_BASE = buildFastfillBase(0);
const FASTFILL_COMPACT_BASE = buildFastfillBase(1);
const FASTFILL_RING_BASE = buildFastfillBase(2);
const FASTFILL_GEOMS = [
    finalizeGeom(FASTFILL_BASE, 0),
    finalizeGeom(FASTFILL_BASE, 1),
    finalizeGeom(FASTFILL_BASE, 2),
    finalizeGeom(FASTFILL_BASE, 3),
];
const FASTFILL_COMPACT_GEOMS = [
    finalizeGeom(FASTFILL_COMPACT_BASE, 0),
    finalizeGeom(FASTFILL_COMPACT_BASE, 1),
    finalizeGeom(FASTFILL_COMPACT_BASE, 2),
    finalizeGeom(FASTFILL_COMPACT_BASE, 3),
];
const FASTFILL_RING_GEOMS = [
    finalizeGeom(FASTFILL_RING_BASE, 0),
    finalizeGeom(FASTFILL_RING_BASE, 1),
    finalizeGeom(FASTFILL_RING_BASE, 2),
    finalizeGeom(FASTFILL_RING_BASE, 3),
];
FASTFILL_GEOMS.forEach((g) => { g.variant = 0; });
FASTFILL_COMPACT_GEOMS.forEach((g) => { g.variant = 1; });
FASTFILL_RING_GEOMS.forEach((g) => { g.variant = 2; });

function variantId(variant) {
    if (variant === 2 || variant === 'ring') return 2;
    if (variant === 1 || variant === 'compact') return 1;
    return 0;
}

function geomFor(rot, variant) {
    const packs = [FASTFILL_GEOMS, FASTFILL_COMPACT_GEOMS, FASTFILL_RING_GEOMS];
    const pack = packs[variantId(variant)] || FASTFILL_GEOMS;
    return pack[(rot === 1 || rot === 2 || rot === 3) ? rot : 0];
}

function fastfillRotationOf(room) {
    const plan = room && room.memory && room.memory.plan;
    const rot = plan && plan.anchors && plan.anchors.fastfillRot;
    return (rot === 1 || rot === 2 || rot === 3) ? rot : 0;
}

function fastfillVariantOf(room) {
    const plan = room && room.memory && room.memory.plan;
    return variantId(plan && plan.anchors && plan.anchors.fastfillVariant);
}

function geomForRoom(room) {
    return geomFor(fastfillRotationOf(room), fastfillVariantOf(room));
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

function buildExitDistMap(terrain) {
    const wall = typeof TERRAIN_MASK_WALL === 'number' ? TERRAIN_MASK_WALL : 1;
    const dist = new Uint8Array(2500);
    for (let i = 0; i < 2500; i++) dist[i] = 255;
    const q = [];
    const push = (x, y) => {
        if (x < 0 || y < 0 || x > 49 || y > 49) return;
        const i = y * 50 + x;
        if (dist[i] !== 255) return;
        if (terrain.get(x, y) === wall) return;
        dist[i] = 0;
        q.push(x, y);
    };
    for (let i = 0; i < 50; i++) {
        push(i, 0);
        push(i, 49);
        push(0, i);
        push(49, i);
    }
    let qi = 0;
    while (qi < q.length) {
        const x = q[qi++];
        const y = q[qi++];
        const d = dist[y * 50 + x];
        for (let dx = -1; dx <= 1; dx++) {
            for (let dy = -1; dy <= 1; dy++) {
                if (!dx && !dy) continue;
                const nx = x + dx;
                const ny = y + dy;
                if (nx < 0 || ny < 0 || nx > 49 || ny > 49) continue;
                if (terrain.get(nx, ny) === wall) continue;
                const ni = ny * 50 + nx;
                const nd = d + 1;
                if (dist[ni] <= nd) continue;
                dist[ni] = nd;
                q.push(nx, ny);
            }
        }
    }
    return dist;
}

function ensureTerrainExitDist(terrain) {
    if (!terrain || typeof terrain.get !== 'function') return null;
    if (terrain._ffExitDist) return terrain._ffExitDist;
    terrain._ffExitDist = buildExitDistMap(terrain);
    return terrain._ffExitDist;
}

function tileStandoffNeed(kind) {
    if (kind === STRUCTURE_TOWER || kind === 'tower') return FASTFILL_STANDOFF_TOWER;
    if (FASTFILL_CORE_KINDS[kind]) return FASTFILL_STANDOFF_CORE;
    if (FASTFILL_OUTER_KINDS[kind] || kind === 'extension') return FASTFILL_STANDOFF_OUTER;
    return 0;
}

function tileStandoffOk(x, y, kind, exitDist) {
    const need = tileStandoffNeed(kind);
    if (!need) return true;
    // Seal contour is clipped off the 0/1/48/49 barrier strip, so a structure
    // needs two extra tiles of map-edge room beyond the Cheby need.
    const edge = Math.min(x, y, 49 - x, 49 - y);
    if (edge < need + 2) return false;
    const walk = exitDistAt(x, y, exitDist);
    return walk >= need;
}

/**
 * True when the square/hub stamp sits in-bounds on open terrain with exit
 * standoff. Labs are scored separately so a tight map can keep the squares
 * and let the 10-lab pack pick its own anchor. Extra extensions are not
 * required to fit — a short outer ring must not reject the hub.
 */
function fastfillStampFits(terrain, hubX, hubY, tileOk, rot, exitDist, skipHop, variant, relaxExtras, skipStandoff) {
    if (!terrain || typeof terrain.get !== 'function') return false;
    if (typeof hubX !== 'number' || typeof hubY !== 'number') return false;
    const geom = geomFor(rot, variant);
    const wall = typeof TERRAIN_MASK_WALL === 'number' ? TERRAIN_MASK_WALL : 1;
    const open = (x, y, kind) => {
        if (x < 1 || x > 48 || y < 1 || y > 48) return false;
        if (terrain.get(x, y) === wall) return false;
        if (tileOk && !tileOk(x, y)) return false;
        if (!skipStandoff && !tileStandoffOk(x, y, kind, exitDist)) return false;
        return true;
    };
    const req = geom.requiredFit || geom.required;
    for (let i = 0; i < req.length; i++) {
        const t = req[i];
        if (!open(hubX + t.x, hubY + t.y, t.kind)) return false;
    }
    if (skipHop || relaxExtras) return true;
    const hopMap = cachedHaulerHopMap(terrain, hubX, hubY, rot, null, variant);
    let extra = 0;
    for (let i = 0; i < geom.outer.length; i++) {
        const t = geom.outer[i];
        const x = hubX + t.x;
        const y = hubY + t.y;
        if (!open(x, y, 'extension')) continue;
        if (hopMap && !fastfillHaulerWalkOk(x, y, hopMap)) continue;
        extra++;
    }
    return geom.cluster.length + extra >= FASTFILL_EXTENSION_LIMIT;
}

function fastfillLabsFit(terrain, hubX, hubY, tileOk, rot, exitDist, variant) {
    if (!terrain || typeof terrain.get !== 'function') return false;
    const geom = geomFor(rot, variant);
    const wall = typeof TERRAIN_MASK_WALL === 'number' ? TERRAIN_MASK_WALL : 1;
    const labs = geom.labs || [];
    if (!labs.length) return false;
    const open = (off, kind) => {
        const x = hubX + off.x;
        const y = hubY + off.y;
        if (x < 1 || x > 48 || y < 1 || y > 48) return false;
        if (terrain.get(x, y) === wall) return false;
        if (tileOk && !tileOk(x, y)) return false;
        if (kind && !tileStandoffOk(x, y, kind, exitDist)) return false;
        return true;
    };
    for (let i = 0; i < labs.length; i++) {
        if (!open(labs[i], STRUCTURE_LAB)) return false;
    }
    const roads = geom.roads || [];
    for (let i = 0; i < roads.length; i++) {
        if (roads[i].group !== 'lab') continue;
        if (!open(roads[i], null)) return false;
    }
    return true;
}

function extraTier(n) {
    if (n >= 60) return 0;
    if (n >= 50) return 1;
    if (n >= 40) return 2;
    return 3;
}

function fastfillCountHopExtensions(terrain, hubX, hubY, tileOk, rot, exitDist, variant) {
    if (!terrain || typeof terrain.get !== 'function') return 0;
    const geom = geomFor(rot, variant);
    const hopMap = cachedHaulerHopMap(terrain, hubX, hubY, rot, null, variant);
    const wall = typeof TERRAIN_MASK_WALL === 'number' ? TERRAIN_MASK_WALL : 1;
    let n = 0;
    const consider = (off, hop) => {
        const x = hubX + off.x;
        const y = hubY + off.y;
        if (x < 1 || x > 48 || y < 1 || y > 48) return;
        if (terrain.get(x, y) === wall) return;
        if (tileOk && !tileOk(x, y)) return;
        if (!tileStandoffOk(x, y, 'extension', exitDist)) return;
        if (hop && hopMap && !fastfillHaulerWalkOk(x, y, hopMap)) return;
        n++;
    };
    for (let i = 0; i < geom.cluster.length; i++) consider(geom.cluster[i], false);
    for (let i = 0; i < geom.outer.length; i++) consider(geom.outer[i], true);
    return n > FASTFILL_EXTENSION_LIMIT ? FASTFILL_EXTENSION_LIMIT : n;
}

function fastfillCountOpenExtensions(terrain, hubX, hubY, tileOk, rot, exitDist, variant) {
    if (!terrain || typeof terrain.get !== 'function') return 0;
    const geom = geomFor(rot, variant);
    const wall = typeof TERRAIN_MASK_WALL === 'number' ? TERRAIN_MASK_WALL : 1;
    let n = 0;
    const consider = (off) => {
        const x = hubX + off.x;
        const y = hubY + off.y;
        if (x < 1 || x > 48 || y < 1 || y > 48) return;
        if (terrain.get(x, y) === wall) return;
        if (tileOk && !tileOk(x, y)) return;
        if (!tileStandoffOk(x, y, 'extension', exitDist)) return;
        n++;
    };
    for (let i = 0; i < geom.cluster.length; i++) consider(geom.cluster[i]);
    for (let i = 0; i < geom.outer.length; i++) consider(geom.outer[i]);
    return n > FASTFILL_EXTENSION_LIMIT ? FASTFILL_EXTENSION_LIMIT : n;
}

function fastfillFitRotation(terrain, hubX, hubY, tileOk, exitDist) {
    for (let rot = 0; rot < 4; rot++) {
        if (fastfillStampFits(terrain, hubX, hubY, tileOk, rot, exitDist)) return rot;
    }
    return -1;
}

function fastfillFitStamp(terrain, hubX, hubY, tileOk, exitDist) {
    // Fresh rooms and convert only dual-square. Compact/ring remain for
    // inferFastfillHubFromLive of rooms that already built those variants.
    for (let rot = 0; rot < 4; rot++) {
        if (fastfillStampFits(terrain, hubX, hubY, tileOk, rot, exitDist, true, 0, true)) {
            return {rot, variant: 0};
        }
    }
    return null;
}

const _fitCache = Object.create(null);
const FASTFILL_FIT_SAMPLES = [
    [25, 25], [20, 20], [30, 30], [20, 30], [30, 20],
    [15, 25], [35, 25], [25, 15], [25, 35],
    [18, 22], [32, 22], [22, 32], [28, 18],
];

function fastfillFitTerrain(terrain) {
    if (!terrain || typeof terrain.get !== 'function') {
        return {ok: false, score: 0, hopN: 0, reason: 'no-terrain'};
    }
    const exitDist = ensureTerrainExitDist(terrain);
    let bestHop = 0;
    let ok = false;
    for (let i = 0; i < FASTFILL_FIT_SAMPLES.length; i++) {
        const x = FASTFILL_FIT_SAMPLES[i][0];
        const y = FASTFILL_FIT_SAMPLES[i][1];
        for (let rot = 0; rot < 4; rot++) {
            if (!fastfillStampFits(terrain, x, y, null, rot, exitDist, true, 0, true)) continue;
            ok = true;
            const n = fastfillCountHopExtensions(terrain, x, y, null, rot, exitDist, 0);
            if (n > bestHop) bestHop = n;
        }
    }
    return {
        ok,
        hopN: bestHop,
        score: ok ? Math.min(2000, 400 + bestHop * 25) : 0,
        reason: ok ? 'dual-square' : 'no-dual-square',
    };
}

/**
 * Cheap dual-square fit for claim/expansion ranking. Samples a handful of
 * hub tiles; the planner still does the full search when the room is owned.
 * Skinny rooms that cannot fit both squares score 0 so they rank below
 * open dual-square rooms. Cached per room name like swamp penalty.
 */
function fastfillFit(roomOrName) {
    if (roomOrName && typeof roomOrName.get === 'function' && roomOrName.name == null) {
        return fastfillFitTerrain(roomOrName);
    }
    const name = typeof roomOrName === 'string' ? roomOrName
        : (roomOrName && roomOrName.name);
    if (!name) return {ok: false, score: 0, hopN: 0, reason: 'no-room'};
    if (_fitCache[name]) return _fitCache[name];
    let terrain = null;
    try {
        if (typeof Game !== 'undefined' && Game.map && Game.map.getRoomTerrain) {
            terrain = Game.map.getRoomTerrain(name);
        }
    } catch (e) {
        terrain = null;
    }
    const out = fastfillFitTerrain(terrain);
    _fitCache[name] = out;
    return out;
}

function fastfillStorageOffset(rot, variant) {
    const core = geomFor(rot, variant).core;
    for (let i = 0; i < core.length; i++) {
        if (core[i].structureType === STRUCTURE_STORAGE) return core[i];
    }
    return {x: -1, y: -1};
}

/**
 * 8-connected hops from tiles adjacent to storage, treating stamp structures
 * (including planned extensions) as walls. Roads, seats, containers, and the
 * empty hub stand stay walkable. Used for unfilled extras: filled cluster
 * tiles skip this check because sitters feed them.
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

function hopMapKey(hubX, hubY, rot, maxHops, variant) {
    return hubX + ',' + hubY + ':' + ((rot === 1 || rot === 2 || rot === 3) ? rot : 0)
        + ':' + variantId(variant) + ':' + (maxHops == null ? '' : maxHops);
}

const _hopStore = Object.create(null);

function hopIndex(x, y) {
    return y * 50 + x;
}

function cachedHaulerHopMap(terrain, hubX, hubY, rot, maxHops, variant) {
    const key = hopMapKey(hubX, hubY, rot, maxHops, variant);
    if (_hopStore[key]) return _hopStore[key];
    if (terrain && terrain._ffHop && terrain._ffHop[key]) {
        _hopStore[key] = terrain._ffHop[key];
        return _hopStore[key];
    }
    const dist = fastfillHaulerHopMap(terrain, hubX, hubY, rot, maxHops, variant);
    _hopStore[key] = dist;
    if (terrain) {
        if (!terrain._ffHop) terrain._ffHop = Object.create(null);
        terrain._ffHop[key] = dist;
    }
    return dist;
}

function fastfillHaulerHopMap(terrain, hubX, hubY, rot, maxHops, variant, extraOffsets) {
    const cap = maxHops != null ? maxHops : FASTFILL_HAULER_WALK_MAX;
    const geom = geomFor(rot, variant);
    const blocked = new Uint8Array(2500);
    const addObstacles = (list) => {
        for (let i = 0; i < (list || []).length; i++) {
            const p = list[i];
            const kind = p.kind || p.structureType;
            if (!FASTFILL_HAULER_BLOCK[kind]) continue;
            const x = hubX + p.x;
            const y = hubY + p.y;
            if (x < 0 || x > 49 || y < 0 || y > 49) continue;
            blocked[hopIndex(x, y)] = 1;
        }
    };
    addObstacles(geom.required);
    addObstacles(geom.core);
    addObstacles(geom.towers);
    addObstacles(geom.labs);
    addObstacles(geom.specials);
    addObstacles(geom.buffers);
    const addXY = (list) => {
        for (let i = 0; i < (list || []).length; i++) {
            const p = list[i];
            const x = hubX + p.x;
            const y = hubY + p.y;
            if (x < 0 || x > 49 || y < 0 || y > 49) continue;
            blocked[hopIndex(x, y)] = 1;
        }
    };
    addXY(geom.cluster);
    if (extraOffsets) addXY(extraOffsets);
    const st = fastfillStorageOffset(rot, variant);
    const sx = hubX + st.x;
    const sy = hubY + st.y;
    const wall = typeof TERRAIN_MASK_WALL === 'number' ? TERRAIN_MASK_WALL : 1;
    const get = terrain && typeof terrain.get === 'function' ? terrain.get.bind(terrain) : () => 0;
    const dist = new Int16Array(2500);
    for (let i = 0; i < 2500; i++) dist[i] = -1;
    const q = [];
    const tryStart = (x, y) => {
        if (x < 0 || x > 49 || y < 0 || y > 49) return;
        const i = hopIndex(x, y);
        if (blocked[i] || dist[i] >= 0) return;
        if (get(x, y) === wall) return;
        dist[i] = 0;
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
        const d = dist[hopIndex(x, y)];
        if (d >= cap) continue;
        for (let oy = -1; oy <= 1; oy++) {
            for (let ox = -1; ox <= 1; ox++) {
                if (!ox && !oy) continue;
                const nx = x + ox;
                const ny = y + oy;
                if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
                const ni = hopIndex(nx, ny);
                if (dist[ni] >= 0 || blocked[ni]) continue;
                if (get(nx, ny) === wall) continue;
                dist[ni] = d + 1;
                q.push(nx, ny);
            }
        }
    }
    return dist;
}

function fastfillHaulerWalkOk(x, y, hopMap, maxHops) {
    const cap = maxHops != null ? maxHops : FASTFILL_HAULER_WALK_MAX;
    if (!hopMap) return true;
    for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
            const nx = x + dx;
            const ny = y + dy;
            if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
            const d = hopMap[hopIndex(nx, ny)];
            if (d >= 0 && d <= cap) return true;
        }
    }
    return false;
}

/**
 * Storage-net hops along stamp roads only. Walk-hop treated extras as
 * open ground, so unfilled tiles past hop 12 still landed (E8N1) and
 * tiles with no live road neighbor slipped through (W8N6).
 */
function fastfillGeomRoadHopMap(geom, hubX, hubY, rot, variant) {
    const cap = FASTFILL_HAULER_WALK_MAX;
    const st = fastfillStorageOffset(rot, variant);
    const sx = hubX + st.x;
    const sy = hubY + st.y;
    const roads = new Set();
    const list = (geom && geom.roads) || [];
    for (let i = 0; i < list.length; i++) {
        const x = hubX + list[i].x;
        const y = hubY + list[i].y;
        if (x < 0 || x > 49 || y < 0 || y > 49) continue;
        roads.add(fastfillKey(x, y));
    }
    const dist = new Map();
    const q = [];
    roads.forEach(function (k) {
        const comma = k.indexOf(',');
        const x = +k.slice(0, comma);
        const y = +k.slice(comma + 1);
        if (fastfillCheby(x, y, sx, sy) !== 1) return;
        dist.set(k, 0);
        q.push(k);
    });
    let qi = 0;
    while (qi < q.length) {
        const k = q[qi++];
        const d = dist.get(k);
        if (d >= cap) continue;
        const comma = k.indexOf(',');
        const x = +k.slice(0, comma);
        const y = +k.slice(comma + 1);
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (!dx && !dy) continue;
                const nk = fastfillKey(x + dx, y + dy);
                if (!roads.has(nk) || dist.has(nk)) continue;
                dist.set(nk, d + 1);
                q.push(nk);
            }
        }
    }
    return dist;
}

function fastfillGeomRoadHopOk(x, y, hopDist, maxHops) {
    const cap = maxHops != null ? maxHops : FASTFILL_HAULER_WALK_MAX;
    if (!hopDist || !hopDist.size) return true;
    let best = Infinity;
    for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
            if (!dx && !dy) continue;
            const d = hopDist.get(fastfillKey(x + dx, y + dy));
            if (d != null && d < best) best = d;
        }
    }
    return best <= cap;
}

/**
 * True when the required stamp sits in a narrow corridor that is the
 * remaining walk to an exit. Cheap scan-time reject; pick-time still
 * flood-checks full exit access.
 */
function fastfillStampBlocksCorridor(terrain, hubX, hubY, rot, variant, exitDist) {
    if (!terrain || typeof terrain.get !== 'function') return false;
    const geom = geomFor(rot, variant);
    const wall = typeof TERRAIN_MASK_WALL === 'number' ? TERRAIN_MASK_WALL : 1;
    const req = geom.requiredFit || geom.required || [];
    for (let i = 0; i < req.length; i++) {
        const x = hubX + req[i].x;
        const y = hubY + req[i].y;
        if (x < 1 || x > 48 || y < 1 || y > 48) continue;
        const ed = exitDistAt(x, y, exitDist);
        if (ed > 10) continue;
        let open = 0;
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (!dx && !dy) continue;
                const nx = x + dx;
                const ny = y + dy;
                if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
                if (terrain.get(nx, ny) === wall) continue;
                open++;
            }
        }
        if (open <= 3) return true;
    }
    return false;
}

/**
 * Owner-walkable path from the hub stand to every populated exit side,
 * treating the required stamp as walls. Extra extensions may still yield
 * to those corridors at placement time.
 */
function fastfillStampLeavesExits(terrain, hubX, hubY, rot, variant) {
    if (!terrain || typeof terrain.get !== 'function') return true;
    if (hubX < 0 || hubX > 49 || hubY < 0 || hubY > 49) return false;
    const geom = geomFor(rot, variant);
    const wall = typeof TERRAIN_MASK_WALL === 'number' ? TERRAIN_MASK_WALL : 1;
    const blocked = new Uint8Array(2500);
    const req = geom.requiredFit || geom.required || [];
    for (let i = 0; i < req.length; i++) {
        const x = hubX + req[i].x;
        const y = hubY + req[i].y;
        if (x < 0 || x > 49 || y < 0 || y > 49) continue;
        blocked[hopIndex(x, y)] = 1;
    }
    const cluster = geom.cluster || [];
    for (let i = 0; i < cluster.length; i++) {
        const x = hubX + cluster[i].x;
        const y = hubY + cluster[i].y;
        if (x < 0 || x > 49 || y < 0 || y > 49) continue;
        blocked[hopIndex(x, y)] = 1;
    }
    const seen = new Uint8Array(2500);
    const q = [];
    const push = (x, y) => {
        if (x < 0 || x > 49 || y < 0 || y > 49) return;
        const i = hopIndex(x, y);
        if (seen[i] || blocked[i]) return;
        if (terrain.get(x, y) === wall) return;
        seen[i] = 1;
        q.push(x, y);
    };
    push(hubX, hubY);
    if (!q.length) {
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (!dx && !dy) continue;
                push(hubX + dx, hubY + dy);
            }
        }
    }
    let qi = 0;
    while (qi < q.length) {
        const x = q[qi++];
        const y = q[qi++];
        for (let oy = -1; oy <= 1; oy++) {
            for (let ox = -1; ox <= 1; ox++) {
                if (!ox && !oy) continue;
                push(x + ox, y + oy);
            }
        }
    }
    const sideHas = [false, false, false, false];
    const sideReach = [false, false, false, false];
    for (let i = 0; i < 50; i++) {
        if (terrain.get(i, 0) !== wall) {
            sideHas[0] = true;
            if (seen[hopIndex(i, 0)]) sideReach[0] = true;
        }
        if (terrain.get(i, 49) !== wall) {
            sideHas[1] = true;
            if (seen[hopIndex(i, 49)]) sideReach[1] = true;
        }
        if (terrain.get(0, i) !== wall) {
            sideHas[2] = true;
            if (seen[hopIndex(0, i)]) sideReach[2] = true;
        }
        if (terrain.get(49, i) !== wall) {
            sideHas[3] = true;
            if (seen[hopIndex(49, i)]) sideReach[3] = true;
        }
    }
    for (let s = 0; s < 4; s++) {
        if (sideHas[s] && !sideReach[s]) return false;
    }
    return true;
}

/**
 * True when a walkable cheby-2 cardinal tile is walled in by the required
 * stamp and specials — a 1-wide haul collar after rotation.
 */
function fastfillStampPinchesCardinal(terrain, hubX, hubY, rot, variant) {
    if (!terrain || typeof terrain.get !== 'function') return false;
    const geom = geomFor(rot, variant);
    const wall = typeof TERRAIN_MASK_WALL === 'number' ? TERRAIN_MASK_WALL : 1;
    const blocked = new Uint8Array(2500);
    const mark = (list) => {
        for (let i = 0; i < (list || []).length; i++) {
            const x = hubX + list[i].x;
            const y = hubY + list[i].y;
            if (x < 0 || x > 49 || y < 0 || y > 49) continue;
            blocked[hopIndex(x, y)] = 1;
        }
    };
    mark(geom.requiredFit || geom.required);
    mark(geom.specials);
    const card = [[0, -2], [0, 2], [-2, 0], [2, 0]];
    const sides = [
        [[-1, -2], [1, -2]],
        [[-1, 2], [1, 2]],
        [[-2, -1], [-2, 1]],
        [[2, -1], [2, 1]],
    ];
    const open = (dx, dy) => {
        const x = hubX + dx;
        const y = hubY + dy;
        if (x < 0 || x > 49 || y < 0 || y > 49) return false;
        if (blocked[hopIndex(x, y)]) return false;
        return terrain.get(x, y) !== wall;
    };
    for (let i = 0; i < 4; i++) {
        if (!open(card[i][0], card[i][1])) continue;
        if (open(sides[i][0][0], sides[i][0][1])) continue;
        if (open(sides[i][1][0], sides[i][1][1])) continue;
        return true;
    }
    return false;
}

function stampTrafficWalkableKind(kind) {
    // Seats are not through-tiles. Haul goes around the square; seating
    // a filler on the shortest path fails construction traffic.
    return kind === 'road' || kind === 'hub'
        || kind === STRUCTURE_CONTAINER || kind === 'container';
}

/**
 * False when the required stamp + cluster pinch hub-to-goal traffic to a
 * single cheby-1–4 tile. Roads stay walkable. Starts at the first DIRS8
 * hub neighbor, matching the construction traffic check. Unreachable
 * goals (boxed start) are allowed.
 */
function fastfillStampTrafficOk(terrain, hubX, hubY, rot, variant, goals) {
    if (!terrain || typeof terrain.get !== 'function') return true;
    const list = goals || [];
    if (!list.length) return true;
    const geom = geomFor(rot, variant);
    const wall = typeof TERRAIN_MASK_WALL === 'number' ? TERRAIN_MASK_WALL : 1;
    const blocked = new Uint8Array(2500);
    const markXY = (x, y) => {
        if (x < 0 || x > 49 || y < 0 || y > 49) return;
        blocked[hopIndex(x, y)] = 1;
    };
    const markOff = (off) => {
        if (!off) return;
        const k = off.kind || off.structureType;
        if (stampTrafficWalkableKind(k)) return;
        markXY(hubX + off.x, hubY + off.y);
    };
    const req = geom.requiredFit || geom.required || [];
    for (let i = 0; i < req.length; i++) markOff(req[i]);
    const specials = geom.specials || [];
    for (let i = 0; i < specials.length; i++) markOff(specials[i]);
    const towers = geom.towers || [];
    for (let i = 0; i < towers.length; i++) markXY(hubX + towers[i].x, hubY + towers[i].y);
    const cluster = geom.cluster || [];
    for (let i = 0; i < cluster.length; i++) markXY(hubX + cluster[i].x, hubY + cluster[i].y);
    const outer = geom.outer || [];
    for (let i = 0; i < outer.length; i++) markXY(hubX + outer[i].x, hubY + outer[i].y);
    const parent = new Int16Array(2500);
    const dist = new Int16Array(2500);
    for (let i = 0; i < 2500; i++) {
        parent[i] = -1;
        dist[i] = -1;
    }
    const q = [];
    const push = (x, y, from) => {
        if (x < 0 || x > 49 || y < 0 || y > 49) return;
        const i = hopIndex(x, y);
        if (dist[i] >= 0 || blocked[i]) return;
        if (terrain.get(x, y) === wall) return;
        dist[i] = from < 0 ? 0 : dist[from] + 1;
        parent[i] = from;
        q.push(x, y);
    };
    // Construction starts at the first DIRS8 walkable neighbor of the hub.
    const d8 = [[-1, -1], [0, -1], [1, -1], [-1, 0], [1, 0], [-1, 1], [0, 1], [1, 1]];
    for (let i = 0; i < d8.length && !q.length; i++) {
        push(hubX + d8[i][0], hubY + d8[i][1], -1);
    }
    if (!q.length) push(hubX, hubY, -1);
    const sx = q.length ? q[0] : hubX;
    const sy = q.length ? q[1] : hubY;
    let qi = 0;
    while (qi < q.length) {
        const x = q[qi++];
        const y = q[qi++];
        for (let oy = -1; oy <= 1; oy++) {
            for (let ox = -1; ox <= 1; ox++) {
                if (!ox && !oy) continue;
                push(x + ox, y + oy, hopIndex(x, y));
            }
        }
    }
    const reachWith = (extraI) => {
        const seen = new Uint8Array(2500);
        const qq = [];
        const tryPush = (x, y) => {
            if (x < 0 || x > 49 || y < 0 || y > 49) return;
            const i = hopIndex(x, y);
            if (seen[i] || blocked[i] || i === extraI) return;
            if (terrain.get(x, y) === wall) return;
            seen[i] = 1;
            qq.push(x, y);
        };
        tryPush(sx, sy);
        let qj = 0;
        while (qj < qq.length) {
            const x = qq[qj++];
            const y = qq[qj++];
            for (let oy = -1; oy <= 1; oy++) {
                for (let ox = -1; ox <= 1; ox++) {
                    if (!ox && !oy) continue;
                    tryPush(x + ox, y + oy);
                }
            }
        }
        return seen;
    };
    for (let g = 0; g < list.length; g++) {
        const goal = list[g];
        if (!goal || goal.x == null) continue;
        let bestI = -1;
        let bestD = 32767;
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                const x = goal.x + dx;
                const y = goal.y + dy;
                if (x < 0 || x > 49 || y < 0 || y > 49) continue;
                const i = hopIndex(x, y);
                if (dist[i] >= 0 && dist[i] < bestD) {
                    bestD = dist[i];
                    bestI = i;
                }
            }
        }
        if (bestI < 0) continue;
        let cur = parent[bestI];
        let guard = 0;
        while (cur >= 0 && guard++ < 80) {
            const x = cur % 50;
            const y = (cur / 50) | 0;
            if (x === sx && y === sy) break;
            const cheby = Math.max(Math.abs(x - hubX), Math.abs(y - hubY));
            if (cheby >= 1 && cheby <= 4) {
                const seen = reachWith(cur);
                let alt = false;
                for (let dy = -1; dy <= 1 && !alt; dy++) {
                    for (let dx = -1; dx <= 1; dx++) {
                        const nx = goal.x + dx;
                        const ny = goal.y + dy;
                        if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
                        if (seen[hopIndex(nx, ny)]) { alt = true; break; }
                    }
                }
                if (!alt) return false;
            }
            cur = parent[cur];
        }
    }
    return true;
}

/**
 * Cluster + required stamp vs empty-room walks to sources, mineral,
 * controller, and exits. Used at hub pick so a stamp that already grows
 * a key path past slack never wins, extras or not.
 */
function fastfillStampKeyPaths(terrain, hubX, hubY, rot, variant, spec) {
    const empty = {ok: true, failed: [], metrics: [], emptyPath: new Set()};
    if (!terrain || typeof terrain.get !== 'function') return empty;
    let access;
    try {
        access = require('planAccess');
    } catch (e) {
        return empty;
    }
    const geom = geomFor(rot, variant);
    const hub = {x: hubX | 0, y: hubY | 0};
    const obstacles = new Set();
    const add = (list) => {
        for (let i = 0; i < (list || []).length; i++) {
            const p = list[i];
            const kind = p.kind || p.structureType;
            if (kind === 'road' || kind === 'seat' || kind === 'hub'
                || kind === STRUCTURE_CONTAINER || kind === 'container') continue;
            const x = hub.x + p.x;
            const y = hub.y + p.y;
            if (x < 0 || x > 49 || y < 0 || y > 49) continue;
            obstacles.add(x + ',' + y);
        }
    };
    add(geom.requiredFit || geom.required);
    add(geom.cluster);
    add(geom.specials);
    add(geom.towers);
    add(geom.labs);
    // Stamp extras are committed at pick. Leaving them out let a hub win
    // whose outer ring boxed a source (W8N6 22,5). These tiles are already
    // room-absolute (hub + offset).
    const placed = fastfillExtensionTiles(hubX, hubY, null, rot, terrain, variant);
    for (let i = 0; i < (placed || []).length; i++) {
        const p = placed[i];
        if (!p || p.x == null) continue;
        obstacles.add(p.x + ',' + p.y);
    }
    const local = spec ? Object.assign({}, spec) : {};
    local.core = [];
    const core = geom.core || [];
    for (let i = 0; i < core.length; i++) {
        const c = core[i];
        if (c.structureType === STRUCTURE_STORAGE || c.structureType === STRUCTURE_SPAWN) {
            local.core.push({x: hub.x + c.x, y: hub.y + c.y});
        }
    }
    return access.keyPathsStayOpen(terrain, hub, obstacles, local, FASTFILL_KEY_PATH_SLACK);
}

function fastfillStampKeyPathsOk(terrain, hubX, hubY, rot, variant, spec) {
    return fastfillStampKeyPaths(terrain, hubX, hubY, rot, variant, spec).ok;
}

/**
 * Source, mineral, and controller walks that open terrain already reached
 * must stay reachable after the stamp. Slack growth still ranks; boxing
 * (plannedDist null) is a hard reject.
 */
function fastfillStampHarvestOk(info) {
    if (!info) return true;
    const metrics = info.metrics || [];
    if (metrics.length) {
        for (let i = 0; i < metrics.length; i++) {
            const m = metrics[i];
            if (!m || !m.id || String(m.id).indexOf('exit:') === 0) continue;
            if (m.emptyDist == null) continue;
            if (m.plannedDist == null) return false;
        }
        return true;
    }
    const failed = info.failed || [];
    for (let i = 0; i < failed.length; i++) {
        const id = failed[i];
        if (!id) continue;
        if (String(id).indexOf('exit:') === 0) continue;
        return false;
    }
    return true;
}

function fastfillExtensionTiles(hubX, hubY, tileOpen, rot, terrain, variant, exitDist) {
    const cacheKey = hubX + ',' + hubY + ':' + ((rot === 1 || rot === 2 || rot === 3) ? rot : 0)
        + ':' + variantId(variant) + ':' + (tileOpen ? 'o' : '');
    // A tileOpen predicate changes the result but is not part of the key.
    const cacheable = !!terrain && !tileOpen;
    if (cacheable && terrain._ffExtTiles && terrain._ffExtTiles[cacheKey]) {
        return terrain._ffExtTiles[cacheKey];
    }
    const geom = geomFor(rot, variant);
    const out = [];
    const dist = exitDist || ensureTerrainExitDist(terrain);
    const wall = typeof TERRAIN_MASK_WALL === 'number' ? TERRAIN_MASK_WALL : 1;
    const pushCluster = (off) => {
        const x = hubX + off.x;
        const y = hubY + off.y;
        if (x < 1 || x > 48 || y < 1 || y > 48) return;
        if (terrain && terrain.get(x, y) === wall) return;
        if (!tileStandoffOk(x, y, 'extension', dist)) return;
        // Filled (seat-adjacent) tiles are served by sitters, not haulers.
        if (out.length >= FASTFILL_EXTENSION_LIMIT) return;
        out.push({x, y});
    };
    const placedOuter = [];
    const roadHop = fastfillGeomRoadHopMap(geom, hubX, hubY, rot, variant);
    const pushOuter = (off) => {
        const x = hubX + off.x;
        const y = hubY + off.y;
        if (x < 1 || x > 48 || y < 1 || y > 48) return;
        if (terrain && terrain.get(x, y) === wall) return;
        if (!tileStandoffOk(x, y, 'extension', dist)) return;
        if (tileOpen && !tileOpen(x, y)) return;
        if (!fastfillGeomRoadHopOk(x, y, roadHop)) return;
        if (out.length >= FASTFILL_EXTENSION_LIMIT) return;
        placedOuter.push(off);
        out.push({x, y});
    };
    for (let i = 0; i < geom.cluster.length; i++) pushCluster(geom.cluster[i]);
    const outerList = geom.outerPool && geom.outerPool.length ? geom.outerPool : geom.outer;
    for (let i = 0; i < outerList.length; i++) pushOuter(outerList[i]);
    if (cacheable) {
        if (!terrain._ffExtTiles) terrain._ffExtTiles = Object.create(null);
        terrain._ffExtTiles[cacheKey] = out;
    }
    return out;
}

function fastfillFillerQuota(level, rot, variant) {
    const cap = FASTFILL_EXT_CAP[level] || 0;
    if (cap <= 0) return 0;
    const geom = geomFor(rot, variant);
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

function fastfillInteriorTiles(hubX, hubY, rot, variant) {
    const geom = geomFor(rot, variant);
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

function fastfillProtectSeeds(hubX, hubY, rot, variant) {
    const geom = geomFor(rot, variant);
    const tiles = [];
    const seen = new Set();
    const push = (off, kind) => {
        if (!off) return;
        const x = hubX + off.x;
        const y = hubY + off.y;
        const k = fastfillKey(x, y);
        if (seen.has(k)) return;
        seen.add(k);
        tiles.push({x, y, kind: kind || off.kind || off.structureType});
    };
    push(FASTFILL_HUB_OFFSET, 'hub');
    const lists = [geom.core, geom.seats, geom.buffers, geom.towers, geom.specials, geom.cluster];
    for (let l = 0; l < lists.length; l++) {
        const list = lists[l] || [];
        for (let i = 0; i < list.length; i++) push(list[i]);
    }
    const roads = geom.roads || [];
    for (let i = 0; i < roads.length; i++) {
        if (roads[i].group === 'lab') continue;
        push(roads[i], 'road');
    }
    return tiles;
}

function fastfillBlockedKeys(hubX, hubY, rot, variant) {
    const keys = new Set();
    const tiles = fastfillInteriorTiles(hubX, hubY, rot, variant);
    for (let i = 0; i < tiles.length; i++) {
        if (tiles[i].kind === 'extension' || tiles[i].kind === 'ext') continue;
        keys.add(fastfillKey(tiles[i].x, tiles[i].y));
    }
    return keys;
}

function fastfillInteriorKeys(hubX, hubY, rot, variant) {
    const keys = new Set();
    const tiles = fastfillInteriorTiles(hubX, hubY, rot, variant);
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

/**
 * Stamp used to reserve walk corridors before extras land. Cluster
 * extensions stay; extras must not sit on those reserved tiles.
 */
function stampForAccessReserve(room) {
    const mode = roomLayoutMode(room);
    if (mode !== 'fastfill') return stampForRoom(room);
    const geom = geomForRoom(room);
    const tpl = geom.template || [];
    const out = [];
    for (let i = 0; i < tpl.length; i++) {
        const entry = tpl[i];
        if (!entry) continue;
        if (entry.structureType === STRUCTURE_EXTENSION) {
            const pos = [];
            for (let c = 0; c < geom.cluster.length; c++) {
                pos.push({x: geom.cluster[c].x, y: geom.cluster[c].y});
            }
            out.push({structureType: STRUCTURE_EXTENSION, pos});
        } else {
            out.push(entry);
        }
    }
    return out;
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

function isOnFastfillStamp(hub, pos, structureType, rot, variant) {
    if (!hub || !pos || pos.x == null || pos.y == null) return false;
    const geom = geomFor(rot, variant);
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

function applyFastfillAnchors(plan, hub, rot, variant) {
    const geom = geomFor(rot, variant);
    plan.anchors.hub = {x: hub.x, y: hub.y};
    plan.anchors.fastfillRot = (rot === 1 || rot === 2 || rot === 3) ? rot : 0;
    plan.anchors.fastfillVariant = variantId(variant);
    plan.anchors.seats = geom.seats.map(o => ({x: hub.x + o.x, y: hub.y + o.y}));
    plan.anchors.buffers = geom.buffers.map(o => ({
        x: hub.x + o.x, y: hub.y + o.y, structureType: o.structureType,
    }));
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
    FASTFILL_STANDOFF_TOWER,
    FASTFILL_HAULER_WALK_MAX,
    FASTFILL_KEY_PATH_SLACK,
    FASTFILL_PERIMETER_PAD,
    FASTFILL_EXT_CAP,
    geomFor,
    geomForRoom,
    fastfillRotationOf,
    fastfillVariantOf,
    fastfillRequiredOffsets,
    fastfillStampFits,
    fastfillStampLeavesExits,
    fastfillStampBlocksCorridor,
    fastfillStampPinchesCardinal,
    fastfillStampTrafficOk,
    fastfillStampKeyPaths,
    fastfillStampKeyPathsOk,
    fastfillStampHarvestOk,
    fastfillLabsFit,
    ensureTerrainExitDist,
    tileStandoffOk,
    fastfillCountOpenExtensions,
    fastfillCountHopExtensions,
    extraTier,
    fastfillFitRotation,
    fastfillFitStamp,
    fastfillFit,
    fastfillStorageOffset,
    fastfillHaulerHopMap,
    fastfillHaulerWalkOk,
    fastfillGeomRoadHopMap,
    fastfillGeomRoadHopOk,
    fastfillExtensionTiles,
    fastfillFillerQuota,
    fastfillInteriorTiles,
    fastfillProtectSeeds,
    fastfillBlockedKeys,
    fastfillInteriorKeys,
    fastfillFloodCut,
    roomLayoutMode,
    stampForRoom,
    stampForAccessReserve,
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
