'use strict';
/**
 * Layout catalog: official shard0 rooms (public terrain + objects API, no auth)
 * plus generated hard cases.
 */
const fs = require('fs');
const path = require('path');
const { terrainCodeAt, isTerrainWall } = require('./officialRules');

function emptyGrid(fill) {
    const t = new Array(2500);
    for (let i = 0; i < 2500; i++) t[i] = fill;
    return t;
}

function set(t, x, y, v) {
    if (x < 0 || y < 0 || x > 49 || y > 49) return;
    t[y * 50 + x] = v;
}

function get(t, x, y) {
    if (x < 0 || y < 0 || x > 49 || y > 49) return 1;
    return t[y * 50 + x];
}

function encode(t) {
    return t.map((v) => String(v)).join('');
}

function fillRect(t, x1, y1, x2, y2, v, skip) {
    const xa = Math.min(x1, x2), xb = Math.max(x1, x2);
    const ya = Math.min(y1, y2), yb = Math.max(y1, y2);
    for (let y = ya; y <= yb; y++) {
        for (let x = xa; x <= xb; x++) {
            if (skip && skip(x, y)) continue;
            set(t, x, y, v);
        }
    }
}

function wallUnusedExits(t, opens) {
    // Default: wall the entire outer ring, then punch the listed exit coords.
    fillRect(t, 0, 0, 49, 0, 1);
    fillRect(t, 0, 49, 49, 49, 1);
    fillRect(t, 0, 0, 0, 49, 1);
    fillRect(t, 49, 0, 49, 49, 1);
    for (const x of opens.N || []) set(t, x, 0, 0);
    for (const x of opens.S || []) set(t, x, 49, 0);
    for (const y of opens.W || []) set(t, 0, y, 0);
    for (const y of opens.E || []) set(t, 49, y, 0);
}

function firstOpen(t, preferX, preferY) {
    if (!isTerrainWall(encode(t), preferX, preferY) && preferX >= 2 && preferX <= 47 && preferY >= 2 && preferY <= 47) {
        return {x: preferX, y: preferY};
    }
    for (let r = 0; r < 25; r++) {
        for (let dy = -r; dy <= r; dy++) {
            for (let dx = -r; dx <= r; dx++) {
                const x = preferX + dx, y = preferY + dy;
                if (x < 2 || y < 2 || x > 47 || y > 47) continue;
                if (!isTerrainWall(encode(t), x, y)) return {x, y};
            }
        }
    }
    return {x: 25, y: 25};
}

function adjOpen(t, x, y) {
    let n = 0;
    for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
            if (!dx && !dy) continue;
            if (get(t, x + dx, y + dy) !== 1) n++;
        }
    }
    return n;
}

function pack(id, kind, room, t, controller, sources, mineral, features, note) {
    const src = sources || [];
    for (let i = 0; i < src.length; i++) {
        if (src[i] && src[i].x != null) ensureHarvestOpen(t, src[i].x, src[i].y);
    }
    if (mineral && mineral.x != null) ensureHarvestOpen(t, mineral.x, mineral.y);
    return {
        id,
        kind,
        shard: kind === 'real' ? 'shard0' : 'generated',
        room,
        terrain: encode(t),
        controller,
        sources,
        mineral,
        features: features || [],
        note: note || '',
    };
}

/** Generated harvestables must have a walkable adj tile (not a wall tomb). */
function ensureHarvestOpen(t, x, y) {
    if (adjOpen(t, x, y) > 0) return;
    const toward = (ax, ay) => {
        const dx = ax === 25 ? 0 : (25 > ax ? 1 : -1);
        const dy = ay === 25 ? 0 : (25 > ay ? 1 : -1);
        if (Math.abs(25 - ax) >= Math.abs(25 - ay)) return {x: ax + dx, y: ay};
        return {x: ax, y: ay + dy};
    };
    let cx = x;
    let cy = y;
    for (let step = 0; step < 8 && adjOpen(t, x, y) === 0; step++) {
        const n = toward(cx, cy);
        if (n.x === cx && n.y === cy) break;
        cx = n.x;
        cy = n.y;
        if (cx < 2 || cx > 47 || cy < 2 || cy > 47) break;
        if (get(t, cx, cy) === 1) set(t, cx, cy, 0);
    }
}

