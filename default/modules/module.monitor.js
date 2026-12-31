/*
 * Compact health summary for RawMemory segment 32.
 *
 * Written only on the grafana stats tick. Segment 30 is left untouched.
 * Numbers and short codes only. Healthy owned rooms are {s:0}. Remotes
 * with status 0 are omitted. Controller progress for `d` lives in Memory._mon
 * as [level, progress] per room. The JSON stays under 9KB.
 *
 * noEnergy is storage+terminal energy under 35% of rawEnergyTarget while
 * energyState is still below 2. Spawn fill (ea) only changes that flag's
 * severity. energyState === 0 by itself is not noEnergy. v is always "m32".
 *
 * Console: monitorStatus()
 *
 * `sg` is the per-op siege flight recorder (Memory._slog). Omitted when
 * no siege has been recorded. Death lists and idle counts are dropped
 * before room health if the JSON would pass 9KB. The fail string is kept
 * until the emergency stub.
 *
 * `emp` is the empire snapshot for a check that cannot read Graphite:
 * raw storage+terminal energy, batteries, governor, recovery rooms,
 * non-zero critical T3, active ops, and the boost hold. It stays until
 * the emergency stub.
 *
 * `sk` is {n, why, at}. n counts writes skipped under CPU or bucket pressure.
 * A skip leaves the previous payload in place, so noteSkip() stamps it with
 * sk.at (the skip tick). A consumer compares sk.at with t: sk.at > t means the
 * payload is stale, not fresh. The next real write reports the skip count.
 *
 * `pi` is up to three enemy players from Memory._pi: hate, rooms, stored
 * energy in thousands, recent boost sightings, and rooms we keep failing
 * to crack. Dropped before `emp` if the segment has to shrink.
 */

const MAX_BYTES = 9000;
const LOW_ENERGY_FRACTION = 0.35;
const WRITE_HEADROOM = 15;
const WRITE_BUCKET_MIN = 2000;
const MSG_MAX = 120;
const SPAWN_IDLE = 300;
const SPAWN_WATCH = 150;
// Consecutive samples with no controller progress before rclStall is hard.
const STALL_GRACE = 6;

const last = {tick: 0, bytes: 0, skipped: '', skips: 0, skipTick: 0};

function segmentId() {
    const id = typeof GRAFANA_MONITOR_SEGMENT === 'number' ? GRAFANA_MONITOR_SEGMENT : 32;
    if (!(id >= 0 && id <= 99)) return -1;
    const g = typeof GRAFANA_SEGMENT === 'number' ? GRAFANA_SEGMENT : 30;
    const t = typeof GRAFANA_TRANSFER_SEGMENT === 'number' ? GRAFANA_TRANSFER_SEGMENT : 31;
    if (id === g || id === t) return -1;
    if (id <= 3 || id === 69 || id === 70 || id === 90) return -1;
    return id;
}

function codeVersion() {
    return 'm32';
}

function round1(v) {
    return Math.round(v * 10) / 10;
}

function pushWhy(hard, soft, code, sev) {
    if (!(sev > 0)) return;
    const list = sev >= 2 ? hard : soft;
    for (let i = 0; i < hard.length; i++) if (hard[i] === code) return;
    for (let i = 0; i < soft.length; i++) if (soft[i] === code) return;
    list.push(code);
}

function statusOf(hard, soft) {
    if (hard.length) return {s: 2, why: hard.concat(soft).slice(0, 3)};
    if (soft.length) return {s: 1, why: soft.slice(0, 3)};
    return {s: 0, why: []};
}

function roomWhy(row, fair) {
    const hard = [];
    const soft = [];
    if (row.h > 0) pushWhy(hard, soft, 'hostile', 2);
    // Stocked RCL8 rooms sit at energyState 0/1 while holding the raw operating
    // pile (core 180k / frontier 250k / launch 320k). Flag only a genuinely
    // thin liquid pile. ea < 8 makes that a hard flag; it does not fire alone.
    if (row.need > 0 && row.energyState < 2 && row.en < row.need * LOW_ENERGY_FRACTION) {
        pushWhy(hard, soft, 'noEnergy', row.ea < 8 ? 2 : 1);
    }
    const up = (row.roles && row.roles.upgrader) || 0;
    // RCL8 queues one upgrader but only fast-tracks it at energyState > 1
    // (spawnEssential). Below that the gap is normal; the controller is maxed.
    if (up === 0 && row.rcl >= 4 && row.rcl < 8) pushWhy(hard, soft, 'noUpgrader', 2);
    else if (up === 0 && row.rcl >= 8 && row.energyState > 1) pushWhy(hard, soft, 'noUpgrader', 1);
    if (row.lastSp >= SPAWN_IDLE && (row.q > 0 || (row.rcl > 0 && row.rcl < 8))) pushWhy(hard, soft, 'spawnIdle', 2);
    else if (row.lastSp >= SPAWN_WATCH && row.q > 0) pushWhy(hard, soft, 'spawnIdle', 1);
    // Flat samples are normal while bodies turn over. rclStall is not reported at all
    // until STALL_GRACE consecutive samples show no progress; then it is hard.
    if (row.hadPrev && row.rcl > 0 && row.rcl < 8 && row.d <= 0 && (row.stallStreak || 0) >= STALL_GRACE) {
        pushWhy(hard, soft, 'rclStall', 2);
    }
    if (row.rampKnown) {
        if (row.rcl >= 6 && row.rampMin < 5) pushWhy(hard, soft, 'lowRamp', 2);
        else if (row.rcl >= 4 && row.rampMin < 50) pushWhy(hard, soft, 'lowRamp', 1);
    }
    // storageLow only means something when the raw pile is also below this
    // room's own target, the same gate noEnergy uses.
    const rawThin = row.need > 0 && row.energyState < 2 && row.en < row.need * LOW_ENERGY_FRACTION;
    const floor = row.lowFloor > 0 ? row.lowFloor : 0;
    if (rawThin && row.rcl >= 6 && row.en < 10000) pushWhy(hard, soft, 'storageLow', 2);
    else if (rawThin && row.rcl >= 7 && row.en < floor && !row.accepted) pushWhy(hard, soft, 'storageLow', 1);
    if (row.cpu != null && fair > 0) {
        if (row.cpu >= fair * 3 && row.cpu >= 20) pushWhy(hard, soft, 'cpuHeavy', 2);
        else if (row.cpu >= fair * 2 && row.cpu >= 12) pushWhy(hard, soft, 'cpuHeavy', 1);
    }
    const st = statusOf(hard, soft);
    if (row.miss && (row.miss.hauler || row.miss.stationaryHarvester)) st.s = 2;
    else if (row.miss && st.s < 1) st.s = 1;
    return st;
}

function remoteWhy(row) {
    const hard = [];
    const soft = [];
    if (row.h > 0) pushWhy(hard, soft, 'hostile', 2);
    // A parked or skipped remote is not expected to haul or mine, so noHauler and sourceIdle do not apply.
    const parked = !!(row.skip || row.parked);
    if (!row.sk) {
        if (row.res <= 0) pushWhy(hard, soft, 'unreserved', 2);
        else if (row.res < 300) pushWhy(hard, soft, 'unreserved', 1);
    }
    // Hostiles explain an empty haul. Keeper rooms are not "unreserved".
    if (!row.h && !parked && row.haulerKnown && row.total > 0) {
        if ((row.haul || 0) <= 0 && row.covered === 0) pushWhy(hard, soft, 'noHauler', 2);
        else if (row.covered >= 0 && row.covered < row.total) pushWhy(hard, soft, 'noHauler', 1);
    }
    const minersKnown = row.minerKnown !== false && !parked;
    if (minersKnown && row.total > 0 && row.active <= 0) pushWhy(hard, soft, 'sourceIdle', 2);
    else if (minersKnown && row.total > 0 && row.active < row.total) pushWhy(hard, soft, 'sourceIdle', 1);
    if (row.samples > 0 && row.net <= -10) pushWhy(hard, soft, 'negativeNet', 2);
    else if (row.samples > 0 && row.net < 0) pushWhy(hard, soft, 'negativeNet', 1);
    return statusOf(hard, soft);
}

