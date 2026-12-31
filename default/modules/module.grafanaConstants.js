/*
 * Constants for module.grafana. Pure values moved out of module.grafana.js.
 * Values and evaluation order are unchanged.
 */

const ROLE_CODE = {core: 0, frontier: 1, launch: 2, outpost: 3};
const OP_CODE = {
    scout: 1, guard: 2, harass: 3, remoteDenial: 4, roomDenial: 5,
    stronghold: 6, borderPatrol: 7, power: 8, commodity: 9, claim: 10,
    clean: 11, rebuild: 12,
};
const PHASE_CODE = {strip: 1, siege: 2, occupy: 3, claim: 4, hold: 5};
const MAX_SEGMENT = 99000;
const HEADROOM = 15;
// Legacy full-collect cap. The scheduled paths use STEP_COLLECT_CPU_CAP (incremental)
// and WRITE_ASSEMBLE_CPU_CAP (publication tick) below.
const COLLECT_CPU_CAP = 8;
// Incremental grafana collection budget per non-write tick (CPU, shared schedule
// with the ledger and other sliced jobs; never on the publication tick). The write tick
// (phase 13) only assembles prebuilt fragments, so it uses the smaller
// write cap below and never re-runs domain collectors.
// Incremental collection also skips the energy-ledger slots (Game.time % 20 === 6, 7).
const STEP_COLLECT_CPU_CAP = 1.5;
// The write tick assembles and serializes prebuilt data only (segments 30, 31, 32).
const WRITE_ASSEMBLE_CPU_CAP = 3;
// Ceiling for all incremental collection CPU within one 20-tick cycle. Enforced by
// module.grafana (stepCollectMetered): collection stops once the cycle has spent it.
const COLLECT_CYCLE_CPU_BUDGET = 12;
// A metered incremental step only starts while at least this much of the cycle budget is
// left, so the overshoot of one unsplittable unit stays inside the per-cycle ceiling.
const COLLECT_STEP_RESERVE = STEP_COLLECT_CPU_CAP;
// Tail steps are unsplittable units. They only start while the slice is less than this
// fraction spent, so a step never begins on an almost exhausted slice.
const TAIL_FRESH_FRACTION = 0.5;
// An unpublished draft carries over cycle boundaries so large empires still publish.
// Past this age (ticks) it is discarded and collection restarts.
const DRAFT_MAX_AGE_TICKS = 200;
const MAX_REMOTES = 40;
const MAX_TARGETS = 24;
const TRANSFER_LOG_MAX = 200;
const TRANSFER_LOG_BYTES = 100000;
const BOOK_CAP = 12;
const BOOST_SHORT = 1000;
const CRITICAL_T3 = ['XGHO2', 'XLHO2', 'XZH2O', 'XZHO2', 'XUHO2', 'XLH2O', 'XUH2O', 'XKHO2'];
const HEAP_MB = 1048576;
const SPAWN_IDLE_TICKS = 300;
const PIXEL_HOUR = 3600;
const DOWNGRADE_WARN = 5000;
const SAFE_MODE_DURATION = typeof CONTROLLER_SAFE_MODE_DURATION === 'number' ? CONTROLLER_SAFE_MODE_DURATION : 20000;
const EV_ATTACK = typeof EVENT_ATTACK !== 'undefined' ? EVENT_ATTACK : 1;
const EV_DESTROYED = typeof EVENT_OBJECT_DESTROYED !== 'undefined' ? EVENT_OBJECT_DESTROYED : 2;
const PHASE_SKIP = {end: 1, colony: 1, colonies: 1};
const PHASE_RENAME = {graf: 'stats', start: 'init', world: 'toolsRun'};
const MODULE_NAMES = ['spawning', 'creeps', 'towers', 'links', 'market', 'military', 'planner', 'stats'];
const COLONY_CPU = [
    ['_colonyCreepsCpu', 'creeps'],
    ['_colonySpawnCpu', 'spawning'],
    ['_colonyDefenseCpu', 'towers'],
    ['_colonyLinkCpu', 'links'],
    ['_colonyTermCpu', 'market'],
    ['_colonyLabCpu', 'labs'],
    ['_colonyObsCpu', 'observer'],
    ['_colonyFacCpu', 'factory'],
];
const KEY_UNSAFE = /[^A-Za-z0-9_]/g;

// Ticks to hold module.grafana off after a dependency load fails (matches main.js GRAFANA_RETRY_TICKS).
const GRAFANA_DISABLE_TICKS = 1000;

const POST_RESET_DEFAULT = 150;
const INFO_FIELDS = ['income', 'expense', 'spare', 'trend'];
const DIAG_FIELDS = ['rawEnergy', 'stockEnergy', 'rawPct', 'stockPct'];
const EMPIRE_ENERGY_FIELDS = ['income', 'expense', 'spare', 'stockEnergy', 'rawEnergy'];

module.exports = {
    ROLE_CODE, OP_CODE, PHASE_CODE, MAX_SEGMENT, HEADROOM, COLLECT_CPU_CAP, STEP_COLLECT_CPU_CAP,
    WRITE_ASSEMBLE_CPU_CAP, COLLECT_CYCLE_CPU_BUDGET, COLLECT_STEP_RESERVE, TAIL_FRESH_FRACTION,
    DRAFT_MAX_AGE_TICKS,
    MAX_REMOTES, MAX_TARGETS,
    TRANSFER_LOG_MAX, TRANSFER_LOG_BYTES, BOOK_CAP, BOOST_SHORT, CRITICAL_T3, HEAP_MB,
    SPAWN_IDLE_TICKS, PIXEL_HOUR, DOWNGRADE_WARN, SAFE_MODE_DURATION, EV_ATTACK, EV_DESTROYED,
    PHASE_SKIP, PHASE_RENAME, MODULE_NAMES, COLONY_CPU, KEY_UNSAFE, GRAFANA_DISABLE_TICKS,
    POST_RESET_DEFAULT, INFO_FIELDS, DIAG_FIELDS, EMPIRE_ENERGY_FIELDS,
};
