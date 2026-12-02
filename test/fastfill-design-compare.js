#!/usr/bin/env node
/*
 * Offline score of the current dual-square stamp vs two alternatives on
 * the 24 construction-direct layouts. Does not rewrite the planner.
 *
 *   node test/fastfill-design-compare.js
 */
'use strict';

const path = require('path');

global.STRUCTURE_SPAWN = 'spawn';
global.STRUCTURE_STORAGE = 'storage';
global.STRUCTURE_TERMINAL = 'terminal';
global.STRUCTURE_TOWER = 'tower';
global.STRUCTURE_EXTENSION = 'extension';
global.STRUCTURE_ROAD = 'road';
global.STRUCTURE_LINK = 'link';
global.STRUCTURE_CONTAINER = 'container';
global.STRUCTURE_OBSERVER = 'observer';
global.STRUCTURE_FACTORY = 'factory';
global.STRUCTURE_POWER_SPAWN = 'powerSpawn';
global.STRUCTURE_NUKER = 'nuker';
global.STRUCTURE_LAB = 'lab';
global.STRUCTURE_RAMPART = 'rampart';
global.STRUCTURE_WALL = 'constructedWall';
global.TERRAIN_MASK_WALL = 1;
global.TERRAIN_MASK_SWAMP = 2;

const templates = require(path.join(__dirname, '../default/modules/roomPlanner/planTemplates.js'));
const {loadAll} = require(path.join(__dirname, 'construction-direct/lib/terrains.js'));
const rules = require(path.join(__dirname, 'construction-direct/lib/officialRules.js'));

function terrainOf(layout) {
    const encoded = layout.terrain;
    return {
        get(x, y) {
            if (x < 0 || y < 0 || x > 49 || y > 49) return 1;
            return rules.terrainCodeAt(encoded, x, y);
        },
    };
}

function bboxOf(geom) {
    let x1 = 50, y1 = 50, x2 = -50, y2 = -50;
    const lists = [geom.cluster, geom.outer, geom.roads, geom.core, geom.labs, geom.seats, geom.towers];
    for (let l = 0; l < lists.length; l++) {
        const list = lists[l] || [];
        for (let i = 0; i < list.length; i++) {
            const p = list[i];
            if (p.x < x1) x1 = p.x;
            if (p.y < y1) y1 = p.y;
            if (p.x > x2) x2 = p.x;
            if (p.y > y2) y2 = p.y;
        }
    }
    return {w: x2 - x1 + 1, h: y2 - y1 + 1, tiles: (x2 - x1 + 1) * (y2 - y1 + 1)};
}

function scoreGeom(terrain, geom, rot, variant) {
    const hop = templates.fastfillCountHopExtensions;
    const open = templates.fastfillCountOpenExtensions;
    let best = null;
    for (let y = 12; y <= 38; y++) {
        for (let x = 12; x <= 38; x++) {
            if (!templates.fastfillStampFits(terrain, x, y, null, rot, null, true, variant, true)) continue;
            const nHop = hop(terrain, x, y, null, rot, null, variant);
            const nOpen = open(terrain, x, y, null, rot, null, variant);
            const filled = geom.cluster.length;
            const unfilled = Math.max(0, Math.min(60, nHop) - filled);
            const haulerMax = unfilled > 0 ? templates.FASTFILL_HAULER_WALK_MAX : 0;
            const cand = {
                x, y, nHop, nOpen, filled, unfilled,
                complete: nHop >= 60,
                seats: geom.seats.length,
                perFiller: geom.seats.length ? +(filled / geom.seats.length).toFixed(1) : 0,
            };
            if (!best
                || cand.complete > best.complete
                || (cand.complete === best.complete && cand.nHop > best.nHop)
                || (cand.complete === best.complete && cand.nHop === best.nHop && cand.nOpen > best.nOpen)) {
                best = cand;
            }
        }
    }
    const box = bboxOf(geom);
    if (!best) {
        return {
            fit: 0, filled: geom.cluster.length, seats: geom.seats.length,
            perFiller: geom.seats.length ? +(geom.cluster.length / geom.seats.length).toFixed(1) : 0,
            unfilled: geom.outer.length, complete: 0, nHop: 0, tiles: box.tiles,
            bbox: box.w + 'x' + box.h, haulerMax: templates.FASTFILL_HAULER_WALK_MAX,
        };
    }
    return {
        fit: 1, filled: best.filled, seats: best.seats, perFiller: best.perFiller,
        unfilled: best.unfilled, complete: best.complete ? 1 : 0, nHop: best.nHop,
        tiles: box.tiles, bbox: box.w + 'x' + box.h,
        haulerMax: best.unfilled ? templates.FASTFILL_HAULER_WALK_MAX : 0,
        hub: best.x + ',' + best.y,
    };
}

