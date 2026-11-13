/*
 * Which rooms are worth a siege, how far a wave may spawn, and when to
 * poke safe mode. Heal is the reserved wave (up to two 32-part T3 bodies).
 * A room is winnable when that heal covers tower damage and the ramparts
 * fall inside the arrival TTL. Failures raise the heal the next pick needs.
 */

'use strict';

const ORIGIN_CAP = 6;
const ARRIVAL_TTL = 1000;
const WAVE_GAP = 1500;
const CREEP_LIFE = 1500;
const DISMANTLE_DPS = 6000;
const HEAL_PARTS = 64;

function healHps(xl, lh, lo) {
    let mult = 1;
    let mineral = 0;
    if (xl >= 2000) { mult = 4; mineral = 2000; }
    else if (lh >= 2000) { mult = 3; mineral = 2000; }
    else if (lo >= 2000) { mult = 2; mineral = 2000; }
    else if (xl >= 30) { mult = 4; mineral = xl; }
    else if (lh >= 30) { mult = 3; mineral = lh; }
    else if (lo >= 30) { mult = 2; mineral = lo; }
    const parts = Math.min(HEAL_PARTS, Math.floor(mineral / 30));
    return parts * 12 * mult;
}

function threatDamage(towers, tileDamage) {
    if (tileDamage > 0) return tileDamage;
    return (towers || 0) * 600;
}

function winnable(opts) {
    const o = opts || {};
    const hps = o.hps || 0;
    const need = (o.damage || 0) * (1 + 0.1 * (o.fails || 0));
    if (!(hps > 0) || hps < need) return false;
    const hp = o.rampartHP || 0;
    const dps = o.dps > 0 ? o.dps : DISMANTLE_DPS;
    const ttl = o.ttl > 0 ? o.ttl : ARRIVAL_TTL;
    const net = dps - (o.repair || 0);
    if (hp > 0 && (!(net > 0) || hp / net > ttl)) return false;
    return true;
}

function arrivalTtl(rooms, parts, life) {
    const spawn = 3 * (parts > 0 ? parts : 50);
    const travel = (rooms || 0) * 50;
    return (life > 0 ? life : CREEP_LIFE) - spawn - travel;
}

function originOk(rooms, parts) {
    if ((rooms || 0) > ORIGIN_CAP) return false;
    return arrivalTtl(rooms, parts) >= ARRIVAL_TTL;
}

function waveDue(lastWave, now, lostSince) {
    if (!lastWave) return true;
    if (lostSince) return true;
    return (now || 0) - lastWave >= WAVE_GAP;
}

function safePlan(intel, now, liveRemaining) {
    if ((liveRemaining || 0) > 0) return 'wait';
    if (!intel) return 't3';
    const t = now || 0;
    if (intel.safemode > t) return 'wait';
    if ((intel.safeModeAvailable || 0) > 0) return 'poke';
    if (intel.t3At > t) return 'wait';
    return 't3';
}

// Packed quad already in the room when safe mode starts: leave for the
// setup pad and stay there until the T3 wave may enter. A doorstep quad
// does not step in. `holding` keeps that wait after the quad has left.
function safeHoldOrder(state) {
    const s = state || {};
    const now = s.now || 0;
    const live = s.live > 0 ? s.live : 0;
    const until = s.safeUntil > now ? s.safeUntil : 0;
    const intelUntil = s.intel && s.intel.safemode > now ? s.intel.safemode : 0;
    const active = live > 0 || until > 0 || intelUntil > 0;
    const plan = safePlan(s.intel, now, active ? (live || 1) : 0);
    const engaged = !!(s.quad && active && (s.inRoom || s.atDoor));
    if (engaged || (s.holding && plan !== 't3')) {
        const end = Math.max(until, intelUntil, live > 0 ? now + live : 0);
        return {hold: true, plan: plan, until: end, pad: s.setupPos || null};
    }
    return {hold: false, plan: plan, until: 0, pad: null};
}

function econStale(cached, now) {
    if (!(cached > 0)) return false;
    return (now || 0) - cached > 5000;
}

function liveHps() {
    if (typeof getResourceTotal !== 'function') return 0;
    const num = (res) => {
        try { return getResourceTotal(res) || 0; } catch (e) { return 0; }
    };
    const xl = typeof RESOURCE_CATALYZED_LEMERGIUM_ALKALIDE !== 'undefined' ? RESOURCE_CATALYZED_LEMERGIUM_ALKALIDE : 'XLHO2';
    const lh = typeof RESOURCE_LEMERGIUM_ALKALIDE !== 'undefined' ? RESOURCE_LEMERGIUM_ALKALIDE : 'LHO2';
    const lo = typeof RESOURCE_LEMERGIUM_OXIDE !== 'undefined' ? RESOURCE_LEMERGIUM_OXIDE : 'LO';
    return healHps(num(xl), num(lh), num(lo));
}

function fails(dest) {
    const bag = typeof Memory !== 'undefined' && Memory._siegeFizzle;
    return (bag && dest && bag[dest] && bag[dest].n) || 0;
}

function roomDamage(intel) {
    if (!intel) return 0;
    const op = intel.name && typeof Memory !== 'undefined' && Memory.targetRooms && Memory.targetRooms[intel.name];
    const tile = op && op.workTile && op.workTile.dmg;
    return threatDamage(intel.towers, tile);
}

function roomRepair(intel) {
    if (!intel || !intel.name) return 0;
    try {
        const dm = require('defenderModel');
        const model = dm.forRoom(intel.name);
        if (dm.ready(model)) return model.rp || 0;
    } catch (e) { /* no model yet: the rampart falls at full dismantle speed */
    }
    return 0;
}

function roomWinnable(intel) {
    if (!intel || !intel.towers) return true;
    return winnable({
        hps: liveHps(),
        damage: roomDamage(intel),
        rampartHP: intel.rampartMedHP || intel.rampartMaxHP || 0,
        fails: fails(intel.name),
        repair: roomRepair(intel),
    });
}

module.exports = {
    ORIGIN_CAP: ORIGIN_CAP,
    ARRIVAL_TTL: ARRIVAL_TTL,
    WAVE_GAP: WAVE_GAP,
    DISMANTLE_DPS: DISMANTLE_DPS,
    healHps: healHps,
    threatDamage: threatDamage,
    winnable: winnable,
    arrivalTtl: arrivalTtl,
    originOk: originOk,
    waveDue: waveDue,
    safePlan: safePlan,
    safeHoldOrder: safeHoldOrder,
    econStale: econStale,
    liveHps: liveHps,
    roomWinnable: roomWinnable,
};
