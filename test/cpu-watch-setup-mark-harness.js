'use strict';
/*
 * Harness: cpuWatch phase placement in default/main.js (attribution only).
 * Checks the 'setup' mark after scheduler.beginTick(), the 'tools' mark after the
 * tools try/catch, the unchanged mark order, and that early-return paths gained no marks.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const MAIN = path.join(__dirname, '..', 'default', 'main.js');
const src = fs.readFileSync(MAIN, 'utf8');

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}
function countOf(text, needle) {
    return text.split(needle).length - 1;
}

function testSyntax() {
    try {
        new vm.Script(src, {filename: 'main.js'});
    } catch (e) {
        assert(false, 'main.js parses: ' + e.message);
    }
}

function testMarkOrder() {
    const names = [];
    const re = /cpuWatch\.mark\('([^']+)'\)/g;
    let m;
    while ((m = re.exec(src))) names.push(m[1]);
    const want = ['setup', 'tools', 'world', 'save', 'graf'];
    assert(JSON.stringify(names) === JSON.stringify(want),
        'mark sequence is setup,tools,world,save,graf; got ' + names.join(','));
    assert(countOf(src, "cpuWatch.mark('setup')") === 1, 'exactly one mark setup');
    assert(countOf(src, "cpuWatch.mark('tools')") === 1, 'exactly one mark tools');
}

function testSetupPlacement() {
    const begin = src.indexOf('scheduler.beginTick();');
    const setup = src.indexOf("cpuWatch.mark('setup')");
    const tickLen = src.indexOf('tools.tickLength();');
    assert(begin > 0 && setup > begin, 'setup mark is after scheduler.beginTick()');
    assert(tickLen > setup, 'setup mark is before tools.tickLength()');
    const pre = src.slice(0, begin);
    assert(!/cpuWatch\.mark\('(setup|tools)'\)/.test(pre),
        'no setup/tools mark before beginTick (early returns gain no marks)');
    const window = src.slice(begin, tickLen);
    assert(!/\breturn\b/.test(window), 'no early return between beginTick and tools.tickLength()');
}

function testToolsPlacement() {
    const setup = src.indexOf("cpuWatch.mark('setup')");
    const tickLen = src.indexOf('tools.tickLength();');
    const status = src.indexOf('tools.status();');
    const loan = src.indexOf('populateLOANlist();');
    const cleanup = src.indexOf('cleanUp.cleanup();');
    const toolsMark = src.indexOf("cpuWatch.mark('tools')");
    const toolsCatchHit = src.indexOf("module: 'main.tools'");
    const toolsCatch = toolsCatchHit >= 0 ? toolsCatchHit : src.indexOf('main tools:');
    const world = src.indexOf("cpuWatch.mark('world')");

    assert(setup < tickLen && tickLen < status && status < loan && loan < cleanup,
        'tools.* calls sit between mark setup and mark tools, in order');
    assert(cleanup < toolsMark, 'mark tools is after cleanUp.cleanup()');
    assert(toolsCatch > 0 && toolsMark > toolsCatch, 'mark tools is after the tools try/catch');
    // Strip line comments so the explanatory comment above the mark does not break the structural check.
    const between = src.slice(toolsCatch, toolsMark).replace(/\/\/[^\n]*\n/g, '\n');
    assert(!/\btry\s*\{/.test(between) && /\n\s*\}\n\s*\n\s*$/.test(between),
        'mark tools sits directly after the tools try/catch block');
    assert(toolsMark < world, 'mark tools is before mark world');
    assert(!/cpuWatch\.mark\('tools'\)/.test(src.slice(setup, toolsMark).replace("cpuWatch.mark('tools')", '')),
        'no duplicate tools mark between setup and tools');
}

testSyntax();
testMarkOrder();
testSetupPlacement();
testToolsPlacement();

if (failed) {
    console.error(`cpu-watch-setup-mark-harness: ${failed} failed`);
    process.exitCode = 1;
} else {
    console.log('cpu-watch-setup-mark-harness: all checks passed');
}
