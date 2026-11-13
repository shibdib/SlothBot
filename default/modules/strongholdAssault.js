/*
 * L4 / L5 invader-stronghold assault.
 *
 * Sight stamps a compact intel row (level, layout signature, towers, rampart
 * hits, defender boosts, collapse). The tower-damage map stays on the heap
 * and uses the standard falloff. A later defender model (focus, heal, repair,
 * side-slip) can pass `predict({x, y, falloff, reach, defenders})` and return
 * a replacement damage number. This file does not call that model.
 *
 * Auto-open is off until Memory.settings.strongholdL4 / strongholdL5 is true
 * (or 1). A manual target still selects a tactic. The choice is written to
 * the op as `tactic` and `tacticLog`.
 *
 * Tactics: snipe (exposed tower, small ranged duo), quad (packed 2×2, the L4
 * default), snake (dismantler/healer pairs down a 1-wide hall), mega (two
 * squads that land together, L5).
 */

'use strict';

const FALLOFF_RANGE = 20;
const OPTIMAL_RANGE = 5;
const FALLOFF = 0.75;
const TOWER_SHOT = 600;
const HEAL_PARTS = 25;
const HEAL_POWER = 12;
const BODY_ENERGY = 5500;
const RANGED_DPS = 400;
const DISMANTLE_DPS = 4000;
const SPAWN_SLACK = 600;
const LOOT_TICKS = 200;
const PRICE_CAP = 15;
const REMOTE_VALUE = 80000;
const LOOT_EST = {1: 20000, 2: 50000, 3: 120000, 4: 300000, 5: 800000};
const MAP_CAP = 4;

const maps = Object.create(null);
const mapOrder = [];

function nowTick() {
    return (typeof Game !== 'undefined' && Game.time) || 0;
}

function shotPower(range) {
    const power = (typeof TOWER_POWER_ATTACK === 'number') ? TOWER_POWER_ATTACK : TOWER_SHOT;
    if (typeof TOWER_POWER_FROM_RANGE === 'function') return TOWER_POWER_FROM_RANGE(range, power);
    const optimal = (typeof TOWER_OPTIMAL_RANGE === 'number') ? TOWER_OPTIMAL_RANGE : OPTIMAL_RANGE;
    const falloffRange = (typeof TOWER_FALLOFF_RANGE === 'number') ? TOWER_FALLOFF_RANGE : FALLOFF_RANGE;
    const falloff = (typeof TOWER_FALLOFF === 'number') ? TOWER_FALLOFF : FALLOFF;
    if (range <= optimal) return power;
    if (range >= falloffRange) return Math.round(power * (1 - falloff));
    const per = falloff / (falloffRange - optimal);
    return Math.round(power * (1 - (range - optimal) * per));
}

function falloffRange() {
    return (typeof TOWER_FALLOFF_RANGE === 'number') ? TOWER_FALLOFF_RANGE : FALLOFF_RANGE;
}

function chebyshev(x1, y1, x2, y2) {
    const dx = x1 > x2 ? x1 - x2 : x2 - x1;
    const dy = y1 > y2 ? y1 - y2 : y2 - y1;
    return dx > dy ? dx : dy;
}

function inRoom(x, y) {
    return x >= 0 && y >= 0 && x <= 49 && y <= 49;
}

function idx(x, y) {
    return y * 50 + x;
}

function armed(tower) {
    if (!tower) return false;
    if (tower.energy == null) return true;
    const cost = (typeof TOWER_ENERGY_COST === 'number') ? TOWER_ENERGY_COST : 10;
    return tower.energy >= cost;
}

function buildMap(towers) {
    const dmg = new Uint16Array(2500);
    const reach = new Uint8Array(2500);
    const list = towers || [];
    const limit = falloffRange();
    for (let t = 0; t < list.length; t++) {
        const tower = list[t];
        if (!armed(tower)) continue;
        const factor = tower.factor > 0 ? tower.factor : 1;
        const tx = tower.x | 0;
        const ty = tower.y | 0;
        for (let y = 0; y < 50; y++) {
            for (let x = 0; x < 50; x++) {
                const range = chebyshev(x, y, tx, ty);
                const shot = Math.round(shotPower(range) * factor);
                const at = idx(x, y);
                const sum = dmg[at] + shot;
                dmg[at] = sum > 65535 ? 65535 : sum;
                if (range < limit && reach[at] < 255) reach[at]++;
            }
        }
    }
    return {dmg: dmg, reach: reach};
}

function tileOf(map, x, y) {
    if (!map || !inRoom(x, y)) return {dmg: 0, reach: 0};
    const at = idx(x, y);
    return {dmg: map.dmg[at] || 0, reach: map.reach[at] || 0};
}

// predict may replace the falloff sum. A throw or a bad return keeps the
// tower sum, so a half-finished model cannot blank the map.
function readDamage(map, x, y, predict, defenders) {
    const tile = tileOf(map, x, y);
    if (typeof predict !== 'function') return tile;
    try {
        const n = predict({
            x: x,
            y: y,
            falloff: tile.dmg,
            reach: tile.reach,
            defenders: defenders || null,
        });
        if (typeof n === 'number' && n >= 0 && n < 1e7 && isFinite(n)) {
            return {dmg: Math.round(n), reach: tile.reach};
        }
    } catch (e) { /* keep the falloff sum */
    }
    return tile;
}

function towerSig(towers) {
    const list = towers || [];
    const parts = [];
    for (let i = 0; i < list.length; i++) {
        const t = list[i];
        if (!t) continue;
        parts.push((t.x | 0) + ',' + (t.y | 0) + (armed(t) ? '' : 'x'));
    }
    parts.sort();
    return parts.join(';');
}

