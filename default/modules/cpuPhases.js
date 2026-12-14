/*
 * Pure CPU phase attribution for the grafana sampler.
 * No Game globals. Never throws.
 *
 * phaseDeltas walks the heap phase list written by module.cpuWatch and returns
 * summed CPU per phase name, the CPU after the last mark, and the colony wall
 * time between the 'state' and 'colonies' marks.
 *
 * Load-time pure: no requires, no globals read at load.
 */

'use strict';

function finiteNumber(v) {
    return typeof v === 'number' && isFinite(v);
}

function phaseDeltas(phases, nowCpu, skip, rename) {
    const out = {deltas: {}, colonyWall: null};
    try {
        if (!phases || !phases.length) return out;
        const deltas = out.deltas;
        let prev = 0;
        let stateCpu = null;
        let coloniesCpu = null;
        for (let i = 0; i < phases.length; i++) {
            const p = phases[i];
            if (!p) continue;
            // MAX_PHASES shift() can drop 'start'. Do not bill the orphaned head.
            if (i === 0 && p.name !== 'start') {
                prev = p.cpu;
                continue;
            }
            const cpu = p.cpu;
            const delta = typeof p.spent === 'number' ? p.spent : cpu - prev;
            prev = cpu;
            if (p.name === 'state') stateCpu = cpu;
            if (p.name === 'colonies') coloniesCpu = cpu;
            if (skip && skip[p.name]) continue;
            if (!finiteNumber(delta) || !(delta > 0)) continue;
            const name = (rename && rename[p.name]) || p.name;
            deltas[name] = (deltas[name] || 0) + delta;
        }
        if (finiteNumber(nowCpu)) {
            const tail = nowCpu - prev;
            if (finiteNumber(tail) && tail > 0) deltas.tail = (deltas.tail || 0) + tail;
        }
        if (stateCpu !== null && coloniesCpu !== null && coloniesCpu > stateCpu) {
            out.colonyWall = coloniesCpu - stateCpu;
        }
        return out;
    } catch (e) {
        return {deltas: {}, colonyWall: null};
    }
}

/**
 * Average CPU not covered by any top-level byModule label.
 * Keys containing ':' are sub-labels already counted inside their parent.
 * Returns null when avgUsed is not a finite number > 0.
 */
function unlabeled(byModule, avgUsed) {
    if (!finiteNumber(avgUsed) || !(avgUsed > 0)) return null;
    let sum = 0;
    if (byModule) {
        for (const key in byModule) {
            if (key.indexOf(':') !== -1) continue;
            const v = byModule[key];
            if (finiteNumber(v)) sum += v;
        }
    }
    return Math.round((avgUsed - sum) * 10) / 10;
}

/**
 * The n largest own keys of obj by JSON length, as [[key, size], ...] descending.
 * Size is 0 for undefined values and -1 when stringify throws.
 */
function topKeysBySize(obj, n) {
    const rows = [];
    if (!obj || !(n > 0)) return rows;
    for (const key in obj) {
        if (!Object.prototype.hasOwnProperty.call(obj, key)) continue;
        let size = 0;
        try {
            const json = JSON.stringify(obj[key]);
            size = json === undefined ? 0 : json.length;
        } catch (e) {
            size = -1;
        }
        rows.push([key, size]);
    }
    rows.sort(function (a, b) {
        return b[1] - a[1];
    });
    return rows.slice(0, n);
}

module.exports = {phaseDeltas, unlabeled, topKeysBySize};
