/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Queue counters for remote mining spawn decisions.
 */

function countQueuedHarvestersForAssigned(colonyName, assigned) {
    const queue = CREEP_QUEUES[colonyName];
    if (!queue) return 0;
    let n = 0;
    for (const key in queue) {
        const entry = queue[key];
        if (!entry || entry.role !== 'remoteHarvester') continue;
        const sid = entry.assignment || (entry.other && entry.other.source);
        if (sid && !assigned.has(sid)) continue;
        n++;
    }
    return n;
}

function countQueuedRole(colonyName, role, destination) {
    const queue = CREEP_QUEUES[colonyName];
    if (!queue) return 0;
    let n = 0;
    for (const key in queue) {
        const entry = queue[key];
        if (entry.role === role && entry.destination === destination) n++;
    }
    return n;
}

function countQueuedHaulers(colonyName) {
    const queue = CREEP_QUEUES[colonyName];
    if (!queue) return 0;
    let n = 0;
    for (const key in queue) {
        if (queue[key] && queue[key].role === 'remoteHauler') n++;
    }
    return n;
}

function queuedHarvesterForSource(colonyName, sourceId) {
    if (!sourceId) return false;
    const queue = CREEP_QUEUES[colonyName];
    if (!queue) return false;
    for (const key in queue) {
        const entry = queue[key];
        if (!entry || entry.role !== 'remoteHarvester') continue;
        if (entry.assignment === sourceId) return true;
        if (entry.other && entry.other.source === sourceId) return true;
        if (entry.other && entry.other.pair === sourceId) return true;
    }
    return false;
}

module.exports = {
    countQueuedHarvestersForAssigned,
    countQueuedRole,
    countQueuedHaulers,
    queuedHarvesterForSource,
};
