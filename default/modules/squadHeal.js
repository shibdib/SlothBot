/*
 * Leaf helpers for squadmate heal targeting. Kept out of squadEngine so
 * role.longbowSquad can choose a heal target without loading the movement
 * engine (a mid-loop first require of squadEngine after a global reset
 * left the module stuck loading, and every later require threw
 * "Circular reference to module 'squadEngine'").
 */
'use strict';

function chebyshev(ax, ay, bx, by) {
    return Math.max(Math.abs(ax - bx), Math.abs(ay - by));
}

function squadHealAction(healer, members) {
    if (!healer || healer.x == null) return null;
    const room = healer.room || healer.roomName;
    let best = null;
    let bestRatio = 1;
    const list = members || [];
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m || m.x == null) continue;
        const mRoom = m.room || m.roomName;
        if (room && mRoom && mRoom !== room) continue;
        if (!(m.hitsMax > 0) || m.hits >= m.hitsMax) continue;
        const range = chebyshev(healer.x, healer.y, m.x, m.y);
        if (range > 3) continue;
        const ratio = m.hits / m.hitsMax;
        if (ratio < bestRatio) {
            bestRatio = ratio;
            best = m;
        }
    }
    if (!best) return null;
    const range = chebyshev(healer.x, healer.y, best.x, best.y);
    return {name: best.name, ranged: range > 1, hits: best.hits};
}

function squadHealOutput(healer, members) {
    const action = squadHealAction(healer, members);
    if (!action) return 0;
    const power = healer && healer.heal > 0 ? healer.heal : 0;
    if (!(power > 0)) return 0;
    return action.ranged ? Math.ceil(power / 3) : power;
}

module.exports = {
    chebyshev: chebyshev,
    squadHealAction: squadHealAction,
    squadHealOutput: squadHealOutput,
};
