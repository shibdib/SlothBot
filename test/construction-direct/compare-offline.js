const fs = require('fs');
const path = require('path');

const RELATIVE_CPU = 1.5;
const ABSOLUTE_CPU = 5000;
const RAMPART_FLAG = 1.5;
const RELATIVE_MAX_TICK = 1.5;

function loadSuite(dir, label) {
    const layDir = path.join(dir, 'layouts');
    const rows = fs.readdirSync(layDir).filter((f) => f.endsWith('.json')).sort()
        .map((f) => JSON.parse(fs.readFileSync(path.join(layDir, f), 'utf8')));
    let meta = {sha: label};
    const md = path.join(dir, 'DIRECT.md');
    if (fs.existsSync(md)) {
        const text = fs.readFileSync(md, 'utf8');
        const m = text.match(/- sha: ([^\n]+)/);
        if (m) meta.sha = m[1].trim();
    }
    return {label, rows, meta, outDir: dir};
}

function cpuMsOf(row) {
    // Planner-only sum (process.cpuUsage around each buildRoom). Do not prefer
    // checks.cpu.metrics.replanMs: scoreResult still stores maxUsed under that key.
    if (row && typeof row.cpuMs === 'number') return row.cpuMs;
    const c = (row.checks || []).find((x) => x.name === 'cpu');
    if (c && c.metrics && typeof c.metrics.planMs === 'number') return c.metrics.planMs;
    if (c && c.metrics && typeof c.metrics.replanMs === 'number') return c.metrics.replanMs;
    return null;
}

function maxTickOf(row) {
    if (!row) return null;
    if (typeof row.maxTickCpu === 'number') return row.maxTickCpu;
    const c = (row.checks || []).find((x) => x.name === 'cpu' || x.name === 'cpu-max-tick');
    if (c && c.metrics && typeof c.metrics.maxTickCpu === 'number') return c.metrics.maxTickCpu;
    if (row.cpuProbe && typeof row.cpuProbe.maxTickCpu === 'number') return row.cpuProbe.maxTickCpu;
    return null;
}

function setNamedCheck(row, name, reason, extraMetrics) {
    let c = (row.checks || []).find((x) => x.name === name);
    if (!c) {
        c = {name, ok: true, failures: [], metrics: {}};
        row.checks = (row.checks || []).concat([c]);
    }
    c.metrics = Object.assign({}, c.metrics || {}, extraMetrics || {});
    if (name === 'cpu') {
        c.failures = (c.failures || []).filter((f) => /timed out/i.test((f && f.reason) || ''));
    } else {
        c.failures = [];
    }
    if (reason) c.failures.push({reason, x: null, y: null});
    c.ok = c.failures.length === 0;
    row.ok = (row.checks || []).every((x) => x.ok);
    row.failureCount = (row.checks || []).reduce((n, x) => n + ((x.failures && x.failures.length) || 0), 0);
}

