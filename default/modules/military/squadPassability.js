/**
 * Shared squad passability rules.
 *
 * Mirrors the official engine (movement.js): a constructionSite owned by the
 * moving creep's user whose structureType is in OBSTACLE_OBJECT_TYPES is an
 * obstacle. For squad movement, such a tile must be treated exactly like a wall,
 * otherwise one member of a 2x2 can be blocked while the others move.
 *
 * Non-squad creep movement must not use these helpers.
 */

const SQUAD_OBSTACLE_TYPES =
    typeof OBSTACLE_OBJECT_TYPES !== "undefined"
        ? OBSTACLE_OBJECT_TYPES
        : [
              "spawn",
              "extension",
              "link",
              "storage",
              "tower",
              "observer",
              "powerSpawn",
              "lab",
              "terminal",
              "nuker",
              "factory",
              "container",
              "wall",
          ];

/**
 * True when a construction site blocks squad movement:
 * it is ours and its structure type is an obstacle type.
 * @param {ConstructionSite} site
 * @returns {boolean}
 */
function isSquadObstacleSite(site) {
    if (!site || site.structureType === undefined) return false;
    if (site.my !== true) return false;
    return SQUAD_OBSTACLE_TYPES.indexOf(site.structureType) !== -1;
}

/**
 * True when a tile holds an own obstacle construction site.
 * Callers should also check terrain and structures separately.
 * @param {RoomPosition} pos
 * @returns {boolean}
 */
function hasSquadObstacleSiteAt(pos) {
    const sites = pos.lookFor(LOOK_CONSTRUCTION_SITES);
    for (let i = 0; i < sites.length; i++) {
        if (isSquadObstacleSite(sites[i])) return true;
    }
    return false;
}

/**
 * Marks every tile holding an own obstacle construction site as unwalkable (255)
 * in a CostMatrix, so squad route searches treat it like a wall.
 * @param {Room} room
 * @param {CostMatrix} matrix
 * @returns {CostMatrix}
 */
function applySquadObstacleSitesToMatrix(room, matrix) {
    const sites = room.find(FIND_MY_CONSTRUCTION_SITES);
    for (let i = 0; i < sites.length; i++) {
        if (isSquadObstacleSite(sites[i])) {
            matrix.set(sites[i].pos.x, sites[i].pos.y, 255);
        }
    }
    return matrix;
}

module.exports = {
    SQUAD_OBSTACLE_TYPES,
    isSquadObstacleSite,
    hasSquadObstacleSiteAt,
    applySquadObstacleSitesToMatrix,
};
