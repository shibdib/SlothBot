/**
 * Pure nuke rampart target selection.
 *
 * A nuke's full damage radius is NUKE_DAMAGE_RANGE. Only structures inside
 * that radius of a landing nuke get a rampart, ordered by importance so the
 * most valuable tiles are covered first.
 */
const NUKE_DAMAGE_RANGE = 2;

// Highest priority first. Values match the STRUCTURE_* constants.
const NUKE_RAMPART_PRIORITY = [
    'spawn',
    'storage',
    'terminal',
    'factory',
    'powerSpawn',
    'tower',
    'lab',
];

function chebyshev(a, b) {
    return Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));
}

/**
 * @param {Array<{pos: {x: number, y: number}}>} nukes landing nukes
 * @param {Array<{pos: {x: number, y: number}, structureType: string}>} structures candidate structures
 * @param {Set<string>|Array<string>} [covered] 'x' + 'x' + 'y' keys already ramparted or sited
 * @returns {Array<{x: number, y: number}>} rampart tiles to request, most important first
 */
function nukeRampartTargets(nukes, structures, covered) {
    const out = [];
    if (!nukes || !nukes.length || !structures || !structures.length) return out;

    const seen = new Set(covered || []);
    const ranked = [];
    for (let i = 0; i < structures.length; i++) {
        const structure = structures[i];
        if (!structure || !structure.pos) continue;
        const rank = NUKE_RAMPART_PRIORITY.indexOf(structure.structureType);
        if (rank < 0) continue;
        ranked.push({structure, rank, index: i});
    }
    ranked.sort((a, b) => (a.rank - b.rank) || (a.index - b.index));

    for (let i = 0; i < ranked.length; i++) {
        const pos = ranked[i].structure.pos;
        const key = pos.x + 'x' + pos.y;
        if (seen.has(key)) continue;

        let inBlast = false;
        for (let n = 0; n < nukes.length; n++) {
            if (nukes[n] && nukes[n].pos && chebyshev(nukes[n].pos, pos) <= NUKE_DAMAGE_RANGE) {
                inBlast = true;
                break;
            }
        }
        if (!inBlast) continue;

        seen.add(key);
        out.push({x: pos.x, y: pos.y});
    }
    return out;
}

module.exports = {
    NUKE_DAMAGE_RANGE,
    NUKE_RAMPART_PRIORITY,
    nukeRampartTargets,
};