/** Consecutive samples without progress. Any positive delta restarts the count. */
function stalledStreak(d, prev) {
    return d > 0 ? 0 : (prev.s || 0) + 1;
}

function progressDelta(rcl, progress, prev) {
    if (!prev || prev.p == null) return {d: 0, had: false, streak: 0};
    if (prev.l == null) {
        const d = progress - prev.p;
        return d < 0 ? {d: progress, had: true, streak: 0} : {d: d, had: true, streak: stalledStreak(d, prev)};
    }
    if (prev.l !== rcl) return {d: progress, had: true, streak: 0};
    const d = progress - prev.p;
    return {d: d, had: true, streak: stalledStreak(d, prev)};
}

/**
 * Why spawning looks idle. The monitor has no body costs, so this only
 * separates an empty queue from a queue that is waiting on energy.
 */
function idleReason(row) {
    if (!(row.q > 0)) return 'queueEmpty';
    return row.ea >= 100 ? 'queuedFullEnergy' : 'queuedLowEnergy';
}

/**
 * Why an RCL<8 room is stalled on progress. Only the data the monitor already
 * holds is used, so the code names the likely hold instead of guessing at it.
 * rebuildHold: a dynamic rebuild is running and may be holding upgrade spend.
 * noUpgrader: no upgrader is alive to spend energy.
 * noEnergy: the raw pile is below its target, so spend is starved.
 * unexplained: none of the above; the hold is probably funnel or pad state.
 */
function stallCause(row) {
    if (!(row.rcl > 0 && row.rcl < 8)) return null;
    if (row.rebuildOn) return 'rebuildHold';
    const up = (row.roles && row.roles.upgrader) || 0;
    if (up === 0) return 'noUpgrader';
    if (row.need > 0 && row.energyState < 2 && row.en < row.need * LOW_ENERGY_FRACTION) return 'noEnergy';
    return 'unexplained';
}

function roomOut(row, fair) {
    const st = roomWhy(row, fair);
    if (st.s === 0) return {s: 0};
    const out = {s: st.s};
    if (st.why.length) out.why = st.why;
    if (st.why.indexOf('spawnIdle') >= 0) out.idle = idleReason(row);
    if (st.why.indexOf('rclStall') >= 0) {
        const cause = stallCause(row);
        if (cause) out.stall = cause;
    }
    out.rcl = row.rcl;
    out.pct = row.pct;
    out.d = row.d;
    out.en = row.en;
    out.ea = row.ea;
    out.sp = row.sp;
    out.q = row.q;
    if (row.lastSp != null && row.lastSp >= 0) out.lastSp = row.lastSp;
    out.cr = row.cr;
    out.est = row.energyState || 0;
    out.need = row.need || 0;
    if (row.miss) out.miss = row.miss;
    out.rampMin = row.rampMin;
    out.rampAvg = row.rampAvg;
    out.h = row.h;
    out.hp = row.hp;
    out.tow = row.tow;
    if (row.cpu != null && row.cpu > 0) out.cpu = row.cpu;
    return out;
}

function remoteOut(row) {
    const st = remoteWhy(row);
    if (st.s === 0) return null;
    const out = {s: st.s};
    if (st.why.length) out.why = st.why;
    out.own = row.own;
    out.net = row.net;
    out.res = row.res;
    out.h = row.h;
    out.src = [row.active, row.total];
    out.haul = row.haul || 0;
    return out;
}

const T3_KEYS = ['XGHO2', 'XLHO2', 'XZH2O', 'XZHO2', 'XUHO2', 'XLH2O', 'XUH2O', 'XKHO2'];

/** Thousands stay readable; smaller piles stay exact. Zero is omitted. */
function roundStock(n) {
    n = Math.round(+n || 0);
    if (n <= 0) return 0;
    if (n >= 10000) return Math.round(n / 1000) * 1000;
    if (n >= 1000) return Math.round(n / 100) * 100;
    return n;
}

function countBag(bag) {
    if (typeof bag === 'number') return bag > 0 ? Math.round(bag) : 0;
    if (Array.isArray(bag)) {
        let n = 0;
        for (let i = 0; i < bag.length; i++) if (bag[i]) n++;
        return n;
    }
    if (bag && typeof bag === 'object') {
        let n = 0;
        for (const k in bag) if (bag[k]) n++;
        return n;
    }
    return 0;
}

/**
 * Empire block from Memory plus already-summed totals. `Memory._energyGov`
 * is `1` while drains are open; an object with `.on` / `.trend` is accepted.
 * Recovery prefers `Memory._energyRecovery` and otherwise `totals.rec`.
 */
function empireFromMemory(memory, totals) {
    memory = memory || {};
    totals = totals || {};
    const stored = memory._energyGov;
    let gov = 0;
    let trend = null;
    if (stored && typeof stored === 'object') {
        gov = stored.on ? 1 : 0;
        if (stored.trend != null && isFinite(+stored.trend)) trend = +stored.trend;
    } else if (stored) {
        gov = 1;
    }
    if (trend == null && totals.trend != null && isFinite(+totals.trend)) trend = +totals.trend;
    let rec = 0;
    if (memory._energyRecovery != null) rec = countBag(memory._energyRecovery);
    else if (totals.rec != null) rec = Math.max(0, Math.round(+totals.rec || 0));
    let ops = 0;
    if (totals.ops != null) ops = Math.max(0, Math.round(+totals.ops || 0));
    else if (memory.targetRooms) {
        for (const k in memory.targetRooms) if (memory.targetRooms[k]) ops++;
    }
    const t3 = Object.create(null);
    const src = totals.t3 || {};
    for (let i = 0; i < T3_KEYS.length; i++) {
        const k = T3_KEYS[i];
        if (src[k]) t3[k] = src[k];
    }
    return {
        raw: totals.raw || 0,
        bat: totals.bat || 0,
        gov: gov,
        trend: trend,
        rec: rec,
        t3: t3,
        ops: ops,
        bh: memory._boostHold ? 1 : 0,
    };
}

function buildEmpire(src) {
    src = src || {};
    const gov = src.gov;
    let trend = null;
    if (gov && typeof gov === 'object' && gov.trend != null && isFinite(+gov.trend)) trend = +gov.trend;
    if (src.trend != null && isFinite(+src.trend)) trend = +src.trend;
    const emp = {
        raw: Math.round(+src.raw || 0),
        bat: Math.round(+src.bat || 0),
        gov: (gov && typeof gov === 'object') ? (gov.on ? 1 : 0) : (gov ? 1 : 0),
    };
    if (trend != null) emp.trend = round1(trend);
    emp.rec = Math.max(0, Math.round(+src.rec || 0));
    emp.ops = Math.max(0, Math.round(+src.ops || 0));
    emp.bh = src.bh ? 1 : 0;
    const t3src = src.t3 || {};
    const t3 = {};
    let any = false;
    for (let i = 0; i < T3_KEYS.length; i++) {
        const k = T3_KEYS[i];
        const n = roundStock(t3src[k]);
        if (n > 0) {
            t3[k] = n;
            any = true;
        }
    }
    if (any) emp.t3 = t3;
    return emp;
}

/**
 * Pure summary builder. `ctx` is plain data so the shape can be checked
 * without the Screeps runtime.
 */
