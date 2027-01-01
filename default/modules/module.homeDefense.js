/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Home-defense decisions: where a defender stands, when a neighbor sends a
 * rambo, when an exit camper is worth a picket, and when a CLAIM creep
 * should open safe mode. Spawn counts live here too: a lone invader the
 * towers can kill is not a defender, and a remote response is sized to the
 * body and the time left to reach it. Unsealed rooms and remotes queue a
 * ranged solo, duo, or quad; melee defenders are for a sealed rampart perimeter
 * (and melee-only NPC invaders). The math does not touch Game. Live
 * wrappers below read the room only when a creep or the defense manager asks.
 */

'use strict';

const CLAIM_DANGER_RANGE = 5;
const RAMPART_SAFE_HITS = 50000;
const RAMPART_BREACH_HITS = 10000;
const NEIGHBOR_RAMBO_RANGE = 5;
const SWARM_COUNT = 3;
const BOOST_STOCK = 450;
const STAY_RATIO = 0.9;
const DEFENDER_MAX = 6;
// Same lead hcResponse uses. A body that arrives after the creep is dead
// is a wasted spawn. 50 ticks covers the spawn of a small military body.
const TRAVEL_TICKS_PER_ROOM = 50;
const REMOTE_SPAWN_LEAD = 50;
const SOLO_POWER_FALLBACK = 300;
const SCOUT_MAX_PARTS = 3;

const ATTACK_MULT = {UH: 2, UH2O: 3, XUH2O: 4};
const RANGED_MULT = {KO: 2, KHO2: 3, XKHO2: 4};
const HEAL_MULT = {LO: 2, LHO2: 3, XLHO2: 4};
const DISMANTLE_MULT = {ZH: 2, ZH2O: 3, XZH2O: 4};

const ATTACK_PART = 'attack';
const RANGED_PART = 'ranged_attack';
const HEAL_PART = 'heal';
const WORK_PART = 'work';
const CLAIM_PART = 'claim';

function chebyshev(a, b) {
    if (!a || !b || a.x == null || b.x == null) return Infinity;
    return Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));
}

function multOf(table, boost, given) {
    if (given > 1) return given;
    if (!boost) return 1;
    return table[boost] || 1;
}

function combatThreat(hostile) {
    const h = hostile || {};
    let attack = 0;
    let ranged = 0;
    let heal = 0;
    let work = 0;
    let claim = 0;
    let dps = 0;
    let dismantle = 0;
    let healPower = 0;
    let boosted = !!h.boosted;

    if (h.parts && h.parts.length) {
        for (let i = 0; i < h.parts.length; i++) {
            const part = h.parts[i];
            if (!part || part.hits === 0) continue;
            const type = part.type;
            const boost = part.boost;
            if (boost) boosted = true;
            if (type === ATTACK_PART || type === 'ATTACK') {
                attack++;
                dps += 30 * multOf(ATTACK_MULT, boost, 0);
            } else if (type === RANGED_PART || type === 'RANGED_ATTACK') {
                ranged++;
                dps += 10 * multOf(RANGED_MULT, boost, 0);
            } else if (type === HEAL_PART || type === 'HEAL') {
                heal++;
                healPower += 12 * multOf(HEAL_MULT, boost, 0);
            } else if (type === WORK_PART || type === 'WORK') {
                work++;
                dismantle += 50 * multOf(DISMANTLE_MULT, boost, 0);
            } else if (type === CLAIM_PART || type === 'CLAIM') {
                claim++;
            }
        }
    } else {
        attack = h.attack || 0;
        ranged = h.ranged || 0;
        heal = h.heal || 0;
        work = h.work || 0;
        claim = h.claim || 0;
        const ab = h.attackBoost > 1 ? h.attackBoost : 1;
        const rb = h.rangedBoost > 1 ? h.rangedBoost : 1;
        const hb = h.healBoost > 1 ? h.healBoost : 1;
        const wb = h.workBoost > 1 ? h.workBoost : 1;
        if (ab > 1 || rb > 1 || hb > 1 || wb > 1) boosted = true;
        dps = attack * 30 * ab + ranged * 10 * rb;
        dismantle = work * 50 * wb;
        healPower = heal * 12 * hb;
    }

    return {
        id: h.id,
        x: h.x,
        y: h.y,
        room: h.room,
        attack, ranged, heal, work, claim,
        dps, dismantle, healPower, boosted,
    };
}

function proximityBonus(hostile, ramparts, cores) {
    let bestRamp = Infinity;
    let bestCore = Infinity;
    const list = ramparts || [];
    for (let i = 0; i < list.length; i++) {
        const d = chebyshev(hostile, list[i]);
        if (d < bestRamp) bestRamp = d;
    }
    const spots = cores || [];
    for (let i = 0; i < spots.length; i++) {
        const d = chebyshev(hostile, spots[i]);
        if (d < bestCore) bestCore = d;
    }
    let bonus = 0;
    if (bestCore <= 3) bonus += 900;
    else if (bestCore <= 6) bonus += 500;
    else if (bestCore <= 10) bonus += 200;
    if (bestRamp <= 1) bonus += 700;
    else if (bestRamp <= 3) bonus += 350;
    else if (bestRamp < Infinity) bonus += Math.max(0, 120 - bestRamp * 8);
    return bonus;
}

function scoreHostile(hostile, ramparts, cores) {
    const base = hostile && hostile._scored ? hostile : combatThreat(hostile);
    const proximity = proximityBonus(base, ramparts, cores);
    let threat = base.dps + base.dismantle + base.healPower * 0.5 + proximity;
    if (base.boosted && (base.attack || base.ranged || base.work)) threat += 200;
    return {
        id: base.id,
        x: base.x,
        y: base.y,
        room: base.room,
        attack: base.attack,
        ranged: base.ranged,
        heal: base.heal,
        work: base.work,
        claim: base.claim,
        dps: base.dps,
        dismantle: base.dismantle,
        healPower: base.healPower,
        boosted: base.boosted,
        proximity,
        threat,
        _scored: true,
    };
}

function scoreAll(hostiles, ramparts, cores) {
    const out = [];
    const list = hostiles || [];
    for (let i = 0; i < list.length; i++) out.push(scoreHostile(list[i], ramparts, cores));
    out.sort((a, b) => b.threat - a.threat || (a.id < b.id ? -1 : 1));
    return out;
}

