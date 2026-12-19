/*
 * Small shared helpers for module.grafana and its split-out stat modules.
 * Moved as is from module.grafana.js. Leaf module: requires only constants.
 */

const {KEY_UNSAFE} = require('module.grafanaConstants');

function segmentId() {
    const id = typeof GRAFANA_SEGMENT === 'number' ? GRAFANA_SEGMENT : 30;
    return id >= 0 && id <= 99 ? id : 30;
}

function num(v) {
    const x = +v;
    return isFinite(x) ? x : 0;
}

function round1(v) {
    return Math.round(num(v) * 10) / 10;
}

function round4(v) {
    return Math.round(num(v) * 10000) / 10000;
}

function keyName(s) {
    if (s == null || s === '') return 'unknown';
    const k = String(s).replace(KEY_UNSAFE, '_');
    return k || 'unknown';
}

function memG() {
    if (!Memory._grafana) Memory._grafana = {};
    return Memory._grafana;
}

function countKeys(obj) {
    if (!obj) return 0;
    // A key left behind with a null/undefined value is a retired entry, not an active one.
    let n = 0;
    for (const k in obj) {
        if (obj[k]) n++;
    }
    return n;
}

function segMiss(id, why) {
    try {
        require('module.segmentManager').noteMiss(id, why);
    } catch (e) { /* broker optional */
    }
}

module.exports = {segmentId, num, round1, round4, keyName, memG, countKeys, segMiss};