function genNarrowValley() {
    const t = emptyGrid(1);
    // 8-tile plains valley (still a hard corridor) with swamp shoulders
    fillRect(t, 20, 1, 29, 48, 0);
    fillRect(t, 18, 1, 19, 48, 2);
    fillRect(t, 30, 1, 31, 48, 2);
    wallUnusedExits(t, {N: [22, 23, 24, 25, 26, 27], S: [22, 23, 24, 25, 26, 27]});
    const controller = {x: 25, y: 32};
    const sources = [{x: 21, y: 8}, {x: 28, y: 42}];
    const mineral = {x: 17, y: 25, mineralType: 'H'}; // wall tile with a swamp harvest spot at (18,25)
    return pack('gen-narrow-valley', 'generated', 'W0N1', t, controller, sources, mineral,
        ['narrow-valley'], '8-tile north-south valley with swamp shoulders');
}

function genManyExits() {
    const t = emptyGrid(0);
    // Keep corners walled so the room is still a room; open most of each edge.
    fillRect(t, 0, 0, 2, 2, 1);
    fillRect(t, 47, 0, 49, 2, 1);
    fillRect(t, 0, 47, 2, 49, 1);
    fillRect(t, 47, 47, 49, 49, 1);
    const n = [], s = [], w = [], e = [];
    for (let i = 5; i <= 44; i++) { n.push(i); s.push(i); w.push(i); e.push(i); }
    wallUnusedExits(t, {N: n, S: s, W: w, E: e});
    // A small wall cluster for a mineral (leave a south harvest tile).
    fillRect(t, 10, 10, 12, 11, 1);
    return pack('gen-many-exits', 'generated', 'W0N1', t,
        {x: 25, y: 25}, [{x: 8, y: 20}, {x: 40, y: 30}], {x: 11, y: 11, mineralType: 'O'},
        ['many-exits'], 'Four wide exits, mostly plains');
}

function genSwampHeavy() {
    const t = emptyGrid(2);
    fillRect(t, 22, 22, 28, 28, 0); // small plains island
    wallUnusedExits(t, {N: [24, 25], S: [24, 25], W: [24, 25], E: [24, 25]});
    // swamp approach to every exit
    return pack('gen-swamp-heavy', 'generated', 'W0N1', t,
        {x: 25, y: 25}, [{x: 23, y: 24}, {x: 27, y: 26}], {x: 3, y: 3, mineralType: 'K'},
        ['swamp-heavy'], 'Nearly all walkable tiles are swamp; 7x7 plains around the controller');
}

function genControllerCorner() {
    const t = emptyGrid(0);
    wallUnusedExits(t, {N: [20, 21, 22], E: [20, 21, 22]});
    // Walls wrapping the north-west corner around the controller
    fillRect(t, 1, 1, 8, 1, 1);
    fillRect(t, 1, 1, 1, 8, 1);
    fillRect(t, 1, 6, 6, 8, 1, (x, y) => x >= 3 && x <= 5 && y >= 6); // leave a pocket
    return pack('gen-controller-corner', 'generated', 'W0N1', t,
        {x: 3, y: 3}, [{x: 20, y: 15}, {x: 35, y: 35}], {x: 40, y: 10, mineralType: 'Z'},
        ['controller-corner-or-edge', 'controller-against-wall'],
        'Controller tucked into the NW corner against walls');
}

function genControllerAgainstWall() {
    const t = emptyGrid(0);
    wallUnusedExits(t, {N: [24, 25, 26], S: [24, 25, 26], W: [24, 25], E: [24, 25]});
    // Central wall blob
    fillRect(t, 18, 18, 32, 32, 1);
    // A notch on the east face for the controller
    fillRect(t, 30, 24, 32, 26, 0);
    return pack('gen-controller-against-wall', 'generated', 'W0N1', t,
        {x: 30, y: 25}, [{x: 10, y: 10}, {x: 40, y: 40}], {x: 18, y: 20, mineralType: 'U'},
        ['controller-against-wall'],
        'Controller sits in a notch of a large central wall mass');
}