function buildSummary(ctx) {
    const rooms = ctx.rooms || [];
    const fair = ctx.cpuLimit > 0 ? ctx.cpuLimit / Math.max(1, rooms.length) : 0;
    const r = {};
    for (let i = 0; i < rooms.length; i++) r[rooms[i].name] = roomOut(rooms[i], fair);
    const m = {};
    const remotes = ctx.remotes || [];
    let remoteN = 0;
    for (let i = 0; i < remotes.length; i++) {
        const out = remoteOut(remotes[i]);
        if (!out) continue;
        m[remotes[i].name] = out;
        remoteN++;
    }
    const summary = {
        t: ctx.time,
        v: 'm32',
        b: ctx.bucket || 0,
        c: ctx.cpuAvg || 0,
        cl: ctx.cpuLimit || 0,
        e: ctx.errors || 0,
    };
    const recent = ctx.eRecent;
    if (recent && recent.length) summary.eRecent = recent.slice(0, 5);
    const slow = ctx.slow;
    if (slow && slow.length) summary.slow = slow.slice(0, 5);
    summary.r = r;
    if (remoteN) summary.m = m;
    const sg = ctx.siege;
    if (sg) {
        for (const name in sg) {
            summary.sg = sg;
            break;
        }
    }
    summary.emp = buildEmpire(ctx.emp);
    if (ctx.ledger) summary.eco = {ledger: ctx.ledger};
    if (ctx.pi && ctx.pi.length) summary.pi = ctx.pi;
    if (ctx.inv) summary.inv = ctx.inv;
    // Writes skipped under pressure since the previous payload: the gap before this tick was stale, not fresh.
    if (ctx.skips > 0) summary.sk = {n: ctx.skips, why: ctx.skipWhy || ''};
    return summary;
}

function slimSiege(summary, key) {
    const sg = summary.sg;
    if (!sg) return;
    for (const name in sg) {
        if (sg[name]) delete sg[name][key];
    }
}

function fit(summary) {
    let json = JSON.stringify(summary);
    if (json.length <= MAX_BYTES) return json;
    delete summary.eco;
    json = JSON.stringify(summary);
    if (json.length <= MAX_BYTES) return json;
    delete summary.eRecent;
    json = JSON.stringify(summary);
    if (json.length <= MAX_BYTES) return json;
    delete summary.slow;
    json = JSON.stringify(summary);
    if (json.length <= MAX_BYTES) return json;
    if (summary.sg) {
        slimSiege(summary, 'dead');
        json = JSON.stringify(summary);
        if (json.length <= MAX_BYTES) return json;
        slimSiege(summary, 'idle');
        json = JSON.stringify(summary);
        if (json.length <= MAX_BYTES) return json;
    }
    const m = summary.m;
    if (m) {
        for (const name in m) {
            if (m[name] && m[name].s === 1) delete m[name];
        }
        json = JSON.stringify(summary);
        if (json.length <= MAX_BYTES) return json;
        delete summary.m;
        json = JSON.stringify(summary);
        if (json.length <= MAX_BYTES) return json;
    }
    const r = summary.r;
    if (r) {
        for (const name in r) {
            if (r[name] && r[name].s === 0) delete r[name];
        }
        json = JSON.stringify(summary);
        if (json.length <= MAX_BYTES) return json;
        for (const name in r) {
            const row = r[name];
            if (row && row.s === 1) r[name] = row.why ? {s: 1, why: row.why} : {s: 1};
        }
        json = JSON.stringify(summary);
        if (json.length <= MAX_BYTES) return json;
        for (const name in r) {
            if (r[name] && r[name].s === 1) delete r[name];
        }
        json = JSON.stringify(summary);
        if (json.length <= MAX_BYTES) return json;
        for (const name in r) {
            const row = r[name];
            if (row && row.s === 2) r[name] = row.why ? {s: 2, why: row.why} : {s: 2};
        }
        json = JSON.stringify(summary);
        if (json.length <= MAX_BYTES) return json;
        for (const name in r) {
            delete r[name];
            json = JSON.stringify(summary);
            if (json.length <= MAX_BYTES) return json;
        }
    }
    if (json.length > MAX_BYTES && summary.sg) {
        delete summary.sg;
        json = JSON.stringify(summary);
    }
    // Rooms and the siege log go first. Player intel is a short list; emp
    // is the last real payload.
    if (json.length > MAX_BYTES && summary.pi) {
        delete summary.pi;
        json = JSON.stringify(summary);
    }
    // Invariant counters: drop the examples, then the block, before emp.
    if (json.length > MAX_BYTES && summary.inv && summary.inv.c) {
        for (const k in summary.inv.c) summary.inv.c[k] = [summary.inv.c[k][0]];
        json = JSON.stringify(summary);
        if (json.length > MAX_BYTES) {
            delete summary.inv;
            json = JSON.stringify(summary);
        }
    }
    if (json.length > MAX_BYTES && summary.emp) {
        delete summary.emp;
        json = JSON.stringify(summary);
    }
    if (json.length > MAX_BYTES) {
        json = JSON.stringify({
            t: summary.t,
            v: summary.v,
            b: summary.b,
            c: summary.c,
            cl: summary.cl,
            e: summary.e,
            err: 'trim'
        });
    }
    return json;
}

function prevOf(name) {
    const bag = typeof Memory !== 'undefined' && Memory._mon;
    const v = bag && bag[name];
    if (v == null) return null;
    if (typeof v === 'number') return {l: null, p: v};
    if (v.length >= 2) return {l: v[0], p: v[1], s: v[2] || 0};
    return null;
}

function rememberProgress(rows) {
    if (typeof Memory === 'undefined') return;
    const bag = Memory._mon || (Memory._mon = {});
    const keep = Object.create(null);
    for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        if (!row || !row.saw) continue;
        keep[row.name] = 1;
        bag[row.name] = [row.rcl, row.progress, row.stallStreak];
    }
    for (const name in bag) {
        if (!keep[name]) delete bag[name];
    }
}

function peekErrors() {
    const bag = typeof global !== 'undefined' && global._monErr;
    if (!bag) return {n: 0, rows: []};
    return {n: bag.n || 0, rows: bag.rows || []};
}

function clearErrors() {
    if (typeof global !== 'undefined') global._monErr = {n: 0, rows: []};
}

function emitErrors(rows) {
    const out = [];
    for (let i = 0; i < rows.length && out.length < 5; i++) {
        const row = rows[i];
        if (!row) continue;
        const item = {t: row.t || 0, mod: row.mod || 'err', msg: String(row.msg || '').slice(0, MSG_MAX)};
        if (row.room) item.room = row.room;
        out.push(item);
    }
    return out;
}

/** A queue item a spawn in roomName could start: a real role, not military or an operation, and not bound elsewhere. */
function queueItemHere(item, roomName) {
    if (!item || !item.role || item.military || item.operation) return false;
    if (item.destination && item.destination !== roomName) return false;
    return true;
}

function queueLen(roomName) {
    if (typeof CREEP_QUEUES === 'undefined' || !CREEP_QUEUES) return 0;
    const q = CREEP_QUEUES[roomName];
    if (!q) return 0;
    let n = 0;
    for (const k in q) if (queueItemHere(q[k], roomName)) n++;
    return n;
}

function missFor(roomName, roles) {
    if (typeof CREEP_QUEUES === 'undefined' || !CREEP_QUEUES) return null;
    const q = CREEP_QUEUES[roomName];
    if (!q) return null;
    const need = Object.create(null);
    for (const k in q) {
        const item = q[k];
        if (!queueItemHere(item, roomName)) continue;
        need[item.role] = (need[item.role] || 0) + (item.numberNeeded || 1);
    }
    const miss = Object.create(null);
    let any = false;
    for (const role in need) {
        const live = (roles && roles[role]) || 0;
        const short = need[role] - live;
        if (short > 0) {
            miss[role] = short;
            any = true;
        }
    }
    return any ? miss : null;
}

function sumRoles(roles) {
    if (!roles) return 0;
    let n = 0;
    for (const k in roles) n += roles[k] || 0;
    return n;
}

