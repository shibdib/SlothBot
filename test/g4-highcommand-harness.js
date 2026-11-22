/*
 * G4 highCommand harness: response fallback, campaign end on null focus,
 * and siege pause stays intact. No Screeps VM.
 * Run: node test/g4-highcommand-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function readSrc(rel) {
    return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

const RESPONSE = 'default/modules/highCommand/hcResponse.js';
const CAMPAIGN = 'default/modules/highCommand/hcCampaign.js';
const SIEGE_PAUSE = 'default/modules/siegePause.js';

const resp = readSrc(RESPONSE);
const camp = readSrc(CAMPAIGN);
const pause = readSrc(SIEGE_PAUSE);

// 1) Response: no single _.max pick; priority-sorted list tried in order.
assert(!/_\.max\(potential/.test(resp), 'hcResponse must not commit to a single _.max(potential) target');
assert(/potential\.sort\(\(a, b\) => b\.priority - a\.priority\)/.test(resp),
    'hcResponse sorts potential targets by priority');
assert(/for \(const target of targets\)/.test(resp), 'hcResponse loops over targets in order');
const loopStart = resp.indexOf('for (const target of targets)');
const loopBody = loopStart >= 0 ? resp.slice(loopStart, loopStart + 1200) : '';
assert(/if \(dispatched\)[\s\S]*break;/.test(loopBody), 'hcResponse breaks only after a successful dispatch');

// 2) Owned-room support candidates go through responseStaleCheck.
const supStart = resp.indexOf('for (const rName of (idx.requestingSupport');
const supEnd = resp.indexOf('for (const rName of (idx.threats');
const supBlock = supStart >= 0 && supEnd > supStart ? resp.slice(supStart, supEnd) : '';
assert(/responseStaleCheck\(r\)/.test(supBlock), 'requestingSupport candidates are gated by responseStaleCheck');

// 3) Campaign: null focus ends a non-holdSector campaign.
const rcStart = camp.indexOf('function refreshCampaign(');
const rcEnd = camp.indexOf('global.campaign');
const rcBody = rcStart >= 0 && rcEnd > rcStart ? camp.slice(rcStart, rcEnd) : '';
assert(/!c\.focus && c\.reason !== 'holdSector'/.test(rcBody),
    'refreshCampaign checks for null focus on non-holdSector campaigns');
assert(/delete Memory\._campaign/.test(rcBody), 'refreshCampaign deletes the stuck campaign');
assert(/pickCampaign\(idx, null\)/.test(rcBody), 'refreshCampaign re-runs pickCampaign after ending a stuck campaign');

// 4) Siege pause: SIEGE_ENABLED stays false; no branch enables it.
assert(/const SIEGE_ENABLED = false;/.test(pause), 'siegePause.js keeps SIEGE_ENABLED = false');
// Strip comments first so documentation that mentions the flag is not treated as code.
function stripComments(src) {
    return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
}

const files = [RESPONSE, CAMPAIGN, SIEGE_PAUSE];
for (const f of files) {
    const code = stripComments(readSrc(f));
    assert(!/\bSIEGE_ENABLED\s*=\s*true\b/.test(code), f + ' must not assign SIEGE_ENABLED = true');
    assert(!/global\.SIEGE_ENABLED\s*=\s*true\b/.test(code), f + ' must not assign global.SIEGE_ENABLED = true');
}

if (failed) {
    console.error(failed + ' failed');
    console.error('g4-highcommand-harness: FAIL');
    process.exit(1);
}
console.log('g4-highcommand-harness: PASS');
process.exit(0);
