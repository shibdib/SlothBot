/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */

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
