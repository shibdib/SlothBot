/*
 * Pure CPU phase attribution for the grafana sampler.
 * No Game globals. Never throws.
 *
 * phaseDeltas walks the heap phase list written by module.cpuWatch and returns
 * summed CPU per phase name, the CPU after the last mark, and the colony wall
 * time between the 'state' and 'colonies' marks.
 */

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

module.exports = {phaseDeltas};
