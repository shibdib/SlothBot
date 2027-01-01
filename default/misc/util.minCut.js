/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */

// require('util.min_cut').test('W5N9');

/**
 * Posted 10 may 2018 by @saruss
 *
 * Code for calculating the minCut in a room, written by Saruss
 * adapted (for Typescript by Chobobobo , is it somewhere?)
 * some readability added by Chobobobo @typescript was included here
 */

const UNWALKABLE = -1;
const NORMAL = 0;
const PROTECTED = 1;
const TO_EXIT = 2;
const EXIT = 3;


/**
 * An Array with Terrain information: -1 not usable, 2 Sink (Leads to Exit)
 */
function ensureTerrainColumn(room_2d, i) {
    if (room_2d[i]) return room_2d[i];
    const row = new Array(50);
    for (let j = 0; j < 50; j++) row[j] = UNWALKABLE;
    room_2d[i] = row;
    return row;
}

function fillTerrainColumn(room_2d, terrain, i, bounds) {
    ensureTerrainColumn(room_2d, i);
    const jmax = bounds.y2;
    for (let j = bounds.y1; j <= jmax; j++) {
        if (terrain.get(i, j) !== TERRAIN_MASK_WALL) {
            room_2d[i][j] = NORMAL;
            if (i === bounds.x1 || j === bounds.y1 || i === bounds.x2 || j === bounds.y2)
                room_2d[i][j] = TO_EXIT;
            if (i === 0 || j === 0 || i === 49 || j === 49)
                room_2d[i][j] = EXIT;
        }
    }
}

const terrainCache = Object.create(null);

function cloneGrid(src) {
    const out = new Array(50);
    for (let i = 0; i < 50; i++) {
        const col = src[i];
        if (!col) continue;
        const copy = new Array(50);
        for (let j = 0; j < 50; j++) copy[j] = col[j];
        out[i] = copy;
    }
    return out;
}

function markExitsAndBorders(room_2d) {
    let y = 1;
    const max = 49;
    for (; y < max; y++) {
        if (room_2d[0][y - 1] === EXIT) room_2d[1][y] = TO_EXIT;
        if (room_2d[0][y] === EXIT) room_2d[1][y] = TO_EXIT;
        if (room_2d[0][y + 1] === EXIT) room_2d[1][y] = TO_EXIT;
        if (room_2d[49][y - 1] === EXIT) room_2d[48][y] = TO_EXIT;
        if (room_2d[49][y] === EXIT) room_2d[48][y] = TO_EXIT;
        if (room_2d[49][y + 1] === EXIT) room_2d[48][y] = TO_EXIT;
    }
    let x = 1;
    for (; x < max; x++) {
        if (room_2d[x - 1][0] === EXIT) room_2d[x][1] = TO_EXIT;
        if (room_2d[x][0] === EXIT) room_2d[x][1] = TO_EXIT;
        if (room_2d[x + 1][0] === EXIT) room_2d[x][1] = TO_EXIT;
        if (room_2d[x - 1][49] === EXIT) room_2d[x][48] = TO_EXIT;
        if (room_2d[x][49] === EXIT) room_2d[x][48] = TO_EXIT;
        if (room_2d[x + 1][49] === EXIT) room_2d[x][48] = TO_EXIT;
    }
    y = 1;
    for (; y < max; y++) {
        room_2d[0][y] = UNWALKABLE;
        room_2d[49][y] = UNWALKABLE;
    }
    x = 1;
    for (; x < max; x++) {
        room_2d[x][0] = UNWALKABLE;
        room_2d[x][49] = UNWALKABLE;
    }
}