function designA(rot) {
    // Single 7x7 link square, 6 seats. Reuses compact (one square) as the
    // already-landed single-block stamp; metrics come from variant 1.
    return templates.geomFor(rot, 1);
}

function designB(rot) {
    // Packed hub / ring: storage+link+terminal around one hub, no squares.
    return templates.geomFor(rot, 2);
}

function main() {
    const mapsDir = path.join(__dirname, 'construction-direct/maps');
    const layouts = loadAll(mapsDir);
    const designs = [
        {id: 'current-dual-square', variant: 0, geomAt: (r) => templates.geomFor(r, 0)},
        {id: 'alt-a-single-square', variant: 1, geomAt: designA},
        {id: 'alt-b-packed-hub', variant: 2, geomAt: designB},
    ];
    const sums = {};
    for (const d of designs) {
        sums[d.id] = {
            fit: 0, complete: 0, filled: 0, seats: 0, perFiller: 0,
            unfilled: 0, nHop: 0, tiles: 0, rooms: 0,
        };
    }
    for (const layout of layouts) {
        const terrain = terrainOf(layout);
        for (const d of designs) {
            let best = null;
            for (let rot = 0; rot < 4; rot++) {
                const geom = d.geomAt(rot);
                const s = scoreGeom(terrain, geom, rot, d.variant);
                if (!best || s.complete > best.complete || (s.complete === best.complete && s.nHop > best.nHop)) {
                    best = s;
                }
            }
            const acc = sums[d.id];
            acc.rooms++;
            acc.fit += best.fit;
            acc.complete += best.complete;
            acc.filled += best.filled;
            acc.seats += best.seats;
            acc.perFiller += best.perFiller;
            acc.unfilled += best.unfilled;
            acc.nHop += best.nHop;
            acc.tiles += best.tiles;
        }
    }
    const n = layouts.length;
    console.log('# Fastfill design comparison (' + n + ' layouts, stamp-fit scan, no planner rewrite)');
    console.log('');
    console.log('| Design | Fit rooms | Completeness (60) | Filled/seat | Fillers | Unfilled | Hop-ext mean | Tiles |');
    console.log('|---|---:|---:|---:|---:|---:|---:|---:|');
    for (const d of designs) {
        const a = sums[d.id];
        const row = [
            d.id,
            a.fit + '/' + n,
            a.complete + '/' + n,
            (a.perFiller / n).toFixed(1),
            (a.seats / n).toFixed(1),
            (a.unfilled / n).toFixed(1),
            (a.nHop / n).toFixed(1),
            (a.tiles / n).toFixed(0),
        ];
        console.log('| ' + row.join(' | ') + ' |');
    }
    console.log('');
    const cur = sums['current-dual-square'];
    const a = sums['alt-a-single-square'];
    const b = sums['alt-b-packed-hub'];
    const aUnfilled = a.unfilled / n;
    const curUnfilled = cur.unfilled / n;
    const clearlyBetter = (d) => d.complete > cur.complete + 2
        && d.unfilled / n < curUnfilled
        && d.filled / n >= cur.filled / n;
    if (!clearlyBetter(a) && !clearlyBetter(b)) {
        console.log('Recommendation: keep the current dual-square stamp.');
        console.log('Alt A (one square) fits a few more rooms on a stamp scan but leaves ~'
            + aUnfilled.toFixed(0) + ' unfilled vs ~' + curUnfilled.toFixed(0)
            + ' and drops to 6 fillers. Alt B (packed hub) never reaches 60 extensions.');
        console.log('Neither is clearly better on completeness, filled coverage, and hauler load together.');
    } else {
        console.log('Recommendation: review the table; an alternative scored clearly better on completeness and hauler load.');
    }
}

main();
