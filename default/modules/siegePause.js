/*
 * Sieges (roomDenial) paused per Bob t473u: "stop attempting to siege until the siege fixes are done".
 * Stays paused until the siege fixes (#84/#89) pass dojo testing.
 * Re-enable by setting SIEGE_ENABLED = true in this file, or global.SIEGE_ENABLED = true from the console.
 */

const SIEGE_ENABLED = false;

let pausedCount = 0;
const LOGGED = Object.create(null);

function siegesEnabled() {
    if (typeof global !== 'undefined' && global.SIEGE_ENABLED === true) return true;
    return SIEGE_ENABLED;
}

function notePaused(room, what) {
    pausedCount++;
    const key = room + ':' + what;
    if (LOGGED[key]) return;
    LOGGED[key] = true;
    if (typeof log !== 'undefined') {
        const label = typeof roomLink === 'function' ? roomLink(room) : room;
        log.a('SIEGE PAUSED: ' + what + ' in ' + label + ' skipped until siege fixes are dojo-tested (t473u).', 'HIGH COMMAND: ');
    }
}

function pausedTotal() {
    return pausedCount;
}

function _resetForTest() {
    pausedCount = 0;
    for (const k in LOGGED) delete LOGGED[k];
}

module.exports = {SIEGE_ENABLED, siegesEnabled, notePaused, pausedTotal, _resetForTest};
