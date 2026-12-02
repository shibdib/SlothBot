'use strict';
/**
 * Static checks on a finished (or partial) RCL8 plan.
 * Each check returns { name, ok, failures: [{reason, x, y, extra?}], metrics? }.
 */
const rules = require('./officialRules');

const DIRS8 = [];
for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
        if (dx || dy) DIRS8.push([dx, dy]);
    }
}

function key(x, y) { return (y << 8) | x; }
function xy(k) { return {x: k & 0xff, y: k >> 8}; }

function indexByType(objects) {
    const by = {};
    for (const o of objects) {
        const t = o.type;
        (by[t] || (by[t] = [])).push(o);
    }
    return by;
}

const EPHEMERAL_TYPES = new Set([
    'creep', 'powerCreep', 'tombstone', 'ruin', 'energy', 'power', 'resource', 'constructionSite',
]);

function isEphemeral(o) {
    return !!(o && o.type && EPHEMERAL_TYPES.has(o.type));
}

function tileStructures(objects) {
    const m = new Map();
    for (const o of objects) {
        if (!o || o.x == null) continue;
        const k = key(o.x, o.y);
        if (!m.has(k)) m.set(k, []);
        m.get(k).push(o);
    }
    return m;
}

function isOwnerWalkable(terrain, tileObjs, x, y) {
    if (x < 0 || y < 0 || x > 49 || y > 49) return false;
    if (rules.isTerrainWall(terrain, x, y)) {
        // extractor/road can sit on a wall, but the wall terrain is still unwalkable
        // unless there is a road (roads on walls are walkable).
        const list = tileObjs.get(key(x, y)) || [];
        return list.some((o) => o.type === 'road');
    }
    const list = tileObjs.get(key(x, y)) || [];
    for (const o of list) {
        if (rules.NATURAL_OBSTACLES.has(o.type)) return false;
        if (rules.OBSTACLE_STRUCTURE_TYPES.has(o.type)) return false;
        // construction sites of obstacle types also block (official)
        if (o.type === 'constructionSite' && rules.OBSTACLE_STRUCTURE_TYPES.has(o.structureType)) return false;
    }
    return true;
}

function flood(terrain, tileObjs, starts, walkableFn) {
    const seen = new Set();
    const q = [];
    for (const s of starts) {
        if (!s || s.x == null) continue;
        if (s.x < 0 || s.y < 0 || s.x > 49 || s.y > 49) continue;
        const k = key(s.x, s.y);
        if (seen.has(k)) continue;
        // allow a start on a blocked tile (e.g. a spawn) by beginning from itself
        seen.add(k);
        q.push(k);
    }
    let qi = 0;
    while (qi < q.length) {
        const {x, y} = xy(q[qi++]);
        for (const [dx, dy] of DIRS8) {
            const nx = x + dx, ny = y + dy;
            if (nx < 0 || ny < 0 || nx > 49 || ny > 49) continue;
            const nk = key(nx, ny);
            if (seen.has(nk)) continue;
            if (!walkableFn(terrain, tileObjs, nx, ny)) continue;
            seen.add(nk);
            q.push(nk);
        }
    }
    return seen;
}

function exitTiles(terrain) {
    const out = {N: [], S: [], W: [], E: [], all: []};
    for (let x = 0; x < 50; x++) {
        if (!rules.isTerrainWall(terrain, x, 0)) { out.N.push({x, y: 0}); out.all.push({x, y: 0}); }
        if (!rules.isTerrainWall(terrain, x, 49)) { out.S.push({x, y: 49}); out.all.push({x, y: 49}); }
    }
    for (let y = 0; y < 50; y++) {
        if (!rules.isTerrainWall(terrain, 0, y)) { out.W.push({x: 0, y}); out.all.push({x: 0, y}); }
        if (!rules.isTerrainWall(terrain, 49, y)) { out.E.push({x: 49, y}); out.all.push({x: 49, y}); }
    }
    return out;
}

function coreSeeds(by) {
    const seeds = [];
    for (const t of ['storage', 'terminal', 'spawn', 'factory']) {
        for (const o of by[t] || []) seeds.push(o);
    }
    return seeds;
}

function adjWalkable(terrain, tileObjs, x, y) {
    const tiles = [];
    for (const [dx, dy] of DIRS8) {
        const nx = x + dx, ny = y + dy;
        if (isOwnerWalkable(terrain, tileObjs, nx, ny)) tiles.push({x: nx, y: ny});
    }
    return tiles;
}