function lowRiskCleanup(scored) {
    if (!scored.length) return false;
    for (let i = 0; i < scored.length; i++) {
        const h = scored[i];
        if (h.boosted && (h.attack || h.ranged || h.work)) return false;
        if (h.ranged > 0 || h.work > 0 || h.attack > 1) return false;
        if (h.attack === 1 && h.proximity >= 200) return false;
    }
    return true;
}

/** Same cleanup rule the defender uses, scored against the rampart line. */
function waveIsLowRisk(hostiles, ramparts, cores) {
    return lowRiskCleanup(scoreAll(hostiles, ramparts, cores));
}

function rampartById(ramparts, id) {
    if (!id) return null;
    for (let i = 0; i < ramparts.length; i++) {
        if (ramparts[i].id === id) return ramparts[i];
    }
    return null;
}

function freeRamparts(ramparts, defender) {
    const out = [];
    for (let i = 0; i < ramparts.length; i++) {
        const rampart = ramparts[i];
        if (rampart.assignedTo && rampart.assignedTo !== defender.id) continue;
        out.push(rampart);
    }
    return out;
}

function meleeStation(defender, ramparts, scored) {
    const free = freeRamparts(ramparts, defender);
    if (!free.length) return null;
    let focus = scored[0];
    for (let i = 0; i < scored.length; i++) {
        const hostile = scored[i];
        if (hostile.attack || hostile.ranged || hostile.work || hostile.heal) {
            focus = hostile;
            break;
        }
    }
    const current = rampartById(free, defender.rampartId);
    if (current && chebyshev(current, focus) <= 1) return current;
    const inRange = [];
    for (let i = 0; i < free.length; i++) {
        if (chebyshev(free[i], focus) <= 1) inRange.push(free[i]);
    }
    const sortNear = (list) => {
        list.sort((a, b) => {
            const da = (a.x - focus.x) * (a.x - focus.x) + (a.y - focus.y) * (a.y - focus.y);
            const db = (b.x - focus.x) * (b.x - focus.x) + (b.y - focus.y) * (b.y - focus.y);
            if (da !== db) return da - db;
            const oa = a.open === false ? 1 : 0;
            const ob = b.open === false ? 1 : 0;
            if (oa !== ob) return oa - ob;
            return a.id < b.id ? -1 : 1;
        });
    };
    if (inRange.length) {
        sortNear(inRange);
        return inRange[0];
    }
    // No tile is in melee range of the breach. Stand on the rampart closest
    // to that hostile, not on a weaker creep that happens to be touching one.
    free.sort((a, b) => chebyshev(a, focus) - chebyshev(b, focus) || (a.id < b.id ? -1 : 1));
    return free[0];
}

function coverOf(rampart, scored) {
    let score = 0;
    let n = 0;
    for (let i = 0; i < scored.length; i++) {
        const hostile = scored[i];
        const dist = chebyshev(rampart, hostile);
        if (dist < 1 || dist > 3) continue;
        n++;
        const meleeOnly = hostile.attack > 0 && !hostile.ranged;
        let weight = 1;
        if (meleeOnly) {
            if (dist === 3) weight = 1.2;
            else if (dist === 2) weight = 1.05;
            else weight = 0.75;
        } else if (dist <= 2) {
            weight = 1.1;
        }
        score += hostile.threat * weight;
    }
    score += n * 40;
    return {score, n};
}

function rangedStation(defender, ramparts, scored) {
    const free = freeRamparts(ramparts, defender);
    if (!free.length) return null;
    const focus = scored[0];
    let best = null;
    let bestScore = -1;
    let bestN = -1;
    const rows = [];
    for (let i = 0; i < free.length; i++) {
        const cover = coverOf(free[i], scored);
        const row = {rampart: free[i], score: cover.score, n: cover.n};
        rows.push(row);
        if (cover.score > bestScore || (cover.score === bestScore && cover.n > bestN)) {
            best = row;
            bestScore = cover.score;
            bestN = cover.n;
        }
    }
    const current = rampartById(free, defender.rampartId);
    if (current) {
        let cur = null;
        for (let i = 0; i < rows.length; i++) {
            if (rows[i].rampart.id === current.id) cur = rows[i];
        }
        if (cur && cur.n > 0 && best && cur.score >= best.score * STAY_RATIO) return current;
    }
    if (best && best.n > 0) {
        const tied = [];
        for (let i = 0; i < rows.length; i++) {
            if (rows[i].n > 0 && rows[i].score >= best.score - 0.01) tied.push(rows[i].rampart);
        }
        tied.sort((a, b) => chebyshev(a, focus) - chebyshev(b, focus) || (a.id < b.id ? -1 : 1));
        return tied[0];
    }
    free.sort((a, b) => chebyshev(a, focus) - chebyshev(b, focus) || (a.id < b.id ? -1 : 1));
    return free[0];
}

/**
 * Melee stands on a range-1 rampart of the highest-threat breach.
 * Ranged stands where range 3 covers the most threat, and stays put when
 * the rampart they are on is already close to that.
 * stepOut is only for a room with no ramparts, or a cleanup that cannot hurt
 * a defender who leaves the wall.
 */
function selectRampartStation(defender, ramparts, hostiles, options) {
    const who = defender || {};
    const walls = ramparts || [];
    const opts = options || {};
    const cores = opts.cores || [];
    const scored = scoreAll(hostiles, walls, cores);
    if (!scored.length) return {rampartId: null, stepOut: false, reason: 'quiet'};
    if (lowRiskCleanup(scored)) return {rampartId: null, stepOut: true, reason: 'low-risk'};

    const melee = (who.attack > 0) && !(who.ranged > 0);
    if (!walls.length) {
        // Melee chasing a kiter across an unsealed room is how E2N28 died.
        // Hold; the spawn plan answers with a ranged squad instead.
        if (melee && scored.some((h) => h.ranged > 0)) {
            return {rampartId: null, stepOut: false, reason: 'kite'};
        }
        return {rampartId: null, stepOut: true, reason: 'no-rampart'};
    }
    const pick = melee ? meleeStation(who, walls, scored) : rangedStation(who, walls, scored);
    if (!pick) return {rampartId: null, stepOut: false, reason: 'no-stand'};
    return {
        rampartId: pick.id,
        stepOut: false,
        reason: melee ? 'melee' : 'ranged',
    };
}