function applyRelativeCpu(results) {
    if (!results || !results.length) return;
    const baseBy = {};
    for (const r of results[0].rows) baseBy[r.layoutId] = r;
    for (const r of results[0].rows) {
        const ms = cpuMsOf(r);
        const mt = maxTickOf(r);
        setNamedCheck(r, 'cpu', null, {replanMs: ms, baselineMs: ms, vsBaseline: 1, maxTickCpu: mt, baselineMaxTickCpu: mt, maxTickVsBaseline: 1});
        setNamedCheck(r, 'cpu-max-tick', null, {maxTickCpu: mt, baselineMaxTickCpu: mt, vsBaseline: 1, relativeLimit: RELATIVE_MAX_TICK});
    }
    for (let i = 1; i < results.length; i++) {
        for (const r of results[i].rows) {
            const baseRow = baseBy[r.layoutId];
            const prMs = cpuMsOf(r);
            const baseMs = baseRow ? cpuMsOf(baseRow) : null;
            const ratio = (typeof prMs === 'number' && typeof baseMs === 'number' && baseMs > 0) ? prMs / baseMs : null;
            const prTick = maxTickOf(r);
            const baseTick = baseRow ? maxTickOf(baseRow) : null;
            const tickRatio = (typeof prTick === 'number' && typeof baseTick === 'number' && baseTick > 0) ? prTick / baseTick : null;
            const metrics = {
                replanMs: prMs, baselineMs: baseMs, vsBaseline: ratio,
                relativeLimit: RELATIVE_CPU, absoluteFailAt: ABSOLUTE_CPU,
                maxTickCpu: prTick, baselineMaxTickCpu: baseTick, maxTickVsBaseline: tickRatio
            };
            let reason = null;
            // Absolute 5000 ms cap applies only when the baseline room itself is under the cap.
            // If the baseline is already >= 5000 ms, score on the 1.5x ratio alone.
            if (typeof prMs === 'number' && prMs >= ABSOLUTE_CPU && (typeof baseMs !== 'number' || baseMs < ABSOLUTE_CPU)) {
                reason = `replan CPU ${prMs.toFixed(1)} ms exceeds the ${ABSOLUTE_CPU} ms absolute cap (baseline ${baseMs != null ? baseMs.toFixed(1) : 'n/a'} ms)`;
            } else if (typeof prMs === 'number' && typeof baseMs === 'number' && prMs > RELATIVE_CPU * baseMs) {
                reason = `replan CPU ${prMs.toFixed(1)} ms is ${ratio.toFixed(2)}x baseline ${baseMs.toFixed(1)} ms (fail >${RELATIVE_CPU}x)`;
            }
            setNamedCheck(r, 'cpu', reason, metrics);
            let tickReason = null;
            if (typeof prTick === 'number' && typeof baseTick === 'number' && prTick > RELATIVE_MAX_TICK * baseTick) {
                tickReason = `max-tick CPU ${prTick.toFixed(1)} ms is ${tickRatio.toFixed(2)}x baseline ${baseTick.toFixed(1)} ms (fail >${RELATIVE_MAX_TICK}x)`;
            }
            setNamedCheck(r, 'cpu-max-tick', tickReason, {
                maxTickCpu: prTick, baselineMaxTickCpu: baseTick, vsBaseline: tickRatio, relativeLimit: RELATIVE_MAX_TICK
            });
        }
    }
}

function failCoords(check) {
    return ((check && check.failures) || []).map((f) => {
        const at = (f.x != null) ? ` @ ${f.x},${f.y}` : '';
        return (f.reason || f.message || String(f)) + at;
    });
}

function countOf(row, key) {
    const counts = row.counts || {};
    if (typeof counts[key] === 'number') return counts[key];
    const alias = key === 'constructedWall' ? 'wall' : key;
    if (typeof counts[alias] === 'number') return counts[alias];
    const objs = row.objects || [];
    return objs.filter((o) => o && (o.type === key || o.structureType === key || o.type === alias)).length;
}

function profileOf(row) {
    if (!row) return null;
    if (row.profile && typeof row.profile === 'object') return row.profile;
    if (row.report && row.report.profile && typeof row.report.profile === 'object') return row.report.profile;
    if (row.lastReport && row.lastReport.profile && typeof row.lastReport.profile === 'object') return row.lastReport.profile;
    return null;
}