function layoutSig(core, towers) {
    const offs = [];
    const list = towers || [];
    for (let i = 0; i < list.length; i++) {
        const t = list[i];
        if (!t || !armed(t)) continue;
        offs.push([t.x - core.x, t.y - core.y]);
    }
    if (!offs.length) return '';
    let best = null;
    for (let i = 0; i < 8; i++) {
        const flip = i >= 4;
        const rot = i % 4;
        const next = [];
        for (let t = 0; t < offs.length; t++) {
            let x = offs[t][0];
            let y = offs[t][1];
            if (flip) x = -x;
            for (let r = 0; r < rot; r++) {
                const nx = -y;
                y = x;
                x = nx;
            }
            next.push(x + ',' + y);
        }
        next.sort();
        const text = next.join(';');
        if (best == null || text < best) best = text;
    }
    return best || '';
}

function remember(roomName, towers, ready) {
    const sig = towerSig(towers);
    const hit = roomName && maps[roomName];
    if (hit && hit.sig === sig) return hit.map;
    const map = ready || buildMap(towers);
    if (!roomName) return map;
    if (!maps[roomName]) {
        mapOrder.push(roomName);
        if (mapOrder.length > MAP_CAP) {
            const old = mapOrder.shift();
            if (old && old !== roomName) delete maps[old];
        }
    }
    maps[roomName] = {sig: sig, map: map};
    return map;
}

function forget(roomName) {
    if (!roomName || !maps[roomName]) return;
    delete maps[roomName];
    for (let i = mapOrder.length - 1; i >= 0; i--) {
        if (mapOrder[i] === roomName) mapOrder.splice(i, 1);
    }
}

function roomDamage(roomName, x, y) {
    const hit = maps[roomName];
    if (!hit) return 0;
    return tileOf(hit.map, x, y).dmg;
}

function openBlocked(x, y) {
    return !inRoom(x, y);
}

function chokeAt(blocked, core, map, predict, defenders) {
    const block = blocked || openBlocked;
    let bestW = 99;
    let best = null;
    for (let d = 1; d <= 12; d++) {
        const ring = [];
        for (let dx = -d; dx <= d; dx++) {
            const adx = dx < 0 ? -dx : dx;
            for (let dy = -d; dy <= d; dy++) {
                const ady = dy < 0 ? -dy : dy;
                if ((adx > ady ? adx : ady) !== d) continue;
                const x = core.x + dx;
                const y = core.y + dy;
                if (!inRoom(x, y) || block(x, y)) continue;
                const tile = readDamage(map, x, y, predict, defenders);
                ring.push({x: x, y: y, dmg: tile.dmg, reach: tile.reach, d: d});
            }
        }
        if (!ring.length) continue;
        if (ring.length < bestW || (ring.length === bestW && best && d > best.d)) {
            bestW = ring.length;
            let pick = ring[0];
            for (let i = 1; i < ring.length; i++) {
                if (ring[i].dmg < pick.dmg) pick = ring[i];
            }
            best = pick;
        }
    }
    // A core in the corner can show a 1-tile ring just because the rest of
    // the ring is off the map. A hall is 1 wide for several steps.
    if (bestW !== 1 || !best || best.d < 2) return null;
    best.width = 1;
    return best;
}

function faceAt(blocked, core, map, predict, defenders) {
    const block = blocked || openBlocked;
    let best = null;
    for (let y = 2; y <= 46; y++) {
        for (let x = 2; x <= 46; x++) {
            if (block(x, y) || block(x + 1, y) || block(x, y + 1) || block(x + 1, y + 1)) continue;
            // The quad has to stand on the core, not on a quiet outlier.
            // Snipe owns towers that sit away from that square.
            if (chebyshev(x, y, core.x, core.y) > 5) continue;
            let dmg = 0;
            let reach = 0;
            const corners = [[x, y], [x + 1, y], [x, y + 1], [x + 1, y + 1]];
            for (let c = 0; c < 4; c++) {
                const tile = readDamage(map, corners[c][0], corners[c][1], predict, defenders);
                if (tile.dmg > dmg) dmg = tile.dmg;
                if (tile.reach > reach) reach = tile.reach;
            }
            if (!best || dmg < best.dmg) best = {x: x, y: y, dmg: dmg, reach: reach};
        }
    }
    return best;
}

function snipeAt(blocked, towers, map, predict, defenders) {
    const block = blocked || openBlocked;
    const list = towers || [];
    let best = null;
    for (let t = 0; t < list.length; t++) {
        const tower = list[t];
        if (!armed(tower)) continue;
        for (let dy = -3; dy <= 3; dy++) {
            for (let dx = -3; dx <= 3; dx++) {
                if (chebyshev(0, 0, dx, dy) > 3 || (dx === 0 && dy === 0)) continue;
                const x = tower.x + dx;
                const y = tower.y + dy;
                if (!inRoom(x, y) || block(x, y)) continue;
                const tile = readDamage(map, x, y, predict, defenders);
                if (tile.reach < 1 || tile.reach > 2) continue;
                if (best && tile.dmg >= best.dmg) continue;
                best = {
                    x: x,
                    y: y,
                    dmg: tile.dmg,
                    reach: tile.reach,
                    aimX: tower.x,
                    aimY: tower.y,
                    rampart: tower.rampart || 0,
                };
            }
        }
    }
    if (!best) return null;
    let aimRampart = best.rampart;
    let aimX = best.aimX;
    let aimY = best.aimY;
    for (let t = 0; t < list.length; t++) {
        const tower = list[t];
        if (!armed(tower)) continue;
        if (chebyshev(best.x, best.y, tower.x, tower.y) > 3) continue;
        const hits = tower.rampart || 0;
        if (hits < aimRampart) {
            aimRampart = hits;
            aimX = tower.x;
            aimY = tower.y;
        }
    }
    best.aimX = aimX;
    best.aimY = aimY;
    best.rampart = aimRampart;
    return best;
}