function neighborUsable(neighbor) {
    if (!neighbor) return false;
    const rcl = neighbor.rcl || 0;
    if (rcl < 7 || rcl > 8) return false;
    if (neighbor.underAttack) return false;
    if (neighbor.energyRecovery) return false;
    if (!neighbor.boostsReady) return false;
    if (neighbor.hasSpawn === false) return false;
    if (!(neighbor.distance <= NEIGHBOR_RAMBO_RANGE)) return false;
    return true;
}

/**
 * One boosted defender from the nearest healthy RCL 7–8 room.
 * A room that can still win, a rambo already on the way, recovery, or a
 * missing attack/heal boost does not send one.
 */
function neighborRamboPlan(situation) {
    const view = situation || {};
    const incoming = (view.incomingDps || 0) + (view.incomingHeal || 0);
    const local = (view.localDps || 0) + (view.localHeal || 0) + (view.towerPower || 0);
    const outgunned = incoming > local || !!view.spawnsPressured;
    const crisis = !!view.heavy || !!view.boostedBreach;
    if (!crisis || !outgunned) return {dispatch: false, reason: 'healthy'};
    if (view.alreadyHandled) return {dispatch: false, reason: 'handled'};

    const neighbors = view.neighbors || [];
    const usable = [];
    for (let i = 0; i < neighbors.length; i++) {
        if (neighborUsable(neighbors[i])) usable.push(neighbors[i]);
    }
    usable.sort((a, b) => a.distance - b.distance || b.rcl - a.rcl || (a.name < b.name ? -1 : 1));
    if (usable.length) return {dispatch: true, from: usable[0].name, reason: 'outgunned'};

    const band = [];
    for (let i = 0; i < neighbors.length; i++) {
        const n = neighbors[i];
        const rcl = n.rcl || 0;
        if (rcl < 7 || rcl > 8 || n.underAttack || n.hasSpawn === false) continue;
        if (!(n.distance <= NEIGHBOR_RAMBO_RANGE)) continue;
        band.push(n);
    }
    for (let i = 0; i < band.length; i++) {
        if (band[i].energyRecovery) return {dispatch: false, reason: 'recovery'};
    }
    for (let i = 0; i < band.length; i++) {
        if (!band[i].boostsReady) return {dispatch: false, reason: 'no_boost'};
    }
    return {dispatch: false, reason: 'no_neighbor'};
}

function exitTile(contact) {
    if (contact.exitX != null && contact.exitY != null) return {x: contact.exitX, y: contact.exitY};
    return {x: contact.x, y: contact.y};
}

function exitSide(tile) {
    if (tile.y <= 1) return 'n';
    if (tile.y >= 48) return 's';
    if (tile.x <= 1) return 'w';
    if (tile.x >= 48) return 'e';
    return 'in';
}

function isExitCamper(contact) {
    if (!contact) return false;
    if (!(contact.attack || contact.ranged || contact.heal || contact.work)) return false;
    // An Invader standing in the next room is intel, or a remote patrol if
    // we mine there. It does not spawn a defender in this room. A player
    // camping the exit still does: towers cannot shoot across the border.
    if (contact.outside && contact.owner === 'Invader') return false;
    if (contact.outside) return true;
    return contact.x === 0 || contact.x === 49 || contact.y === 0 || contact.y === 49;
}

function camperPower(contact) {
    if (contact.power > 0) return contact.power;
    return (contact.attack || 0) * 30 + (contact.ranged || 0) * 10
        + (contact.heal || 0) * 12 + (contact.work || 0) * 50;
}

function groupIsSwarm(group) {
    if (group.list.length >= SWARM_COUNT) return true;
    if (group.boosted >= 2) return true;
    if (group.power >= 800) return true;
    return false;
}

function holdTile(tile, home) {
    let x = tile.x;
    let y = tile.y;
    if (y <= 1) y = 3;
    else if (y >= 48) y = 46;
    if (x <= 1) x = 3;
    else if (x >= 48) x = 46;
    if (x < 2) x = 2;
    if (x > 47) x = 47;
    if (y < 2) y = 2;
    if (y > 47) y = 47;
    return {x, y, room: home};
}

/**
 * Campers are hostiles on an exit tile, or just outside it (outside: true).
 * A swarm on that edge is not a picket job. A quieter edge still is.
 */
function exitCampPlan(home, contacts, options) {
    const list = contacts || [];
    const opts = options || {};
    const groups = Object.create(null);
    const campers = [];
    for (let i = 0; i < list.length; i++) {
        const contact = list[i];
        if (!isExitCamper(contact)) continue;
        campers.push(contact);
        const tile = exitTile(contact);
        const side = exitSide(tile);
        if (side === 'in') continue;
        let group = groups[side];
        if (!group) {
            group = groups[side] = {side, list: [], power: 0, boosted: 0, tile};
        }
        group.list.push(contact);
        group.power += camperPower(contact);
        if (contact.boosted) group.boosted++;
    }
    const open = [];
    let sawSwarm = false;
    for (const side in groups) {
        const group = groups[side];
        if (groupIsSwarm(group)) {
            sawSwarm = true;
            continue;
        }
        open.push(group);
    }
    if (!open.length) {
        return {deploy: false, reason: sawSwarm ? 'swarm' : 'none', campers};
    }
    open.sort((a, b) => a.power - b.power || (a.side < b.side ? -1 : 1));
    const pick = open[0];
    const target = pick.list[0];
    const tile = exitTile(target);
    const plan = {
        deploy: true,
        reason: 'camper',
        exit: {x: tile.x, y: tile.y, room: home},
        hold: holdTile(tile, home),
        target: {id: target.id, room: target.room || home, x: target.x, y: target.y},
        campers: pick.list,
    };
    if (opts.homeBusy) {
        plan.deploy = false;
        plan.reason = 'home_busy';
    }
    return plan;
}

function defenderPower(defender) {
    if (!defender) return 0;
    if (defender.power > 0) return defender.power;
    return (defender.attack || 0) * 30 + (defender.ranged || 0) * 10 + (defender.heal || 0) * 12;
}

/**
 * Sweep a single edge. Hold inside the room when the campers outgun the
 * picket or a melee body would have to walk into ranged fire.
 */
