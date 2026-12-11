/*
 * Dojo root-cause log. Off unless Memory.dojoDebug === true, so a live
 * bot pays one flag check and writes nothing.
 *
 *   dbg(channel, obj)
 *   dbg(channel, () => obj)   // built only when the flag is on
 *
 * Rings live at Memory._dbg[channel], oldest dropped past 2000.
 *
 * Channels in use: assert (assertDojo), errors (failed builders),
 * harass (operation.harass dropping a target room).
 */

'use strict';

const CAP = 2000;

function on() {
    return typeof Memory !== 'undefined' && !!Memory && Memory.dojoDebug === true;
}

function dbg(channel, obj) {
    if (!on() || !channel) return;
    let entry = obj;
    if (typeof obj === 'function') {
        try { entry = obj(); } catch (err) {
            entry = {
                message: err && (err.message || String(err)),
                stack: err && err.stack,
                channel: channel,
            };
            channel = 'errors';
        }
    }
    if (!entry || typeof entry !== 'object') return;
    if (entry.t == null && typeof Game !== 'undefined' && Game) entry.t = Game.time;
    if (!Memory._dbg) Memory._dbg = {};
    let bag = Memory._dbg[channel];
    if (!bag) {
        bag = [];
        Memory._dbg[channel] = bag;
    }
    bag.push(entry);
    const extra = bag.length - CAP;
    if (extra > 0) bag.splice(0, extra);
}

const loggedAssert = Object.create(null);

// One console line per code per creep. The ring still keeps every sample.
function assertDojo(creep, squad, code, detail) {
    if (!on() || !code) return;
    dbg('assert', {
        tick: typeof Game !== 'undefined' && Game ? Game.time : undefined,
        creep: creep || '',
        squad: squad || '',
        code: code,
        detail: detail || '',
    });
    const key = code + '|' + (creep || '');
    if (loggedAssert[key]) return;
    loggedAssert[key] = 1;
    if (typeof console !== 'undefined' && console.log) {
        console.log('dojo ' + code + ' ' + (creep || '') + (detail ? ' ' + detail : ''));
    }
}

module.exports = {
    dbg: dbg,
    assertDojo: assertDojo,
    CAP: CAP,
};