function layoutOf(core, towers, choke, snipe) {
    if (choke && choke.width === 1) return 'corridor';
    if (snipe && snipe.reach <= 2) return 'exposed';
    const list = towers || [];
    let split = 0;
    let far = 0;
    for (let i = 0; i < list.length; i++) {
        if (!armed(list[i])) continue;
        const away = chebyshev(core.x, core.y, list[i].x, list[i].y);
        if (away > far) far = away;
        for (let j = i + 1; j < list.length; j++) {
            if (!armed(list[j])) continue;
            const gap = chebyshev(list[i].x, list[i].y, list[j].x, list[j].y);
            if (gap > split) split = gap;
        }
    }
    if (split >= 12) return 'split';
    if (far <= 8) return 'packed';
    return 'open';
}

function rampartHits(towers, coreHits) {
    // The core face is what a quad or a snake has to break. A soft outlier
    // tower is the snipe's own rampart, not this number.
    if (coreHits > 0) return coreHits;
    const list = towers || [];
    let min = 0;
    let any = false;
    for (let i = 0; i < list.length; i++) {
        const hits = list[i] && list[i].rampart;
        if (!(hits > 0)) continue;
        if (!any || hits < min) min = hits;
        any = true;
    }
    return any ? min : 0;
}

function observe(input) {
    const src = input || {};
    const core = src.core || {x: 25, y: 25, level: 0};
    const towers = src.towers || [];
    const blocked = src.blocked || openBlocked;
    const predict = src.predict;
    const defenders = src.defenders || [];
    const map = src.map || buildMap(towers);
    const choke = chokeAt(blocked, core, map, predict, defenders);
    const face = faceAt(blocked, core, map, predict, defenders);
    const snipe = snipeAt(blocked, towers, map, predict, defenders);
    const hits = rampartHits(towers, src.coreRampart || core.rampart || 0);
    return {
        level: core.level || src.level || 0,
        sig: layoutSig(core, towers),
        layout: layoutOf(core, towers, choke, snipe),
        core: {x: core.x | 0, y: core.y | 0},
        towers: towers,
        rampart: hits,
        defenders: defenders,
        collapse: src.collapse,
        snipe: snipe,
        choke: choke,
        face: face,
        map: map,
        loot: src.loot,
    };
}

function boostMul(tier) {
    if (tier >= 3) return 4;
    if (tier === 2) return 3;
    if (tier === 1) return 2;
    return 1;
}

function healHave(bodies, tier) {
    const n = bodies > 0 ? bodies : 0;
    return n * HEAL_PARTS * HEAL_POWER * boostMul(tier);
}

function killTicks(hits, dps) {
    const h = hits > 0 ? hits : 3000;
    const d = dps > 0 ? dps : 1;
    const ticks = Math.ceil(h / d);
    return ticks < 30 ? 30 : ticks;
}

function waveNeedOf(loadout, waitFor) {
    return require('siegeReserve').waveNeed(loadout, waitFor);
}

function addNeed(into, extra) {
    const bag = into || {};
    const src = extra || {};
    for (const res in src) bag[res] = (bag[res] || 0) + src[res];
    return bag;
}

function needCost(need, priceOf) {
    const price = priceOf || function () { return 4; };
    let n = 0;
    const bag = need || {};
    for (const res in bag) {
        let each = price(res);
        if (!(each > 0)) each = 4;
        if (each > PRICE_CAP) each = PRICE_CAP;
        n += bag[res] * each;
    }
    return n;
}

function covered(boosts, need) {
    const bag = boosts || {};
    const want = need || {};
    for (const res in want) {
        if ((bag[res] || 0) < want[res]) return false;
    }
    return true;
}

function energyCost(bodies) {
    return (bodies > 0 ? bodies : 0) * BODY_ENERGY;
}

function candidate(id, spec) {
    const have = spec.have;
    const need = spec.heal;
    const tanks = have > 0 && need <= have;
    const mineral = needCost(spec.need, spec.priceOf);
    const energy = energyCost(spec.bodies);
    const cost = mineral + energy;
    const ticks = spec.ticks;
    let score = null;
    if (tanks) {
        const ratio = need / have;
        score = ratio * 1000 + cost / 1000 + ticks - (spec.bonus || 0);
    }
    return {
        id: id,
        tanks: tanks,
        heal: need,
        have: have,
        cost: cost,
        ticks: ticks,
        score: score,
        squads: spec.squads,
        reserve: spec.reserve,
        aim: spec.aim || null,
        approach: spec.approach || null,
        bodies: spec.bodies,
    };
}

function flagsOn(level, flags) {
    const f = flags || {};
    if (level >= 5) return !!f.l5;
    if (level === 4) return !!f.l4;
    return false;
}

