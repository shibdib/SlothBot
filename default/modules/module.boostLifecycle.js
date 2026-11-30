'use strict';

/*
 * One lifecycle owner for a boosted creep's neededBoosts pin, lab claims,
 * and reservations. Job A (bf-boost-claim-lifecycle-1) must implement
 * open / close / sweep. Do not merge or upload this branch until the
 * owner is complete and Job B has migrated the callers.
 *
 * A claim opens when a boosted creep is queued or spawned.
 * It closes in exactly one function, on any of: fully boosted, given up
 * (timeout, missing compound, lab lost), or the creep is dead or recycled.
 * Every claim is swept by this owner on a cadence so a leaked claim cannot
 * survive. Callers must not clear neededBoosts or lab claims themselves.
 */

function notImplemented(name) {
    throw new Error('module.boostLifecycle.' + name + ' is not implemented');
}

function open(/* creepOrRequest, opts */) {
    notImplemented('open');
}

function close(/* creepOrName, reason, opts */) {
    notImplemented('close');
}

function sweep(/* opts */) {
    notImplemented('sweep');
}

module.exports = {
    open,
    close,
    sweep,
};