function picketOrder(defender, campers, order) {
    const list = [];
    const raw = campers || [];
    for (let i = 0; i < raw.length; i++) {
        if (isExitCamper(raw[i]) || raw[i].attack || raw[i].ranged || raw[i].work) list.push(raw[i]);
    }
    if (!list.length) return {action: 'clear', reason: 'clear'};
    let power = 0;
    let boosted = 0;
    let theyShoot = false;
    for (let i = 0; i < list.length; i++) {
        power += camperPower(list[i]);
        if (list[i].boosted) boosted++;
        if (list[i].ranged || list[i].attack) theyShoot = true;
    }
    const mine = defenderPower(defender);
    const hold = order && order.hx != null
        ? {x: order.hx, y: order.hy, room: order.home || (defender && defender.room)}
        : holdTile(exitTile(list[0]), order && order.home);
    const swarm = list.length >= SWARM_COUNT || boosted >= 2 || power >= 800 || power > mine * 1.25;
    const meleeIntoRanged = defender && !(defender.ranged > 0) && list.some(c => c.ranged) && power >= mine;
    if (swarm || meleeIntoRanged || !theyShoot && power > mine * 1.25) {
        return {action: 'hold', reason: 'swarm', x: hold.x, y: hold.y, room: hold.room};
    }
    let target = list[0];
    for (let i = 1; i < list.length; i++) {
        if (camperPower(list[i]) > camperPower(target)) target = list[i];
    }
    return {
        action: 'sweep',
        reason: 'clear',
        id: target.id,
        room: target.room || (order && order.room),
        x: target.x,
        y: target.y,
        range: defender && defender.ranged > 0 ? 3 : 1,
    };
}

/**
 * A CLAIM creep inside danger range of an open or breached controller spends
 * a charge. A safe-walled controller, a creep with no CLAIM, an empty
 * wallet, or a cooldown does not.
 */
function claimSafeModeDecision(view) {
    const v = view || {};
    if (v.safeMode) return {activate: false, reason: 'active'};
    if (!(v.safeModeAvailable > 0)) return {activate: false, reason: 'no_charges'};
    if (v.safeModeCooldown > 0) return {activate: false, reason: 'cooldown'};
    if (!((v.claimParts || 0) > 0 || v.claim)) return {activate: false, reason: 'no_claim'};
    if (!(v.claimRange <= CLAIM_DANGER_RANGE)) return {activate: false, reason: 'far'};
    if (v.walled && !v.breached) return {activate: false, reason: 'walled'};
    if (!v.exposed && !v.breached) return {activate: false, reason: 'sealed'};
    if (v.canKillFirst) return {activate: false, reason: 'defended'};
    return {activate: true, reason: 'claim'};
}

function controllerGuardState(hits, openAdjacent, claimRange) {
    const safe = hits >= RAMPART_SAFE_HITS;
    const broken = !(hits >= RAMPART_BREACH_HITS);
    // CLAIM and attackController need range 1 on the controller tile. A
    // private rampart there stops both, even if a neighbouring tile is open.
    if (safe) return {exposed: false, breached: false, walled: true};
    if (broken) return {exposed: true, breached: true, walled: false};
    if (claimRange <= 1) return {exposed: true, breached: true, walled: false};
    if (!openAdjacent) return {exposed: false, breached: false, walled: true};
    return {exposed: true, breached: true, walled: false};
}

function summarizeHostiles(list) {
    const summary = {
        n: 0, maxHeal: 0, dps: 0, dismantle: 0,
        boosted: false, player: false, claim: 0, edge: false, ranged: false,
    };
    const hostiles = list || [];
    for (let i = 0; i < hostiles.length; i++) {
        const row = hostiles[i];
        if (!row) continue;
        const threat = row._scored ? row : combatThreat(row);
        if (!(threat.attack || threat.ranged || threat.work || threat.heal || threat.claim)) continue;
        summary.n++;
        if (threat.healPower > summary.maxHeal) summary.maxHeal = threat.healPower;
        summary.dps += threat.dps;
        summary.dismantle += threat.dismantle;
        if (threat.boosted && (threat.attack || threat.ranged || threat.work || threat.heal)) summary.boosted = true;
        if (threat.claim) summary.claim += threat.claim;
        if (threat.ranged) summary.ranged = true;
        const owner = row.owner;
        if (owner && owner !== 'Invader') summary.player = true;
        const x = row.x != null ? row.x : (threat.x);
        const y = row.y != null ? row.y : (threat.y);
        if (x === 0 || x === 49 || y === 0 || y === 49) summary.edge = true;
    }
    return summary;
}

function emptyPlan(reason, extra) {
    const out = {count: 0, boost: false, reason, queue: 'none', waitFor: 0};
    if (extra) {
        for (const k in extra) out[k] = extra[k];
    }
    return out;
}

function defenderPlan(count, reason, extra) {
    const out = {count, boost: false, reason, queue: 'defender', waitFor: count};
    if (extra) {
        for (const k in extra) out[k] = extra[k];
    }
    return out;
}

/**
 * Melee on the wall is only useful with a sealed perimeter, or against
 * melee-only NPC invaders that will walk onto the defender. Players, ranged
 * kiters, and any remote fight need a ranged response in the open. A single
 * kiter is a solo longbow; two bodies is a duo. Do not wait to form a quad
 * for a small threat.
 */
function homeMeleeOk(summary, view) {
    if (view.remote) return false;
    if (view.sealed) return true;
    return !summary.player && !summary.ranged && !summary.claim;
}

function homeSquadWaitFor(summary) {
    if (summary.n >= 4 || summary.boosted || summary.dps > 400) return 4;
    if (summary.n >= 2) return 2;
    return 1;
}

function homeRangedQueue(waitFor) {
    if (waitFor >= 4) return 'quad';
    if (waitFor > 1) return 'squad';
    return 'solo';
}

/**
 * How many home defenders to queue, and whether they are melee on a
 * sealed wall or a ranged duo/quad in the open.
 * Towers focus-fire, so one volley is compared to the strongest heal, not
 * the sum. A lone unboosted invader that volley can hurt is not a spawn.
 * Players, boosted bodies, dismantlers, and claim creeps still are.
 * `hold` is the short safe-mode tail: one unboosted body, then stop.
 * Local bodies are not boosted. The neighbor rambo is the boosted response,
 * and a lab stop would land the defender after the fight has moved.
 * `sealed` is a built rampart perimeter. Without it, melee is kited.
 */