function select(input) {
    const src = input || {};
    const level = src.level || 0;
    if (!(level >= 4)) return {open: false, reason: 'level', tactic: null, scores: {}};
    const manual = !!src.manual;
    const boosts = src.boosts || {};
    const priceOf = src.priceOf;
    const weapon = src.weapon === 'melee' || src.weapon === 'ranged' || src.weapon === 'dismantle' ? src.weapon : 'dismantle';
    const rampart = src.rampart || 0;
    const face = src.face;
    const snipe = src.snipe;
    const choke = src.choke;
    const scores = {};
    const cands = [];
    // The wave is reserved at T3. A shorter bank fails the boost gate
    // after a tactic is chosen, instead of pretending the body is unboosted.
    const tier = 3;

    if (snipe && snipe.reach <= 2) {
        const need = waveNeedOf('ranged', 2);
        const bonus = snipe.reach <= 1 ? 420 : 80;
        const row = candidate('snipe', {
            heal: snipe.dmg || 0,
            have: healHave(1, tier),
            ticks: killTicks(snipe.rampart || rampart, RANGED_DPS),
            need: need,
            priceOf: priceOf,
            bodies: 2,
            bonus: bonus,
            squads: [{wing: 'a', waitFor: 2, loadout: 'ranged'}],
            reserve: {loadout: 'ranged', waitFor: 2, need: need},
            aim: {x: snipe.aimX, y: snipe.aimY},
            approach: {x: snipe.x, y: snipe.y, dmg: snipe.dmg, reach: snipe.reach},
        });
        cands.push(row);
        scores.snipe = row.score;
    }

    if (face) {
        const need = waveNeedOf(weapon, 4);
        const bonus = level === 4 ? 180 : 0;
        const row = candidate('quad', {
            heal: face.dmg || 0,
            have: healHave(2, tier),
            ticks: killTicks(rampart, DISMANTLE_DPS * (weapon === 'ranged' ? 0 : 2) || RANGED_DPS * 2),
            need: need,
            priceOf: priceOf,
            bodies: 4,
            bonus: bonus,
            squads: [{wing: 'a', waitFor: 4, loadout: weapon}],
            reserve: {loadout: weapon, waitFor: 4, need: need},
            approach: {x: face.x, y: face.y, dmg: face.dmg, reach: face.reach},
        });
        cands.push(row);
        scores.quad = row.score;
    }

    if (choke && choke.width === 1) {
        const need = waveNeedOf('dismantle', 4);
        const row = candidate('snake', {
            heal: choke.dmg || 0,
            have: healHave(2, tier),
            ticks: killTicks(rampart, DISMANTLE_DPS),
            need: need,
            priceOf: priceOf,
            bodies: 4,
            bonus: 200,
            squads: [
                {wing: 's0', waitFor: 2, loadout: 'dismantle', snake: 0},
                {wing: 's1', waitFor: 2, loadout: 'dismantle', snake: 1},
            ],
            reserve: {loadout: 'dismantle', waitFor: 4, need: need},
            approach: {x: choke.x, y: choke.y, dmg: choke.dmg, reach: choke.reach},
        });
        cands.push(row);
        scores.snake = row.score;
    }

    if (level >= 5 && face) {
        const corridor = choke && choke.width === 1;
        const secondLoad = corridor ? 'dismantle' : 'ranged';
        const secondWait = corridor ? 2 : 4;
        const quadNeed = waveNeedOf(weapon === 'ranged' ? 'dismantle' : weapon, 4);
        const secondNeed = waveNeedOf(secondLoad, secondWait);
        const need = addNeed(addNeed({}, quadNeed), secondNeed);
        const quadHeal = healHave(2, tier);
        const secondHeal = healHave(secondWait === 2 ? 1 : 2, tier);
        const secondDmg = corridor ? (choke.dmg || 0) : (face.dmg || 0);
        const tanksBoth = (face.dmg || 0) <= quadHeal && secondDmg <= secondHeal && quadHeal > 0;
        const bodies = 4 + secondWait;
        const dps = DISMANTLE_DPS * 2 + (secondLoad === 'dismantle' ? (secondWait === 2 ? DISMANTLE_DPS : DISMANTLE_DPS * 2) : RANGED_DPS * 2);
        const squads = [{wing: 'a', waitFor: 4, loadout: weapon === 'ranged' ? 'dismantle' : weapon}];
        if (corridor) squads.push({wing: 'b', waitFor: 2, loadout: 'dismantle', snake: 0});
        else squads.push({wing: 'b', waitFor: 4, loadout: 'ranged'});
        const row = candidate('mega', {
            heal: Math.max(face.dmg || 0, secondDmg),
            have: tanksBoth ? Math.max(quadHeal, secondHeal) : 0,
            ticks: killTicks(rampart, dps),
            need: need,
            priceOf: priceOf,
            bodies: bodies,
            bonus: 350,
            squads: squads,
            reserve: {loadout: squads[0].loadout, waitFor: bodies, need: need},
            approach: {x: face.x, y: face.y, dmg: face.dmg, reach: face.reach},
        });
        // candidate() treats have 0 as a miss. Force the miss when a wing
        // cannot tank its own tile, even if the shared max heal looks fine.
        if (!tanksBoth) {
            row.tanks = false;
            row.score = null;
            row.have = Math.min(quadHeal, secondHeal);
        }
        cands.push(row);
        scores.mega = row.score;
    }

    let winner = null;
    for (let i = 0; i < cands.length; i++) {
        const row = cands[i];
        if (!row.tanks || row.score == null) continue;
        if (!winner || row.score < winner.score) winner = row;
    }
    if (!winner && manual) {
        const prefer = level >= 5 ? 'mega' : 'quad';
        for (let i = 0; i < cands.length; i++) {
            if (cands[i].id === prefer) winner = cands[i];
        }
        if (!winner && cands.length) winner = cands[0];
    }

    const travel = src.travel > 0 ? src.travel : 0;
    const collapse = src.collapse;
    const loot = (src.loot > 0 ? src.loot : 0) + (src.remoteValue > 0 ? src.remoteValue : 0);
    let reason = winner ? 'open' : 'heal';
    let open = !!winner && winner.tanks;
    if (winner && !manual) {
        if (!flagsOn(level, src.flags)) {
            open = false;
            reason = 'flag';
        } else if (!covered(boosts, winner.reserve && winner.reserve.need)) {
            open = false;
            reason = 'boosts';
        } else if (typeof collapse === 'number' && collapse < travel + (winner.ticks || 0) + LOOT_TICKS + SPAWN_SLACK) {
            open = false;
            reason = 'collapse';
        } else if (!(loot > (winner.cost || 0))) {
            open = false;
            reason = 'loot';
        }
    }
    if (winner && manual && !winner.tanks) {
        open = true;
        reason = 'manual';
    }

    const why = !winner ? 'no approach tanks'
        : (reason === 'flag' ? 'auto flag off'
            : (reason === 'boosts' ? 'T3 short'
                : (reason === 'collapse' ? 'collapse too soon'
                    : (reason === 'loot' ? 'loot under cost'
                        : (winner.id === 'quad' && level === 4 ? 'L4 packed quad'
                            : (winner.id === 'mega' ? 'L5 paired squads'
                                : (winner.id === 'snipe' ? 'exposed tower'
                                    : (winner.id === 'snake' ? 'one-wide hall' : winner.id))))))));

    return {
        open: open,
        reason: open ? 'open' : reason,
        tactic: winner ? winner.id : null,
        why: why,
        score: winner ? winner.score : null,
        scores: scores,
        heal: winner ? winner.heal : 0,
        have: winner ? winner.have : 0,
        cost: winner ? winner.cost : 0,
        ticks: winner ? winner.ticks : 0,
        squads: winner ? winner.squads : [],
        reserve: winner ? winner.reserve : null,
        aim: winner ? winner.aim : null,
        approach: winner ? winner.approach : null,
        travel: travel,
        layout: src.layout || '',
        sig: src.sig || '',
        level: level,
        waveLimit: !winner ? 0 : (winner.id === 'snipe' || winner.id === 'mega' ? 2 : (winner.id === 'snake' ? 3 : 4)),
    };
}