function room_2d_array(roomname, bounds = {x1: 0, y1: 0, x2: 49, y2: 49}, resume) {
    const shouldYield = resume && resume.shouldYield;
    if (resume) resume.pending = false;
    if (resume && resume.terrainDone && resume.room_array) return resume.room_array;
    // Columns filled and tx cleared: exit marking already ran. Do not refill.
    if (resume && resume.room_array && resume.tx == null) {
        resume.terrainDone = true;
        return resume.room_array;
    }
    const cached = terrainCache[roomname];
    if (cached && !(resume && resume.tx != null)) {
        if (shouldYield && shouldYield()) {
            resume.pending = true;
            return resume;
        }
        enterMinCutUnit('mincut.clone');
        const cloned = cloneGrid(cached);
        if (resume) {
            resume.room_array = cloned;
            resume.tx = null;
            resume.terrainDone = true;
        }
        return cloned;
    }
    const room_2d = (resume && resume.room_array) || new Array(50);
    const imax = bounds.x2;
    const terrain = Game.map.getRoomTerrain(roomname);
    let i = resume && resume.tx != null ? resume.tx : bounds.x1;
    for (; i <= imax; i++) {
        if (shouldYield && shouldYield()) {
            resume.room_array = room_2d;
            resume.tx = i;
            resume.pending = true;
            return resume;
        }
        fillTerrainColumn(room_2d, terrain, i, bounds);
    }
    if (resume) resume.tx = null;

    markExitsAndBorders(room_2d);
    if (resume) {
        resume.room_array = room_2d;
        resume.terrainDone = true;
    }
    // cloneGrid of 50x50 is its own unit; do not tack it onto a spent slice.
    if (shouldYield && shouldYield()) {
        resume.pending = true;
        return resume;
    }
    enterMinCutUnit('mincut.clone');
    if (!terrainCache[roomname]) terrainCache[roomname] = cloneGrid(room_2d);
    return room_2d;
}

