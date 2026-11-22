'use strict';
/**
 * Read-only fetch of the owner's live rooms via the official Screeps API.
 * The token is read from process.env.SCREEPS_TOKEN or --token-file and is
 * NEVER written to logs, results, or error messages.
 */
const https = require('https');
const fs = require('fs');

function readToken(opts) {
    if (opts && opts.token) return String(opts.token);
    if (process.env.SCREEPS_TOKEN) return process.env.SCREEPS_TOKEN;
    const f = (opts && opts.tokenFile) || process.env.SCREEPS_TOKEN_FILE;
    if (f && fs.existsSync(f)) return fs.readFileSync(f, 'utf8').trim();
    return null;
}

function redact(err) {
    const s = String((err && err.message) || err || '');
    return s.replace(/[0-9a-f]{20,}/ig, '[redacted]').replace(/token[=:]\s*\S+/ig, 'token=[redacted]');
}

function getJson(url, token) {
    return new Promise((resolve, reject) => {
        const u = new URL(url);
        const headers = {'Accept': 'application/json', 'User-Agent': 'screeps-dojo-construction-checker'};
        if (token) headers['X-Token'] = token;
        const req = https.request({
            protocol: u.protocol, hostname: u.hostname, path: u.pathname + u.search,
            method: 'GET', headers,
        }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
                const body = Buffer.concat(chunks).toString('utf8');
                if (res.statusCode < 200 || res.statusCode >= 300) {
                    return reject(new Error('HTTP ' + res.statusCode));
                }
                try { resolve(JSON.parse(body)); }
                catch (e) { reject(new Error('invalid JSON from API')); }
            });
        });
        req.on('error', (e) => reject(new Error(redact(e))));
        req.setTimeout(20000, () => { req.destroy(new Error('timeout')); });
        req.end();
    });
}

function terrainToGrid(terrainStr) {
    // Official encoded terrain: 0 plain, 1 wall, 2 swamp, 3 wall+swamp, length 2500.
    const t = new Array(2500);
    for (let i = 0; i < 2500; i++) {
        const ch = terrainStr[i];
        const code = typeof ch === 'string' ? (ch.charCodeAt(0) - 48) : (ch | 0);
        t[i] = (code & 3);
    }
    return t;
}

function objectsToLayoutObjects(apiObjects) {
    const out = [];
    for (const o of apiObjects || []) {
        if (!o || o.x == null) continue;
        out.push({
            type: o.type,
            structureType: o.structureType,
            x: o.x, y: o.y,
            room: o.room,
            hits: o.hits, hitsMax: o.hitsMax,
            user: o.user,
        });
    }
    return out;
}

async function fetchRoomSnapshot(shard, room, token) {
    const qs = `room=${encodeURIComponent(room)}` + (shard ? `&shard=${encodeURIComponent(shard)}` : '');
    const terrainBody = await getJson('https://screeps.com/api/game/room-terrain?' + qs + '&encoded=1', token);
    // Response shape: { ok:1, terrain: [{ room, terrain: "..." }] } or similar.
    let encoded = null;
    if (terrainBody && Array.isArray(terrainBody.terrain) && terrainBody.terrain[0]) {
        encoded = terrainBody.terrain[0].terrain;
    } else if (terrainBody && typeof terrainBody.terrain === 'string') {
        encoded = terrainBody.terrain;
    }
    if (!encoded) throw new Error('no terrain for ' + room);
    const objectsBody = await getJson('https://screeps.com/api/game/room-objects?' + qs, token);
    const objects = objectsToLayoutObjects(objectsBody.objects || objectsBody);
    const controller = objects.find((o) => o.type === 'controller');
    const sources = objects.filter((o) => o.type === 'source').map((s) => ({x: s.x, y: s.y}));
    const mineral = objects.find((o) => o.type === 'mineral');
    return {
        id: `${shard || 'shard0'}-${room}-live`,
        kind: 'live',
        room,
        shard: shard || 'shard0',
        terrain: terrainToGrid(encoded),
        controller: controller ? {x: controller.x, y: controller.y} : null,
        sources,
        mineral: mineral ? {x: mineral.x, y: mineral.y} : null,
        features: ['live-snapshot'],
        note: `Live owned room ${shard || 'shard0'}/${room} via official room-terrain + room-objects (read-only)`,
        liveObjects: objects,
    };
}

async function listOwnedRooms(token) {
    // Official: GET /api/user/rooms?id=<userId> needs the user id.
    // /api/auth/me returns the id when given X-Token.
    const me = await getJson('https://screeps.com/api/auth/me', token);
    const id = me && (me._id || me.id);
    if (!id) throw new Error('auth/me did not return a user id (token rejected or missing scope)');
    const roomsBody = await getJson('https://screeps.com/api/user/rooms?id=' + encodeURIComponent(id), token);
    // Shape: { ok:1, shards: { shard0: ['W1N1', ...] } } or { rooms: [...] }
    const out = [];
    if (roomsBody && roomsBody.shards && typeof roomsBody.shards === 'object') {
        for (const [shard, list] of Object.entries(roomsBody.shards)) {
            for (const room of list || []) out.push({shard, room});
        }
    } else if (Array.isArray(roomsBody.rooms)) {
        for (const r of roomsBody.rooms) {
            if (typeof r === 'string') out.push({shard: 'shard0', room: r});
            else if (r && r.name) out.push({shard: r.shard || 'shard0', room: r.name});
        }
    }
    return {username: me.username || null, rooms: out};
}

async function loadLiveLayouts(opts) {
    const token = readToken(opts);
    if (!token) {
        return {ok: false, reason: 'no SCREEPS_TOKEN in the environment or --token-file; live rooms skipped (token never printed)', layouts: []};
    }
    try {
        const {username, rooms} = await listOwnedRooms(token);
        const layouts = [];
        const errors = [];
        for (const r of rooms) {
            try {
                layouts.push(await fetchRoomSnapshot(r.shard, r.room, token));
            } catch (e) {
                errors.push({room: r.room, shard: r.shard, error: redact(e)});
            }
        }
        return {ok: true, username, rooms, layouts, errors};
    } catch (e) {
        return {ok: false, reason: redact(e), layouts: []};
    }
}

module.exports = { loadLiveLayouts, fetchRoomSnapshot, readToken: (opts) => !!readToken(opts), redact };