function readFlags(settings) {
    const s = settings || ((typeof Memory !== 'undefined' && Memory.settings) || {});
    return {
        l4: s.strongholdL4 === true || s.strongholdL4 === 1,
        l5: s.strongholdL5 === true || s.strongholdL5 === 1,
    };
}

function ownsAuto(intel, settings) {
    const level = intel && typeof intel.invaderCoreLevel === 'number' ? intel.invaderCoreLevel : -1;
    if (typeof settings === 'undefined' && typeof MAX_LEVEL !== 'undefined' && MAX_LEVEL < 8) return false;
    return flagsOn(level, readFlags(settings));
}

function cpuHot() {
    if (typeof Game === 'undefined' || !Game.cpu || typeof Game.cpu.getUsed !== 'function') return false;
    const used = Game.cpu.getUsed();
    const limit = Game.cpu.limit || 20;
    return used > limit * 0.9;
}

function boostTierOf(name) {
    if (!name || typeof name !== 'string') return 0;
    if (name.charAt(0) === 'X' && name.length >= 5) return 3;
    if (name.length >= 4) return 2;
    if (name.length >= 2) return 1;
    return 0;
}

function partKind(type) {
    if (type === 'attack' || (typeof ATTACK !== 'undefined' && type === ATTACK)) return 'a';
    if (type === 'ranged_attack' || (typeof RANGED_ATTACK !== 'undefined' && type === RANGED_ATTACK)) return 'r';
    if (type === 'heal' || (typeof HEAL !== 'undefined' && type === HEAL)) return 'h';
    if (type === 'work' || (typeof WORK !== 'undefined' && type === WORK)) return 'w';
    return '';
}

function readDefenders(creeps) {
    const list = creeps || [];
    const out = [];
    const cap = list.length < 6 ? list.length : 6;
    for (let i = 0; i < cap; i++) {
        const creep = list[i];
        if (!creep) continue;
        const row = {x: 0, y: 0, a: 0, r: 0, h: 0, w: 0, ta: 0, tr: 0, th: 0};
        if (creep.pos) {
            row.x = creep.pos.x;
            row.y = creep.pos.y;
        } else {
            row.x = creep.x || 0;
            row.y = creep.y || 0;
        }
        const body = creep.body || [];
        if (!body.length && (creep.a || creep.r || creep.h)) {
            row.a = creep.a || creep.attack || 0;
            row.r = creep.r || creep.ranged || 0;
            row.h = creep.h || creep.heal || 0;
            row.ta = creep.ta || 0;
            row.tr = creep.tr || 0;
            row.th = creep.th || 0;
            out.push(row);
            continue;
        }
        for (let p = 0; p < body.length; p++) {
            const part = body[p];
            if (!part) continue;
            const kind = partKind(part.type);
            if (!kind || kind === 'w' && !part.boost && !part.type) continue;
            if (kind === 'a') row.a++;
            else if (kind === 'r') row.r++;
            else if (kind === 'h') row.h++;
            else if (kind === 'w') row.w++;
            const tier = boostTierOf(part.boost);
            if (kind === 'a' && tier > row.ta) row.ta = tier;
            if (kind === 'r' && tier > row.tr) row.tr = tier;
            if (kind === 'h' && tier > row.th) row.th = tier;
        }
        if (creep.boosts && creep.boosts.length) {
            for (let b = 0; b < creep.boosts.length; b++) {
                const tier = boostTierOf(creep.boosts[b]);
                if (tier > row.ta && row.a) row.ta = tier;
                if (tier > row.th && row.h) row.th = tier;
            }
        }
        if (row.a || row.r || row.h || row.w) out.push(row);
    }
    return out;
}

function liveBlocked(room) {
    const block = new Uint8Array(2500);
    let terrain = null;
    try {
        terrain = Game.map.getRoomTerrain(room.name);
    } catch (e) {
        terrain = null;
    }
    const mask = (typeof TERRAIN_MASK_WALL === 'number') ? TERRAIN_MASK_WALL : 1;
    if (terrain && terrain.get) {
        for (let y = 0; y < 50; y++) {
            for (let x = 0; x < 50; x++) {
                if (terrain.get(x, y) & mask) block[idx(x, y)] = 1;
            }
        }
    }
    const paint = (list) => {
        const rows = list || [];
        for (let i = 0; i < rows.length; i++) {
            const s = rows[i];
            if (!s || !s.pos) continue;
            block[idx(s.pos.x, s.pos.y)] = 1;
        }
    };
    paint(room.walls);
    paint(room.ramparts);
    return function (x, y) {
        if (!inRoom(x, y)) return true;
        return !!block[idx(x, y)];
    };
}

function priceOfLive(resource) {
    try {
        const v = require('lootValue').unitValue(resource);
        if (v > 0) return v > PRICE_CAP ? PRICE_CAP : v;
    } catch (e) { /* planning cap */
    }
    return 4;
}

