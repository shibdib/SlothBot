'use strict';

// Payload size the way the Screeps API measures an upload:
// JSON.stringify({branch, modules}) of every default/**/*.js module,
// with LF line endings. Module names are the flat filenames without .js,
// matching grunt-screeps.
//
//   node scripts/code-size.js
//   node scripts/code-size.js --strip-comments
//
// --strip-comments also prints the payload after comments are removed.
// Copyright blocks are kept. Comment ranges come from acorn, so a // or /*
// inside a string, a template literal, or a regex literal is left alone.

const fs = require('fs');
const path = require('path');
const acorn = require('acorn');

const LIMIT = 5242880;
const branchArg = process.argv.find((arg) => arg.startsWith('--branch='));
const branch = branchArg ? branchArg.slice('--branch='.length) : 'default';
const strip = process.argv.includes('--strip-comments');
const list = process.argv.includes('--list');
const root = path.join(__dirname, '..', 'default');

function walk(dir, out) {
    for (const ent of fs.readdirSync(dir, {withFileTypes: true})) {
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) walk(p, out);
        else if (ent.name.endsWith('.js')) out.push(p);
    }
    return out;
}

function toLf(src) {
    return src.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function isCopyright(text) {
    return text.toLowerCase().indexOf('copyright') !== -1;
}

// Remove comments acorn reports. A comment that occupies its own line takes
// that line with it. A trailing comment leaves the code line in place.
// Copyright blocks are not removed.
function stripComments(src, file) {
    const comments = [];
    try {
        acorn.parse(src, {
            ecmaVersion: 'latest',
            sourceType: 'script',
            allowReturnOutsideFunction: true,
            allowAwaitOutsideFunction: true,
            allowImportExportEverywhere: true,
            allowHashBang: true,
            onComment: comments,
        });
    } catch (e) {
        console.error(file + ': ' + e.message);
        process.exit(1);
    }
    const ranges = [];
    for (let n = 0; n < comments.length; n++) {
        const c = comments[n];
        const text = src.slice(c.start, c.end);
        if (c.type === 'Block' && isCopyright(text)) continue;
        let start = c.start;
        let end = c.end;
        const lineStart = src.lastIndexOf('\n', start - 1) + 1;
        const before = src.slice(lineStart, start);
        if (before.trim() === '') start = lineStart;
        else {
            let s = start;
            while (s > lineStart && (src[s - 1] === ' ' || src[s - 1] === '\t')) s--;
            start = s;
        }
        if (start === lineStart) {
            let i = end;
            while (i < src.length && (src[i] === ' ' || src[i] === '\t' || src[i] === '\r')) i++;
            if (src[i] === '\n') end = i + 1;
        }
        ranges.push([start, end]);
    }
    ranges.sort((a, b) => b[0] - a[0]);
    let out = src;
    let cursor = Infinity;
    for (let n = 0; n < ranges.length; n++) {
        const start = ranges[n][0];
        const end = ranges[n][1];
        if (end > cursor) continue;
        out = out.slice(0, start) + out.slice(end);
        cursor = start;
    }
    return out;
}

function payloadBytes(body) {
    return Buffer.byteLength(JSON.stringify({branch: branch, modules: body}));
}

function main() {
    const modules = {};
    const strippedModules = {};
    const files = walk(root, []);
    files.sort();
    for (let i = 0; i < files.length; i++) {
        const file = files[i];
        const name = path.basename(file, '.js');
        if (Object.prototype.hasOwnProperty.call(modules, name)) {
            console.error('Duplicate module name ' + name);
            process.exit(1);
        }
        const src = toLf(fs.readFileSync(file, 'utf8'));
        modules[name] = src;
        if (strip) strippedModules[name] = stripComments(src, path.relative(path.join(__dirname, '..'), file));
    }

    const bytes = payloadBytes(modules);
    console.log('branch ' + branch);
    console.log('modules ' + Object.keys(modules).length);
    console.log('payload ' + bytes + ' bytes');
    console.log('limit ' + LIMIT);
    console.log('headroom ' + (LIMIT - bytes));
    if (strip) {
        const strippedBytes = payloadBytes(strippedModules);
        console.log('stripped ' + strippedBytes + ' bytes');
        console.log('stripped-headroom ' + (LIMIT - strippedBytes));
    }
    if (list) {
        const names = Object.keys(modules);
        for (let i = 0; i < names.length; i++) console.log(names[i]);
    }
}

if (require.main === module) main();

module.exports = {stripComments, toLf, payloadBytes};