function playerHostiles(room) {
    let list;
    try {
        list = room.hostileCreeps;
    } catch (e) {
        return {h: 0, hp: 0};
    }
    if (!list || !list.length) return {h: 0, hp: 0};
    let h = 0;
    let hp = 0;
    for (let i = 0; i < list.length; i++) {
        const c = list[i];
        const owner = c && c.owner && c.owner.username;
        if (!owner || owner === 'Invader' || owner === 'Source Keeper') continue;
        h++;
        if (typeof c.getActiveBodyparts === 'function') {
            hp += c.getActiveBodyparts(ATTACK)
                + c.getActiveBodyparts(RANGED_ATTACK)
                + c.getActiveBodyparts(HEAL)
                + c.getActiveBodyparts(WORK);
        }
    }
    return {h: h, hp: hp};
}

function lowTowers(room) {
    let towers;
    try {
        towers = room.towers;
    } catch (e) {
        return 0;
    }
    if (!towers || !towers.length) return 0;
    const half = (typeof TOWER_CAPACITY === 'number' ? TOWER_CAPACITY : 1000) / 2;
    let n = 0;
    for (let i = 0; i < towers.length; i++) {
        const store = towers[i] && towers[i].store;
        const energy = store ? (store[RESOURCE_ENERGY] || 0) : 0;
        if (energy < half) n++;
    }
    return n;
}

function rampFromDefense(def) {
    if (!def) return null;
    return {
        min: Math.round((def.rampartMin || 0) / 1000),
        avg: Math.round((def.rampartAvg || 0) / 1000),
    };
}

function rampFromRoom(room) {
    let list;
    try {
        list = room.ramparts;
    } catch (e) {
        return null;
    }
    if (!list) return null;
    if (!list.length) return {min: 0, avg: 0};
    let min = 0;
    let sum = 0;
    for (let i = 0; i < list.length; i++) {
        const hits = (list[i] && list[i].hits) || 0;
        if (i === 0 || hits < min) min = hits;
        sum += hits;
    }
    return {min: Math.round(min / 1000), avg: Math.round((sum / list.length) / 1000)};
}

function roomCpuAvg(name) {
    const samples = typeof ROOM_CPU_ARRAY !== 'undefined' && ROOM_CPU_ARRAY ? ROOM_CPU_ARRAY : null;
    const arr = samples ? samples[name] : null;
    if (!Array.isArray(arr) || !arr.length) return null;
    let sum = 0;
    let n = 0;
    for (let i = 0; i < arr.length; i++) {
        const v = arr[i];
        if (typeof v === 'number' && isFinite(v)) {
            sum += v;
            n++;
        }
    }
    return n ? round1(sum / n) : null;
}

function spawnPct(win, name) {
    if (!win) return 0;
    const slots = win.spawnSlots && win.spawnSlots[name];
    if (!slots) return 0;
    return Math.round(100 * ((win.spawnBusy && win.spawnBusy[name]) || 0) / slots);
}

function sinceSpawn(lastSpawn, name) {
    if (typeof Game === 'undefined') return null;
    const tick = lastSpawn && lastSpawn[name];
    if (!(tick > 0)) return null;
    const age = Game.time - tick;
    if (!(age >= 0)) return null;
    return age;
}

function energyPct(avail, cap) {
    if (!(cap > 0)) return 0;
    const pct = Math.round(100 * (avail || 0) / cap);
    return pct < 0 ? 0 : (pct > 100 ? 100 : pct);
}

function rclPct(level, progress, total) {
    if (level >= 8 || !(total > 0)) return 0;
    const pct = Math.round(100 * progress / total);
    return pct < 0 ? 0 : (pct > 100 ? 100 : pct);
}

/** Operator-marked thin room. Shared with invariants.js so both read one mark. Silences only the soft storageLow flag. */
function acceptedLow(name) {
    try {
        return require('invariants').acceptedLow(name);
    } catch (e) {
        return false;
    }
}

/** Soft storage floor from module.colonyProfile, the single source for both monitor and invariants. */
function lowStockFloor() {
    try {
        if (!profileMod) profileMod = require('module.colonyProfile');
        return profileMod.LOW_STOCK_FLOOR;
    } catch (e) {
        return null;
    }
}

function ownedRow(name, rec, room, roles, win, lastSpawn, ramp) {
    const ctrl = room && room.controller;
    const level = rec ? (rec.controllerLevel || 0) : (ctrl && ctrl.level) || 0;
    const progress = rec ? (rec.controllerProgress || 0) : (ctrl && ctrl.progress) || 0;
    const total = rec ? (rec.controllerProgressTotal || 0) : (ctrl && ctrl.progressTotal) || 0;
    const saw = !!(rec && (rec.controllerLevel || rec.controllerProgress)) || !!(ctrl && ctrl.my);
    let en = 0;
    let avail = 0;
    let cap = 0;
    let energyState = 0;
    if (rec) {
        en = (rec.storageEnergy || 0) + (rec.terminalEnergy || 0);
        avail = rec.energyAvailable || 0;
        cap = rec.energyCapacityAvailable || 0;
        energyState = rec.energyState || 0;
    } else if (room) {
        const storage = room.storage && room.storage.store;
        const terminal = room.terminal && room.terminal.store;
        en = (storage ? (storage[RESOURCE_ENERGY] || 0) : 0) + (terminal ? (terminal[RESOURCE_ENERGY] || 0) : 0);
        avail = room.energyAvailable || 0;
        cap = room.energyCapacityAvailable || 0;
        try {
            energyState = room.energyState || 0;
        } catch (e) {
            energyState = 0;
        }
    }
    const prev = prevOf(name);
    const delta = progressDelta(level, progress, prev);
    const cpu = roomCpuAvg(name);
    const host = room ? playerHostiles(room) : {h: 0, hp: 0};
    const roleBag = roles || (rec && rec.roles) || null;
    return {
        name: name,
        rcl: level,
        pct: rclPct(level, progress, total),
        d: delta.d,
        hadPrev: delta.had,
        stallStreak: delta.streak,
        progress: progress,
        saw: saw,
        en: Math.round(en),
        ea: energyPct(avail, cap),
        energyState: energyState,
        sp: spawnPct(win, name),
        q: queueLen(name),
        lastSp: sinceSpawn(lastSpawn, name),
        cr: sumRoles(roleBag),
        roles: roleBag,
        miss: missFor(name, roleBag),
        rampKnown: !!ramp,
        rampMin: ramp ? ramp.min : 0,
        rampAvg: ramp ? ramp.avg : 0,
        h: host.h,
        hp: host.hp,
        tow: room ? lowTowers(room) : 0,
        cpu: cpu,
        need: rawNeed(room),
        accepted: acceptedLow(name),
        lowFloor: lowStockFloor(),
        rebuildOn: !!(room && room.memory && room.memory.rebuild && room.memory.rebuild.on),
    };
}

let profileMod = null;

function rawNeed(room) {
    if (!room) return 0;
    try {
        if (!profileMod) profileMod = require('module.colonyProfile');
        return profileMod.rawEnergyTarget(room) || 0;
    } catch (e) {
        const level = (room.controller && room.controller.level) || room.level || 0;
        return level >= 8 ? 180000 : 0;
    }
}

function rolesByColony() {
    const rooms = Object.create(null);
    const creeps = Game.creeps;
    if (!creeps) return rooms;
    for (const name in creeps) {
        const mem = creeps[name] && creeps[name].memory;
        if (!mem || !mem.role || !mem.colony) continue;
        let bag = rooms[mem.colony];
        if (!bag) bag = rooms[mem.colony] = Object.create(null);
        bag[mem.role] = (bag[mem.role] || 0) + 1;
    }
    return rooms;
}

function reservationTicks(roomName) {
    const vis = Game.rooms[roomName];
    const ctrl = vis && vis.controller;
    if (ctrl && ctrl.reservation) {
        if (typeof MY_USERNAME !== 'undefined' && ctrl.reservation.username === MY_USERNAME) {
            return ctrl.reservation.ticksToEnd || 0;
        }
        return 0;
    }
    const intel = typeof INTEL !== 'undefined' && INTEL[roomName];
    if (!intel || typeof MY_USERNAME === 'undefined' || intel.reservation !== MY_USERNAME) return 0;
    if (!intel.reservationExpires) return 0;
    return Math.max(0, intel.reservationExpires - Game.time);
}