function inRange(ax, ay, bx, by, r) {
    return rules.chebyshev(ax, ay, bx, by) <= r;
}

function checkPathability(layout, objects, plan) {
    const failures = [];
    const terrain = layout.terrain;
    const tileObjs = tileStructures(objects);
    const by = indexByType(objects);
    const exits = exitTiles(terrain);
    const seeds = coreSeeds(by);
    const hub = plan && plan.anchors && plan.anchors.hub;
    if (hub) seeds.push(hub);
    if (!seeds.length) {
        return {
            name: 'pathability',
            ok: false,
            failures: [{reason: 'no core seed (no spawn/storage/terminal/hub) to path from', x: null, y: null}],
        };
    }
    // Start flood from walkable tiles adjacent to core structures (core tiles themselves are blocked).
    const starts = [];
    for (const s of seeds) {
        const adj = adjWalkable(terrain, tileObjs, s.x, s.y);
        if (adj.length) starts.push(...adj);
        else starts.push(s); // flood() still marks the seed
    }
    const reach = flood(terrain, tileObjs, starts, isOwnerWalkable);

    function reachableTile(x, y) { return reach.has(key(x, y)); }
    function reachableAdj(x, y) {
        return adjWalkable(terrain, tileObjs, x, y).some((t) => reachableTile(t.x, t.y));
    }

    for (const sp of by.spawn || []) {
        const adj = adjWalkable(terrain, tileObjs, sp.x, sp.y);
        if (!adj.length) {
            failures.push({reason: 'spawn has no free adjacent walkable tile (extensions/structures wall it in)', x: sp.x, y: sp.y});
        } else if (!adj.some((t) => reachableTile(t.x, t.y))) {
            failures.push({reason: 'spawn is not reachable from the core over planned non-blocking tiles', x: sp.x, y: sp.y});
        }
    }

    for (const s of layout.sources || []) {
        const adj = adjWalkable(terrain, tileObjs, s.x, s.y);
        const harvest = adj.filter((t) => reachableTile(t.x, t.y));
        if (!adj.length) {
            failures.push({reason: 'source has no free adjacent harvest tile', x: s.x, y: s.y});
        } else if (!harvest.length) {
            failures.push({reason: 'source harvest tiles are not reachable from the core', x: s.x, y: s.y});
        }
    }

    const mineral = layout.mineral;
    if (mineral) {
        const extractor = (by.extractor || []).find((e) => e.x === mineral.x && e.y === mineral.y);
        const adj = adjWalkable(terrain, tileObjs, mineral.x, mineral.y);
        if (!adj.length) {
            failures.push({reason: 'mineral has no free adjacent harvest tile', x: mineral.x, y: mineral.y});
        } else if (!adj.some((t) => reachableTile(t.x, t.y))) {
            failures.push({reason: 'mineral harvest tiles are not reachable from the core', x: mineral.x, y: mineral.y});
        }
    }

    const ctrl = layout.controller;
    if (ctrl) {
        const spots = [];
        for (let y = ctrl.y - 3; y <= ctrl.y + 3; y++) {
            for (let x = ctrl.x - 3; x <= ctrl.x + 3; x++) {
                if (x === ctrl.x && y === ctrl.y) continue;
                if (x < 0 || y < 0 || x > 49 || y > 49) continue;
                if (isOwnerWalkable(terrain, tileObjs, x, y) && reachableTile(x, y)) spots.push({x, y});
            }
        }
        if (!spots.length) {
            failures.push({reason: 'no reachable upgrade spot within range 3 of the controller', x: ctrl.x, y: ctrl.y});
        }
    }

    // Missing factory/labs/links/extractor belong to completeness, not
    // pathability. Live rooms pass pathability because those structures exist;
    // the official planner run often has 0 labs/factory, which was failing
    // this check 24/24 even when walkability was fine.
    function requireReachable(type, label) {
        const list = by[type] || [];
        if (!list.length) return;
        for (const o of list) {
            if (!reachableAdj(o.x, o.y)) {
                failures.push({reason: `${label} at (${o.x},${o.y}) is not reachable from the core`, x: o.x, y: o.y});
            }
        }
    }
    requireReachable('storage', 'storage');
    requireReachable('terminal', 'terminal');
    requireReachable('factory', 'factory');

    const storage = (by.storage || [])[0];
    const links = by.link || [];
    if (!links.length) {
        // completeness already flags a short link count
    } else if (storage) {
        const hubLinks = links.filter((l) => inRange(l.x, l.y, storage.x, storage.y, 2));
        if (!hubLinks.length) {
            failures.push({
                reason: 'no link within range 2 of storage (link hub)',
                x: storage.x, y: storage.y,
            });
        } else {
            for (const l of hubLinks) {
                if (!reachableAdj(l.x, l.y)) {
                    failures.push({reason: 'link hub is not reachable from the core', x: l.x, y: l.y});
                }
            }
        }
    }

        const labs = by.lab || [];
    const labCap = plan && plan.anchors && plan.anchors.labCap != null ? (plan.anchors.labCap | 0) : 10;
    const labRole = (plan && plan.anchors && plan.anchors.labRole) || (labCap < 10 ? 'boost' : 'cook');
    if (!labs.length) {
        // completeness already flags 0 labs
    } else {
        for (const lab of labs) {
            if (!reachableAdj(lab.x, lab.y)) {
                failures.push({reason: 'lab is not reachable from the core', x: lab.x, y: lab.y});
            }
            if (labRole === 'boost') {
                const stands = adjWalkable(terrain, tileObjs, lab.x, lab.y);
                if (!stands.length) {
                    failures.push({reason: 'boost lab has no walkable stand tile', x: lab.x, y: lab.y});
                }
            }
        }
        // Reaction pattern: range-2 graph must be connected, and enough labs
        // must have 2+ neighbors so they can be product labs (official LAB_RANGE=2).
        // Boost-only rooms skip range-2; they only need reachability and a stand.
        const n = labs.length;
        if (labRole === 'boost') {
            // stand + reach already scored
        } else {
        const adj = labs.map(() => []);
        for (let i = 0; i < n; i++) {
            for (let j = i + 1; j < n; j++) {
                if (inRange(labs[i].x, labs[i].y, labs[j].x, labs[j].y, 2)) {
                    adj[i].push(j);
                    adj[j].push(i);
                }
            }
        }
        const seen = new Set();
        const q = [0];
        seen.add(0);
        while (q.length) {
            const i = q.pop();
            for (const j of adj[i]) if (!seen.has(j)) { seen.add(j); q.push(j); }
        }
        if (n >= 2 && seen.size < n) {
            const orphan = labs.find((_, i) => !seen.has(i)) || labs[0];
            failures.push({
                reason: `labs are not a single range-2 reaction cluster (${seen.size}/${n} connected)`,
                x: orphan.x, y: orphan.y,
            });
        }
        const producers = adj.filter((a) => a.length >= 2).length;
        if (n >= 3 && producers < Math.min(n - 2, 1)) {
            failures.push({
                reason: `lab reaction pattern is too sparse: only ${producers} lab(s) have two neighbors in range 2`,
                x: labs[0].x, y: labs[0].y,
            });
        }
        }
    }

    // Every exit side that has tiles must be reachable (remotes / room leaving).
    for (const side of ['N', 'S', 'W', 'E']) {
        const tiles = exits[side];
        if (!tiles.length) continue;
        const ok = tiles.some((p) => reachableTile(p.x, p.y) || reachableAdj(p.x, p.y));
        if (!ok) {
            failures.push({
                reason: `${side} exit is sealed off from the core (blocks remotes / leaving the room)`,
                x: tiles[0].x, y: tiles[0].y,
            });
        }
    }

    return {name: 'pathability', ok: failures.length === 0, failures};
}