function homeSpawnPlan(view) {
    const v = view || {};
    if (v.safeModeLong) {
        const n = (v.hostiles && v.hostiles.length) || 0;
        return n ? defenderPlan(1, 'safemode') : emptyPlan('safemode');
    }
    const summary = summarizeHostiles(v.hostiles);
    if (!summary.n) {
        if (v.hold) {
            // Cooldown is not a chase. An existing body is enough, and melee
            // without a built seal still gets kited in the open.
            if (v.live > 0 || !v.sealed) return emptyPlan('hold');
            return defenderPlan(1, 'hold');
        }
        return emptyPlan('quiet');
    }
    const tower = v.towerPower || 0;
    const small = summary.n < 3 && summary.dps < 200;
    // Exit tiles are where towers skip an edge dancer. A creep standing
    // there is not "towers will handle it" even when the raw volley is high.
    const towers = small && !summary.edge && !summary.player && !summary.boosted
        && summary.dismantle <= 0 && !summary.claim && tower > summary.maxHeal;
    if (towers) return emptyPlan('towers', {player: false});
    const reason = summary.player ? 'player' : 'invader';
    if (!homeMeleeOk(summary, v)) {
        const waitFor = homeSquadWaitFor(summary);
        return {
            count: waitFor,
            boost: false,
            reason,
            player: summary.player,
            queue: homeRangedQueue(waitFor),
            waitFor,
        };
    }
    let count = 1;
    if (summary.n >= 2 || summary.boosted || (summary.player && !(tower > summary.maxHeal))) {
        count = summary.n < 2 ? 2 : summary.n;
    }
    if (count > DEFENDER_MAX) count = DEFENDER_MAX;
    return defenderPlan(count, reason, {player: summary.player});
}

// Part-type names as Screeps reports them or as harness maps spell them.
function normPartType(type) {
    return String(type || '').toLowerCase().replace(/_/g, '');
}

function bodyPartCounts(body) {
    const counts = {};
    if (!body) return counts;
    if (Array.isArray(body)) {
        for (let i = 0; i < body.length; i++) {
            const part = body[i];
            if (!part) continue;
            if (typeof part === 'string') {
                const s = normPartType(part);
                counts[s] = (counts[s] || 0) + 1;
                continue;
            }
            if (part.hits === 0) continue;
            const t = normPartType(part.type);
            if (t) counts[t] = (counts[t] || 0) + 1;
        }
        return counts;
    }
    for (const k in body) counts[normPartType(k)] = +body[k] || 0;
    return counts;
}

/**
 * One body classifier for remote defense. Pure: no Game access.
 * kind: 'armed' (live ATTACK, RANGED_ATTACK, HEAL or WORK),
 *       'unarmedPlayer' (player creep with no armed parts, not a scout),
 *       'scout' (a single MOVE, or a body of at most 3 parts with no CARRY
 *       or CLAIM), or 'none'. Unarmed NPC bodies are 'none'.
 */
function classifyHostileBody(body, owner) {
    const c = bodyPartCounts(body);
    const n = (k) => c[k] || 0;
    let total = 0;
    for (const k in c) total += c[k] || 0;
    const armedParts = n('attack') + n('rangedattack') + n('heal') + n('work');
    const player = !!owner && owner !== 'Invader' && owner !== 'Source Keeper';
    let kind = 'none';
    if (armedParts > 0) kind = 'armed';
    else if (!total) kind = 'none';
    else if (total <= SCOUT_MAX_PARTS && !n('carry') && !n('claim')) kind = 'scout';
    else if (player) kind = 'unarmedPlayer';
    return {
        kind,
        armed: kind === 'armed',
        unarmedPlayer: kind === 'unarmedPlayer',
        scout: kind === 'scout',
    };
}

/**
 * Combat-part totals for remote sizing. `ranged_attack` and `ranged` both
 * count. Used by invaderCheck (stamp) and remoteThreatView (live or INTEL).
 */
function tallyCombatParts(body, into) {
    const out = into || {attack: 0, ranged: 0, heal: 0, work: 0};
    const c = bodyPartCounts(body);
    out.attack += c.attack || 0;
    out.ranged += (c.rangedattack || c.ranged || 0);
    out.heal += c.heal || 0;
    out.work += c.work || 0;
    return out;
}

/**
 * Remote patrol size. Players and threat 3+ keep a squad. An invader wave
 * is one longbow when the parts fit, a squad or quad when they do not.
 * A creep that dies before the walk plus the spawn lead is not a spawn.
 * `soloPower` is the longbow this room would build. Zero means the fallback.
 */
function remoteResponsePlan(view) {
    const v = view || {};
    const level = v.threatLevel || 0;
    const unarmed = !!v.unarmedPlayer && !v.armed;
    if (!v.armed && !(level > 1) && !unarmed) return {queue: 'none', reason: 'quiet'};
    if (v.ttl > 0) {
        const rooms = v.distance > 0 ? v.distance : 1;
        const arrive = rooms * TRAVEL_TICKS_PER_ROOM + REMOTE_SPAWN_LEAD;
        if (v.ttl < arrive) return {queue: 'none', reason: 'gone'};
    }
    const hostile = v.hostilePower > 0 ? v.hostilePower : 0;
    const have = v.existingPower > 0 ? v.existingPower : 0;
    if (!v.escalate && v.existingCreeps > 0 && hostile > 0 && have >= hostile) {
        return {queue: 'none', reason: 'covered'};
    }
    // An unarmed player gets one cheap solo. A defender already there covers it.
    if (unarmed) {
        if (v.existingCreeps > 0) return {queue: 'none', reason: 'covered'};
        return {queue: 'solo', reason: 'unarmed'};
    }
    const parts = v.parts || {};
    const heal = parts.heal || 0;
    const attackParts = (parts.attack || 0) + (parts.ranged || 0);
    // A healer backing melee/ranged is never a solo job. One longbow
    // dies to the pair and flees, which is how remotes stay dead.
    const healedWave = heal > 0 && attackParts > 0;
    const solo = v.soloPower > 0 ? v.soloPower : SOLO_POWER_FALLBACK;
    const quad = !!(level >= 4 || hostile > solo * 2.5 || heal > 12);
    if (v.escalate || v.player || level >= 3) {
        return {queue: quad ? 'quad' : 'squad', reason: v.player || level >= 3 ? 'player' : 'escalate'};
    }
    const heavy = !!(v.boosted || attackParts > 10
        || heal > 4 || healedWave || (parts.work || 0) > 4 || (hostile > solo));
    if (!heavy) return {queue: 'solo', reason: 'sized'};
    return {queue: quad ? 'quad' : 'squad', reason: 'sized'};
}