function lootCredit(room) {
    let seen = false;
    let credit = 0;
    const lists = [room.containers, room.ruins, room.tombstones];
    for (let p = 0; p < lists.length; p++) {
        const list = lists[p];
        if (!list || !list.length) continue;
        const cap = list.length < 4 ? list.length : 4;
        for (let i = 0; i < cap; i++) {
            const store = list[i] && list[i].store;
            if (!store) continue;
            seen = true;
            let n = 0;
            for (const res in store) {
                if (n++ >= 6) break;
                const amt = store[res];
                if (typeof amt === 'number' && amt > 0) credit += amt * priceOfLive(res);
            }
        }
    }
    return {seen: seen, credit: credit};
}

function liveWeapon(defenders) {
    const list = defenders || [];
    let n = 0;
    let healers = 0;
    for (let i = 0; i < list.length; i++) {
        n++;
        if (list[i] && list[i].h > 0) healers++;
    }
    const heavy = n >= 4 || healers >= 2;
    try {
        const shape = require('siegeSquad');
        if (typeof MAX_LEVEL !== 'undefined' && MAX_LEVEL < 7) return 'ranged';
        return shape.weaponLoadout(
            shape.empireTier(shape.ATTACK_CHAIN),
            shape.empireTier(shape.DISMANTLE_CHAIN),
            heavy
        );
    } catch (e) {
        return heavy ? 'ranged' : 'dismantle';
    }
}

function packTile(tile, extra) {
    if (!tile) return undefined;
    const row = [tile.x, tile.y, tile.dmg || 0, tile.reach || tile.width || 0];
    if (extra) {
        row.push(extra.x);
        row.push(extra.y);
    }
    return row;
}

function stamp(room, intel) {
    try {
        if (!room || !intel) return null;
        const core = room.invaderCore;
        if (!core || !core.pos) {
            if (intel.sh) delete intel.sh;
            forget(room.name);
            return null;
        }
        if (cpuHot() && intel.sh) {
            intel.sh.df = readDefenders(room.hostileCreeps);
            intel.sh.left = (intel.invaderCore || nowTick()) - nowTick();
            return intel.sh;
        }
        const rawTowers = room.towers || [];
        const towers = [];
        for (let i = 0; i < rawTowers.length && towers.length < 8; i++) {
            const tower = rawTowers[i];
            if (!tower || !tower.pos) continue;
            let rampart = 0;
            if (tower.pos.checkForRampart) {
                const on = tower.pos.checkForRampart();
                if (on && on.hits) rampart = on.hits;
            }
            const energy = tower.store ? (tower.store[typeof RESOURCE_ENERGY !== 'undefined' ? RESOURCE_ENERGY : 'energy'] || 0) : 1000;
            towers.push({x: tower.pos.x, y: tower.pos.y, energy: energy, rampart: rampart});
        }
        let coreRampart = 0;
        if (core.pos.checkForRampart) {
            const on = core.pos.checkForRampart();
            if (on && on.hits) coreRampart = on.hits;
        }
        const defenders = readDefenders(room.hostileCreeps);
        const loot = lootCredit(room);
        const view = observe({
            core: {x: core.pos.x, y: core.pos.y, level: core.level || intel.invaderCoreLevel || 0, rampart: coreRampart},
            towers: towers,
            defenders: defenders,
            blocked: liveBlocked(room),
            collapse: (intel.invaderCore || nowTick()) - nowTick(),
        });
        remember(room.name, towers, view.map);
        const tw = [];
        for (let i = 0; i < towers.length; i++) tw.push([towers[i].x, towers[i].y]);
        intel.sh = {
            lv: view.level,
            at: nowTick(),
            sig: view.sig,
            lay: view.layout,
            core: [view.core.x, view.core.y],
            tw: tw,
            rh: view.rampart,
            df: defenders,
            left: view.collapse,
            col: intel.invaderCore || 0,
            sn: view.snipe ? [view.snipe.x, view.snipe.y, view.snipe.dmg, view.snipe.reach, view.snipe.aimX, view.snipe.aimY] : undefined,
            ck: view.choke ? [view.choke.x, view.choke.y, view.choke.dmg, view.choke.width] : undefined,
            face: packTile(view.face),
            loot: loot.seen ? loot.credit : 0,
            lootSeen: loot.seen ? 1 : 0,
        };
        return intel.sh;
    } catch (e) {
        return null;
    }
}

function viewFromSh(sh, roomName) {
    const tw = sh.tw || [];
    const towers = [];
    for (let i = 0; i < tw.length; i++) {
        towers.push({x: tw[i][0], y: tw[i][1], energy: 1000, rampart: sh.rh || 0});
    }
    const core = {x: (sh.core && sh.core[0]) || 0, y: (sh.core && sh.core[1]) || 0};
    const map = remember(roomName, towers);
    const snipe = sh.sn ? {
        x: sh.sn[0], y: sh.sn[1], dmg: sh.sn[2], reach: sh.sn[3], aimX: sh.sn[4], aimY: sh.sn[5], rampart: sh.rh || 0,
    } : null;
    const choke = sh.ck ? {x: sh.ck[0], y: sh.ck[1], dmg: sh.ck[2], reach: 0, width: sh.ck[3]} : null;
    const face = sh.face ? {x: sh.face[0], y: sh.face[1], dmg: sh.face[2], reach: sh.face[3] || 0} : null;
    return {
        level: sh.lv || 0,
        sig: sh.sig || '',
        layout: sh.lay || '',
        core: core,
        towers: towers,
        rampart: sh.rh || 0,
        defenders: sh.df || [],
        snipe: snipe,
        choke: choke,
        face: face,
        map: map,
        loot: sh.lootSeen ? (sh.loot || 0) : (LOOT_EST[sh.lv] || 0),
    };
}