function Graph(menge_v) {
    this.v = menge_v; // Vertex count
    this.level = new Array(menge_v);
    // Lazy edge lists: pre-allocating 5002 arrays was tens of CPU before any yield.
    this.edges = new Array(menge_v);
    this.New_edge = function (u, v, c) { // Adds new edge from u to v
        if (!this.edges[u]) this.edges[u] = [];
        if (!this.edges[v]) this.edges[v] = [];
        this.edges[u].push({v: v, r: this.edges[v].length, c: c, f: 0}); // Normal forward Edge
        this.edges[v].push({v: u, r: this.edges[u].length - 1, c: 0, f: 0}); // reverse Edge for Residal Graph
    };
    this.Bfs = function (s, t, shouldYield, job) { // calculates Level Graph and if theres a path from s to t
        if (t >= this.v)
            return false;
        let q;
        let qi;
        if (job && job.bfsQ) {
            q = job.bfsQ;
            qi = job.bfsQi || 0;
        } else {
            this.level.fill(-1);
            this.level[s] = 0;
            q = [s];
            qi = 0;
            if (job) {
                job.bfsQ = q;
                job.bfsQi = 0;
            }
        }
        let steps = 0;
        while (qi < q.length) {
            if (shouldYield && (++steps & 31) === 0 && shouldYield()) {
                if (job) job.bfsQi = qi;
                return {pending: true};
            }
            const u = q[qi++];
            const list = this.edges[u];
            if (!list) continue;
            const imax = list.length;
            for (let i = 0; i < imax; i++) {
                const edge = list[i];
                if (this.level[edge.v] < 0 && edge.f < edge.c) {
                    this.level[edge.v] = this.level[u] + 1;
                    q.push(edge.v);
                }
            }
        }
        if (job) {
            job.bfsQ = null;
            job.bfsQi = 0;
        }
        return this.level[t] >= 0;
    };
    // DFS like: send flow at along path from s->t recursivly while increasing the level of the visited vertices by one
    // u vertex, f flow on path, t =Sink , c Array, c[i] saves the count of edges explored from vertex i
    this.Dfsflow = function (u, f, t, c) {
        if (u === t) // Sink reached , aboard recursion
            return f;
        let edge = null;
        let flow_till_here = 0;
        let flow_to_t = 0;
        const uEdges = this.edges[u];
        if (!uEdges) return 0;
        while (c[u] < uEdges.length) { // Visit all edges of the vertex  one after the other
            edge = uEdges[c[u]];
            if (this.level[edge.v] === this.level[u] + 1 && edge.f < edge.c) { // Edge leads to Vertex with a level one higher, and has flow left
                flow_till_here = Math.min(f, edge.c - edge.f);
                flow_to_t = this.Dfsflow(edge.v, flow_till_here, t, c);
                if (flow_to_t > 0) {
                    edge.f += flow_to_t; // Add Flow to current edge
                    this.edges[edge.v][edge.r].f -= flow_to_t; // subtract from reverse Edge -> Residual Graph neg. Flow to use backward direction of BFS/DFS
                    return flow_to_t;
                }
            }
            c[u]++;
        }
        return 0;
    };
    this.Bfsthecut = function (s, shouldYield, job) { // breadth-first-search which uses the level array to mark the vertices reachable from s
        let e_in_cut;
        let q;
        let qi;
        const resumeExtract = job && job.cutEdges && !job.cutQ;
        if (resumeExtract) {
            e_in_cut = job.cutEdges;
            q = [];
            qi = 0;
        } else if (job && job.cutQ) {
            q = job.cutQ;
            qi = job.cutQi || 0;
            e_in_cut = job.cutEdges || [];
        } else {
            e_in_cut = [];
            this.level.fill(-1);
            this.level[s] = 1;
            q = [s];
            qi = 0;
        }
        let steps = 0;
        while (qi < q.length) {
            if (shouldYield && (++steps & 31) === 0 && shouldYield()) {
                if (job) {
                    job.cutQ = q;
                    job.cutQi = qi;
                    job.cutEdges = e_in_cut;
                }
                return {pending: true};
            }
            const u = q[qi++];
            const list = this.edges[u];
            if (!list) continue;
            const imax = list.length;
            for (let i = 0; i < imax; i++) {
                const edge = list[i];
                if (edge.f < edge.c) {
                    if (this.level[edge.v] < 1) {
                        this.level[edge.v] = 1;
                        q.push(edge.v);
                    }
                }
                if (edge.f === edge.c && edge.c > 0) { // blocking edge -> could be in min cut
                    edge.u = u;
                    e_in_cut.push(edge);
                }
            }
        }
        let min_cut = job && job.cutMin || [];
        let i = job && job.cutMinI || 0;
        const imax = e_in_cut.length;
        for (; i < imax; i++) {
            if (shouldYield && (i & 31) === 0 && i !== (job && job.cutMinI || 0) && shouldYield()) {
                if (job) {
                    job.cutQ = null;
                    job.cutQi = 0;
                    job.cutEdges = e_in_cut;
                    job.cutMin = min_cut;
                    job.cutMinI = i;
                }
                return {pending: true};
            }
            if (this.level[e_in_cut[i].v] === -1) // Only edges which are blocking and lead to from s unreachable vertices are in the min cut
                min_cut.push(e_in_cut[i].u);
        }
        if (job) {
            job.cutQ = null;
            job.cutQi = 0;
            job.cutEdges = null;
            job.cutMin = null;
            job.cutMinI = 0;
        }
        return min_cut;
    };
    this.Calcmincut = function (s, t, shouldYield, job) { // calculates min-cut graph (Dinic Algorithm)
        if (s == t)
            return -1;
        let returnvalue = (job && job.flow) || 0;
        if (shouldYield && shouldYield() && !(job && job.bfsQ)) {
            return {pending: true, flow: returnvalue};
        }
        if (!this._countBuf || this._countBuf.length !== this.v + 1) this._countBuf = new Array(this.v + 1);
        let flow = 0;
        while (true) {
            // A saved edge cursor means this level graph's blocking flow is unfinished.
            let count = job && job.dfsCount;
            if (!count) {
                const reached = this.Bfs(s, t, shouldYield, job);
                if (reached && reached.pending) {
                    if (job) job.flow = returnvalue;
                    return {pending: true, flow: returnvalue};
                }
                if (reached !== true) break;
                count = this._countBuf;
                count.fill(0);
                if (job) job.dfsCount = count;
            }
            let augmented = 0;
            flow = 0;
            do {
                if (shouldYield && augmented && (augmented & 7) === 0 && shouldYield()) {
                    job.flow = returnvalue;
                    return {pending: true, flow: returnvalue};
                }
                flow = this.Dfsflow(s, Number.MAX_VALUE, t, count);
                if (flow > 0) {
                    returnvalue += flow;
                    augmented++;
                }
            } while (flow)
            if (job) {
                job.dfsCount = null;
                job.flow = returnvalue;
            }
            if (shouldYield && shouldYield()) return {pending: true, flow: returnvalue};
        }
        if (job) job.flow = returnvalue;
        return returnvalue;
    }
}

