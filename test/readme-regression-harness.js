'use strict';

const fs = require('fs');
const path = require('path');

const readme = fs.readFileSync(path.join(__dirname, '..', 'readme.md'), 'utf8');

function assert(cond, msg) {
    if (!cond) throw new Error('FAIL: ' + msg);
    console.log('ok: ' + msg);
}

function sectionBody(text, heading) {
    const start = text.indexOf(heading);
    if (start < 0) return null;
    const rest = text.slice(start + heading.length);
    const next = rest.search(/\n## /);
    return next < 0 ? rest : rest.slice(0, next);
}

// The AI Management heading exists and its section names Shibdib.
assert(/^## AI Management$/m.test(readme), 'readme has an "## AI Management" heading');
const aiSection = sectionBody(readme, '## AI Management');
assert(aiSection !== null && aiSection.indexOf('Shibdib') !== -1,
    'AI Management section names Shibdib');

// Stale text from the old readme is gone.
assert(readme.indexOf('Description forthcoming') === -1, '"Description forthcoming" is removed');
assert(readme.indexOf('seperate') === -1, '"seperate" typo is removed');
assert(readme.indexOf('Please makes') === -1, '"Please makes" typo is removed');

console.log('readme regression checks passed');