/**
 * Whether invaderCheck should classify hostiles in this room.
 * Invader reservations are still our fight. Player-owned or player-reserved
 * rooms are not. Assigned remotes stamp even past linear 2.
 */
function remoteInvaderCheckApplies(view) {
    const v = view || {};
    const me = v.myUser;
    const owner = v.owner;
    const res = v.reservation;
    if (owner && owner !== me && owner !== 'Invader') return {ok: false, reason: 'foreign'};
    if (res && res !== me && res !== 'Invader') return {ok: false, reason: 'foreign'};
    if (v.owned || v.assigned || v.nearby) {
        return {ok: true, reason: v.assigned ? 'assigned' : (v.owned ? 'owned' : 'nearby')};
    }
    return {ok: false, reason: 'far'};
}

/**
 * invaderCheck cadence. Live hostiles skip the empty-room wait so a
 * harvester that flees this tick still leaves threat intel behind.
 */
function invaderCheckCooldownTicks(view) {
    const v = view || {};
    if ((v.hostiles || 0) > 0) return 0;
    if (v.numberOfHostiles || v.threatLevel) return 3;
    return 15;
}

function partCounts(creep) {
    let attack = 0;
    let ranged = 0;
    const body = creep && creep.body;
    if (!body) return {attack, ranged};
    const attackName = typeof ATTACK !== 'undefined' ? ATTACK : ATTACK_PART;
    const rangedName = typeof RANGED_ATTACK !== 'undefined' ? RANGED_ATTACK : RANGED_PART;
    for (let i = 0; i < body.length; i++) {
        const part = body[i];
        if (!part || part.hits === 0) continue;
        if (part.type === attackName) attack++;
        else if (part.type === rangedName) ranged++;
    }
    return {attack, ranged};
}


function coreSpots(room) {
    const out = [];
    const add = (obj) => {
        if (obj && obj.pos) out.push({x: obj.pos.x, y: obj.pos.y});
    };
    add(room.controller);
    add(room.storage);
    add(room.terminal);
    const spawns = room.spawns || [];
    for (let i = 0; i < spawns.length; i++) add(spawns[i]);
    const towers = room.towers || [];
    for (let i = 0; i < towers.length; i++) add(towers[i]);
    return out;
}

function rampartOccupantId(rampart) {
    if (!rampart.pos || !rampart.pos.checkForCreep) return null;
    const occ = rampart.pos.checkForCreep();
    return occ && occ.id ? occ.id : null;
}

/**
 * Cores, hostile combatThreat, and rampart obstacle/occupant looks are the
 * same for every defender in the room this tick. Assignment (`taken`) is not:
 * a caller writes assignedRampart before the next defender runs.
 */
function stationContext(room) {
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    if (room._stationTick === now && room._stationCtx) return room._stationCtx;
    const hostiles = room.hostileCreeps || [];
    const raw = [];
    for (let i = 0; i < hostiles.length; i++) {
        const hostile = hostiles[i];
        if (!hostile || !hostile.pos) continue;
        const row = combatThreat({
            id: hostile.id,
            x: hostile.pos.x,
            y: hostile.pos.y,
            parts: hostile.body,
        });
        row._scored = true;
        raw.push(row);
    }
    const src = room.ramparts && room.ramparts.length ? room.ramparts : [];
    const ramparts = [];
    for (let i = 0; i < src.length; i++) {
        const rampart = src[i];
        if (!rampart || !(rampart.hits > 0) || !rampart.pos) continue;
        ramparts.push({
            id: rampart.id,
            x: rampart.pos.x,
            y: rampart.pos.y,
            hits: rampart.hits,
            obstacle: !!(rampart.pos.checkForObstacleStructure && rampart.pos.checkForObstacleStructure()),
            occId: rampartOccupantId(rampart),
            _obj: rampart,
        });
    }
    const ctx = {hostiles: raw, cores: coreSpots(room), ramparts};
    room._stationTick = now;
    room._stationCtx = ctx;
    return ctx;
}

/**
 * Live station for a defender. Returns null when there is nothing to station
 * against, so idle creeps keep the old nearest-rampart fallback. Rampart
 * obstacle and occupant looks are done once per room in stationContext.
 */
function stationForCreep(creep) {
    if (!creep || !creep.room || !creep.pos) return null;
    const room = creep.room;
    const hostiles = room.hostileCreeps || [];
    if (!hostiles.length) return null;
    const ctx = stationContext(room);
    if (!ctx.hostiles.length) return null;

    const taken = Object.create(null);
    const mine = room.myCreeps || [];
    for (let i = 0; i < mine.length; i++) {
        const other = mine[i];
        if (!other || other.id === creep.id || !other.memory || !other.memory.assignedRampart) continue;
        taken[other.memory.assignedRampart] = other.id;
    }
    const ramparts = [];
    const src = ctx.ramparts;
    for (let i = 0; i < src.length; i++) {
        const rampart = src[i];
        if (rampart.obstacle) continue;
        if (rampart.occId && rampart.occId !== creep.id) continue;
        ramparts.push({
            id: rampart.id,
            x: rampart.x,
            y: rampart.y,
            hits: rampart.hits,
            assignedTo: taken[rampart.id],
            _obj: rampart._obj,
        });
    }
    const counts = partCounts(creep);
    const decision = selectRampartStation({
        id: creep.id,
        x: creep.pos.x,
        y: creep.pos.y,
        attack: counts.attack,
        ranged: counts.ranged,
        rampartId: creep.memory && creep.memory.assignedRampart,
    }, ramparts, ctx.hostiles, {cores: ctx.cores});
    if (!decision || decision.reason === 'quiet') return null;
    // Kite hold must reach fightFromRampart. Mapping a missing rampartId to
    // {stepOut:false} without hold used to fall through to attackHostile chase.
    if (decision.reason === 'kite') {
        return {rampart: null, stepOut: false, hold: true, reason: 'kite'};
    }
    if (decision.stepOut || !decision.rampartId) return {rampart: null, stepOut: !!decision.stepOut};
    for (let i = 0; i < ramparts.length; i++) {
        if (ramparts[i].id === decision.rampartId) return {rampart: ramparts[i]._obj, stepOut: false};
    }
    return null;
}