function travelTicks(roomName) {
    let best = 8;
    const rooms = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
    if (roomName && typeof Game !== 'undefined' && Game.map && rooms.length) {
        for (let i = 0; i < rooms.length; i++) {
            const d = Game.map.getRoomLinearDistance(rooms[i], roomName);
            if (d < best) best = d;
        }
    }
    return (best > 0 ? best : 1) * 50;
}

function remoteBonus(roomName, intel) {
    if (intel && typeof MY_USERNAME !== 'undefined' && intel.reservation === MY_USERNAME) return REMOTE_VALUE;
    const rooms = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
    if (roomName && typeof Game !== 'undefined' && Game.map) {
        for (let i = 0; i < rooms.length; i++) {
            if (Game.map.getRoomLinearDistance(rooms[i], roomName) <= 1) return REMOTE_VALUE;
        }
    }
    return 0;
}

function empireBoosts() {
    if (typeof getResourceTotal !== 'function') return null;
    const names = ['XLHO2', 'LHO2', 'LO', 'XGHO2', 'XKHO2', 'XZH2O', 'XZHO2', 'XUH2O'];
    const out = {};
    for (let i = 0; i < names.length; i++) {
        try {
            out[names[i]] = getResourceTotal(names[i]) || 0;
        } catch (e) {
            out[names[i]] = 0;
        }
    }
    return out;
}

function consider(roomName, opts) {
    try {
        const o = opts || {};
        const intel = (typeof INTEL !== 'undefined' && INTEL && INTEL[roomName]) || null;
        if (!intel && !o.view) return {open: false, reason: 'sight', tactic: null, scores: {}};
        const room = (!o.view && typeof Game !== 'undefined' && Game.rooms) ? Game.rooms[roomName] : null;
        if (room && intel && (!intel.sh || !(intel.sh.at >= nowTick() - 100))) stamp(room, intel);
        const view = o.view || (intel && intel.sh ? viewFromSh(intel.sh, roomName) : null);
        if (!view) return {open: false, reason: 'sight', tactic: null, scores: {}};
        view.boosts = o.boosts || empireBoosts() || {};
        view.manual = !!o.manual;
        view.flags = o.flags || readFlags();
        view.travel = o.travel != null ? o.travel : travelTicks(roomName);
        if (o.loot != null) view.loot = o.loot;
        view.remoteValue = o.remoteValue != null ? o.remoteValue : remoteBonus(roomName, intel);
        if (o.collapse != null) view.collapse = o.collapse;
        else if (intel && intel.invaderCore) view.collapse = intel.invaderCore - nowTick();
        view.weapon = o.weapon || liveWeapon(view.defenders);
        view.priceOf = o.priceOf || priceOfLive;
        // Geometry stays on the falloff scan. predict only replaces the
        // damage number on the tiles already chosen, so a focus/heal/repair
        // model can raise the cost without this file knowing about it.
        if (o.predict && view.map) {
            const paint = (tile, span) => {
                if (!tile) return tile;
                let dmg = 0;
                let reach = 0;
                const spots = span
                    ? [[tile.x, tile.y], [tile.x + 1, tile.y], [tile.x, tile.y + 1], [tile.x + 1, tile.y + 1]]
                    : [[tile.x, tile.y]];
                for (let i = 0; i < spots.length; i++) {
                    const t = readDamage(view.map, spots[i][0], spots[i][1], o.predict, view.defenders);
                    if (t.dmg > dmg) dmg = t.dmg;
                    if (t.reach > reach) reach = t.reach;
                }
                tile.dmg = dmg;
                tile.reach = reach;
                return tile;
            };
            view.face = paint(view.face, true);
            view.snipe = paint(view.snipe, false);
            view.choke = paint(view.choke, false);
        }
        return select(view);
    } catch (e) {
        return {open: false, reason: 'error', tactic: null, scores: {}};
    }
}

function commit(op, plan, roomName) {
    if (!op || !plan || !plan.tactic) return op;
    const prev = op.tactic;
    const at = nowTick();
    op.tactic = plan.tactic;
    op.tacticAt = at;
    op.outcome = 'planned';
    op.squads = plan.squads || [];
    op.reserve = plan.reserve || null;
    op.travel = plan.travel || 0;
    if (plan.aim) op.aim = {x: plan.aim.x, y: plan.aim.y};
    else if (op.aim) delete op.aim;
    if (plan.approach) op.approach = {x: plan.approach.x, y: plan.approach.y, dmg: plan.approach.dmg};
    if (plan.tactic === 'mega') op.landAt = at + SPAWN_SLACK + (plan.travel || 0);
    else if (op.landAt) delete op.landAt;
    op.tacticLog = {
        tactic: plan.tactic,
        score: plan.score || 0,
        why: plan.why || '',
        at: at,
        outcome: 'planned',
        heal: plan.heal || 0,
        have: plan.have || 0,
        cost: plan.cost || 0,
        ticks: plan.ticks || 0,
        scores: plan.scores || {},
        layout: plan.layout || '',
        sig: plan.sig || '',
    };
    if (!op.manual && plan.waveLimit && !(op.waves > plan.waveLimit)) op.waveLimit = plan.waveLimit;
    if (prev !== plan.tactic && typeof log !== 'undefined' && log.a) {
        log.a('Stronghold ' + (roomName || '') + ' tactic ' + plan.tactic + ' (' + (plan.why || '') + ').', 'HIGH COMMAND: ');
    }
    return op;
}

function noteOutcome(roomName, outcome) {
    try {
        const op = (typeof Memory !== 'undefined' && Memory.targetRooms && Memory.targetRooms[roomName]) || null;
        if (op) {
            op.outcome = outcome;
            if (op.tacticLog) op.tacticLog.outcome = outcome;
        }
        if (typeof INTEL !== 'undefined' && INTEL && INTEL[roomName]) {
            INTEL[roomName].shOut = {
                tactic: op && op.tactic,
                outcome: outcome,
                at: nowTick(),
            };
        }
    } catch (e) { /* outcome is a log, not a fight */
    }
}