function remoteHostiles(roomName) {
    const vis = Game.rooms[roomName];
    if (vis) {
        try {
            if (vis.hostileCreeps) return vis.hostileCreeps.length;
        } catch (e) { /* intel fallback */
        }
    }
    const intel = typeof INTEL !== 'undefined' && INTEL[roomName];
    return (intel && intel.numberOfHostiles) || 0;
}

function keeperRoom(name, intel) {
    if (intel && intel.sk) return true;
    if (typeof global !== 'undefined' && global.isSourceKeeperRoomName
        && global.isSourceKeeperRoomName(name)) return true;
    return false;
}

/** On-site remoteHarvesters by memory.other.source, haulers by other.remoteRoom. */
function remoteStaff(scan, own, remoteName, ids) {
    const out = {covered: 0, haul: 0, active: 0, known: false};
    const idSet = Object.create(null);
    for (let i = 0; i < ids.length; i++) if (ids[i]) idSet[ids[i]] = 1;
    const mined = Object.create(null);
    const hauled = Object.create(null);
    const coveredSrc = Object.create(null);
    const noteMiner = (c) => {
        if (!c || c.spawning || !c.memory || c.memory.recycling) return;
        const dest = c.memory.destination;
        const here = c.room && c.room.name;
        if (!dest || here !== dest || dest !== remoteName) return;
        const sid = c.memory.other && c.memory.other.source;
        if (!sid || !idSet[sid] || mined[sid]) return;
        mined[sid] = 1;
        out.active++;
    };
    const noteHauler = (c) => {
        if (!c || !c.memory || c.memory.recycling) return;
        const remote = c.memory.other && c.memory.other.remoteRoom;
        if (remote !== remoteName) return;
        const id = c.id || c.name;
        if (id && hauled[id]) return;
        if (id) hauled[id] = 1;
        out.haul++;
        const sid = c.memory.other && c.memory.other.source;
        if (sid && idSet[sid]) coveredSrc[sid] = 1;
    };
    const bucket = scan && scan[own];
    if (bucket) {
        out.known = true;
        const by = bucket.haulersBySource || {};
        for (const sid in by) {
            const list = by[sid];
            if (!list) continue;
            for (let i = 0; i < list.length; i++) noteHauler(list[i]);
        }
        const harvesters = bucket.harvesters || [];
        for (let i = 0; i < harvesters.length; i++) noteMiner(harvesters[i]);
    } else if (typeof Game !== 'undefined' && Game.creeps) {
        out.known = true;
        for (const cn in Game.creeps) {
            const c = Game.creeps[cn];
            if (!c || !c.memory || c.memory.colony !== own) continue;
            if (c.memory.role === 'remoteHauler') noteHauler(c);
            else if (c.memory.role === 'remoteHarvester') noteMiner(c);
        }
    }
    if (out.known) {
        for (const sid in coveredSrc) out.covered++;
    } else {
        out.covered = -1;
    }
    out.coveredSet = coveredSrc;
    out.minedSet = mined;
    return out;
}

/** Staff across every colony that lists the remote. Sources, miners, and haulers are counted once. */
function mergeStaff(scan, owns, remoteName, sources) {
    const out = {covered: -1, haul: 0, active: 0, known: false};
    const covered = Object.create(null);
    const mined = Object.create(null);
    for (let i = 0; i < owns.length; i++) {
        const s = remoteStaff(scan, owns[i], remoteName, sources);
        if (!s.known) continue;
        out.known = true;
        out.haul += s.haul;
        for (const sid in s.coveredSet) covered[sid] = 1;
        for (const sid in s.minedSet) mined[sid] = 1;
    }
    if (out.known) {
        out.covered = Object.keys(covered).length;
        out.active = Object.keys(mined).length;
    }
    return out;
}

let energyMod = null;
let countsMod = null;

function energySnapshot(roomName) {
    try {
        if (!energyMod) energyMod = require('module.energyTracker');
        return energyMod.snapshot(roomName);
    } catch (e) {
        return null;
    }
}

function remoteCreepScan() {
    try {
        if (!countsMod) countsMod = require('spawnCounts');
        return countsMod.getColonyRemoteCreepScan();
    } catch (e) {
        return null;
    }
}

function remoteEstEpc(name) {
    try {
        const est = require('remoteEstimate').statsFor(name);
        if (est && est.estEpc != null) return est.estEpc;
    } catch (e) { /* optional */
    }
    try {
        const saved = typeof Memory !== 'undefined' && Memory._remoteBudget;
        if (saved && saved.estEpc && saved.estEpc[name] != null) return saved.estEpc[name];
    } catch (e) { /* optional */
    }
    return null;
}

function remoteSkipReason(name) {
    try {
        const saved = typeof Memory !== 'undefined' && Memory._remoteBudget;
        return (saved && saved.skip && saved.skip[name]) || null;
    } catch (e) {
        return null;
    }
}

/** A remote is parked when the budget reports a skip reason or an explicit parked flag. */
function remoteParked(name) {
    try {
        const saved = typeof Memory !== 'undefined' && Memory._remoteBudget;
        if (saved && saved.parked && saved.parked[name]) return true;
    } catch (e) { /* optional */
    }
    return !!remoteSkipReason(name);
}

function gatherRemotes() {
    const owned = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
    const targets = typeof ROOM_REMOTE_TARGETS !== 'undefined' ? ROOM_REMOTE_TARGETS : null;
    const out = [];
    if (!targets || !owned.length) return out;
    const grouped = Object.create(null);
    for (let i = 0; i < owned.length; i++) {
        const own = owned[i];
        const list = targets[own];
        if (!list) continue;
        for (let j = 0; j < list.length; j++) {
            const t = list[j];
            if (!t || !t.room) continue;
            let g = grouped[t.room];
            if (!g) g = grouped[t.room] = {owns: [], sources: [], seen: Object.create(null)};
            if (g.owns.indexOf(own) < 0) g.owns.push(own);
            if (t.source && !g.seen[t.source]) {
                g.seen[t.source] = 1;
                g.sources.push(t.source);
            }
        }
    }
    const scan = remoteCreepScan();
    for (const name in grouped) {
        const g = grouped[name];
        const intel = typeof INTEL !== 'undefined' && INTEL[name];
        let total = g.sources.length;
        if (!total && intel && intel.sources) total = intel.sources;
        const staff = mergeStaff(scan, g.owns, name, g.sources);
        const snap = energySnapshot(name);
        const samples = snap ? (snap.samples || 0) : 0;
        out.push({
            name: name,
            own: g.owns[0],
            net: snap ? Math.round((snap.income || 0) - (snap.expense || 0)) : 0,
            res: reservationTicks(name),
            h: remoteHostiles(name),
            sk: keeperRoom(name, intel),
            total: total,
            active: staff.known ? staff.active : 0,
            minerKnown: staff.known,
            samples: samples,
            covered: staff.known ? staff.covered : -1,
            haul: staff.haul,
            haulerKnown: staff.known,
            estEpc: remoteEstEpc(name),
            skip: remoteSkipReason(name),
            parked: remoteParked(name),
        });
    }
    return out;
}

function slowList(win, roomRows) {
    const rows = [];
    const n = win && win.n > 0 ? win.n : 1;
    const phases = win && win.phases;
    if (phases) {
        for (const k in phases) {
            const avg = phases[k] / n;
            if (avg >= 1) rows.push({k: String(k).slice(0, 16), cpu: round1(avg)});
        }
    }
    for (let i = 0; i < roomRows.length; i++) {
        const cpu = roomRows[i].cpu;
        if (cpu != null && cpu >= 1) rows.push({k: roomRows[i].name, cpu: cpu});
    }
    rows.sort(function (a, b) {
        return b.cpu - a.cpu;
    });
    return rows.slice(0, 5);
}