function genSourcesInCorners() {
    const t = emptyGrid(0);
    wallUnusedExits(t, {N: [10, 11, 12], S: [37, 38, 39], W: [10, 11], E: [38, 39]});
    // Corner wall pockets so sources sit against walls (L-shapes, not tombs)
    fillRect(t, 1, 1, 6, 2, 1);
    fillRect(t, 1, 1, 2, 6, 1);
    fillRect(t, 43, 47, 48, 48, 1);
    fillRect(t, 47, 43, 48, 48, 1);
    return pack('gen-sources-in-corners', 'generated', 'W0N1', t,
        {x: 25, y: 25}, [{x: 4, y: 4}, {x: 45, y: 45}], {x: 25, y: 10, mineralType: 'L'},
        ['source-against-wall'],
        'Sources in opposite corners against walls; controller at center');
}

function genSourceNextToExit() {
    const t = emptyGrid(0);
    wallUnusedExits(t, {N: [23, 24, 25, 26, 27], S: [20, 21, 22]});
    // A little wall behind the exit source so it is also against a wall
    fillRect(t, 23, 3, 27, 4, 1);
    return pack('gen-source-next-to-exit', 'generated', 'W0N1', t,
        {x: 30, y: 30}, [{x: 25, y: 1}, {x: 15, y: 30}], {x: 40, y: 40, mineralType: 'H'},
        ['source-next-to-exit'],
        'One source on (25,1), adjacent to a 5-tile north exit');
}

function genTinyBuildable() {
    const t = emptyGrid(1);
    // Central pocket
    fillRect(t, 16, 16, 34, 34, 0);
    // 2-wide corridors to mid-edge exits
    fillRect(t, 24, 1, 25, 16, 0);
    fillRect(t, 24, 34, 25, 48, 0);
    fillRect(t, 1, 24, 16, 25, 0);
    fillRect(t, 34, 24, 48, 25, 0);
    wallUnusedExits(t, {N: [24, 25], S: [24, 25], W: [24, 25], E: [24, 25]});
    // mineral in the surrounding wall
    return pack('gen-tiny-buildable', 'generated', 'W0N1', t,
        {x: 25, y: 25}, [{x: 18, y: 18}, {x: 32, y: 32}], {x: 16, y: 15, mineralType: 'O'},
        ['tiny-buildable'],
        'Mostly walls with a 19x19 central pocket and 2-wide exit corridors');
}

function generatedLayouts() {
    return [
        genNarrowValley(),
        genManyExits(),
        genSwampHeavy(),
        genControllerCorner(),
        genControllerAgainstWall(),
        genSourcesInCorners(),
        genSourceNextToExit(),
        genTinyBuildable(),
    ];
}

function loadRealLayouts(file) {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const rooms = raw.rooms || raw;
    return rooms.map((r) => ({
        id: r.id || `shard0-${r.room}`,
        kind: 'real',
        shard: r.shard || 'shard0',
        room: r.room,
        terrain: r.terrain,
        controller: r.controller,
        sources: r.sources || [],
        mineral: r.mineral || null,
        features: r.features || [],
        counts: r.counts,
        note: `Official shard0 ${r.room} via screeps.com/api/game/room-terrain and room-objects (no auth)`,
    }));
}

function loadAll(layoutsDir) {
    const realFile = path.join(layoutsDir, 'real-selected.json');
    const real = fs.existsSync(realFile) ? loadRealLayouts(realFile) : [];
    const generated = generatedLayouts();
    return real.concat(generated);
}

function spawnTile(layout) {
    // A walkable interior tile not on a reserved object, used only for addBot
    // (the auto-spawn is deleted before planning).
    const reserved = new Set();
    if (layout.controller) reserved.add(`${layout.controller.x},${layout.controller.y}`);
    for (const s of layout.sources || []) reserved.add(`${s.x},${s.y}`);
    if (layout.mineral) reserved.add(`${layout.mineral.x},${layout.mineral.y}`);
    const t = layout.terrain;
    const cx = (layout.controller && layout.controller.x) || 25;
    const cy = (layout.controller && layout.controller.y) || 25;
    for (let r = 2; r < 30; r++) {
        for (let dy = -r; dy <= r; dy++) {
            for (let dx = -r; dx <= r; dx++) {
                const x = cx + dx, y = cy + dy;
                if (x < 2 || y < 2 || x > 47 || y > 47) continue;
                if (isTerrainWall(t, x, y)) continue;
                if (reserved.has(`${x},${y}`)) continue;
                return {x, y};
            }
        }
    }
    return {x: 25, y: 25};
}

module.exports = {
    loadAll, loadRealLayouts, generatedLayouts, spawnTile,
    encode, emptyGrid, set, get, fillRect, wallUnusedExits,
    terrainCodeAt,
};
