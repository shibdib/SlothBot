'use strict';
/**
 * One room, one jitter seed, in a fresh process. The parent runs every
 * seed and checks the structure hashes match.
 *
 *   node jitter-structures.js
 */
const crypto = require('crypto');
const {spawnSync} = require('child_process');
const path = require('path');

const ROOMS = ['gen-controller-corner', 'gen-source-next-to-exit', 'W4N1', 'E4S2', 'W4N8', 'E4N8'];
const SEEDS = [1, 2, 3, 4, 5];

if (process.env.JITTER_ROOM) {
    const {load} = require('./officialEngine');
    const {planOnce} = require('./planDirect');
    const {loadAll} = require('./lib/terrains');
    const name = process.env.JITTER_ROOM;
    const layouts = loadAll(path.join(__dirname, 'maps'));
    const layout = layouts.find((l) => (l.id && l.id.includes(name)) || (l.room && l.room.includes(name)));
    if (!layout) {
        console.log(JSON.stringify({error: 'missing ' + name}));
        process.exit(1);
    }
    const planned = planOnce(layout, load(), process.env.BOT_DIR || '/agent/repos/SlothBot', {maxTicks: 300});
    const lines = [];
    let exts = 0;
    let roads = 0;
    for (const o of planned.objects || []) {
        if (!o || o.type === 'constructionSite' || o.x == null) continue;
        if (o.type === 'extension') exts++;
        if (o.type === 'road') roads++;
        lines.push(o.type + '@' + o.x + ',' + o.y);
    }
    lines.sort();
    const hash = crypto.createHash('sha256').update(lines.join('\n')).digest('hex').slice(0, 16);
    console.log(JSON.stringify({
        hash, exts, roads,
        maxTick: Math.round(planned.maxTickCpu * 10) / 10,
    }));
    process.exit(0);
}

let failed = 0;
for (const room of ROOMS) {
    const hashes = [];
    let maxTick = 0;
    for (const seed of SEEDS) {
        const env = Object.assign({}, process.env, {
            JITTER_ROOM: room,
            PLANNER_CPU_JITTER_SEED: String(seed),
            PLANNER_CPU_JITTER_MAX: '60',
            BOT_DIR: '/agent/repos/SlothBot',
        });
        const res = spawnSync(process.execPath, [__filename], {
            cwd: __dirname, env, encoding: 'utf8', maxBuffer: 20 * 1024 * 1024,
        });
        const line = (res.stdout || '').trim().split('\n').filter((l) => l.startsWith('{')).pop();
        if (!line) {
            failed++;
            console.error(room + ' seed=' + seed + ' no result\n' + (res.stderr || '').slice(-400));
            continue;
        }
        const row = JSON.parse(line);
        hashes.push(row.hash);
        if (row.maxTick > maxTick) maxTick = row.maxTick;
        console.log(room + ' seed=' + seed + ' hash=' + row.hash + ' ext=' + row.exts
            + ' roads=' + row.roads + ' maxTick=' + row.maxTick);
    }
    const same = hashes.length === SEEDS.length && hashes.every((h) => h === hashes[0]);
    if (!same) failed++;
    console.log(room + (same ? ' IDENTICAL ' : ' DIFFER ') + (hashes[0] || '') + ' maxTick=' + maxTick);
}
if (failed) {
    console.error(failed + ' room(s) diverged');
    process.exit(1);
}
console.log('jitter structures identical');