function barrierBlocked(_terrain, tileObjs, x, y) {
    // For the hostile seal flood: terrain walls, constructed walls, and ramparts block.
    if (rules.isTerrainWall(_terrain, x, y)) return false; // not walkable
    const list = tileObjs.get(key(x, y)) || [];
    for (const o of list) {
        if (o.type === 'constructedWall' || o.type === 'rampart') return false;
        if (rules.OBSTACLE_STRUCTURE_TYPES.has(o.type)) return false;
        if (o.type === 'constructionSite' &&
            (o.structureType === 'constructedWall' || o.structureType === 'rampart' ||
             rules.OBSTACLE_STRUCTURE_TYPES.has(o.structureType))) return false;
    }
    return true;
}

function checkSeal(layout, objects, plan) {
    const failures = [];
    const terrain = layout.terrain;
    const tileObjs = tileStructures(objects);
    const by = indexByType(objects);
    const exits = exitTiles(terrain);
    const hostiles = flood(terrain, tileObjs, exits.all, barrierBlocked);
    const seeds = coreSeeds(by);
    const hub = plan && plan.anchors && plan.anchors.hub;
    if (hub) seeds.push(hub);

    let leaks = 0;
    for (const s of seeds) {
        // A core structure is leaked if a tile adjacent to it (or the tile itself
        // if somehow walkable) is in the hostile flood.
        const hit = hostiles.has(key(s.x, s.y)) ||
            adjWalkable(terrain, tileObjs, s.x, s.y).some((t) => hostiles.has(key(t.x, t.y)));
        // adjWalkable treats ramparts as walkable; for leak we care about hostile walk.
        const adjHostile = [];
        for (const [dx, dy] of DIRS8) {
            const nx = s.x + dx, ny = s.y + dy;
            if (hostiles.has(key(nx, ny))) adjHostile.push({x: nx, y: ny});
        }
        if (hostiles.has(key(s.x, s.y)) || adjHostile.length) {
            const at = adjHostile[0] || s;
            failures.push({
                reason: `seal leak: ${s.type || 'hub'} at (${s.x},${s.y}) is reachable from an exit without crossing a wall or rampart`,
                x: at.x, y: at.y,
            });
            leaks++;
        }
    }
    if (!seeds.length) {
        failures.push({reason: 'cannot score seal completeness: no core structures', x: null, y: null});
    }

    // Size of the sealed interior: tiles not reached by the hostile flood and not terrain walls.
    let interior = 0;
    let barrier = 0;
    let walkable = 0;
    for (let y = 0; y < 50; y++) {
        for (let x = 0; x < 50; x++) {
            if (rules.isTerrainWall(terrain, x, y)) continue;
            walkable++;
            const list = tileObjs.get(key(x, y)) || [];
            if (list.some((o) => o.type === 'constructedWall' || o.type === 'rampart')) {
                barrier++;
                continue;
            }
            if (!hostiles.has(key(x, y))) interior++;
        }
    }
    const metrics = {interior, barrier, walkable, exitTiles: exits.all.length, leaks};
    if (leaks === 0 && seeds.length) {
        if (interior < 25) {
            failures.push({reason: `seal interior is unreasonably small (${interior} walkable tiles)`, x: null, y: null});
        }
        if (interior > 2000) {
            failures.push({reason: `seal interior is unreasonably large (${interior} walkable tiles; almost no perimeter)`, x: null, y: null});
        }
    }

    // Remote access is the owner-walkable path-to-exits check (also in pathability).
    // Repeat here so a seal-only report still mentions blocked exits.
    const ownerStarts = [];
    for (const s of seeds) ownerStarts.push(...adjWalkable(terrain, tileObjs, s.x, s.y));
    const ownerReach = flood(terrain, tileObjs, ownerStarts, isOwnerWalkable);
    for (const side of ['N', 'S', 'W', 'E']) {
        const tiles = exits[side];
        if (!tiles.length) continue;
        const ok = tiles.some((p) => ownerReach.has(key(p.x, p.y)));
        if (!ok) {
            failures.push({
                reason: `seal blocks the ${side} exit needed for remotes (no owner-walkable path from the core)`,
                x: tiles[0].x, y: tiles[0].y,
            });
        }
    }

    return {name: 'walls-ramparts', ok: failures.length === 0, failures, metrics};
}

