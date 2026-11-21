/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */

// Heap ring for the segment-32 monitor. Structured here so logger stays free of requires.
function noteMonitorError(message) {
    if (!message || typeof Game === 'undefined') return;
    let bag = global._monErr;
    if (!bag) bag = global._monErr = {n: 0, rows: []};
    bag.n++;
    // Cumulative console error count for the grafana gauge. Never reset here.
    global._errTotal = (global._errTotal || 0) + 1;
    const text = String(message);
    let mod = 'err';
    let msg = text;
    let room = '';
    const forRoom = text.match(/^(.*?) for room ([EW]\d+[NS]\d+):\s*([\s\S]*)$/);
    if (forRoom) {
        mod = forRoom[1].trim();
        room = forRoom[2];
        msg = forRoom[3].trim();
    } else {
        const colon = text.indexOf(':');
        if (colon > 0 && colon < 40) {
            mod = text.slice(0, colon).trim();
            msg = text.slice(colon + 1).trim();
        }
        const roomM = text.match(/[EW]\d+[NS]\d+/);
        if (roomM) room = roomM[0];
    }
    if (!mod) mod = 'err';
    if (mod.length > 24) mod = mod.slice(0, 24);
    if (msg.length > 120) msg = msg.slice(0, 120);
    const key = mod + '\n' + msg;
    const rows = bag.rows;
    for (let i = 0; i < rows.length; i++) {
        if (rows[i].k === key) {
            rows[i].t = Game.time;
            if (room) rows[i].room = room;
            return;
        }
    }
    const row = {t: Game.time, mod: mod, msg: msg, k: key};
    if (room) row.room = room;
    rows.push(row);
    if (rows.length > 5) rows.shift();
}

class Log {

    constructor() {
        this.LOGGING_LEVEL = {
            ALERT: {name: 'ALERT', value: 1, color: '#00ff07'},
            ERROR: {name: 'ERROR', value: 2, color: '#e59821'},
            WARN: {name: 'WARN', value: 3, color: '#f43e6d'},
            INFO: {name: 'INFO', value: 4, color: '#0b5ed7'},
            DEBUG: {name: 'DEBUG', value: 5, color: '#6e6770'}
        };

        // Default WARN. Memory.loggingLevel overrides.
        this._desiredLoggingLevel = Memory.loggingLevel || 3;
    }

    get desiredLoggingLevel() {
        return this._desiredLoggingLevel;
    }

    set desiredLoggingLevel(level) {
        if (Object.values(this.LOGGING_LEVEL).find(l => l.value === level)) {
            this._desiredLoggingLevel = level;
            Memory.loggingLevel = level;
        } else {
            this.w('Attempted to set an invalid logging level, ignoring.');
        }
    }

    d(message, custom) {
        this.cprint(message, this.LOGGING_LEVEL.DEBUG, custom);
    }

    i(message, custom) {
        this.cprint(message, this.LOGGING_LEVEL.INFO, custom);
    }

    w(message, custom) {
        this.cprint(message, this.LOGGING_LEVEL.WARN, custom);
    }

    e(message, custom) {
        noteMonitorError(message);
        this.cprint(message, this.LOGGING_LEVEL.ERROR, custom);
        if (!custom) {
            if (!global.ERROR_LOGS) global.ERROR_LOGS = [];
            global.ERROR_LOGS.push(message);
            if (global.ERROR_LOGS.length > 50) global.ERROR_LOGS = global.ERROR_LOGS.slice(-50);
        }
    }

    a(message, custom) {
        this.cprint(message, this.LOGGING_LEVEL.ALERT, custom);
    }

    /**
     * Colored console line. Custom tag replaces the level name; a blank tag
     * (status tables pass ' ') prints the message with no prefix.
     * logUnsafe keeps room links as HTML after the Jan 2026 console.log escape.
     */
    cprint(message, logLevel, custom) {
        if (logLevel.value > this.desiredLoggingLevel) return;
        const tag = custom != null ? String(custom).trim() : logLevel.name;
        const line = tag ? `${tag} ${message}` : String(message);
        if (typeof console.logUnsafe === 'function') {
            console.logUnsafe(`<font color="${logLevel.color}">${line}</font>`);
        } else {
            console.log(line);
        }
        if (logLevel.value === this.LOGGING_LEVEL.ERROR.value) Game.notify(line, 0);
    }
}

module.exports = Log;
