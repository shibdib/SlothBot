/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Sticky war campaign: one (user, highway sector) until that cell is ours,
 * rubble, or abandoned. Diplomacy still ranks WAR_TARGETS; this object is
 * what high command prosecutes.
 *
 * Memory._campaign = {user, sector, rooms[], phase, focus, started, reason}
 * reason: manual | holdSector | worthy | opportunistic
 * phase:  strip | siege | occupy | claim | hold
 */

const {empireDistance, checkForNap, scoreTarget, isSectorCrushRoom} = require('hcUtils');

function getCampaign() {
    return Memory._campaign || null;
}

function isCampaignUser(user) {
    const c = Memory._campaign;
    return !!(c && user && c.user === user);
}

function isCampaignTarget(owner, roomName) {
    const c = Memory._campaign;
    if (!c || !c.user) return false;
    if (owner && owner !== c.user) return false;
    if (!roomName) return true;
    if (c.sector && typeof getSectorKey === 'function') return getSectorKey(roomName) === c.sector;
    if (c.focus === roomName) return true;
    return !!(c.rooms && c.rooms.indexOf(roomName) !== -1);
}

function manualUsers() {
    const list = global.MANUAL_WAR_TARGETS || [];
    const out = [];
    for (let i = 0; i < list.length; i++) {
        const u = list[i];
        if (!u || u === MY_USERNAME) continue;
        if (typeof FRIENDLIES !== 'undefined' && FRIENDLIES.includes(u)) continue;
        out.push(u);
    }
    return out;
}

function sectorOf(roomName) {
    if (!roomName || typeof getSectorKey !== 'function') return null;
    return getSectorKey(roomName);
}

function ownerBlocked(owner) {
    if (!owner || owner === MY_USERNAME || owner === 'undefined' || owner.length < 2) return true;
    if (owner === 'Invader' || owner === 'Source Keeper') return true;
    if (typeof FRIENDLIES !== 'undefined' && FRIENDLIES.includes(owner)) return true;
    if (typeof NO_DIRECT_ATTACKS !== 'undefined' && NO_DIRECT_ATTACKS.includes(owner)) return true;
    if (checkForNap(owner)) return true;
    return false;
}

function roomsInSector(user, sector, idx) {
    const names = [];
    const list = idx && idx.byOwner && idx.byOwner[user];
    if (!list || !sector) return names;
    for (let i = 0; i < list.length; i++) {
        const r = list[i];
        if (!r || !r.name || r.owner !== user || r.sk) continue;
        if (ownerBlocked(r.owner)) continue;
        if (sectorOf(r.name) !== sector) continue;
        names.push(r.name);
    }
    return names;
}

function closestSectorForUser(user, idx) {
    if (!user || ownerBlocked(user)) return null;
    const list = idx && idx.byOwner && idx.byOwner[user];
    if (!list || !list.length) return null;
    const bySector = {};
    for (let i = 0; i < list.length; i++) {
        const r = list[i];
        if (!r || !r.name || r.owner !== user || r.sk) continue;
        if (ownerBlocked(r.owner)) continue;
        const sector = sectorOf(r.name);
        if (!sector) continue;
        if (!bySector[sector]) bySector[sector] = [];
        bySector[sector].push(r);
    }
    let best = null;
    let bestDist = Infinity;
    for (const sector in bySector) {
        const rooms = bySector[sector];
        let dMin = Infinity;
        const names = [];
        for (let i = 0; i < rooms.length; i++) {
            names.push(rooms[i].name);
            const d = empireDistance(rooms[i].name);
            if (Number.isFinite(d) && d < dMin) dMin = d;
        }
        if (!Number.isFinite(dMin)) continue;
        if (dMin < bestDist) {
            bestDist = dMin;
            best = {user, sector, rooms: names, dist: dMin};
        }
    }
    return best;
}

