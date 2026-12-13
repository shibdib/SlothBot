'use strict';

// Dojo run verdict rules.
//
// 1. Preflight: the engine must be reachable before any suite runs.
// 2. Retry once: a suite that is not a full pass is re-run once before it counts as a failure.
// 3. Control rule: if the control suite (`baseline`) is below its full total (4/4), the
//    environment is suspect, so the run is INFRA-INVALID and no other suite (harass, qbf, ...)
//    is reported as failed.

const CONTROL_SUITE = 'baseline';
const DEFAULT_TOTAL = 4;
const RETRY_AT_OR_BELOW = 3;

const VERDICT_PASS = 'PASS';
const VERDICT_FAIL = 'FAIL';
const VERDICT_INFRA_INVALID = 'INFRA-INVALID';

function totalOf(result) {
    return result && typeof result.total === 'number' && result.total > 0 ? result.total : DEFAULT_TOTAL;
}

function passedOf(result) {
    return result && typeof result.passed === 'number' ? result.passed : 0;
}

function isFullPass(result) {
    return passedOf(result) >= totalOf(result);
}

// Retry when the suite scored 3/4 or lower (any non-full pass).
function needsRetry(result) {
    return !isFullPass(result) && passedOf(result) <= Math.max(RETRY_AT_OR_BELOW, totalOf(result) - 1);
}

async function runSuiteWithRetry(runSuite, name) {
    let result = await runSuite(name);
    let attempts = 1;
    if (needsRetry(result)) {
        result = await runSuite(name);
        attempts = 2;
    }
    return {
        name: name,
        passed: passedOf(result),
        total: totalOf(result),
        attempts: attempts,
        detail: result && result.detail,
    };
}

// results: array of {name, passed, total}. Returns {verdict, reason, suites}.
function judge(results) {
    const list = results || [];
    let control = null;
    for (let i = 0; i < list.length; i++) {
        if (list[i].name === CONTROL_SUITE) control = list[i];
    }
    if (!control) {
        return {
            verdict: VERDICT_INFRA_INVALID,
            reason: 'control suite "' + CONTROL_SUITE + '" did not run',
            suites: list.map((r) => ({name: r.name, status: 'invalid'})),
        };
    }
    if (!isFullPass(control)) {
        return {
            verdict: VERDICT_INFRA_INVALID,
            reason: 'control suite "' + CONTROL_SUITE + '" scored ' + passedOf(control) + '/' + totalOf(control),
            suites: list.map((r) => ({name: r.name, status: 'invalid'})),
        };
    }
    const suites = list.map((r) => ({name: r.name, status: isFullPass(r) ? 'pass' : 'fail'}));
    const failed = suites.some((s) => s.status === 'fail');
    return {
        verdict: failed ? VERDICT_FAIL : VERDICT_PASS,
        reason: failed ? 'one or more suites failed after retry' : 'all suites passed',
        suites: suites,
    };
}

// opts: {suites: string[], preflight: () => (boolean|{ok, error}|Promise), runSuite: (name) => Promise<{passed, total}>}
// The control suite always runs first so a broken environment is detected early.
async function runDojo(opts) {
    const o = opts || {};
    let pre;
    try {
        pre = await o.preflight();
    } catch (e) {
        pre = {ok: false, error: e && e.message || String(e)};
    }
    const preOk = pre === true || !!(pre && pre.ok);
    if (!preOk) {
        const err = pre && pre.error ? pre.error : 'engine unreachable';
        return {
            verdict: VERDICT_INFRA_INVALID,
            reason: 'preflight failed: ' + err,
            suites: [],
            results: [],
        };
    }

    const names = (o.suites || []).slice();
    const idx = names.indexOf(CONTROL_SUITE);
    if (idx > 0) names.splice(idx, 1);
    if (idx !== 0) names.unshift(CONTROL_SUITE);

    const results = [];
    for (let i = 0; i < names.length; i++) {
        results.push(await runSuiteWithRetry(o.runSuite, names[i]));
    }
    const out = judge(results);
    out.results = results;
    return out;
}

module.exports = {
    CONTROL_SUITE: CONTROL_SUITE,
    VERDICT_PASS: VERDICT_PASS,
    VERDICT_FAIL: VERDICT_FAIL,
    VERDICT_INFRA_INVALID: VERDICT_INFRA_INVALID,
    needsRetry: needsRetry,
    runSuiteWithRetry: runSuiteWithRetry,
    judge: judge,
    runDojo: runDojo,
};