function compareSuites(results, outDir) {
    fs.mkdirSync(outDir, {recursive: true});
    const labels = results.map((s) => s.label);
    const byId = {};
    for (const s of results) {
        for (const r of s.rows) {
            byId[r.layoutId] = byId[r.layoutId] || {};
            byId[r.layoutId][s.label] = r;
        }
    }
    const checkNames = [];
    for (const s of results) for (const r of s.rows) for (const c of r.checks || []) if (!checkNames.includes(c.name)) checkNames.push(c.name);
    const layoutIds = Object.keys(byId).sort();
    const md = [];
    const regressions = {};
    const worse = {};
    md.push('# Baseline vs PR comparison (direct planner, fresh process per layout)');
    md.push('');
    md.push('Labels: ' + results.map((s) => `${s.label} (${(s.meta.sha || '').split('\n')[0]})`).join(' | '));
    md.push('');
    md.push('CPU total is planner-only cpuMs (sum of process.cpuUsage around each planner.buildRoom). Max-tick is the heaviest single planner invocation (maxTickCpu). PR fails the cpu check if total is >1.5x baseline, or >=5000 ms when the baseline room itself is under 5000 ms. PR fails the cpu-max-tick check if maxTickCpu is >1.5x baseline.');
    md.push('');
    md.push('| Layout | ' + labels.map((l) => l + ' result').join(' | ') + ' | ' + labels.map((l) => l + ' fails').join(' | ') + ' | Delta vs baseline |');
    md.push('|---| ' + labels.map(() => '---').join(' | ') + ' | ' + labels.map(() => '---:').join(' | ') + ' | --- |');
    for (const id of layoutIds) {
        const rec = byId[id];
        const resultsCells = labels.map((l) => rec[l] ? (rec[l].ok ? 'PASS' : 'FAIL') : '-');
        const failCells = labels.map((l) => rec[l] ? String(rec[l].failureCount || 0) : '-');
        const deltas = [];
        for (let i = 1; i < labels.length; i++) {
            const base = rec[labels[0]];
            const cur = rec[labels[i]];
            if (!base || !cur) { deltas.push(labels[i] + ': missing'); continue; }
            const parts = [];
            if (base.ok && !cur.ok) parts.push('REGRESSED');
            else if (!base.ok && cur.ok) parts.push('FIXED');
            else if (!base.ok && !cur.ok) parts.push('still failing');
            else parts.push('same pass');
            const baseBy = {};
            for (const c of base.checks || []) baseBy[c.name] = c;
            for (const c of cur.checks || []) {
                const b = baseBy[c.name];
                if (!c.ok && (!b || b.ok)) parts.push(c.name + ' new fail');
            }
            deltas.push(labels[i] + ': ' + parts.join('; '));
        }
        md.push(`| ${id} | ${resultsCells.join(' | ')} | ${failCells.join(' | ')} | ${deltas.join(' / ')} |`);
    }
    md.push('');
    md.push('## Check pass counts');
    md.push('');
    md.push('| Check | ' + labels.join(' | ') + ' |');
    md.push('|---| ' + labels.map(() => '---:').join(' | ') + ' |');
    for (const name of checkNames) {
        const cells = results.map((s) => {
            const n = s.rows.filter((r) => (r.checks || []).some((c) => c.name === name && c.ok)).length;
            return `${n}/${s.rows.length}`;
        });
        md.push(`| ${name} | ${cells.join(' | ')} |`);
    }
    md.push('');
    md.push('## Replan CPU total (planner-only ms; PR fails if >1.5x baseline, or >=5000 ms only when baseline is under 5000 ms)');
    md.push('');
    md.push('| Layout | ' + labels.map((l) => l + ' ms').join(' | ') + ' | ' + labels.slice(1).map((l) => l + ' vs base').join(' | ') + ' |');
    md.push('|---| ' + labels.map(() => '---:').join(' | ') + ' | ' + labels.slice(1).map(() => '---:').join(' | ') + ' |');
    const cpuFlags = {};
    for (const id of layoutIds) {
        const rec = byId[id];
        const msCells = labels.map((l) => {
            const ms = rec[l] ? cpuMsOf(rec[l]) : null;
            return ms == null ? '-' : ms.toFixed(1);
        });
        const ratioCells = labels.slice(1).map((l) => {
            const cur = rec[l];
            const c = cur && (cur.checks || []).find((x) => x.name === 'cpu');
            const ratio = c && c.metrics && c.metrics.vsBaseline;
            if (typeof ratio !== 'number') return '-';
            const flag = (!c.ok) ? ' FAIL' : '';
            if (flag) {
                cpuFlags[l] = cpuFlags[l] || [];
                cpuFlags[l].push({id, prMs: cpuMsOf(cur), baseMs: rec[labels[0]] ? cpuMsOf(rec[labels[0]]) : null, ratio});
            }
            return ratio.toFixed(2) + 'x' + flag;
        });
        md.push(`| ${id} | ${msCells.join(' | ')} | ${ratioCells.join(' | ')} |`);
    }
    md.push('');
    md.push('### Rooms with PR CPU total >1.5x baseline, or >=5000 ms when baseline is under 5000 ms');
    md.push('');
    for (let i = 1; i < labels.length; i++) {
        const list = cpuFlags[labels[i]] || [];
        md.push('#### ' + labels[i]);
        if (!list.length) md.push('_none_');
        else {
            for (const f of list) {
                const baseTxt = f.baseMs == null ? 'n/a' : f.baseMs.toFixed(1);
                const ratioTxt = typeof f.ratio === 'number' ? f.ratio.toFixed(2) + 'x' : 'n/a';
                md.push(`- ${f.id}: ${f.prMs.toFixed(1)} ms vs baseline ${baseTxt} (${ratioTxt})`);
            }
        }
        md.push('');
    }

    md.push('## Max-tick CPU (heaviest single planner.buildRoom; PR fails if >1.5x baseline)');
    md.push('');
    md.push('| Layout | ' + labels.map((l) => l + ' maxTick').join(' | ') + ' | ' + labels.slice(1).map((l) => l + ' vs base').join(' | ') + ' |');
    md.push('|---| ' + labels.map(() => '---:').join(' | ') + ' | ' + labels.slice(1).map(() => '---:').join(' | ') + ' |');
    const tickFlags = {};
    for (const id of layoutIds) {
        const rec = byId[id];
        const msCells = labels.map((l) => {
            const ms = rec[l] ? maxTickOf(rec[l]) : null;
            return ms == null ? '-' : ms.toFixed(1);
        });
        const ratioCells = labels.slice(1).map((l) => {
            const cur = rec[l];
            const c = cur && (cur.checks || []).find((x) => x.name === 'cpu-max-tick');
            const ratio = c && c.metrics && c.metrics.vsBaseline;
            if (typeof ratio !== 'number') return '-';
            const flag = (!c.ok) ? ' FAIL' : '';
            if (flag) {
                tickFlags[l] = tickFlags[l] || [];
                tickFlags[l].push({id, prTick: maxTickOf(cur), baseTick: rec[labels[0]] ? maxTickOf(rec[labels[0]]) : null, ratio});
            }
            return ratio.toFixed(2) + 'x' + flag;
        });
        md.push(`| ${id} | ${msCells.join(' | ')} | ${ratioCells.join(' | ')} |`);
    }
    md.push('');
    md.push('### Rooms with PR max-tick CPU >1.5x baseline');
    md.push('');
    for (let i = 1; i < labels.length; i++) {
        const list = tickFlags[labels[i]] || [];
        md.push('#### ' + labels[i]);
        if (!list.length) md.push('_none_');
        else {
            for (const f of list) {
                const baseTxt = f.baseTick == null ? 'n/a' : f.baseTick.toFixed(1);
                const ratioTxt = typeof f.ratio === 'number' ? f.ratio.toFixed(2) + 'x' : 'n/a';
                md.push(`- ${f.id}: ${f.prTick.toFixed(1)} ms vs baseline ${baseTxt} (${ratioTxt})`);
            }
        }
        md.push('');
    }

    md.push('## Rampart and wall counts (repair energy; ring seals can be much larger)');
    md.push('');
    md.push('Walls are `constructedWall`. A room is flagged when a PR uses more than 1.5x baseline ramparts.');
    md.push('');
    const sealHeader = ['Layout', labels[0] + ' ramparts', labels[0] + ' walls'];
    for (let i = 1; i < labels.length; i++) {
        sealHeader.push(labels[i] + ' ramparts', labels[i] + ' walls', labels[i] + ' rampart vs base');
    }
    md.push('| ' + sealHeader.join(' | ') + ' |');
    md.push('|' + sealHeader.map(() => '---:').join('|') + '|');
    const flags = {};
    for (const id of layoutIds) {
        const rec = byId[id];
        const baseR = rec[labels[0]] ? countOf(rec[labels[0]], 'rampart') : null;
        const baseW = rec[labels[0]] ? countOf(rec[labels[0]], 'constructedWall') : null;
        const cells = [id, baseR == null ? '-' : String(baseR), baseW == null ? '-' : String(baseW)];
        for (let i = 1; i < labels.length; i++) {
            const cur = rec[labels[i]];
            const r = cur ? countOf(cur, 'rampart') : null;
            const w = cur ? countOf(cur, 'constructedWall') : null;
            const ratio = (typeof r === 'number' && typeof baseR === 'number' && baseR > 0) ? r / baseR : (typeof r === 'number' && baseR === 0 && r > 0 ? Infinity : null);
            const over = typeof ratio === 'number' && ratio > RAMPART_FLAG;
            const ratioTxt = ratio == null ? '-' : (ratio === Infinity ? 'inf' : ratio.toFixed(2) + 'x') + (over ? ' FLAG' : '');
            cells.push(r == null ? '-' : String(r), w == null ? '-' : String(w), ratioTxt);
            if (over) {
                flags[labels[i]] = flags[labels[i]] || [];
                flags[labels[i]].push({id, baseR, r, ratio, baseW, w});
            }
        }
        md.push('| ' + cells.join(' | ') + ' |');
    }
    md.push('');
    md.push('### Rooms with PR ramparts >1.5x baseline');
    md.push('');
    for (let i = 1; i < labels.length; i++) {
        const list = flags[labels[i]] || [];
        md.push('#### ' + labels[i]);
        if (!list.length) md.push('_none_');
        else {
            for (const f of list) {
                md.push(`- ${f.id}: ${f.r} ramparts vs baseline ${f.baseR} (${f.ratio.toFixed(2)}x); walls ${f.w} vs baseline ${f.baseW}`);
            }
        }
        md.push('');
    }

    function resolveProfileRec(byId, id) {
        if (byId[id]) return {id: id, rec: byId[id]};
        if (byId['shard0-' + id]) return {id: 'shard0-' + id, rec: byId['shard0-' + id]};
        const k = Object.keys(byId).find((x) => x === id || x.endsWith('-' + id));
        return k ? {id: k, rec: byId[k]} : {id: id, rec: null};
    }
    const profileRooms = ['W4N1', 'E4S2', 'E8N1', 'E12S5'];
    const keys = ['search', 'ops', 'minCut', 'flood'];
    md.push('## Planner profile (search, ops, minCut, flood) on W4N1, E4S2, E8N1, E12S5');
    md.push('');
    md.push('Values come from report.profile (last planner tick). A dash means that suite did not emit the key.');
    md.push('');
    md.push('| Room | key | ' + labels.join(' | ') + ' |');
    md.push('|---|---| ' + labels.map(() => '---:').join(' | ') + ' |');
    for (const id of profileRooms) {
        const resolved = resolveProfileRec(byId, id);
        const rec = resolved.rec;
        if (!rec) {
            md.push(`| ${id} | (missing layout) | ${labels.map(() => '-').join(' | ')} |`);
            continue;
        }
        for (const k of keys) {
            const cells = labels.map((l) => {
                const prof = profileOf(rec[l]);
                if (!prof || !Object.prototype.hasOwnProperty.call(prof, k) || prof[k] == null) return '-';
                return String(prof[k]);
            });
            md.push(`| ${id} | ${k} | ${cells.join(' | ')} |`);
        }
    }
    md.push('');

    md.push('## Regressions (baseline pass -> PR fail)');
    md.push('');
    for (let i = 1; i < labels.length; i++) {
        const lab = labels[i];
        md.push('### ' + lab);
        md.push('');
        const lines = [];
        const worseLines = [];
        for (const id of layoutIds) {
            const base = byId[id][labels[0]];
            const cur = byId[id][lab];
            if (!base || !cur) continue;
            const baseBy = {};
            for (const c of base.checks || []) baseBy[c.name] = c;
            for (const c of cur.checks || []) {
                const b = baseBy[c.name];
                if (!c.ok && (!b || b.ok)) {
                    for (const msg of failCoords(c)) lines.push(`- ${id} ${c.name}: ${msg}`);
                    if (!(failCoords(c).length)) lines.push(`- ${id} ${c.name}`);
                } else if (!c.ok && b && !b.ok) {
                    const baseN = (b.failures || []).length;
                    const curN = (c.failures || []).length;
                    if (curN > baseN) {
                        const extra = failCoords(c).filter((m) => !failCoords(b).includes(m));
                        worseLines.push(`- ${id} ${c.name}: baseline ${baseN} fail(s) -> PR ${curN}` + (extra.length ? ' extra: ' + extra.join(' | ') : ''));
                    }
                }
            }
        }
        regressions[lab] = lines;
        worse[lab] = worseLines;
        if (!lines.length) md.push('_none_');
        else md.push(lines.join('\n'));
        md.push('');
        md.push('Worse on a check the baseline already fails:');
        md.push('');
        if (!worseLines.length) md.push('_none_');
        else md.push(worseLines.join('\n'));
        md.push('');
    }

    const text = md.join('\n');
    fs.writeFileSync(path.join(outDir, 'COMPARE.md'), text);
    fs.writeFileSync(path.join(outDir, 'COMPARE.txt'), text);
    let regTxt = '';
    for (let i = 1; i < labels.length; i++) {
        const lab = labels[i];
        regTxt += `===== ${lab} REGRESSIONS (baseline pass -> PR fail) =====\n`;
        regTxt += ((regressions[lab] || []).join('\n') || '_none_') + '\n\n';
        regTxt += `===== ${lab} WORSE (baseline already fails) =====\n`;
        regTxt += ((worse[lab] || []).join('\n') || '_none_') + '\n\n';
        const cf = cpuFlags[lab] || [];
        regTxt += `===== ${lab} CPU TOTAL >1.5x baseline, or >=5000 ms when baseline is under 5000 ms =====\n`;
        if (!cf.length) regTxt += '_none_\n\n';
        else {
            for (const f of cf) {
                const baseTxt = f.baseMs == null ? 'n/a' : f.baseMs.toFixed(1);
                const ratioTxt = typeof f.ratio === 'number' ? f.ratio.toFixed(2) + 'x' : 'n/a';
                regTxt += `- ${f.id}: ${f.prMs.toFixed(1)} ms vs baseline ${baseTxt} (${ratioTxt})\n`;
            }
            regTxt += '\n';
        }
        const tf = tickFlags[lab] || [];
        regTxt += `===== ${lab} MAX-TICK CPU >1.5x baseline =====\n`;
        if (!tf.length) regTxt += '_none_\n\n';
        else {
            for (const f of tf) {
                const baseTxt = f.baseTick == null ? 'n/a' : f.baseTick.toFixed(1);
                const ratioTxt = typeof f.ratio === 'number' ? f.ratio.toFixed(2) + 'x' : 'n/a';
                regTxt += `- ${f.id}: ${f.prTick.toFixed(1)} ms vs baseline ${baseTxt} (${ratioTxt})\n`;
            }
            regTxt += '\n';
        }
        const fl = flags[lab] || [];
        regTxt += `===== ${lab} RAMPARTS >1.5x baseline =====\n`;
        if (!fl.length) regTxt += '_none_\n\n';
        else {
            for (const f of fl) {
                regTxt += `- ${f.id}: ${f.r} ramparts vs baseline ${f.baseR} (${f.ratio.toFixed(2)}x); walls ${f.w} vs baseline ${f.baseW}\n`;
            }
            regTxt += '\n';
        }
    }
    fs.writeFileSync(path.join(outDir, 'REGRESSIONS.txt'), regTxt);
    console.log('[compare] wrote ' + path.join(outDir, 'COMPARE.md'));
    console.log('[compare] wrote ' + path.join(outDir, 'COMPARE.txt'));
    console.log('[compare] wrote ' + path.join(outDir, 'REGRESSIONS.txt'));
}

function main() {
    const baseDir = process.argv[2];
    const outDir = process.argv[3];
    const suites = [];
    for (let i = 4; i < process.argv.length; i += 2) {
        suites.push({label: process.argv[i], dir: process.argv[i+1]});
    }
    if (!baseDir || !outDir || !suites.length) {
        console.error('usage: compare-offline.js <baselineDir> <outDir> <label> <dir> [<label> <dir> ...]');
        process.exit(2);
    }
    const results = [loadSuite(baseDir, 'baseline')].concat(suites.map((s) => loadSuite(s.dir, s.label)));
    applyRelativeCpu(results);
    compareSuites(results, outDir);
}

main();