function enterMinCutUnit(unit) {
    const ps = require('planState');
    if (ps && typeof ps.enterPlannerUnit === 'function') ps.enterPlannerUnit(unit);
}

// Unfinished cuts, keyed by their inputs, so a yielded solve resumes at its saved phase.
const cutJobs = Object.create(null);

function minCutJobKey(roomname, tiles, bounds, opts) {
    const n = tiles && tiles.length || 0;
    let h = 0;
    for (let i = 0; i < n; i++) {
        const t = tiles[i];
        if (!t) continue;
        h += (t.x + 1) * 131 + (t.y + 1) * 4099;
    }
    const box = bounds.x1 + ',' + bounds.y1 + ',' + bounds.x2 + ',' + bounds.y2;
    return roomname + '|' + n + '|' + h + '|' + box + '|' + (opts && opts.sink ? 1 : 0);
}

var util_mincut = {
    // Function to create Source, Sink, Tiles arrays: takes a rectangle-Array as input for Tiles that are to Protect
    // rects have top-left/bot_right Coordinates {x1,y1,x2,y2}
    create_graph: function (roomname, rect, bounds) {
        let room_array = room_2d_array(roomname, bounds);
        let r = null;
        let j = 0;
        const jmax = rect.length;
        if (bounds.x1 >= bounds.x2 || bounds.y1 >= bounds.y2 ||
            bounds.x1 < 0 || bounds.y1 < 0 || bounds.x2 > 49 || bounds.y2 > 49)
            return console.log('ERROR: Invalid bounds', JSON.stringify(bounds));
        for (; j < jmax; j++) {
            r = rect[j];
            if (r.x1 === r.x2 || r.y1 === r.y2) {
                const edgeMin = Math.max(bounds.x1 + 1, 1);
                const edgeMax = Math.min(bounds.x2 - 1, 48);
                if (r.x1 === r.x2) {
                    if (r.x1 > edgeMin) r.x1--;
                    else if (r.x2 < edgeMax) r.x2++;
                }
                if (r.y1 === r.y2) {
                    if (r.y1 > edgeMin) r.y1--;
                    else if (r.y2 < edgeMax) r.y2++;
                }
            }
            if (r.x1 >= r.x2 || r.y1 >= r.y2) {
                return console.log('ERROR: Rectangle Nr.', j, JSON.stringify(r), 'invalid.');
            } else if (r.x1 < bounds.x1 || r.x2 > bounds.x2 || r.y1 < bounds.y1 || r.y2 > bounds.y2) {
                return console.log('ERROR: Rectangle Nr.', j, JSON.stringify(r), 'out of bounds:', JSON.stringify(bounds));
            }

            let x = r.x1;
            const maxx = r.x2 + 1;
            let y = r.y1;
            const maxy = r.y2 + 1;
            for (; x < maxx; x++) {
                y = r.y1;
                for (; y < maxy; y++) {
                    if (x === r.x1 || x === r.x2 || y === r.y1 || y === r.y2) {
                        if (room_array[x][y] === NORMAL)
                            room_array[x][y] = PROTECTED;
                    } else
                        room_array[x][y] = UNWALKABLE;
                }
            }

        }
        if (1 > 2) {
            let visual = new RoomVisual(roomname);
            let x = 0;
            let y = 0;
            const max = 50;
            for (; x < max; x++) {
                y = 0;
                for (; y < max; y++) {
                    if (room_array[x][y] === UNWALKABLE)
                        visual.circle(x, y, {radius: 0.5, fill: '#111166', opacity: 0.3});
                    else if (room_array[x][y] === NORMAL)
                        visual.circle(x, y, {radius: 0.5, fill: '#e8e863', opacity: 0.3});
                    else if (room_array[x][y] === PROTECTED)
                        visual.circle(x, y, {radius: 0.5, fill: '#75e863', opacity: 0.3});
                    else if (room_array[x][y] === TO_EXIT)
                        visual.circle(x, y, {radius: 0.5, fill: '#b063e8', opacity: 0.3});
                }
            }
        }
        return util_mincut._build_graph(room_array);
    },
    /**
     * noCut (optional Uint8Array[2500], index y*50+x): walkable tiles that
     * must not hold the barrier. They still carry flow, but their in->out
     * edge is infinite so the solver has to cut somewhere else.
     */
    _build_graph: function (room_array, noCut, resume) {
        let g = (resume && resume.graph) || new Graph(2 * 50 * 50 + 2);
        let infini = Number.MAX_VALUE;
        let surr = [[0, -1], [-1, -1], [-1, 0], [-1, 1], [0, 1], [1, 1], [1, 0], [1, -1]];
        let source = 2 * 50 * 50;
        let sink = 2 * 50 * 50 + 1;
        let top = 0;
        let bot = 0;
        let dx = 0;
        let dy = 0;
        let x = resume && resume.x != null ? resume.x : 1;
        const max = 49;
        let y = resume && resume.y != null ? resume.y : 1;
        const shouldYield = resume && resume.shouldYield;
        if (resume) resume.pending = false;
        if (shouldYield && !(resume && resume.x != null) && shouldYield()) {
            resume.graph = g;
            resume.x = x;
            resume.y = y;
            resume.pending = true;
            return resume;
        }
        for (; x < max; x++) {
            for (; y < max; y++) {
                if (shouldYield && shouldYield()) {
                    resume.graph = g;
                    resume.x = x;
                    resume.y = y;
                    resume.pending = true;
                    return resume;
                }
                top = y * 50 + x;
                bot = top + 2500;
                const cap = noCut && noCut[top] ? infini : 1;
                if (room_array[x][y] === NORMAL) {
                    g.New_edge(top, bot, cap);
                    for (let i = 0; i < 8; i++) {
                        dx = x + surr[i][0];
                        dy = y + surr[i][1];
                        if (room_array[dx][dy] === NORMAL || room_array[dx][dy] === TO_EXIT)
                            g.New_edge(bot, dy * 50 + dx, infini);
                    }
                } else if (room_array[x][y] === PROTECTED) {
                    g.New_edge(source, top, infini);
                    g.New_edge(top, bot, cap);
                    for (let i = 0; i < 8; i++) {
                        dx = x + surr[i][0];
                        dy = y + surr[i][1];
                        if (room_array[dx][dy] === NORMAL || room_array[dx][dy] === TO_EXIT)
                            g.New_edge(bot, dy * 50 + dx, infini);
                    }
                } else if (room_array[x][y] === TO_EXIT) {
                    g.New_edge(top, sink, infini);
                }
            }
            y = 1;
        }
        if (resume) {
            resume.pending = false;
            resume.graph = g;
            resume.x = max;
        }
        return g;
    },
    /**
     * Protect a tile set (not a rectangle). Seeds are unwalkable so the cut
     * cannot sit on the bunker; walkable 8-neighbors are the source ring.
     * Whole-room min-cut then sits at terrain chokes, not a box around the hub.
     */
    create_graph_from_tiles: function (roomname, tiles, bounds, opts) {
        bounds = bounds || {x1: 0, y1: 0, x2: 49, y2: 49};
        if (bounds.x1 >= bounds.x2 || bounds.y1 >= bounds.y2 ||
            bounds.x1 < 0 || bounds.y1 < 0 || bounds.x2 > 49 || bounds.y2 > 49) {
            return undefined;
        }
        const resume = opts && opts._resume;
        const shouldYield = (opts && opts.shouldYield) || (resume && resume.shouldYield);
        if (resume && opts && opts.shouldYield) resume.shouldYield = opts.shouldYield;

        let room_array;
        if (resume && (resume.setupDone || resume.terrainDone) && resume.room_array) {
            room_array = resume.room_array;
        } else {
            const built = room_2d_array(roomname, bounds, resume);
            if (resume && resume.pending) return resume;
            room_array = (resume && resume.room_array) || built;
            if (resume) resume.terrainDone = true;
        }

        if (!resume || !resume.setupDone) {
            if (!resume || !resume.sinkDone) {
                if (opts && typeof opts.sink === 'function') {
                    const x0 = resume && resume.sx != null ? resume.sx : 1;
                    for (let x = x0; x < 49; x++) {
                        if (shouldYield && shouldYield()) {
                            resume.sx = x;
                            resume.room_array = room_array;
                            resume.pending = true;
                            return resume;
                        }
                        if (!room_array[x]) continue;
                        for (let y = 1; y < 49; y++) {
                            if (room_array[x][y] === NORMAL && opts.sink(x, y)) room_array[x][y] = TO_EXIT;
                        }
                    }
                    if (resume) resume.sx = null;
                }
                if (resume) resume.sinkDone = true;
            }
            if (!resume || !resume.protectDone) {
                const list = tiles || [];
                const surr = [[0, -1], [-1, -1], [-1, 0], [-1, 1], [0, 1], [1, 1], [1, 0], [1, -1]];
                for (let i = 0; i < list.length; i++) {
                    const t = list[i];
                    if (!t || t.x < 0 || t.x > 49 || t.y < 0 || t.y > 49) continue;
                    if (!room_array[t.x]) continue;
                    const cell = room_array[t.x][t.y];
                    if (cell === EXIT || cell === UNWALKABLE) continue;
                    if (cell !== TO_EXIT) room_array[t.x][t.y] = UNWALKABLE;
                }
                for (let i = 0; i < list.length; i++) {
                    const t = list[i];
                    if (!t) continue;
                    for (let k = 0; k < 8; k++) {
                        const x = t.x + surr[k][0];
                        const y = t.y + surr[k][1];
                        if (x < 1 || x > 48 || y < 1 || y > 48) continue;
                        if (room_array[x] && room_array[x][y] === NORMAL) room_array[x][y] = PROTECTED;
                    }
                }
                if (resume) resume.protectDone = true;
                if (shouldYield && shouldYield()) {
                    resume.room_array = room_array;
                    resume.pending = true;
                    return resume;
                }
            }
            let noCut = (resume && resume.noCut) || null;
            if (opts && typeof opts.noCut === 'function') {
                if (!noCut) noCut = new Uint8Array(2500);
                const x0 = resume && resume.nx != null ? resume.nx : 1;
                for (let x = x0; x < 49; x++) {
                    if (shouldYield && shouldYield()) {
                        resume.nx = x;
                        resume.noCut = noCut;
                        resume.room_array = room_array;
                        resume.pending = true;
                        return resume;
                    }
                    if (!room_array[x]) continue;
                    for (let y = 1; y < 49; y++) {
                        const c = room_array[x][y];
                        if ((c === NORMAL || c === PROTECTED) && opts.noCut(x, y)) noCut[y * 50 + x] = 1;
                    }
                }
                if (resume) resume.nx = null;
            }
            if (resume) {
                resume.setupDone = true;
                resume.room_array = room_array;
                resume.noCut = noCut;
            }
        }
        const noCut = resume && resume.noCut;
        return util_mincut._build_graph(room_array, noCut, resume);
    },
    delete_tiles_to_dead_ends: function (roomname, cut_tiles_array) {
        let room_array = room_2d_array(roomname);
        for (let i = cut_tiles_array.length - 1; i >= 0; i--) {
            room_array[cut_tiles_array[i].x][cut_tiles_array[i].y] = UNWALKABLE;
        }
        let unvisited_pos = [];
        let y = 0;
        const max = 49;
        for (; y < max; y++) {
            if (room_array[1][y] === TO_EXIT) unvisited_pos.push(50 * y + 1)
            if (room_array[48][y] === TO_EXIT) unvisited_pos.push(50 * y + 48)
        }
        let x = 0;
        for (; x < max; x++) {
            if (room_array[x][1] === TO_EXIT) unvisited_pos.push(50 + x)
            if (room_array[x][48] === TO_EXIT) unvisited_pos.push(2400 + x) // 50*48=2400
        }
        let surr = [[0, -1], [-1, -1], [-1, 0], [-1, 1], [0, 1], [1, 1], [1, 0], [1, -1]];
        let index, dx, dy;
        while (unvisited_pos.length > 0) {
            index = unvisited_pos.pop();
            x = index % 50;
            y = Math.floor(index / 50);
            for (let i = 0; i < 8; i++) {
                dx = x + surr[i][0];
                dy = y + surr[i][1];
                if (room_array[dx][dy] === NORMAL) {
                    unvisited_pos.push(50 * dy + dx);
                    room_array[dx][dy] = TO_EXIT;
                }
            }
        }
        let leads_to_exit = false;
        for (let i = cut_tiles_array.length - 1; i >= 0; i--) {
            leads_to_exit = false;
            x = cut_tiles_array[i].x;
            y = cut_tiles_array[i].y;
            for (let k = 0; k < 8; k++) {
                dx = x + surr[k][0];
                dy = y + surr[k][1];
                if (dx < 0 || dx > 49 || dy < 0 || dy > 49) continue;
                if (room_array[dx][dy] === TO_EXIT) {
                    leads_to_exit = true;
                }
            }
            if (!leads_to_exit) {
                cut_tiles_array.splice(i, 1);
            }
        }
    },
    GetCutTiles: function (roomname, rect, bounds = {
        x1: 0,
        y1: 0,
        x2: 49,
        y2: 49
    }, verbose = false, visualize = false) {
        let graph = util_mincut.create_graph(roomname, rect, bounds);
        if (!graph) return undefined;
        let source = 2 * 50 * 50;
        let sink = 2 * 50 * 50 + 1;
        let count = graph.Calcmincut(source, sink);
        if (verbose) console.log('NUmber of Tiles in Cut:', count);
        let positions = [];
        if (count > 0) {
            let cut_edges = graph.Bfsthecut(source);
            let u, x, y;
            let i = 0;
            const imax = cut_edges.length;
            const seen = new Set();
            for (; i < imax; i++) {
                u = cut_edges[i];
                if (u >= 2500) u -= 2500;
                x = u % 50;
                y = Math.floor(u / 50);
                if (y >= 50) y -= 50;
                const key = x + ',' + y;
                if (seen.has(key)) continue;
                seen.add(key);
                positions.push({"x": x, "y": y});
            }
        }
        let whole_room = (bounds.x1 === 0 && bounds.y1 === 0 && bounds.x2 === 49 && bounds.y2 === 49);
        if (positions.length > 0 && !whole_room)
            util_mincut.delete_tiles_to_dead_ends(roomname, positions);
        if (visualize && positions.length > 0) {
            let visual = new RoomVisual(roomname);
            for (let i = positions.length - 1; i >= 0; i--) {
                visual.circle(positions[i].x, positions[i].y, {radius: 0.5, fill: '#ff7722', opacity: 0.9});
            }
        }
        return positions;
    },
    GetCutTilesFromTiles: function (roomname, tiles, bounds = {
        x1: 0,
        y1: 0,
        x2: 49,
        y2: 49
    }, opts) {
        opts = opts || {};
        const shouldYield = typeof opts.shouldYield === 'function' ? opts.shouldYield : null;
        const fp = minCutJobKey(roomname, tiles, bounds, opts);
        let job = shouldYield ? cutJobs[fp] : null;
        if (!job) {
            job = {phase: 'setup', x: 1, y: 1, shouldYield: shouldYield};
            if (shouldYield) cutJobs[fp] = job;
        } else {
            job.shouldYield = shouldYield;
        }

        // Hard cap includes setup: getUsed at job entry, before terrain/graph alloc.
        if (shouldYield && shouldYield()) {
            return {pending: true};
        }

        enterMinCutUnit(job.phase === 'cut' ? 'mincut.cut' : job.phase === 'flow' ? 'mincut.flow' : 'mincut.terrain');

        if (job.phase !== 'flow' && job.phase !== 'cut') {
            const graph = util_mincut.create_graph_from_tiles(roomname, tiles, bounds,
                Object.assign({}, opts, {_resume: job, shouldYield: shouldYield}));
            if (job.pending || (graph && graph.pending)) return {pending: true};
            if (!graph) {
                if (shouldYield) delete cutJobs[fp];
                return undefined;
            }
            job.graph = graph;
            job.phase = 'flow';
            enterMinCutUnit('mincut.flow');
            if (shouldYield && shouldYield()) return {pending: true};
        }

        const graph = job.graph;
        if (!graph) return undefined;
        let source = 2 * 50 * 50;
        let sink = 2 * 50 * 50 + 1;
        if (job.phase !== 'cut') {
            enterMinCutUnit('mincut.flow');
            let count = graph.Calcmincut(source, sink, shouldYield, job);
            if (count && count.pending) return {pending: true};
            job.flowCount = count;
            job.phase = 'cut';
            if (shouldYield && shouldYield()) return {pending: true};
        }
        const count = job.flowCount;
        // Only uncuttable tiles between a seed and an exit: no finite cut.
        // Report failure so the caller uses its fallback, not a holed ring.
        if (count >= 2500) {
            if (shouldYield) delete cutJobs[fp];
            return undefined;
        }
        let positions = job.positions;
        if (!positions) {
            enterMinCutUnit('mincut.cut');
            let cut_edges = graph.Bfsthecut(source, shouldYield, job);
            if (cut_edges && cut_edges.pending) return {pending: true};
            positions = [];
            if (count > 0) {
                let u, x, y;
                let i = 0;
                const imax = cut_edges.length;
                const seen = new Set();
                for (; i < imax; i++) {
                    u = cut_edges[i];
                    if (u >= 2500) u -= 2500;
                    x = u % 50;
                    y = Math.floor(u / 50);
                    if (y >= 50) y -= 50;
                    const key = x + ',' + y;
                    if (seen.has(key)) continue;
                    seen.add(key);
                    positions.push({"x": x, "y": y});
                }
            }
            job.positions = positions;
        }
        if (shouldYield) delete cutJobs[fp];
        // Live ticks skip dead-end trim: that pass rebuilds a 50x50 terrain grid
        // with no yield and was the 20+ CPU tail after a finished flow.
        // construction-direct (Memory.constructionCheck) still trims.
        const liveSlice = shouldYield && !(typeof Memory !== 'undefined' && Memory.constructionCheck);
        if (positions.length > 0 && !liveSlice) {
            util_mincut.delete_tiles_to_dead_ends(roomname, positions);
        }
        return positions;
    },
    resetCutJobs: function () {
        for (const k in cutJobs) delete cutJobs[k];
        for (const k in terrainCache) delete terrainCache[k];
    },
    // Example function: demonstrates how to get a min cut with 2 rectangles, which define a "to protect" area
    test: function (roomname) {
        let cpu = Game.cpu.getUsed();
        let rect_array = [];
        rect_array.push({x1: 20, y1: 6, x2: 28, y2: 27});
        rect_array.push({x1: 29, y1: 13, x2: 34, y2: 16});
        let bounds = {x1: 0, y1: 0, x2: 49, y2: 49};
        let positions = util_mincut.GetCutTiles(roomname, rect_array, bounds);
        console.log('Positions returned', positions.length);
        cpu = Game.cpu.getUsed() - cpu;
        console.log('Needed', cpu, ' cpu time');
        return 'Finished';
    },

}

module.exports = util_mincut;