function pushLand(roomName, landAt) {
    if (!roomName || typeof Game === 'undefined' || !Game.creeps) return;
    for (const name in Game.creeps) {
        const creep = Game.creeps[name];
        if (!creep || !creep.memory || creep.memory.destination !== roomName) continue;
        if (creep.memory.operation !== 'stronghold') continue;
        if (!creep.memory.misc) creep.memory.misc = {};
        creep.memory.misc.landAt = landAt;
    }
}

function spawnPlan(roomName, operation) {
    try {
        if (!operation) return null;
        const intel = (typeof INTEL !== 'undefined' && INTEL) ? INTEL[roomName] : null;
        const level = intel && typeof intel.invaderCoreLevel === 'number' ? intel.invaderCoreLevel : 0;
        const manual = !!operation.manual;
        if (!operation.tactic) {
            if (!(level >= 4)) return null;
            if (!manual && !ownsAuto(intel)) return null;
            const plan = consider(roomName, {manual: manual});
            if (!plan || !plan.tactic) return null;
            if (!plan.open && !manual) return null;
            commit(operation, plan, roomName);
        }
        if (!operation.tactic || !operation.squads) return null;
        if (!manual && intel && intel.invaderCore && !(operation.waves > 0)) {
            const left = intel.invaderCore - nowTick();
            const need = (operation.travel || 0) + ((operation.tacticLog && operation.tacticLog.ticks) || 0) + LOOT_TICKS;
            if (left < need) {
                return {
                    tactic: operation.tactic,
                    squads: operation.squads,
                    reserve: operation.reserve,
                    landAt: operation.landAt || 0,
                    hold: true,
                };
            }
        }
        return {
            tactic: operation.tactic,
            squads: operation.squads,
            reserve: operation.reserve,
            landAt: operation.landAt || 0,
            hold: false,
        };
    } catch (e) {
        return null;
    }
}

function fullT3() {
    return {
        XLHO2: 8000,
        LHO2: 0,
        LO: 0,
        XGHO2: 4000,
        XKHO2: 4000,
        XZH2O: 4000,
        XZHO2: 6000,
        XUH2O: 4000,
    };
}

function wallsToBlocked(walls) {
    const set = Object.create(null);
    const list = walls || [];
    for (let i = 0; i < list.length; i++) set[list[i][0] + ',' + list[i][1]] = 1;
    return function (x, y) {
        return !!set[x + ',' + y];
    };
}

function hallWalls() {
    const walls = [];
    for (let y = 20; y <= 49; y++) {
        for (let x = 0; x <= 49; x++) {
            if (y >= 41 || x !== 25) walls.push([x, y]);
        }
    }
    return walls;
}

function exampleRoom(kind, level) {
    const lv = level || (kind === 'fort' ? 5 : 4);
    if (kind === 'corridor') {
        const towers = [];
        for (let i = 0; i < 3; i++) towers.push({x: 25, y: 34 + i * 2, energy: 1000, rampart: 400000});
        return {
            core: {x: 25, y: 40, level: lv, rampart: 400000},
            towers: towers,
            blocked: wallsToBlocked(hallWalls()),
            defenders: [{x: 25, y: 39, a: 10, r: 0, h: 6, ta: 3, th: 3}],
        };
    }
    if (kind === 'exposed') {
        return {
            core: {x: 25, y: 25, level: lv, rampart: 500000},
            towers: [
                {x: 25, y: 23, energy: 1000, rampart: 500000},
                {x: 27, y: 25, energy: 1000, rampart: 500000},
                {x: 25, y: 27, energy: 1000, rampart: 500000},
                {x: 44, y: 25, energy: 1000, rampart: 40000},
            ],
            defenders: [{x: 25, y: 25, a: 6, r: 0, h: 0, ta: 3, th: 0}],
        };
    }
    if (kind === 'fort') {
        return {
            core: {x: 25, y: 25, level: lv, rampart: 1500000},
            towers: [
                {x: 25, y: 13, energy: 1000, rampart: 1500000},
                {x: 37, y: 13, energy: 1000, rampart: 1500000},
                {x: 37, y: 25, energy: 1000, rampart: 1500000},
                {x: 25, y: 37, energy: 1000, rampart: 1500000},
                {x: 13, y: 37, energy: 1000, rampart: 1500000},
                {x: 13, y: 25, energy: 1000, rampart: 1500000},
            ],
            defenders: [
                {x: 24, y: 24, a: 12, r: 0, h: 8, ta: 3, th: 3},
                {x: 26, y: 24, a: 0, r: 10, h: 8, tr: 3, th: 3},
            ],
        };
    }
    return {
        core: {x: 25, y: 25, level: lv, rampart: 500000},
        towers: [
            {x: 25, y: 23, energy: 1000, rampart: 500000},
            {x: 27, y: 25, energy: 1000, rampart: 500000},
            {x: 25, y: 27, energy: 1000, rampart: 500000},
            {x: 23, y: 25, energy: 1000, rampart: 500000},
        ],
        defenders: [{x: 26, y: 26, a: 8, r: 0, h: 4, ta: 2, th: 2}],
    };
}

module.exports = {
    SPAWN_SLACK: SPAWN_SLACK,
    LOOT_TICKS: LOOT_TICKS,
    REMOTE_VALUE: REMOTE_VALUE,
    LOOT_EST: LOOT_EST,
    shotPower: shotPower,
    buildMap: buildMap,
    readDamage: readDamage,
    remember: remember,
    forget: forget,
    roomDamage: roomDamage,
    layoutSig: layoutSig,
    observe: observe,
    select: select,
    readFlags: readFlags,
    ownsAuto: ownsAuto,
    stamp: stamp,
    consider: consider,
    commit: commit,
    noteOutcome: noteOutcome,
    pushLand: pushLand,
    spawnPlan: spawnPlan,
    fullT3: fullT3,
    exampleRoom: exampleRoom,
    wallsToBlocked: wallsToBlocked,
};
