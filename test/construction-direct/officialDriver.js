'use strict';
/**
 * Thin official-engine driver shim so @screeps/engine/src/utils.js can load.
 * Provides only the constants table from @screeps/common (CONTROLLER_STRUCTURES,
 * CONSTRUCTION_COST, MAX_CONSTRUCTION_SITES, TERRAIN_MASK_*, NUKE_DAMAGE, …).
 * Not a hand-written ruleset.
 */
const C = require('@screeps/common/lib/constants');
module.exports = {
    constants: C,
};