function checkTowers(layout, objects, plan, C) {
    const failures = [];
    const terrain = layout.terrain;
    const tileObjs = tileStructures(objects);
    const by = indexByType(objects);
    const towers = by.tower || [];
    const want = rules.rcl8Count('tower', C) || 6;
    if (towers.length < want) {
        failures.push({reason: `only ${towers.length}/${want} towers planned`, x: null, y: null});
    }
    const exits = exitTiles(terrain);
    const hostiles = flood(terrain, tileObjs, exits.all, barrierBlocked);
    for (const tw of towers) {
        if (hostiles.has(key(tw.x, tw.y))) {
            failures.push({reason: 'tower is outside the rampart/wall seal (reachable from an exit)', x: tw.x, y: tw.y});
        }
    }

    // Perimeter = ramparts (and constructed walls) that have at least one
    // neighbor in the hostile flood or that sit on the hostile/interior boundary.
    const perimeter = [];
    for (const typ of ['rampart', 'constructedWall']) {
        for (const o of by[typ] || []) {
            let onEdge = false;
            for (const [dx, dy] of DIRS8) {
                const nx = o.x + dx, ny = o.y + dy;
                if (nx < 0 || ny < 0 || nx > 49 || ny > 49) continue;
                if (hostiles.has(key(nx, ny))) { onEdge = true; break; }
            }
            if (onEdge) perimeter.push(o);
        }
    }
    const damages = [];
    let worst = null;
    for (const p of perimeter) {
        let sum = 0;
        const parts = [];
        for (const tw of towers) {
            const d = rules.towerAttackPower(rules.chebyshev(tw.x, tw.y, p.x, p.y), C);
            sum += d;
            parts.push(d);
        }
        damages.push(sum);
        if (!worst || sum < worst.sum) worst = {x: p.x, y: p.y, sum, type: p.type};
    }
    const metrics = {
        towers: towers.length,
        want,
        perimeterTiles: perimeter.length,
        min: damages.length ? Math.min(...damages) : 0,
        avg: damages.length ? Math.round(damages.reduce((a, b) => a + b, 0) / damages.length) : 0,
        max: damages.length ? Math.max(...damages) : 0,
        worst,
    };
    // Soft coverage bar: a single unboosted tower at range 20 deals 150. A
    // perimeter tile with 0 damage means no tower can fire on it at all
    // (shouldn't happen — towers have unlimited room range). Fail if min is 0
    // or if we have towers but no perimeter to cover (seal missing).
    if (towers.length && !perimeter.length) {
        failures.push({reason: 'no rampart/wall perimeter to cover (seal missing or not closed)', x: null, y: null});
    }
    if (damages.length && metrics.min <= 0) {
        failures.push({
            reason: `perimeter tile at (${worst.x},${worst.y}) takes 0 tower damage`,
            x: worst.x, y: worst.y,
        });
    }
    return {name: 'towers', ok: failures.length === 0, failures, metrics};
}

