/*
 * Extension layout constants (pure move from planGeomExtensions.js).
 * No behaviour change; planGeomExtensions re-exports these names.
 */

const EXTENSION_BATCH_RUSH = 5;
// Dynamic extension clearances (Chebyshev / getRangeTo).
const EXTENSION_EXIT_CLEARANCE = 5;
const EXTENSION_EXIT_CLEARANCE_MIN = 2;
const EXTENSION_SOURCE_CLEARANCE = 2;
const EXTENSION_CONTROLLER_CLEARANCE = 3;
const EXTENSION_MINERAL_CLEARANCE = 2;
// Keep ring around spawns open so new creeps can spawn onto a free tile.
const EXTENSION_SPAWN_CLEARANCE = 1;

// 8-connected walk == cheby on open ground. Extra steps mean the flood wrapped
// around a terrain wall — drop those tiles so the blob cannot jump the barrier.
const EXTENSION_MAX_WRAP = 4;
// v6: per-anchor clearances + spawn apron.
// v7: hub-relative checkerboard (diagonals from hub) + reserved specials ring.
// v8: walk-distance scoring, wrap prune, queue growth (no Chebyshev wall jump).
// v9: exclude committed lab-stamp tiles so the flood cannot cover the hub.
// v10: corridor-parity extensions are invalid (walk is the off-color).
// v11: reserved harvest / upgrade / exit paths are not extension tiles, and a
// short plan is filled from the whole walkable component (swamp included).
// Access repair (planned stamps in the blocked set + relocate 1–2 live
// extensions) does not bump this — a bump would reshuffle every packed blob.
// v12: dual-square fastfill only; hub extras stay seat-reachable or on a
// through road; enclosed-road prune. Skinny rooms fall back to dynamic.
// v13: fill extras on any storage-net road, not the stamp pool / cheby-14
// / 24-candidate cap. Relocate off key paths. Specials take hub extension
// slots; displaced extras land elsewhere.
// v15: never pack extras onto stamp/core/special tiles (rotation overlap and
// special fallback used to leave 59/60 with open road shoulders). Fill any
// placeable storage-net shoulder; persist replaced packs even at length 60.
// v16: last-pass extras stay inside the seal; reserved exit corridors keep
// both lanes; dynamic lab stamp is reserved before fill.
// v17: extras skip 2-wide exit corridors, lab stamp/collar, and spare-link
// seats so skinny dynamic rooms still place 6 links / 10 labs.
const EXTENSION_LAYOUT_VERSION = 21;

const DYNAMIC_EXTENSION_TARGET = 60;
/** Cramped rooms keep at least this many extras. Hop 12 and the seal stay hard. */
const DYNAMIC_EXTENSION_FLOOR = 40;
const DYNAMIC_EXTENSION_CANDIDATE_CAP = 240;
/** Live access repair: one cheap BFS most ticks; relocate at most two extensions. */
const DYNAMIC_ACCESS_REPAIR_INTERVAL = 25;
const CARDINALS = [[0, -1], [0, 1], [-1, 0], [1, 0]];
const OCTALS = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, 1], [1, -1], [-1, -1]];

module.exports = {
    EXTENSION_BATCH_RUSH,
    EXTENSION_EXIT_CLEARANCE,
    EXTENSION_EXIT_CLEARANCE_MIN,
    EXTENSION_SOURCE_CLEARANCE,
    EXTENSION_CONTROLLER_CLEARANCE,
    EXTENSION_MINERAL_CLEARANCE,
    EXTENSION_SPAWN_CLEARANCE,
    EXTENSION_MAX_WRAP,
    EXTENSION_LAYOUT_VERSION,
    DYNAMIC_EXTENSION_TARGET,
    DYNAMIC_EXTENSION_FLOOR,
    DYNAMIC_EXTENSION_CANDIDATE_CAP,
    DYNAMIC_ACCESS_REPAIR_INTERVAL,
    CARDINALS,
    OCTALS,
};
