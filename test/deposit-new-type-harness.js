'use strict';

// Regression: a season deposit run must be able to open a team on a resource
// type with zero stock (biomass on a shardSeason start). Without the flag the
// new-type stock gate still blocks it.

const assert = require('assert');
const {planTeams} = require('../default/modules/module.depositEconomics');

const deposits = [{
    room: 'W1N1',
    resource: 'biomass',
    cooldown: 0,
    ticksToDecay: 40000,
    dist: 1,
    blocked: false,
    minersLive: 0,
    minersRecycling: 0,
}];

const base = {bucket: 10000, roomCount: 1, stocks: {}};

const off = planTeams(deposits, [], base);
assert.deepStrictEqual(off.add, [], 'zero-stock new type stays blocked without allowNewTypes');

const on = planTeams(deposits, [], Object.assign({}, base, {allowNewTypes: true}));
assert.deepStrictEqual(on.add, ['W1N1'], 'season run opens a team on a zero-stock new type');

console.log('ok - deposit new-type season start');
