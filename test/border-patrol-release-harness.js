'use strict';

const assert = require('assert');
const militaryBudget = require('../default/modules/militaryBudget');

const member = (extra) => ({
    my: true,
    memory: Object.assign({
        role: 'longbowSquad',
        operation: 'borderPatrol',
        destination: 'W1N1',
        misc: {waitFor: 4},
    }, extra),
});

const creeps = {
    forming: member(),
    committed: member({initialFormUp: true}),
    elsewhere: member({destination: 'W2N2'}),
};

const decision = militaryBudget.borderDecision({needSquad: false, forming: 1, committed: 0});
assert.strictEqual(decision.release, true);
assert.strictEqual(militaryBudget.releaseForming(creeps, 'W1N1', decision.waitFor), 1);
assert.strictEqual(creeps.forming.memory.misc.waitFor, 1);
assert.strictEqual(creeps.committed.memory.misc.waitFor, 4);
assert.strictEqual(creeps.elsewhere.memory.misc.waitFor, 4);
// Later ticks still report the released creep, so no second solo is queued.
assert.strictEqual(militaryBudget.releaseForming(creeps, 'W1N1', decision.waitFor), 1);

console.log('border-patrol-release-harness: OK');