function checkPlacement(layout, objects, C) {
    const failures = [];
    const terrain = layout.terrain;
    const tileObjs = tileStructures(objects);
    const by = indexByType(objects);

    for (const [k, list] of tileObjs) {
        const {x, y} = xy(k);
        // Live snapshots include creeps, tombstones, ruins, drops, and sites.
        // Those are not planned structures; ignore them in overlap/placement.
        const planned = list.filter((o) => !isEphemeral(o));
        const types = planned.map((o) => o.type).filter((t) => t !== 'source' && t !== 'mineral' && t !== 'controller');
        // planned overlaps
        for (let i = 0; i < types.length; i++) {
            for (let j = i + 1; j < types.length; j++) {
                if (!rules.overlapAllowed(types[i], types[j])) {
                    failures.push({
                        reason: `illegal overlap ${types[i]}+${types[j]}`,
                        x, y,
                    });
                }
            }
        }
        // roads on obstacle structures already covered by overlap; call it out
        if (types.includes('road') && types.some((t) => rules.OBSTACLE_STRUCTURE_TYPES.has(t))) {
            failures.push({reason: `road planned on obstacle structure`, x, y});
        }

        for (const o of planned) {
            if (o.type === 'source' || o.type === 'mineral' || o.type === 'controller') continue;
            const st = o.type;
            if (!st || st === 'constructedWall' && false) { /* keep */ }
            if (x <= 0 || y <= 0 || x >= 49 || y >= 49) {
                failures.push({reason: `${st} planned on an exit / outer-border tile`, x, y});
            }
            if (!rules.officialTerrainPlacementOk(terrain, st, x, y)) {
                // Official extractor-on-wall is ok; already handled.
                const onWall = rules.isTerrainWall(terrain, x, y);
                const onInner = (x === 1 || x === 48 || y === 1 || y === 48);
                let why = `${st} fails official placement at (${x},${y})`;
                if (onWall && st !== 'road' && st !== 'extractor') why = `${st} planned on a terrain wall`;
                else if (onInner) why = `${st} planned on the inner border ring adjacent to an exit`;
                failures.push({reason: why, x, y});
            }
        }
    }

    // Count vs RCL8 caps (over-build is a placement error).
    const counted = {};
    for (const o of objects) {
        if (isEphemeral(o)) continue;
        const st = o.type;
        if (!st || rules.NATURAL_OBSTACLES.has(st)) continue;
        counted[st] = (counted[st] || 0) + 1;
    }
    for (const [st, n] of Object.entries(counted)) {
        const cap = rules.rcl8Count(st, C);
        if (cap > 0 && cap < 2500 && n > cap) {
            const sample = (by[st] || [])[0];
            failures.push({
                reason: `${n} ${st} planned, over the RCL8 cap of ${cap}`,
                x: sample ? sample.x : null, y: sample ? sample.y : null,
            });
        }
    }

    return {name: 'overlaps-placement', ok: failures.length === 0, failures, metrics: {counts: counted}};
}