const SAFE_MODE_IMMINENT_TICKS = 20;

function ticksToLoss(hits, dps) {
    if (!(hits > 0)) return 0;
    if (!(dps > 0)) return Infinity;
    return Math.ceil(hits / dps);
}

function safeModeEligible(view) {
    const v = view || {};
    if (v.safeMode) return {ok: false, reason: 'active'};
    if (!(v.safeModeAvailable > 0)) return {ok: false, reason: 'no_charges'};
    if (v.safeModeCooldown > 0) return {ok: false, reason: 'cooldown'};
    if (v.upgradeBlocked > 0) return {ok: false, reason: 'upgrade_blocked'};
    if (v.downgradeFloor != null && v.ticksToDowngrade < v.downgradeFloor) {
        return {ok: false, reason: 'downgrade'};
    }
    if (v.lastCharge && !(v.urgency >= 200)) return {ok: false, reason: 'reserving_charge'};
    return {ok: true};
}

/**
 * One shard slot: only a real crisis spends it. Towers that outmatch the
 * wave, leftover hits, and a missing spawn with no one at the core do not.
 */
function safeModeNeeded(view) {
    const v = view || {};
    if (v.claimImminent && !v.canKillFirst) {
        return {needed: true, reason: 'claim_creep', urgency: 200};
    }
    const ticks = v.imminentTicks;
    const imminent = ticks != null && ticks < Infinity && ticks <= SAFE_MODE_IMMINENT_TICKS;
    const collapsing = (v.spawnDead && v.beingHit && !v.canDefend)
        || (v.worstRatio != null && v.worstRatio < 0.5 && v.beingHit && !v.canDefend);
    if (v.canDefend && !imminent && !collapsing) {
        return {needed: false, reason: 'self_defending', urgency: 0};
    }
    if (v.spawnDead && !v.beingHit && !imminent) {
        return {needed: false, reason: 'no_spawn_idle', urgency: 0};
    }
    if (imminent) return {needed: true, reason: 'imminent_loss', urgency: 200};
    if (collapsing) return {needed: true, reason: v.spawnDead ? 'spawn_dead' : 'critical_sub_50', urgency: 200};
    if (v.beingHit && v.worstRatio < 0.8 && !v.canDefend) {
        return {needed: true, reason: 'tier1_damage', urgency: 120};
    }
    return {needed: false, reason: 'not_needed', urgency: 0};
}

function scoreSafeModeVitality(view) {
    const v = view || {};
    const rcl = v.level || 0;
    let score = rcl * 20;
    const energy = v.storedEnergy || 0;
    if (energy >= 200000) score += 40;
    else if (energy >= 50000) score += 20;
    else if (energy >= 10000) score += 10;
    if (v.terminal) score += 15;
    if (v.storage) score += 10;
    if (v.factory) score += 10;
    const role = v.colonyRole;
    if (role === 'core' || role === 'launch') score += 40;
    else if (role === 'frontier') score += 15;
    return Math.max(0, Math.round(score));
}

function computeSafeModeBid(urgency, vitality) {
    return (urgency || 0) * ((vitality || 0) / 100);
}

function pickSafeModeWinner(bids) {
    const list = bids || [];
    let best = null;
    for (let i = 0; i < list.length; i++) {
        const row = list[i];
        if (!row || !row.eligible) continue;
        if (!best) {
            best = row;
            continue;
        }
        if (row.bid > best.bid || (row.bid === best.bid && row.name < best.name)) best = row;
    }
    return best;
}

const HOME_DEFENDER_ROLES = {defender: 1, longbow: 1, longbowSquad: 1};

const HOME_RANGED_ROLES = {longbow: 1, longbowSquad: 1};
const HOME_KEEP_OPS = {homeDefense: 1, guard: 1};

function creepList(creeps) {
    if (!creeps) return [];
    if (Array.isArray(creeps)) return creeps;
    const out = [];
    for (const id in creeps) out.push(creeps[id]);
    return out;
}

/**
 * True when a creep is standing on an obstacle and every neighbor is also
 * blocked. Packed-bunker leftover longbows sit on extensions with no step
 * off, so they cannot walk an unsealed room to a kiter.
 */
function defenderIsPinned(c) {
    const pos = c && c.pos;
    if (!pos || pos.x == null || pos.y == null) return false;
    if (!(pos.checkForObstacleStructure && pos.checkForObstacleStructure())) return false;
    const roomName = pos.roomName || (c.room && c.room.name);
    for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
            if (!dx && !dy) continue;
            const x = pos.x + dx;
            const y = pos.y + dy;
            if (x < 1 || x > 48 || y < 1 || y > 48) continue;
            if (!tileBlocked(c, roomName, x, y)) return false;
        }
    }
    return true;
}

function tileBlocked(c, roomName, x, y) {
    const pos = c && c.pos;
    if (pos && typeof pos.neighborBlocked === 'function') return pos.neighborBlocked(x, y);
    if (typeof RoomPosition === 'function' && roomName) {
        const step = new RoomPosition(x, y, roomName);
        if (step.checkForObstacleStructure && step.checkForObstacleStructure()) return true;
    }
    if (typeof Game !== 'undefined' && Game.map && Game.map.getRoomTerrain && roomName) {
        const terrain = Game.map.getRoomTerrain(roomName);
        const wall = typeof TERRAIN_MASK_WALL !== 'undefined' ? TERRAIN_MASK_WALL : 1;
        if (terrain && (terrain.get(x, y) & wall)) return true;
    }
    return false;
}

function countsAsLiveHomeDefender(c, name, rangedOnly) {
    if (!c || c.my === false || !c.memory) return false;
    const role = c.memory.role;
    if (rangedOnly) {
        if (!HOME_RANGED_ROLES[role]) return false;
    } else if (!HOME_DEFENDER_ROLES[role]) return false;
    const dest = c.memory.destination;
    const op = c.memory.operation;
    const here = c.room && c.room.name === name;
    if (!(here || dest === name || (op === 'homeDefense' && dest === name))) return false;
    if (defenderIsPinned(c)) return false;
    return true;
}

/**
 * Live home defenders in or assigned to this room.
 * opts.ranged: only longbow / longbowSquad. A melee body holding kite in an
 * unsealed room is not ranged coverage — counting it skipped the solo queue.
 */
