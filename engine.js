/*
 * Ders programı çizelgeleme motoru — Kısıtlı, ayrık, hibrit Yapay Arı Kolonisi (ABC)
 *
 * İskelet: Karaboğa (2005) ABC — görevli arı, gözcü arı, kâşif arı ve "limit".
 * Kısıt yönetimi: Karaboğa ve Akay (2011) kısıtlı ABC — Deb kuralları, olurlu ve olursuz
 *   çözümler için ayrı olasılık formülü, değişim oranı (MR).
 * Yönlendirme: Zhu ve Kwong (2010) GABC — en iyi çözümün (gbest) bilgisi arama denklemine eklenir.
 * Hibrit: Bolaji vd. (2014) — görevli arı adımına gömülü tepe tırmanma (hill climbing).
 * Ayrık uyarlama: yiyecek kaynağının her boyutu bir ders bloğunun başlangıç saatidir;
 *   x + φ(x − x_k) + ψ(gbest − x) güncellemesi "komşudan kopyala / gbest'ten kopyala /
 *   rastgele taşı / takas" hareketleriyle karşılanır.
 *
 * Tarayıcıda (window.ABC), Web Worker içinde (postMessage) ve Node'da (module.exports) çalışır.
 */
(function (root) {
  'use strict';

  // ---------------------------------------------------------------- yardımcılar
  function rngFrom(seed) {
    let a = (seed >>> 0) || 1;
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function parseBlocks(spec, hours) {
    if (spec === undefined || spec === null || String(spec).trim() === '') return [hours];
    const parts = String(spec).split('+').map(s => parseInt(s, 10)).filter(n => n > 0);
    return parts.length ? parts : [hours];
  }
  const DEFAULT_WEIGHTS = {
    pref: 10,      // öğretim elemanının "tercih etmem" dediği saat (saat başına)
    gap: 3,        // öğrenci grubunun gün içindeki boş saati
    sameDay: 8,    // aynı dersin iki bloğu aynı gün
    dayOver: 4,    // öğrenci grubu günlük azami saati aşımı (saat başına)
    maxDaily: 6,
    single: 2,     // öğrenci grubunun yalnızca 1 saat dersi olan gün
    instOver: 3,   // öğretim elemanının günlük azami saati aşımı (saat başına)
    instMaxDaily: 6,
    early: 1,      // ilk ders saati (08-09) kullanımı
    late: 1,       // son ders saati (16-17) kullanımı
    friday: 1      // Cuma kullanımı (lisansüstüne yer bırakmak için)
  };
  const DEFAULT_ABC = { SN: 20, limit: 60, cycles: 600, MR: 0.15, pSwap: 0.15, pG: 0.3, pP: 0.25, hc: 8, runs: 3, seed: 2027, stall: 250 };

  // ---------------------------------------------------------------- model
  function buildModel(P) {
    const st = P.settings;
    const days = st.days, hours = st.hours;
    const D = days.length, H = hours.length, S = D * H;
    const seg = st.segments && st.segments.length === H ? st.segments : hours.map(() => 0);
    const W = Object.assign({}, DEFAULT_WEIGHTS, st.weights || {});
    const lastDay = D - 1;

    // öğrenci alt grupları
    const subs = []; const subIdx = {}; const gradeSubs = {}; const gradeById = {};
    (P.grades || []).forEach(g => {
      gradeById[g.id] = g;
      const groups = (g.groups && g.groups.length) ? g.groups : ['T'];
      gradeSubs[g.id] = [];
      groups.forEach(gr => {
        const id = g.id + '.' + gr;
        subIdx[id] = subs.length; gradeSubs[g.id].push(subs.length);
        subs.push({ id, grade: g.id, group: gr, size: Math.ceil((g.size || 0) / groups.length) });
      });
    });
    const G = subs.length;

    // öğretim elemanları
    const insts = P.instructors || []; const instIdx = {};
    insts.forEach((t, i) => { instIdx[t.id] = i; });
    const I = insts.length;
    const avail = new Int8Array(I * S); // 0 uygun, 1 tercih etmem, 2 uygun değil
    insts.forEach((t, i) => {
      const a = t.avail || '';
      for (let s = 0; s < S; s++) { const c = a.charCodeAt(s) - 48; avail[i * S + s] = t.away ? 2 : ((c === 1 || c === 2) ? c : 0); }
    });

    // derslikler
    const rooms = P.rooms || []; const roomIdx = {};
    rooms.forEach((r, i) => { roomIdx[r.id] = i; });
    const R = rooms.length;
    const roomUnav = new Int8Array(R * S);
    rooms.forEach((r, i) => (r.unav || []).forEach(s => { if (s >= 0 && s < S) roomUnav[i * S + s] = 1; }));

    // ayrılmış saatler (OSD vb.)
    const reserved = new Int8Array(G * S); const reservedLabel = {};
    (P.reserved || []).forEach(rv => {
      (rv.grades || []).forEach(gid => (gradeSubs[gid] || []).forEach(gi => (rv.slots || []).forEach(s => {
        if (s >= 0 && s < S) { reserved[gi * S + s] = 1; reservedLabel[gi * S + s] = rv.label; }
      })));
    });

    // dersler → olaylar (blok)
    const courses = (P.courses || []).filter(c => !c.off);
    const courseIdx = {}; courses.forEach((c, i) => { courseIdx[c.id] = i; });
    function audienceOf(c) {
      const subsOfGrade = gradeSubs[c.grade] || [];
      if (c.group) { const k = subIdx[c.grade + '.' + c.group]; return k === undefined ? subsOfGrade.slice() : [k]; }
      return subsOfGrade.slice();
    }
    function sizeOf(c) {
      if (c.size) return c.size;
      const g = gradeById[c.grade]; if (!g) return 0;
      const ng = (g.groups && g.groups.length) ? g.groups.length : 1;
      if (c.group) return Math.ceil(g.size / ng);
      if (c.eg) { const k = (P.courses || []).filter(o => !o.off && o.grade === c.grade && o.eg === c.eg).length || 1; return Math.ceil(g.size / k); }
      return g.size;
    }
    const TYPES = { AMFI: 1, DERSLIK: 1, LAB: 1 };
    function candRooms(c, size) {
      if (!c.room || c.room === 'YOK') return null; // derslik gerekmiyor
      // önce tür, sonra belirli oda; aynı türde en küçük yeterli oda önce (büyük odalar büyük derslere kalsın)
      if (TYPES[c.room]) return rooms.map((r, i) => i).filter(i => rooms[i].type === c.room).sort((a, b) => (rooms[a].cap || 9999) - (rooms[b].cap || 9999));
      if (roomIdx[c.room] !== undefined) return [roomIdx[c.room]];
      return [];
    }
    const events = [];
    const bundles = {}; const order = [];
    courses.forEach(c => {
      const key = c.eg ? ('EG|' + c.grade + '|' + c.eg) : ('C|' + c.id);
      if (!bundles[key]) { bundles[key] = []; order.push(key); }
      bundles[key].push(c);
    });
    const locks = P.locks || {};
    order.forEach(key => {
      const list = bundles[key];
      const blocksOf = list.map(c => parseBlocks(c.blocks, c.hours));
      const nb = Math.max.apply(null, blocksOf.map(b => b.length));
      for (let b = 0; b < nb; b++) {
        const members = [];
        list.forEach((c, j) => {
          const len = blocksOf[j][b]; if (!len) return;
          const size = sizeOf(c);
          const cands = candRooms(c, size);
          members.push({
            course: courseIdx[c.id], cid: c.id, len,
            inst: (c.instr && instIdx[c.instr] !== undefined) ? instIdx[c.instr] : -1,
            cands: cands === null ? null : cands.filter(r => (rooms[r].cap || 9999) >= size),
            anyRoom: cands === null ? null : cands, size
          });
        });
        if (!members.length) continue;
        const len = Math.max.apply(null, members.map(m => m.len));
        const aud = {}; list.forEach(c => audienceOf(c).forEach(k => { aud[k] = 1; }));
        const ekey = list.map(c => c.id).join('+') + '#' + b;
        const ev = { key: ekey, members, len, aud: Object.keys(aud).map(Number), grade: list[0].grade, block: b, eg: list[0].eg || null };
        // geçerli başlangıçlar
        const starts = [];
        for (let d = 0; d < D; d++) for (let h = 0; h + len <= H; h++) {
          if (!st.allowStraddle && seg[h] !== seg[h + len - 1]) continue;
          starts.push(d * H + h);
        }
        ev.starts = starts;
        const lk = locks[ekey];
        ev.locked = (lk !== undefined && lk !== null && lk >= 0) ? lk : -1;
        events.push(ev);
      }
    });
    const E = events.length;

    // statik cezalar (başlangıca göre)
    events.forEach(ev => {
      ev.sHard = new Float64Array(S); ev.sSoft = new Float64Array(S);
      ev.starts.concat(ev.locked >= 0 ? [ev.locked] : []).forEach(s => {
        let hard = 0, soft = 0;
        const d = Math.floor(s / H), h0 = s % H;
        if (h0 + ev.len > H) { ev.sHard[s] = 99; return; }
        ev.members.forEach(m => {
          for (let t = 0; t < m.len; t++) {
            const h = h0 + t;
            if (m.inst >= 0) { const a = avail[m.inst * S + s + t]; if (a === 2) hard++; else if (a === 1) soft += W.pref; }
            if (h === 0) soft += W.early;
            if (h === H - 1) soft += W.late;
            if (d === lastDay && D >= 5) soft += W.friday;
          }
        });
        for (let t = 0; t < ev.len; t++) ev.aud.forEach(g => { if (reserved[g * S + s + t]) hard++; });
        ev.sHard[s] = hard; ev.sSoft[s] = soft;
      });
      // alan daraltma: X ve ayrılmış saatlere düşmeyen başlangıçlar (yoksa hepsi)
      const ok = ev.starts.filter(s => ev.sHard[s] === 0);
      ev.okStarts = ok.length ? ok : ev.starts;
    });

    // oda atama sırası: aday odası az olan önce
    const roomOrder = events.map((e, i) => i).sort((a, b) => {
      const ca = Math.min.apply(null, events[a].members.map(m => m.cands ? m.cands.length : 99));
      const cb = Math.min.apply(null, events[b].members.map(m => m.cands ? m.cands.length : 99));
      return ca - cb || events[b].len - events[a].len;
    });
    // ders → olay listesi (aynı gün cezası için)
    const courseEvents = courses.map(() => []);
    events.forEach((ev, e) => ev.members.forEach(m => courseEvents[m.course].push(e)));
    const movable = events.map((e, i) => i).filter(i => events[i].locked < 0);
    const byLen = {}; movable.forEach(i => { (byLen[events[i].len] = byLen[events[i].len] || []).push(i); });

    return {
      P, D, H, S, seg, W, days, hours, subs, G, insts, I, avail, rooms, R, roomUnav, reserved, reservedLabel,
      courses, events, E, roomOrder, courseEvents, movable, byLen, gradeSubs,
      buf: { inst: new Int16Array(I * S), sub: new Int16Array(G * S), room: new Int16Array(R * S), oInst: new Int32Array(I * S), oSub: new Int32Array(G * S), flags: new Uint8Array(E) }
    };
  }

  // ---------------------------------------------------------------- değerlendirme
  // x: Int16Array/Array, olay başına başlangıç slotu (-1 = yerleşmemiş)
  function evaluate(M, x, detail, flags) {
    const { S, H, D, W, events, E, subs, G, I, R, roomUnav, reserved } = M;
    const bi = M.buf.inst, bs = M.buf.sub, br = M.buf.room;
    bi.fill(0); bs.fill(0); br.fill(0);
    const oi = flags ? M.buf.oInst : null, os = flags ? M.buf.oSub : null;
    if (flags) flags.fill(0);
    let hard = 0, soft = 0;
    const B = detail ? { ogrenci: 0, hoca: 0, derslik: 0, uygunDegil: 0, ayrilmis: 0, tercih: 0, bosluk: 0, ayniGun: 0, gunYuku: 0, tekSaat: 0, hocaGun: 0, kenar: 0, cuma: 0 } : null;
    const V = detail ? [] : null;
    // statik
    for (let e = 0; e < E; e++) {
      const s = x[e]; if (s < 0) continue; const ev = events[e];
      hard += ev.sHard[s]; soft += ev.sSoft[s];
      if (flags && ev.sHard[s] > 0) flags[e] = 1;
      if (B) {
        const d = Math.floor(s / H), h0 = s % H;
        ev.members.forEach(m => { for (let t = 0; t < m.len; t++) {
          if (m.inst >= 0) { const a = M.avail[m.inst * S + s + t]; if (a === 2) { B.uygunDegil++; V.push({ k: 'uygunDegil', e, s: s + t, m: m.cid }); } else if (a === 1) B.tercih += W.pref; }
          if (h0 + t === 0 || h0 + t === H - 1) B.kenar += (h0 + t === 0 ? W.early : W.late);
          if (d === D - 1 && D >= 5) B.cuma += W.friday;
        } });
        for (let t = 0; t < ev.len; t++) ev.aud.forEach(g => { if (reserved[g * S + s + t]) { B.ayrilmis++; V.push({ k: 'ayrilmis', e, s: s + t, g }); } });
      }
    }
    // öğrenci ve öğretim elemanı çakışmaları
    for (let e = 0; e < E; e++) {
      const s = x[e]; if (s < 0) continue; const ev = events[e];
      for (let t = 0; t < ev.len; t++) {
        for (let a = 0; a < ev.aud.length; a++) {
          const k = ev.aud[a] * S + s + t;
          if (bs[k]++ > 0) { hard++; if (flags) { flags[e] = 1; flags[os[k]] = 1; } if (B) { B.ogrenci++; V.push({ k: 'ogrenci', e, s: s + t, g: ev.aud[a] }); } }
          else if (flags) os[k] = e;
        }
      }
      for (let j = 0; j < ev.members.length; j++) {
        const m = ev.members[j]; if (m.inst < 0) continue;
        for (let t = 0; t < m.len; t++) {
          const k = m.inst * S + s + t;
          if (bi[k]++ > 0) { hard++; if (flags) { flags[e] = 1; flags[oi[k]] = 1; } if (B) { B.hoca++; V.push({ k: 'hoca', e, s: s + t, i: m.inst }); } }
          else if (flags) oi[k] = e;
        }
      }
    }
    // derslik ataması (açgözlü, aday odası az olan önce)
    const rooms = detail ? events.map(ev => ev.members.map(() => -1)) : null;
    for (let q = 0; q < E; q++) {
      const e = M.roomOrder[q]; const s = x[e]; if (s < 0) continue; const ev = events[e];
      for (let j = 0; j < ev.members.length; j++) {
        const m = ev.members[j]; if (m.cands === null) continue;
        let got = -1;
        for (let c = 0; c < m.cands.length && got < 0; c++) {
          const r = m.cands[c]; let ok = true;
          for (let t = 0; t < m.len; t++) { const k = r * S + s + t; if (br[k] || roomUnav[k]) { ok = false; break; } }
          if (ok) got = r;
        }
        if (got >= 0) { for (let t = 0; t < m.len; t++) br[got * S + s + t] = 1; if (rooms) rooms[e][j] = got; }
        else { hard += m.len; if (flags) flags[e] = 1; if (B) { B.derslik += m.len; V.push({ k: 'derslik', e, s, m: m.cid, cap: m.anyRoom && m.anyRoom.length > m.cands.length }); } }
      }
    }
    // öğrenci grubu günlük yapı (ayrılmış saatler dolu sayılır)
    for (let g = 0; g < G; g++) {
      for (let d = 0; d < D; d++) {
        let cnt = 0, first = -1, last = -1;
        for (let h = 0; h < H; h++) {
          const k = g * S + d * H + h;
          if (bs[k] > 0 || reserved[k]) { cnt++; if (first < 0) first = h; last = h; }
        }
        if (cnt === 0) continue;
        const gaps = (last - first + 1) - cnt;
        if (gaps > 0) { soft += W.gap * gaps; if (B) B.bosluk += W.gap * gaps; }
        if (cnt > W.maxDaily) { soft += W.dayOver * (cnt - W.maxDaily); if (B) B.gunYuku += W.dayOver * (cnt - W.maxDaily); }
        if (cnt === 1) { soft += W.single; if (B) B.tekSaat += W.single; }
      }
    }
    // aynı dersin blokları aynı gün
    for (let c = 0; c < M.courseEvents.length; c++) {
      const evs = M.courseEvents[c]; if (evs.length < 2) continue;
      for (let a = 0; a < evs.length; a++) for (let b = a + 1; b < evs.length; b++) {
        const sa = x[evs[a]], sb = x[evs[b]];
        if (sa >= 0 && sb >= 0 && Math.floor(sa / H) === Math.floor(sb / H)) { soft += W.sameDay; if (B) B.ayniGun += W.sameDay; }
      }
    }
    // öğretim elemanı günlük yükü
    for (let i = 0; i < I; i++) for (let d = 0; d < D; d++) {
      let cnt = 0; for (let h = 0; h < H; h++) if (bi[i * S + d * H + h] > 0) cnt++;
      if (cnt > W.instMaxDaily) { soft += W.instOver * (cnt - W.instMaxDaily); if (B) B.hocaGun += W.instOver * (cnt - W.instMaxDaily); }
    }
    const r = { hard, soft };
    if (detail) { r.breakdown = B; r.violations = V; r.rooms = rooms; }
    return r;
  }

  function better(a, b) { return a.hard < b.hard || (a.hard === b.hard && a.soft < b.soft); }
  function betterEq(a, b) { return a.hard < b.hard || (a.hard === b.hard && a.soft <= b.soft); }

  // ---------------------------------------------------------------- operatörler
  function randomStart(M, e, rng) { const st = M.events[e].okStarts; return st[Math.floor(rng() * st.length)]; }

  function baseSolution(M) {
    const x = new Int16Array(M.E).fill(-1);
    M.events.forEach((ev, e) => { if (ev.locked >= 0) x[e] = ev.locked; });
    return x;
  }

  // rastgele açgözlü kurucu: zor olaylar önce, en az ceza veren saatlerden rastgele seçim
  function construct(M, rng) {
    const x = baseSolution(M);
    const ord = M.movable.slice().map(e => {
      const ev = M.events[e];
      const free = ev.starts.filter(s => ev.sHard[s] === 0).length;
      return { e, k: free - ev.len * 2 - ev.aud.length + rng() * 3 };
    }).sort((a, b) => a.k - b.k).map(o => o.e);
    for (const e of ord) {
      const ev = M.events[e]; let best = []; let bh = Infinity, bsft = Infinity;
      for (const s of ev.okStarts) {
        x[e] = s; const r = evaluate(M, x);
        if (r.hard < bh || (r.hard === bh && r.soft < bsft - 1e-9)) { bh = r.hard; bsft = r.soft; best = [s]; }
        else if (r.hard === bh && r.soft <= bsft + 6) best.push(s);
      }
      x[e] = best[Math.floor(rng() * best.length)];
    }
    return x;
  }

  // ayrık komşu üretimi: x_ij + φ(x_ij − x_kj) + ψ(gbest_j − x_ij) karşılığı
  function neighbor(M, x, partner, gbest, A, rng) {
    const v = Int16Array.from(x); const mv = M.movable; if (!mv.length) return v;
    const pick = [];
    for (const e of mv) if (rng() < A.MR) pick.push(e);
    if (!pick.length) pick.push(mv[Math.floor(rng() * mv.length)]);
    for (const e of pick) {
      const r = rng();
      if (r < A.pSwap) {
        const same = M.byLen[M.events[e].len];
        if (same && same.length > 1) {
          let f = same[Math.floor(rng() * same.length)]; if (f === e) f = same[(same.indexOf(e) + 1) % same.length];
          const t = v[e]; v[e] = v[f]; v[f] = t; continue;
        }
        v[e] = randomStart(M, e, rng);
      } else if (r < A.pSwap + A.pG) {
        v[e] = (gbest[e] !== v[e]) ? gbest[e] : randomStart(M, e, rng);
      } else if (r < A.pSwap + A.pG + A.pP) {
        v[e] = (partner[e] !== v[e]) ? partner[e] : randomStart(M, e, rng);
      } else {
        v[e] = randomStart(M, e, rng);
      }
    }
    return v;
  }

  // tek hamle (tepe tırmanma için)
  function oneMove(M, x, rng) {
    const v = Int16Array.from(x); const mv = M.movable; if (!mv.length) return v;
    const e = mv[Math.floor(rng() * mv.length)];
    if (rng() < 0.3) {
      const same = M.byLen[M.events[e].len];
      if (same && same.length > 1) { let f = same[Math.floor(rng() * same.length)]; if (f === e) f = same[(same.indexOf(e) + 1) % same.length]; const t = v[e]; v[e] = v[f]; v[f] = t; return v; }
    }
    v[e] = randomStart(M, e, rng); return v;
  }

  function hillClimb(M, x, fx, steps, rng) {
    let cur = x, fc = fx;
    for (let k = 0; k < steps; k++) {
      const w = oneMove(M, cur, rng); const fw = evaluate(M, w);
      if (betterEq(fw, fc)) { cur = w; fc = fw; }
    }
    return [cur, fc];
  }

  // onarım: en az çakışma + yasaklı liste (yalnızca olursuz çözümlerde)
  function repair(M, x, fx, steps, rng) {
    let cur = Int16Array.from(x), fc = fx, best = cur, fb = fx;
    const flags = M.buf.flags; const tabu = new Int32Array(M.E * M.S); const ten = 4 + Math.floor(M.movable.length / 4);
    for (let it = 1; it <= steps && fc.hard > 0; it++) {
      evaluate(M, cur, false, flags);
      const conf = M.movable.filter(e => flags[e]);
      if (!conf.length) break;
      const e = conf[Math.floor(rng() * conf.length)]; const keep = cur[e];
      let bs = -1, bf = null, ties = 0;
      for (const s of M.events[e].starts) {
        if (s === keep) continue;
        cur[e] = s; const f = evaluate(M, cur);
        const allowed = tabu[e * M.S + s] < it || better(f, fb);
        if (!allowed) continue;
        if (!bf || better(f, bf)) { bf = f; bs = s; ties = 1; }
        else if (f.hard === bf.hard && f.soft === bf.soft && rng() < 1 / (++ties)) bs = s;
      }
      cur[e] = keep;
      if (bs < 0) continue;
      tabu[e * M.S + keep] = it + ten + Math.floor(rng() * 3);
      cur = Int16Array.from(cur); cur[e] = bs; fc = bf;
      if (better(fc, fb)) { best = cur; fb = fc; }
    }
    return [best, fb];
  }

  // en dik iniş cilası: tüm taşıma ve takas hamleleri, iyileşme kalmayana dek
  function polish(M, x, fx, maxPass) {
    let cur = Int16Array.from(x), fc = fx;
    for (let pass = 0; pass < (maxPass || 50); pass++) {
      let bestV = null, bestF = fc;
      for (const e of M.movable) {
        const keep = cur[e];
        for (const s of M.events[e].starts) {
          if (s === keep) continue; cur[e] = s; const f = evaluate(M, cur);
          if (better(f, bestF)) { bestF = f; bestV = Int16Array.from(cur); }
        }
        cur[e] = keep;
      }
      for (const len in M.byLen) {
        const L = M.byLen[len];
        for (let a = 0; a < L.length; a++) for (let b = a + 1; b < L.length; b++) {
          const ea = L[a], eb = L[b]; if (cur[ea] === cur[eb]) continue;
          let t = cur[ea]; cur[ea] = cur[eb]; cur[eb] = t;
          const f = evaluate(M, cur); if (better(f, bestF)) { bestF = f; bestV = Int16Array.from(cur); }
          t = cur[ea]; cur[ea] = cur[eb]; cur[eb] = t;
        }
      }
      if (!bestV) break;
      cur = bestV; fc = bestF;
    }
    return [cur, fc];
  }

  // ---------------------------------------------------------------- ABC
  function runABC(M, A, seed, onProgress, shouldStop) {
    const rng = rngFrom(seed);
    const SN = Math.max(4, A.SN | 0);
    const foods = [], fit = [], trial = new Int32Array(SN);
    for (let i = 0; i < SN; i++) { foods.push(construct(M, rng)); fit.push(evaluate(M, foods[i])); }
    let bi = 0; for (let i = 1; i < SN; i++) if (better(fit[i], fit[bi])) bi = i;
    let gbest = Int16Array.from(foods[bi]), gf = fit[bi];
    const hist = [{ c: 0, h: gf.hard, s: gf.soft }];
    let lastImp = 0, c = 0;
    const prob = new Float64Array(SN);
    for (c = 1; c <= A.cycles; c++) {
      // görevli arılar (tepe tırmanma gömülü)
      for (let i = 0; i < SN; i++) {
        let k = Math.floor(rng() * (SN - 1)); if (k >= i) k++;
        let v = neighbor(M, foods[i], foods[k], gbest, A, rng); let fv = evaluate(M, v);
        if (A.hc > 0) { const r = fv.hard > 0 && rng() < 0.5 ? repair(M, v, fv, 2, rng) : hillClimb(M, v, fv, A.hc, rng); v = r[0]; fv = r[1]; }
        if (better(fv, fit[i])) { foods[i] = v; fit[i] = fv; trial[i] = 0; }
        else { if (betterEq(fv, fit[i])) { foods[i] = v; fit[i] = fv; } trial[i]++; }
      }
      // olasılıklar (Karaboğa ve Akay 2011)
      let sumFit = 0, sumViol = 0;
      for (let i = 0; i < SN; i++) { if (fit[i].hard === 0) sumFit += 1 / (1 + fit[i].soft); else sumViol += fit[i].hard; }
      for (let i = 0; i < SN; i++) {
        prob[i] = fit[i].hard === 0 ? 0.5 + 0.5 * ((1 / (1 + fit[i].soft)) / (sumFit || 1)) : 0.5 * (1 - fit[i].hard / (sumViol || 1));
      }
      // gözcü arılar
      let t = 0, i = 0, guard = 0;
      while (t < SN && guard < SN * 50) {
        guard++;
        if (rng() < prob[i]) {
          t++;
          let k = Math.floor(rng() * (SN - 1)); if (k >= i) k++;
          const v = neighbor(M, foods[i], foods[k], gbest, A, rng); const fv = evaluate(M, v);
          if (better(fv, fit[i])) { foods[i] = v; fit[i] = fv; trial[i] = 0; } else trial[i]++;
        }
        i = (i + 1) % SN;
      }
      // en iyiyi ezberle
      for (let j = 0; j < SN; j++) if (better(fit[j], gf)) { gbest = Int16Array.from(foods[j]); gf = fit[j]; lastImp = c; }
      // kâşif arı: limit aşıldıysa kaynağı terk et
      let mx = 0; for (let j = 1; j < SN; j++) if (trial[j] > trial[mx]) mx = j;
      if (trial[mx] > A.limit) {
        let v;
        if (rng() < 0.5) v = construct(M, rng);
        else { v = Int16Array.from(gbest); const n = 2 + Math.floor(rng() * 3); for (let q = 0; q < n; q++) v = oneMove(M, v, rng); }
        foods[mx] = v; fit[mx] = evaluate(M, v); trial[mx] = 0;
      }
      if (c % 10 === 0) { hist.push({ c, h: gf.hard, s: gf.soft }); if (onProgress) onProgress({ cycle: c, hard: gf.hard, soft: gf.soft, x: gbest }); }
      if (shouldStop && shouldStop()) break;
      if (A.stall && c - lastImp > (gf.hard === 0 ? A.stall : 2 * A.stall)) break;
    }
    if (gf.hard > 0) { const rp = repair(M, gbest, gf, 400 + 40 * M.movable.length, rng); if (better(rp[1], gf)) { gbest = rp[0]; gf = rp[1]; } }
    const pol = polish(M, gbest, gf, 60);
    gbest = pol[0]; gf = pol[1];
    hist.push({ c: Math.min(c, A.cycles), h: gf.hard, s: gf.soft, polished: true });
    return { x: gbest, f: gf, cycles: Math.min(c, A.cycles), history: hist };
  }

  function solve(P, opts, onProgress, shouldStop) {
    const A = Object.assign({}, DEFAULT_ABC, (P.settings && P.settings.abc) || {}, opts || {});
    const M = buildModel(P);
    const t0 = Date.now(); const runs = [];
    let best = null;
    for (let r = 0; r < Math.max(1, A.runs | 0); r++) {
      const seed = (A.seed | 0) + r * 7919;
      const res = runABC(M, A, seed, p => onProgress && onProgress({ run: r + 1, runs: A.runs, cycle: p.cycle, hard: p.hard, soft: p.soft, toStarts: () => toStartMap(M, p.x) }), shouldStop);
      res.seed = seed; runs.push({ seed, hard: res.f.hard, soft: res.f.soft, cycles: res.cycles });
      if (!best || better(res.f, best.f)) best = res;
      if (shouldStop && shouldStop()) break;
    }
    return { starts: toStartMap(M, best.x), hard: best.f.hard, soft: best.f.soft, runs, history: best.history, ms: Date.now() - t0, seed: best.seed, params: A };
  }

  // ---------------------------------------------------------------- dönüşümler & rapor
  function toStartMap(M, x) { const o = {}; M.events.forEach((ev, e) => { o[ev.key] = x[e]; }); return o; }
  function fromStartMap(M, map) {
    const x = new Int16Array(M.E).fill(-1);
    M.events.forEach((ev, e) => {
      if (ev.locked >= 0) { x[e] = ev.locked; return; }
      const s = map ? map[ev.key] : undefined;
      x[e] = (s !== undefined && s !== null && ev.starts.indexOf(s) >= 0) ? s : -1;
    });
    return x;
  }
  // eksik olayları (yeni eklenen dersler) en az cezayla yerleştir
  function completeGreedy(M, x) {
    for (let e = 0; e < M.E; e++) if (x[e] < 0) {
      let bs = -1, bf = null;
      for (const s of M.events[e].starts) { x[e] = s; const f = evaluate(M, x); if (!bf || better(f, bf)) { bf = f; bs = s; } }
      x[e] = bs;
    }
    return x;
  }
  // bir olayı her olası başlangıca taşımanın sonucu (elle düzenleme için)
  function moveOptions(M, x, e) {
    const out = {}; const keep = x[e];
    for (const s of M.events[e].starts) { x[e] = s; const f = evaluate(M, x); out[s] = { hard: f.hard, soft: f.soft }; }
    x[e] = keep; return out;
  }
  function report(M, x) {
    const f = evaluate(M, x, true);
    const { S, H, events, subs, insts, rooms } = M;
    const label = (s) => M.days[Math.floor(s / H)] + ' ' + M.hours[s % H];
    const cname = (cid) => { const c = M.courses.find(c => c.id === cid); return c ? c.name : cid; };
    const evName = (e) => events[e].members.map(m => cname(m.cid)).join(' / ');
    const seen = {};
    const msgs = [];
    f.violations.forEach(v => {
      let t = '';
      if (v.k === 'ogrenci') t = 'Öğrenci çakışması: ' + subs[v.g].id + ' — ' + label(v.s) + ' (' + evName(v.e) + ')';
      else if (v.k === 'hoca') t = 'Öğretim elemanı çakışması: ' + insts[v.i].name + ' — ' + label(v.s) + ' (' + evName(v.e) + ')';
      else if (v.k === 'derslik') t = (v.cap ? 'Kapasitesi yeten boş derslik yok: ' : 'Boş derslik yok: ') + cname(v.m) + ' — ' + label(v.s);
      else if (v.k === 'uygunDegil') t = 'Öğretim elemanı uygun değil: ' + cname(v.m) + ' — ' + label(v.s);
      else if (v.k === 'ayrilmis') t = 'Ayrılmış saate (' + (M.reservedLabel[v.g * S + v.s] || 'ayrılmış') + ') ders: ' + evName(v.e) + ' — ' + label(v.s);
      if (!seen[t]) { seen[t] = 1; msgs.push({ kind: v.k, text: t, e: v.e }); }
    });
    // öğretim elemanı memnuniyeti
    const instStats = insts.map((t, i) => ({ id: t.id, name: t.name, hours: 0, tercih: 0, uygunDegil: 0, days: {} }));
    events.forEach((ev, e) => {
      const s = x[e]; if (s < 0) return;
      ev.members.forEach(m => { if (m.inst < 0) return; const st = instStats[m.inst];
        for (let t = 0; t < m.len; t++) { st.hours++; st.days[Math.floor((s + t) / H)] = 1; const a = M.avail[m.inst * S + s + t]; if (a === 1) st.tercih++; if (a === 2) st.uygunDegil++; } });
    });
    instStats.forEach(st => { st.dayCount = Object.keys(st.days).length; delete st.days; });
    // derslik kullanımı
    const roomUse = rooms.map((r, i) => ({ id: r.id, name: r.name, type: r.type, slots: [] }));
    f.rooms.forEach((rs, e) => rs.forEach((r, j) => { if (r < 0) return; const m = events[e].members[j];
      for (let t = 0; t < m.len; t++) roomUse[r].slots.push({ s: x[e] + t, cid: m.cid }); }));
    roomUse.forEach(u => u.slots.sort((a, b) => a.s - b.s));
    return { hard: f.hard, soft: f.soft, breakdown: f.breakdown, messages: msgs, rooms: f.rooms, instStats, roomUse };
  }

  // verilen programı yerel aramayla iyileştir (durdurulan çalıştırma için)
  function improve(P, starts) {
    const M = buildModel(P);
    const x = completeGreedy(M, fromStartMap(M, starts));
    const r = polish(M, x, evaluate(M, x), 60);
    return { starts: toStartMap(M, r[0]), hard: r[1].hard, soft: r[1].soft };
  }

  const API = { improve, buildModel, evaluate, solve, runABC, report, toStartMap, fromStartMap, completeGreedy, moveOptions, parseBlocks, better, DEFAULT_WEIGHTS, DEFAULT_ABC };

  // Web Worker
  if (typeof root.document === 'undefined' && typeof root.postMessage === 'function' && typeof module === 'undefined') {
    let stop = false;
    root.onmessage = function (ev) {
      const msg = ev.data || {};
      if (msg.type === 'stop') { stop = true; return; }
      if (msg.type === 'solve') {
        stop = false;
        try {
          let last = 0;
          const res = solve(msg.project, msg.opts, p => { const n = Date.now(); if (n - last > 150) { last = n; root.postMessage({ type: 'progress', p: { run: p.run, runs: p.runs, cycle: p.cycle, hard: p.hard, soft: p.soft, starts: p.toStarts() } }); } }, () => stop);
          root.postMessage({ type: 'done', res });
        } catch (err) { root.postMessage({ type: 'error', message: String(err && err.stack || err) }); }
      }
    };
  }
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
  else root.ABC = API;
})(typeof self !== 'undefined' ? self : this);