function pickHoldSector(idx) {
    if (typeof HOLD_SECTOR === 'undefined' || !HOLD_SECTOR) return null;
    const byOwner = (idx && idx.byOwner) || {};
    let best = null;
    let bestDist = Infinity;
    let bestFresh = 1;
    for (const account in byOwner) {
        if (ownerBlocked(account)) continue;
        const list = byOwner[account];
        if (!list) continue;
        for (let i = 0; i < list.length; i++) {
            const r = list[i];
            if (!r || !r.name || !r.owner || r.owner !== account) continue;
            if (!isSectorCrushRoom(r, r.name)) continue;
            const sector = sectorOf(r.name);
            if (!sector) continue;
            const d = empireDistance(r.name);
            if (!Number.isFinite(d)) continue;
            const fresh = (r.level || 0) <= 3 ? 0 : 1;
            if (fresh < bestFresh || (fresh === bestFresh && d < bestDist)) {
                bestFresh = fresh;
                bestDist = d;
                best = {user: r.owner, sector, dist: d};
            }
        }
    }
    if (!best) return null;
    best.rooms = roomsInSector(best.user, best.sector, idx);
    if (!best.rooms.length) return null;
    return best;
}

function reasonFromWarTarget(t) {
    if (!t) return 'worthy';
    if (t.manual) return 'manual';
    if (t.reason && String(t.reason).indexOf('weak') === 0) return 'opportunistic';
    return 'worthy';
}

function pickFocus(c) {
    const rooms = (c && c.rooms) || [];
    let best = null;
    let bestFresh = 1;
    let bestScore = Infinity;
    for (let i = 0; i < rooms.length; i++) {
        const name = rooms[i];
        const intel = typeof INTEL !== 'undefined' ? INTEL[name] : null;
        if (!intel) continue;
        try {
            if (intel.towers && !require('siegePick').roomWinnable(intel)) continue;
        } catch (e) { /* picker optional */
        }
        try {
            if (require('playerIntel').blocked(name, intel.owner || c.user, intel, Game.time)) continue;
        } catch (e) { /* intel optional */
        }
        const fresh = (intel.level || 0) <= 3 ? 0 : 1;
        const score = scoreTarget(name, intel.towers ? 'roomDenial' : 'guard');
        if (fresh < bestFresh || (fresh === bestFresh && score < bestScore)) {
            bestFresh = fresh;
            bestScore = score;
            best = name;
        }
    }
    return best;
}

function updatePhase(c) {
    if (!c || !c.focus) {
        if (c) c.phase = 'hold';
        return;
    }
    const intel = typeof INTEL !== 'undefined' ? INTEL[c.focus] : null;
    const op = Memory.targetRooms && Memory.targetRooms[c.focus];
    if (!intel || !intel.owner || intel.owner !== c.user) {
        c.phase = 'claim';
        return;
    }
    if (op) {
        if (op.type === 'roomDenial') c.phase = 'siege';
        else if (op.type === 'guard') c.phase = 'occupy';
        else if (op.type === 'remoteDenial' || op.type === 'harass') c.phase = 'strip';
        else c.phase = intel.towers ? 'siege' : 'occupy';
        return;
    }
    if (intel.towers) c.phase = 'siege';
    else c.phase = 'occupy';
}

function makeCampaign(pick, reason) {
    if (!pick || ownerBlocked(pick.user) || !pick.sector) return null;
    const rooms = pick.rooms || [];
    if (!rooms.length) return null;
    const c = {
        user: pick.user,
        sector: pick.sector,
        rooms,
        phase: 'hold',
        focus: null,
        started: Game.time,
        reason: reason || 'worthy',
    };
    c.focus = pickFocus(c);
    if (!c.focus) return null;
    updatePhase(c);
    return c;
}

function pickCampaign(idx, preferUser) {
    if (preferUser) {
        const next = closestSectorForUser(preferUser, idx);
        if (next) {
            const manuals = manualUsers();
            const reason = manuals.indexOf(preferUser) !== -1 ? 'manual' : 'worthy';
            const c = makeCampaign(next, reason);
            if (c) return c;
        }
    }

    const manuals = manualUsers();
    if (manuals.length) {
        let best = null;
        for (let i = 0; i < manuals.length; i++) {
            const pick = closestSectorForUser(manuals[i], idx);
            if (!pick) continue;
            if (!best || pick.dist < best.dist) best = pick;
        }
        if (best) {
            const c = makeCampaign(best, 'manual');
            if (c) return c;
        }
    }

    const police = pickHoldSector(idx);
    if (police) {
        const c = makeCampaign(police, 'holdSector');
        if (c) return c;
    }

    const war = global.WAR_TARGETS || [];
    for (let i = 0; i < war.length; i++) {
        const t = war[i];
        if (!t || !t.user || ownerBlocked(t.user)) continue;
        if (manuals.indexOf(t.user) !== -1) continue;
        const pick = closestSectorForUser(t.user, idx);
        if (!pick) continue;
        const c = makeCampaign(pick, reasonFromWarTarget(t));
        if (c) return c;
    }
    return null;
}