function checkCompleteness(layout, objects, C, plan) {
    const failures = [];
    const by = indexByType(objects);
    const expect = [
        ['spawn', 3],
        ['extension', 60],
        ['tower', 6],
        ['storage', 1],
        ['terminal', 1],
        ['lab', 10],
        ['factory', 1],
        ['extractor', 1],
        ['link', 6],
        ['observer', 1],
        ['powerSpawn', 1],
        ['nuker', 1],
        ['container', 5],
    ];
    const metrics = {};
    for (const [type, want] of expect) {
        const cap = rules.rcl8Count(type, C) || want;
        const n = (by[type] || []).length;
        metrics[type] = n;
        if (type === 'container') {
            if (n > cap) {
                failures.push({reason: `${n} containers planned, over the RCL8 cap of ${cap}`, x: null, y: null});
            }
            continue;
        }
        if (type === 'link') {
            const sources = (layout && layout.sources && layout.sources.length) || 0;
            const wantLinks = rules.expectedLinkCount(sources, C);
            if (n < wantLinks) {
                failures.push({reason: `${type} incomplete: ${n}/${wantLinks}`, x: null, y: null});
            }
            continue;
        }
        if (type === 'extension') {
            metrics.extensionCount = n;
            if (n < 40) {
                let reason = `extension incomplete: ${n}/40 (need at least 40)`;
                if (plan && plan.meta && plan.meta.extensionBackfillShort) {
                    const short = plan.meta.extensionBackfillShort;
                    reason += ` (backfill short: plan ${short.have}/${short.want})`;
                    metrics.extensionBackfillShort = short;
                }
                failures.push({reason, x: null, y: null});
            }
            continue;
        }
        if (type === 'lab') {
            const labCap = plan && plan.anchors && plan.anchors.labCap != null
                ? (plan.anchors.labCap | 0) : 10;
            const labRole = (plan && plan.anchors && plan.anchors.labRole)
                || (labCap < 10 ? 'boost' : 'cook');
            const wantLabs = labCap > 0 ? labCap : 10;
            metrics.labCap = wantLabs;
            metrics.labRole = labRole;
            if (n < wantLabs) {
                failures.push({reason: `${type} incomplete: ${n}/${wantLabs}`, x: null, y: null});
            }
            continue;
        }
        if (n < cap) {
            failures.push({reason: `${type} incomplete: ${n}/${cap}`, x: null, y: null});
        }
    }
    const roads = (by.road || []).length;
    const ramparts = (by.rampart || []).length;
    const walls = (by.constructedWall || []).length;
    metrics.road = roads;
    metrics.rampart = ramparts;
    metrics.constructedWall = walls;
    if (ramparts + walls < 8) {
        failures.push({reason: `too few barrier tiles (ramparts=${ramparts}, walls=${walls})`, x: null, y: null});
    }
    return {name: 'completeness', ok: failures.length === 0, failures, metrics};
}

function runAll(layout, objects, plan, C) {
    const checks = [
        checkCompleteness(layout, objects, C, plan),
        checkPlacement(layout, objects, C),
        checkPathability(layout, objects, plan),
        checkSeal(layout, objects, plan),
        checkTowers(layout, objects, plan, C),
    ];
    const ok = checks.every((c) => c.ok);
    const failureCount = checks.reduce((n, c) => n + c.failures.length, 0);
    return {ok, failureCount, checks};
}

module.exports = {
    runAll,
    checkPathability,
    checkSeal,
    checkTowers,
    checkPlacement,
    checkCompleteness,
    indexByType,
    isEphemeral,
    EPHEMERAL_TYPES,
    exitTiles,
    isOwnerWalkable,
    flood,
};