function countLiveHomeDefenders(room, opts) {
    if (!room) return 0;
    const name = room.name;
    const rangedOnly = !!(opts && opts.ranged);
    let n = 0;
    const creeps = typeof Game !== 'undefined' && Game.creeps;
    if (creeps) {
        for (const id in creeps) {
            if (countsAsLiveHomeDefender(creeps[id], name, rangedOnly)) n++;
        }
        return n;
    }
    const mine = room.myCreeps || [];
    for (let i = 0; i < mine.length; i++) {
        if (countsAsLiveHomeDefender(mine[i], name, rangedOnly)) n++;
    }
    return n;
}

/**
 * Leftover idle longbows in this room have no dest/op, so RoleLongbow never
 * reaches guardRoom. Counting them as live coverage then skips the queue,
 * and they sit while a kiter walks the room. Task walkable leftovers onto
 * homeDefense. Pinned leftovers cannot path — dest/op would fill getCreepCount
 * and the replacement solo would never leave the pad.
 */
function taskIdleHomeDefenders(room, creeps) {
    if (!room) return 0;
    const name = room.name;
    const pool = creeps || (typeof Game !== 'undefined' && Game.creeps);
    const list = creepList(pool);
    let n = 0;
    for (let i = 0; i < list.length; i++) {
        const c = list[i];
        if (!c || c.my === false || !c.memory) continue;
        if (!HOME_RANGED_ROLES[c.memory.role]) continue;
        if (!(c.room && c.room.name === name)) continue;
        if (defenderIsPinned(c)) continue;
        const dest = c.memory.destination;
        const op = c.memory.operation;
        if (dest && dest !== name) continue;
        if (op && !HOME_KEEP_OPS[op]) continue;
        if (dest === name && op === 'homeDefense') continue;
        c.memory.destination = name;
        c.memory.operation = 'homeDefense';
        c.memory.military = true;
        if (c.memory.misc && c.memory.misc.waitFor) {
            const next = Object.assign({}, c.memory.misc);
            delete next.waitFor;
            c.memory.misc = Object.keys(next).length ? next : undefined;
        }
        n++;
    }
    return n;
}

const CIVILIAN_RANGED_RANGE = 3;
const CIVILIAN_MELEE_RANGE = 2;

/**
 * True when a civilian tile is in armed-hostile shot: ranged ≤3, melee ≤2,
 * dismantle (WORK) ≤1. Safe mode and a live rampart on the tile are cover.
 */
function civilianPosHot(view) {
    const v = view || {};
    if (v.safeMode) return false;
    if (v.underRampart) return false;
    const hostiles = v.hostiles || [];
    const pos = {x: v.x, y: v.y};
    for (let i = 0; i < hostiles.length; i++) {
        const h = hostiles[i];
        const range = chebyshev(pos, h);
        if (!(range < Infinity)) continue;
        if (h.ranged && range <= CIVILIAN_RANGED_RANGE) return true;
        if (h.attack && range <= CIVILIAN_MELEE_RANGE) return true;
        if (h.work && range <= 1) return true;
    }
    return false;
}

const CIVILIAN_FLEE_DIRS = [
    [-1, -1], [0, -1], [1, -1],
    [-1, 0],           [1, 0],
    [-1, 1],  [0, 1],  [1, 1],
];

function minHostileRange(pos, hostiles) {
    let best = Infinity;
    for (let i = 0; i < hostiles.length; i++) {
        const range = chebyshev(pos, hostiles[i]);
        if (range < best) best = range;
    }
    return best;
}

/**
 * One walkable step that does not close on armed hostiles. PathFinder flee
 * without a structure matrix walks through bunker extensions and the move
 * is a no-op, so haul2/drone1 stay in range 3 of the kiter on the stamp.
 */
function civilianFleeStep(view) {
    const v = view || {};
    const hostiles = v.hostiles || [];
    if (!hostiles.length) return null;
    const isBlocked = v.isBlocked;
    const here = {x: v.x, y: v.y};
    const hereRange = minHostileRange(here, hostiles);
    let best = null;
    let bestRange = -1;
    for (let i = 0; i < CIVILIAN_FLEE_DIRS.length; i++) {
        const x = v.x + CIVILIAN_FLEE_DIRS[i][0];
        const y = v.y + CIVILIAN_FLEE_DIRS[i][1];
        if (x < 1 || x > 48 || y < 1 || y > 48) continue;
        if (isBlocked && isBlocked(x, y)) continue;
        const range = minHostileRange({x: x, y: y}, hostiles);
        if (range < hereRange) continue;
        if (range > bestRange) {
            bestRange = range;
            best = {x: x, y: y};
        }
    }
    return best;
}

/**
 * Rebuild drones stay out until a guard is in the room. Visible rooms with
 * no armed hostiles (stale intel) do not wait; a live escort does not wait.
 */
function rebuildWaitForGuardView(view) {
    const v = view || {};
    if (v.safeMode) return false;
    if (v.escortPresent) return false;
    if (v.armedHostiles === 0) return false;
    if (v.visible && v.armedHostiles > 0) return true;
    if (!v.visible && ((v.hostilePower || 0) > 0 || (v.threatLevel || 0) > 0)) return true;
    return false;
}

module.exports = {
    CLAIM_DANGER_RANGE,
    RAMPART_SAFE_HITS,
    RAMPART_BREACH_HITS,
    NEIGHBOR_RAMBO_RANGE,
    SWARM_COUNT,
    BOOST_STOCK,
    combatThreat,
    classifyHostileBody,
    tallyCombatParts,
    scoreHostile,
    waveIsLowRisk,
    homeSpawnPlan,
    remoteResponsePlan,
    remoteInvaderCheckApplies,
    invaderCheckCooldownTicks,
    selectRampartStation,
    neighborRamboPlan,
    exitCampPlan,
    picketOrder,
    claimSafeModeDecision,
    controllerGuardState,
    stationForCreep,
    countLiveHomeDefenders,
    defenderIsPinned,
    taskIdleHomeDefenders,
    ticksToLoss,
    safeModeEligible,
    safeModeNeeded,
    scoreSafeModeVitality,
    computeSafeModeBid,
    pickSafeModeWinner,
    SAFE_MODE_IMMINENT_TICKS,
    civilianPosHot,
    civilianFleeStep,
    rebuildWaitForGuardView,
    CIVILIAN_RANGED_RANGE,
    CIVILIAN_MELEE_RANGE,
};
