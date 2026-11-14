/*
 * Dojo root-cause log. Off unless Memory.dojoDebug === true, so a live
 * bot pays one flag check and writes nothing.
 *
 *   dbg(channel, obj)
 *   dbg(channel, () => obj)   // built only when the flag is on
 *
 * Rings live at Memory._dbg[channel], oldest dropped past 2000.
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

module.exports = {
    dbg: dbg,
    CAP: CAP,
};