function cpuAvg(win) {
    if (win && win.cpuN > 0) return round1(win.cpuSum / win.cpuN);
    const watch = typeof Memory !== 'undefined' && Memory.cpuWatch;
    if (watch && watch.lastCpu > 0) return round1(watch.lastCpu);
    return 0;
}

function gather(stats, win, lastSpawn) {
    const owned = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
    const liveRoles = stats ? null : rolesByColony();
    const rooms = [];
    for (let i = 0; i < owned.length; i++) {
        const name = owned[i];
        const rec = stats && stats.rooms && stats.rooms[name];
        const room = typeof Game !== 'undefined' && Game.rooms ? Game.rooms[name] : null;
        const roles = rec && rec.roles ? rec.roles : (liveRoles && liveRoles[name]) || null;
        let ramp = rec ? rampFromDefense(rec.defense) : null;
        if (!ramp && room) ramp = rampFromRoom(room);
        rooms.push(ownedRow(name, rec, room, roles, win, lastSpawn, ramp));
    }
    const err = peekErrors();
    return {
        time: typeof Game !== 'undefined' ? Game.time : 0,
        version: codeVersion(),
        bucket: (typeof Game !== 'undefined' && Game.cpu && Game.cpu.bucket) || 0,
        cpuAvg: cpuAvg(win),
        cpuLimit: (typeof Game !== 'undefined' && Game.cpu && Game.cpu.limit) || 0,
        errors: err.n,
        eRecent: emitErrors(err.rows),
        slow: slowList(win, rooms),
        rooms: rooms,
        remotes: gatherRemotes(),
        siege: siegeSnapshot(),
        emp: gatherEmpire(rooms),
        pi: playerIntelRows(),
        ledger: ledgerSummary(),
    };
}

function ledgerSummary() {
    try {
        return require('module.energyLedger').summary();
    } catch (e) {
        return null;
    }
}

function playerIntelRows() {
    try {
        return require('playerIntel').monitorRows();
    } catch (e) {
        return null;
    }
}

function resourceTotal(key) {
    if (typeof getResourceTotal !== 'function') return 0;
    return getResourceTotal(key) || 0;
}

function recoveryFn() {
    try {
        const factory = require('module.factoryController');
        if (factory && typeof factory.roomInEnergyRecovery === 'function') {
            return function (room) {
                return factory.roomInEnergyRecovery(room);
            };
        }
    } catch (e) { /* factory module optional */
    }
    try {
        const helpers = require('bodyHelpers');
        if (helpers && typeof helpers.roomInSpawnRecovery === 'function') return helpers.roomInSpawnRecovery;
    } catch (e) { /* spawn recovery optional */
    }
    return null;
}

function recoveryRooms() {
    // Phase 4 deletes the map when no room is latched, so a missing key is 0
    // once the governor is loaded. Older builds still count the map or the
    // spawn-recovery helper.
    try {
        const gov = require('module.energyGovernor');
        if (gov && typeof gov.recoveryCount === 'function') return gov.recoveryCount() || 0;
    } catch (e) { /* governor optional */
    }
    if (typeof Memory !== 'undefined' && Memory && Memory._energyRecovery != null) {
        return countBag(Memory._energyRecovery);
    }
    const fn = recoveryFn();
    if (!fn || typeof Game === 'undefined' || !Game.rooms) return 0;
    const owned = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
    let n = 0;
    for (let i = 0; i < owned.length; i++) {
        const room = Game.rooms[owned[i]];
        try {
            if (room && fn(room)) n++;
        } catch (e) { /* one room does not blank the count */
        }
    }
    return n;
}

function gatherEmpire(roomRows) {
    let raw = 0;
    for (let i = 0; i < roomRows.length; i++) raw += roomRows[i].en || 0;
    const batKey = typeof RESOURCE_BATTERY !== 'undefined' ? RESOURCE_BATTERY : 'battery';
    const t3 = Object.create(null);
    for (let i = 0; i < T3_KEYS.length; i++) {
        const amt = resourceTotal(T3_KEYS[i]);
        if (amt) t3[T3_KEYS[i]] = amt;
    }
    let trend = null;
    try {
        const view = require('module.energyGovernor').view();
        if (view && view.trend != null && isFinite(+view.trend)) trend = +view.trend;
    } catch (e) { /* the memory flag still reports on/off */
    }
    const memory = typeof Memory !== 'undefined' ? Memory : null;
    return empireFromMemory(memory, {
        raw: raw,
        bat: resourceTotal(batKey),
        trend: trend,
        rec: recoveryRooms(),
        t3: t3,
    });
}

function siegeSnapshot() {
    try {
        return require('siegeLog').snapshot();
    } catch (e) {
        return null;
    }
}

function stub(err) {
    let msg = String(err || 'fail').slice(0, 160);
    return JSON.stringify({t: typeof Game !== 'undefined' ? Game.time : 0, v: codeVersion(), err: msg});
}

/** Why a write should be skipped this tick: 'cpu', 'bucket', or '' when there is room. */
function pressureReason() {
    if (typeof Game === 'undefined' || !Game.cpu || typeof Game.cpu.getUsed !== 'function') return '';
    const tickLimit = Game.cpu.tickLimit || 500;
    if (tickLimit - Game.cpu.getUsed() < WRITE_HEADROOM) return 'cpu';
    if (Game.cpu.bucket != null && Game.cpu.bucket < WRITE_BUCKET_MIN) return 'bucket';
    return '';
}

/**
 * Marks the payload already in the segment as stale. t is left alone, so it
 * still says when the data was produced; sk.at says when it was last skipped.
 */
function markStale() {
    const id = segmentId();
    if (id < 0 || typeof RawMemory === 'undefined' || !RawMemory.segments) return;
    const raw = RawMemory.segments[id];
    if (typeof raw !== 'string' || !raw) return;
    try {
        const obj = JSON.parse(raw);
        if (!obj || typeof obj !== 'object' || obj.err) return;
        obj.sk = {n: last.skips, why: last.skipped, at: Game.time};
        const json = JSON.stringify(obj);
        if (json.length <= MAX_BYTES) RawMemory.segments[id] = json;
    } catch (e) { /* leave the previous payload as it is */
    }
}

/** Records one skipped write (once per tick) and marks the segment payload stale. */
function noteSkip(why) {
    if (!why || typeof Game === 'undefined') return;
    if (last.skipTick === Game.time) return;
    last.skipped = why;
    last.skips++;
    last.skipTick = Game.time;
    markStale();
}

/** The pressure reason if write() skipped on this very tick, else ''. */
function skippedNow() {
    if (!last.skipped || typeof Game === 'undefined') return '';
    return last.skipTick === Game.time ? last.skipped : '';
}

function write(stats, win, lastSpawn) {
    const id = segmentId();
    if (id < 0 || typeof RawMemory === 'undefined' || RawMemory.segments[id] === undefined) return false;
    // A pressure skip is not a fresh write: return false and leave the previous payload
    // untouched. The caller checks skippedNow() to keep it instead of writing an error stub.
    const why = pressureReason();
    if (why) {
        noteSkip(why);
        return false;
    }
    let ctx = null;
    let json;
    try {
        ctx = gather(stats, win, lastSpawn);
        ctx.skips = last.skips;
        ctx.skipWhy = last.skipped;
        try {
            const inv = require('invariants').latest();
            if (inv) ctx.inv = inv;
        } catch (e) { /* invariants are optional */ }
        json = fit(buildSummary(ctx));
    } catch (e) {
        json = stub(e && e.message || e);
    }
    if (!json || json.length > MAX_BYTES) json = stub('size ' + (json ? json.length : 0));
    RawMemory.segments[id] = json;
    try {
        require('siegeLog').persist();
    } catch (e) { /* the segment copy already has this tick's rows */ }
    if (ctx) {
        try {
            rememberProgress(ctx.rooms);
        } catch (e) { /* progress delta can wait one interval */
        }
    }
    clearErrors();
    last.tick = Game.time;
    last.bytes = json.length;
    last.skipped = '';
    last.skips = 0;
    last.skipTick = 0;
    return true;
}