function refreshRooms(c, idx) {
    c.rooms = roomsInSector(c.user, c.sector, idx);
}

function abandonReason(c, idx) {
    if (!c || !c.user || !c.sector) return 'invalid';
    const manuals = manualUsers();
    if (manuals.length && manuals.indexOf(c.user) === -1) return 'manual retarget';
    if (c.reason !== 'holdSector') {
        const police = pickHoldSector(idx);
        if (police && (police.user !== c.user || police.sector !== c.sector)) return 'sector police';
    }
    if (!c.rooms || !c.rooms.length) return 'sector clear';
    return null;
}

function logStart(c) {
    const focus = c.focus && typeof roomLink === 'function' ? roomLink(c.focus) : (c.focus || 'none');
    log.a(`Campaign vs ${c.user} in ${c.sector} [${c.reason}] focus ${focus} (${(c.rooms || []).length} rooms).`, 'HIGH COMMAND: ');
}

function refreshCampaign(idx) {
    let c = Memory._campaign;
    if (c) {
        refreshRooms(c, idx);
        const why = abandonReason(c, idx);
        if (why) {
            log.a(`Campaign vs ${c.user} in ${c.sector} ended — ${why}.`, 'HIGH COMMAND: ');
            const prefer = why === 'sector clear' ? c.user : null;
            delete Memory._campaign;
            c = pickCampaign(idx, prefer);
            if (c) {
                Memory._campaign = c;
                logStart(c);
            }
            return Memory._campaign || null;
        }
        const prevFocus = c.focus;
        const focusOp = c.focus && Memory.targetRooms && Memory.targetRooms[c.focus];
        const waves = (focusOp && focusOp.waves) || 0;
        const focusGone = c.rooms && c.rooms.indexOf(c.focus) === -1;
        let focusBlocked = false;
        if (c.focus) {
            try {
                const focusIntel = typeof INTEL !== 'undefined' ? INTEL[c.focus] : null;
                focusBlocked = require('playerIntel').blocked(c.focus, c.user, focusIntel, Game.time);
            } catch (e) { /* intel optional */
            }
        }
        if (!c.focus || focusGone || focusBlocked || (c.focusWave != null && waves !== c.focusWave)) {
            c.focus = pickFocus(c);
        }
        if (!c.focus && c.reason !== 'holdSector') {
            log.a(`Campaign vs ${c.user} in ${c.sector} ended — no winnable focus.`, 'HIGH COMMAND: ');
            delete Memory._campaign;
            c = pickCampaign(idx, null);
            if (c) {
                Memory._campaign = c;
                logStart(c);
            }
            return Memory._campaign || null;
        }
        const nextOp = c.focus && Memory.targetRooms && Memory.targetRooms[c.focus];
        c.focusWave = (nextOp && nextOp.waves) || 0;
        updatePhase(c);
        if (c.focus && c.focus !== prevFocus) {
            const focus = typeof roomLink === 'function' ? roomLink(c.focus) : c.focus;
            log.a(`Campaign focus ${focus} [${c.phase}] vs ${c.user} ${c.sector}.`, 'HIGH COMMAND: ');
        }
        return c;
    }
    c = pickCampaign(idx, null);
    if (c) {
        Memory._campaign = c;
        logStart(c);
    }
    return Memory._campaign || null;
}

global.campaign = function () {
    const c = Memory._campaign;
    if (!c || !c.user) {
        console.log('No active campaign.');
        return c;
    }
    const age = c.started != null ? Game.time - c.started : '?';
    console.log(`Campaign vs ${c.user}  sector ${c.sector}  phase ${c.phase}  focus ${c.focus || '-'}  reason ${c.reason}  age ${age}`);
    if (c.rooms && c.rooms.length) console.log(`  rooms: ${c.rooms.join(', ')}`);
    try {
        const press = require('remotePressure').summaryFor(c.rooms);
        if (press) console.log('  pressure: ' + press);
    } catch (e) { /* pressure kit optional */
    }
    return c;
};

module.exports = {
    getCampaign,
    isCampaignUser,
    isCampaignTarget,
    refreshCampaign,
};
