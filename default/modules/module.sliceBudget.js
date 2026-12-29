'use strict';
/*
 * Shared per-tick slice budget. One begin() per job at entry getUsed.
 * over() is the inner-loop gate. enter(unit)/leave() time a unit; end()
 * writes the worst unit to Memory.cpuWatch.sliceOver and the segment-33
 * spike path when the slice finished over budget.
 *
 * Job names: planner, ledger, energy, grafana.
 */

const UNITS = {
    planner: ['setup', 'hub', 'mincut.terrain', 'mincut.clone', 'mincut.flow', 'mincut.cut',
        'global.perimeter', 'global.roads'],
    ledger: ['inv.walk', 'demand', 'plan'],
    energy: ['creeps', 'snap.structs', 'snap.dropped', 'snap.tombs', 'snap.ruins', 'close'],
    grafana: ['roles', 'room', 'room.defense', 'room.json', 'write.assemble', 'write.segment'],
};

function getUsed() {
    return (typeof Game !== 'undefined' && Game.cpu && typeof Game.cpu.getUsed === 'function')
        ? Game.cpu.getUsed() : 0;
}

function recordOverrun(row) {
    if (typeof Memory === 'undefined') return;
    if (!Memory.cpuWatch) Memory.cpuWatch = {};
    const mem = Memory.cpuWatch;
    mem.sliceOver = row;
    let ring = mem.sliceOvers;
    if (!Array.isArray(ring)) ring = mem.sliceOvers = [];
    ring.push(row);
    if (ring.length > 12) ring.splice(0, ring.length - 12);
    if (typeof noteSliceOver === 'function') noteSliceOver(row);
    else if (typeof noteHot === 'function') noteHot(row.job, row.unit, row.cpu);
}

function begin(job, cap, opts) {
    opts = opts || {};
    const start = getUsed();
    const slice = {
        job: job,
        cap: cap > 0 ? cap : 0,
        start: start,
        ignore: !!opts.ignore,
        unit: null,
        unitStart: start,
        worst: null,
        over() {
            if (this.ignore) return false;
            return getUsed() - this.start >= this.cap;
        },
        spent() {
            return getUsed() - this.start;
        },
        remain() {
            return this.cap - (getUsed() - this.start);
        },
        enter(unit) {
            this._closeUnit();
            this.unit = unit;
            this.unitStart = getUsed();
        },
        leave() {
            this._closeUnit();
        },
        _closeUnit() {
            if (!this.unit) return;
            const cpu = getUsed() - this.unitStart;
            if (!this.worst || cpu > this.worst.cpu) {
                this.worst = {
                    job: this.job,
                    unit: this.unit,
                    cpu: Math.round(cpu * 100) / 100,
                    tick: typeof Game !== 'undefined' ? Game.time : 0,
                };
            }
            this.unit = null;
        },
        end() {
            this._closeUnit();
            const spent = getUsed() - this.start;
            if (!this.ignore && spent >= this.cap && this.worst) recordOverrun(this.worst);
            return spent;
        },
    };
    return slice;
}

module.exports = {begin, recordOverrun, UNITS};
