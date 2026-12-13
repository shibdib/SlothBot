'use strict';

const path = require('path');
const v = require(path.join(__dirname, 'dojo-verdict.js'));

const failures = [];

function assert(cond, msg) {
    if (!cond) throw new Error(msg);
}

async function check(label, fn) {
    try {
        await fn();
        console.log('ok   - ' + label);
    } catch (e) {
        failures.push(label + ': ' + e.message);
        console.log('FAIL - ' + label + ' :: ' + e.message);
    }
}

function scripted(table) {
    const calls = {};
    const runSuite = async (name) => {
        calls[name] = (calls[name] || 0) + 1;
        const seq = table[name];
        const i = Math.min(calls[name], seq.length) - 1;
        return {passed: seq[i], total: 4};
    };
    return {runSuite, calls};
}

async function main() {
    await check('preflight failure is INFRA-INVALID and runs no suite', async () => {
        let ran = 0;
        const r = await v.runDojo({
            suites: ['baseline', 'harass'],
            preflight: async () => ({ok: false, error: 'ECONNREFUSED'}),
            runSuite: async () => { ran++; return {passed: 4, total: 4}; },
        });
        assert(r.verdict === v.VERDICT_INFRA_INVALID, 'verdict should be INFRA-INVALID');
        assert(ran === 0, 'no suite should run after a failed preflight');
    });

    await check('preflight throw is INFRA-INVALID', async () => {
        const r = await v.runDojo({
            suites: ['baseline'],
            preflight: () => { throw new Error('boom'); },
            runSuite: async () => ({passed: 4, total: 4}),
        });
        assert(r.verdict === v.VERDICT_INFRA_INVALID, 'verdict should be INFRA-INVALID');
    });

    await check('baseline below 4/4 after retry invalidates the run, harass/qbf not failed', async () => {
        const s = scripted({baseline: [3, 3], harass: [1], qbf: [0]});
        const r = await v.runDojo({suites: ['harass', 'qbf', 'baseline'], preflight: async () => true, runSuite: s.runSuite});
        assert(r.verdict === v.VERDICT_INFRA_INVALID, 'verdict should be INFRA-INVALID');
        assert(r.suites.every((x) => x.status === 'invalid'), 'no suite may be reported failed');
        assert(s.calls.baseline === 2, 'baseline retried once');
    });

    await check('flaky suite passes on retry', async () => {
        const s = scripted({baseline: [4], harass: [3, 4], qbf: [4]});
        const r = await v.runDojo({suites: ['baseline', 'harass', 'qbf'], preflight: async () => true, runSuite: s.runSuite});
        assert(r.verdict === v.VERDICT_PASS, 'verdict should be PASS, got ' + r.verdict);
        assert(s.calls.harass === 2, 'harass retried exactly once');
        assert(s.calls.qbf === 1, 'passing suite is not retried');
    });

    await check('real failure with a healthy baseline stays FAIL, retried once only', async () => {
        const s = scripted({baseline: [4], harass: [2, 2], qbf: [4]});
        const r = await v.runDojo({suites: ['baseline', 'harass', 'qbf'], preflight: async () => true, runSuite: s.runSuite});
        assert(r.verdict === v.VERDICT_FAIL, 'verdict should be FAIL');
        assert(s.calls.harass === 2, 'no more than one retry');
    });

    await check('control suite runs first', async () => {
        const order = [];
        await v.runDojo({
            suites: ['harass', 'baseline'],
            preflight: async () => true,
            runSuite: async (n) => { order.push(n); return {passed: 4, total: 4}; },
        });
        assert(order[0] === 'baseline', 'baseline should run first');
    });

    if (failures.length) {
        console.log('\n' + failures.length + ' failure(s)');
        process.exit(1);
    }
    console.log('\nall dojo verdict checks passed');
}

main();