function status() {
    const id = segmentId();
    const age = (last.tick && typeof Game !== 'undefined') ? Math.max(0, Game.time - last.tick) : null;
    console.log('monitor: seg ' + id + ' last ' + (last.tick || '—')
        + (age != null ? ' (' + age + ' ticks ago)' : '') + ' ' + last.bytes + 'B'
        + (last.skips ? ' skipped ' + last.skips + ' (' + last.skipped + ')' : ''));
    return last;
}

if (typeof global !== 'undefined' && typeof Game !== 'undefined') {
    global.monitorStatus = status;
    try {
        require('tools.profiler').registerFN(write, 'monitor.write');
    } catch (e) { /* profiler optional */
    }
}

module.exports = {
    write,
    skippedNow,
    noteSkip,
    status,
    buildSummary,
    fit,
    segmentId,
    progressDelta,
    prevOf,
    rememberProgress,
    STALL_GRACE,
    roomWhy,
    remoteWhy,
    empireFromMemory,
    roomCpuAvg,
};

if (typeof Game === 'undefined' && typeof require !== 'undefined' && require.main === module) {
    const summary = buildSummary({
        time: 7123456,
        version: 'm32',
        bucket: 9840,
        cpuAvg: 261.4,
        cpuLimit: 292,
        errors: 2,
        eRecent: [{t: 7123400, mod: 'World', msg: 'Cannot read property id of undefined', room: 'E42S26'}],
        slow: [{k: 'creeps', cpu: 48.2}, {k: 'E44S23', cpu: 31.5}],
        rooms: [
            {
                name: 'E41S23',
                rcl: 8,
                pct: 0,
                d: 0,
                hadPrev: true,
                en: 420000,
                ea: 100,
                energyState: 2,
                sp: 40,
                q: 0,
                lastSp: 12,
                cr: 18,
                roles: {upgrader: 1, hauler: 1},
                miss: null,
                rampKnown: true,
                rampMin: 800,
                rampAvg: 2400,
                h: 0,
                hp: 0,
                tow: 0,
                cpu: 11.2
            },
            {
                name: 'E42S26',
                rcl: 7,
                pct: 42,
                d: 0,
                hadPrev: true,
                en: 8000,
                ea: 6,
                energyState: 0,
                need: 100000,
                sp: 0,
                q: 3,
                lastSp: 420,
                cr: 9,
                roles: {hauler: 0, upgrader: 0},
                miss: {hauler: 2},
                rampKnown: true,
                rampMin: 3,
                rampAvg: 40,
                h: 1,
                hp: 12,
                tow: 2,
                cpu: 36
            },
            {
                name: 'E34S17',
                rcl: 8,
                pct: 0,
                d: 0,
                hadPrev: true,
                en: 259057,
                ea: 100,
                energyState: 0,
                need: 250000,
                sp: 5,
                q: 0,
                lastSp: 17,
                cr: 13,
                roles: {upgrader: 0},
                rampKnown: true,
                rampMin: 2000,
                rampAvg: 2079,
                h: 0,
                hp: 0,
                tow: 0,
                cpu: 6.4
            },
            {
                name: 'E36S13',
                rcl: 8,
                pct: 0,
                d: 0,
                hadPrev: true,
                en: 40000,
                ea: 100,
                energyState: 0,
                need: 180000,
                sp: 0,
                q: 1,
                lastSp: null,
                cr: 16,
                roles: {upgrader: 1},
                rampKnown: true,
                rampMin: 1998,
                rampAvg: 2009,
                h: 0,
                hp: 0,
                tow: 0,
                cpu: 7.3
            },
        ],
        emp: {
            raw: 2500000,
            bat: 12000,
            gov: 1,
            trend: -1.4,
            rec: 2,
            t3: {XGHO2: 15234, XLHO2: 0, XKHO2: 800, XZH2O: 50},
            ops: 3,
            bh: 1,
        },
        pi: [{u: 'Rival', h: 40, n: 3, e: 120, b: 2, x: 1}],
        remotes: [
            {
                name: 'E43S26',
                own: 'E42S26',
                net: 14,
                res: 1800,
                h: 0,
                sk: false,
                total: 2,
                active: 2,
                idle: 0,
                samples: 50,
                covered: 2,
                haulerKnown: true
            },
            {
                name: 'E43S25',
                own: 'E42S26',
                net: -12,
                res: 0,
                h: 2,
                sk: false,
                total: 2,
                active: 0,
                idle: 2,
                samples: 50,
                covered: 0,
                haulerKnown: true
            },
        ],
    });
    const json = fit(summary);
    if (json.length > MAX_BYTES) throw new Error('sample over 10KB');
    const parsed = JSON.parse(json);
    if (parsed.r.E41S23.s !== 0) throw new Error('healthy room should be s:0');
    if (!parsed.r.E41S23 || parsed.r.E41S23.rcl) throw new Error('healthy room leaked detail');
    if (parsed.r.E42S26.s !== 2) throw new Error('problem room should be s:2');
    if (parsed.r.E42S26.why.length > 3) throw new Error('why cap');
    if (parsed.m.E43S26) throw new Error('healthy remote should be omitted');
    if (!parsed.m.E43S25 || parsed.m.E43S25.s !== 2) throw new Error('bad remote missing');
    if (parsed.eRecent[0].msg.length > 120) throw new Error('msg cap');
    if (parsed.v !== 'm32') throw new Error('version');
    if (parsed.r.E34S17.s !== 0) throw new Error('stocked RCL8 energyState 0 flagged: ' + JSON.stringify(parsed.r.E34S17));
    if (parsed.r.E36S13.lastSp != null) throw new Error('unset lastSp');
    if (!parsed.r.E36S13.why || parsed.r.E36S13.why.indexOf('noEnergy') < 0) throw new Error('thin room should be noEnergy');
    if (parsed.r.E36S13.est !== 0 || parsed.r.E36S13.need !== 180000) throw new Error('est/need');
    if (parsed.r.E36S13.why.indexOf('noUpgrader') !== -1) throw new Error('RCL8 energyState 0 should not be noUpgrader');
    if (parsed.m.E43S25.why.indexOf('noHauler') !== -1) throw new Error('noHauler under hostiles');
    // Regression: a parked remote must not raise noHauler or sourceIdle.
    const parkedRow = remoteWhy({
        h: 0, sk: false, skip: 'budget', res: 1000, haulerKnown: true, total: 2, covered: 0, haul: 0,
        active: 0, minerKnown: true, samples: 0, net: 0,
    });
    if (parkedRow.why.indexOf('noHauler') !== -1 || parkedRow.why.indexOf('sourceIdle') !== -1) {
        throw new Error('parked remote raised noHauler/sourceIdle: ' + JSON.stringify(parkedRow));
    }
    const parkedFlagRow = remoteWhy({
        h: 0, sk: false, parked: true, res: 1000, haulerKnown: true, total: 2, covered: 0, haul: 0,
        active: 0, minerKnown: true, samples: 0, net: 0,
    });
    if (parkedFlagRow.why.indexOf('noHauler') !== -1 || parkedFlagRow.why.indexOf('sourceIdle') !== -1) {
        throw new Error('parked flag ignored: ' + JSON.stringify(parkedFlagRow));
    }
    // Regression: hostiles and negative net still flag on a parked remote.
    const parkedHostile = remoteWhy({
        h: 2, sk: false, parked: true, res: 1000, haulerKnown: true, total: 2, covered: 0, haul: 0,
        active: 0, minerKnown: true, samples: 5, net: -20,
    });
    if (parkedHostile.why.indexOf('hostile') < 0 || parkedHostile.why.indexOf('negativeNet') < 0) {
        throw new Error('parked remote dropped hostile/negativeNet: ' + JSON.stringify(parkedHostile));
    }
    // Regression: an unparked idle remote must still report noHauler and sourceIdle.
    const idleRow = remoteWhy({
        h: 0, sk: false, res: 1000, haulerKnown: true, total: 2, covered: 0, haul: 0,
        active: 0, minerKnown: true, samples: 0, net: 0,
    });
    if (idleRow.why.indexOf('noHauler') < 0 || idleRow.why.indexOf('sourceIdle') < 0) {
        throw new Error('idle unparked remote not flagged: ' + JSON.stringify(idleRow));
    }
    // Regression: a shared remote counts each source and each staff creep once across colonies.
    const sharedScan = {
        A: {
            harvesters: [{id: 'm1', room: {name: 'R'}, memory: {destination: 'R', other: {source: 's1'}}}],
            haulersBySource: {},
        },
        B: {
            harvesters: [],
            haulersBySource: {s1: [{id: 'h1', memory: {other: {remoteRoom: 'R', source: 's1'}}}]},
        },
    };
    const shared = mergeStaff(sharedScan, ['A', 'B'], 'R', ['s1']);
    if (!shared.known || shared.active !== 1 || shared.covered !== 1 || shared.haul !== 1) {
        throw new Error('shared remote merge ' + JSON.stringify(shared));
    }
    const keeper = remoteWhy({
        h: 0, sk: true, res: 0, haulerKnown: true, total: 3, covered: 0, haul: 0,
        active: 0, minerKnown: true, samples: 1, net: 0,
    });
    if (keeper.why.indexOf('unreserved') !== -1) throw new Error('keeper unreserved');
    if (!parsed.pi || parsed.pi.length !== 1 || parsed.pi[0].u !== 'Rival' || parsed.pi[0].h !== 40) {
        throw new Error('pi missing ' + JSON.stringify(parsed.pi));
    }
    if (JSON.stringify(parsed.pi).length > 200) throw new Error('pi wider than a short list');
    if (!parsed.emp) throw new Error('emp missing');
    if (parsed.emp.raw !== 2500000 || parsed.emp.bat !== 12000) throw new Error('emp raw/bat');
    if (parsed.emp.gov !== 1 || parsed.emp.trend !== -1.4) throw new Error('emp gov');
    if (parsed.emp.rec !== 2 || parsed.emp.ops !== 3 || parsed.emp.bh !== 1) throw new Error('emp rec/ops/bh');
    if (!parsed.emp.t3 || parsed.emp.t3.XGHO2 !== 15000 || parsed.emp.t3.XKHO2 !== 800 || parsed.emp.t3.XZH2O !== 50) {
        throw new Error('emp t3 ' + JSON.stringify(parsed.emp.t3));
    }
    if (parsed.emp.t3.XLHO2) throw new Error('zero t3 kept');
    if (JSON.stringify(parsed.emp).length > 220) throw new Error('emp wider than a compact block');
    const fromMem = empireFromMemory({
        _energyGov: {on: 1, trend: -2},
        _energyRecovery: {E1N1: 1, E2N2: 0},
        targetRooms: {E9S9: {type: 'roomDenial'}, E8S8: null, E7S7: {type: 'power'}},
        _boostHold: {room: 'E1N1'},
    }, {raw: 10, bat: 4, t3: {XLHO2: 2500, XGHO2: 0}});
    const shaped = buildEmpire(fromMem);
    if (shaped.gov !== 1 || shaped.trend !== -2 || shaped.rec !== 1 || shaped.ops !== 2 || shaped.bh !== 1) {
        throw new Error('empireFromMemory ' + JSON.stringify(shaped));
    }
    if (shaped.t3.XLHO2 !== 2500 || shaped.t3.XGHO2) throw new Error('empire t3');
    const numericGov = buildEmpire(empireFromMemory({_energyGov: 1}, {trend: 0, rec: 4, raw: 3}));
    if (numericGov.gov !== 1 || numericGov.trend !== 0 || numericGov.rec !== 4) throw new Error('numeric gov');
    const rooms = [];
    let wide;
    let n = 0;
    do {
        rooms.push({
            name: 'E' + n + 'S99',
            rcl: 7,
            pct: 42,
            d: 0,
            hadPrev: true,
            en: 8000,
            ea: 6,
            energyState: 0,
            need: 100000,
            sp: 0,
            q: 3,
            lastSp: 420,
            cr: 9,
            roles: {hauler: 0, upgrader: 0},
            miss: {hauler: 2},
            rampKnown: true,
            rampMin: 3,
            rampAvg: 40,
            h: 1,
            hp: 12,
            tow: 2,
            cpu: 36,
        });
        n++;
        wide = buildSummary({
            time: 1, bucket: 1, cpuAvg: 1, cpuLimit: 20, errors: 0,
            rooms: rooms,
            emp: {raw: 42, bat: 7, gov: 1, ops: 1, bh: 1, t3: {XKHO2: 10}},
        });
    } while (JSON.stringify(wide).length <= MAX_BYTES && n < 80);
    const kept = JSON.parse(fit(wide));
    if (!kept.emp || kept.emp.raw !== 42 || kept.emp.t3.XKHO2 !== 10) throw new Error('emp dropped before emergency');
    if (kept.err) throw new Error('room trim should not be the emergency stub');
    wide.blob = new Array(20000).join('z');
    const emergency = JSON.parse(fit(wide));
    if (emergency.emp) throw new Error('emp survived emergency trim');
    if (emergency.err !== 'trim') throw new Error('emergency stub');
    // Regression: a healthy staffed remote (each source mined, hauled, reserved) raises no flags.
    const staffedRemote = remoteWhy({
        h: 0, sk: false, res: 2000, haulerKnown: true, total: 2, covered: 2, haul: 2,
        active: 2, minerKnown: true, samples: 50, net: 12,
    });
    if (staffedRemote.s !== 0 || staffedRemote.why.length) {
        throw new Error('staffed remote flagged: ' + JSON.stringify(staffedRemote));
    }
    // Regression: a parked SK remote must not stay flagged for missing haulers, idle sources, or reservation.
    const parkedKeeper = remoteWhy({
        h: 0, sk: true, skip: 'budget', res: 0, haulerKnown: true, total: 3, covered: 0, haul: 0,
        active: 0, minerKnown: true, samples: 1, net: 0,
    });
    if (parkedKeeper.why.indexOf('noHauler') !== -1 || parkedKeeper.why.indexOf('sourceIdle') !== -1
        || parkedKeeper.why.indexOf('unreserved') !== -1) {
        throw new Error('parked SK remote left flagged: ' + JSON.stringify(parkedKeeper));
    }
    // Regression: a parked shared remote raises no noHauler or sourceIdle even when its staff is split across colonies.
    const sharedParkedScan = {
        A: {
            harvesters: [{id: 'm2', room: {name: 'R2'}, memory: {destination: 'R2', other: {source: 's1'}}}],
            haulersBySource: {},
        },
        B: {
            harvesters: [],
            haulersBySource: {s1: [{id: 'h2', memory: {other: {remoteRoom: 'R2', source: 's1'}}}]},
        },
    };
    const sharedParked = mergeStaff(sharedParkedScan, ['A', 'B'], 'R2', ['s1', 's2']);
    const sharedParkedRow = remoteWhy({
        h: 0, sk: false, parked: true, res: 1000, haulerKnown: true, total: 2, covered: sharedParked.covered,
        haul: sharedParked.haul, active: sharedParked.active, minerKnown: sharedParked.known, samples: 0, net: 0,
    });
    if (sharedParkedRow.why.indexOf('noHauler') !== -1 || sharedParkedRow.why.indexOf('sourceIdle') !== -1) {
        throw new Error('parked shared remote raised noHauler/sourceIdle: ' + JSON.stringify(sharedParkedRow));
    }
    console.log(json);
}
