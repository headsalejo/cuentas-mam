/* Lógica pura de la app (sin DOM). Testeada en tests/. */
(function (g) {
  'use strict';
  var MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
  var DEFAULT_LISTS = {
    Egreso: ['Comida', 'Otros gastos', 'AleM Cosas', 'Servicios', 'Cigarrillos', 'Salidas', 'Celular', 'Medicamentos', 'Impuestos'],
    Ingreso: ['Tortas', 'Otros ingresos', 'Postres', 'Decoracion', 'Remeras', 'Jubilación', 'AleM Cosas', 'Carteles', 'Bandejas', 'Eventos', 'Platos'],
    pagos: ['Efectivo', 'Débito Ale', 'Transferencia', 'Tarjeta Alejo', 'Tarjeta', 'MP', 'Regalo']
  };
  var MAX_TOTAL = 1e9, MAX_RECENT = 30, MAX_HIST = 30;

  /** "1.500,50" -> 1500.5 ; "1500" ; "1.500" -> 1500 ; "12.5" -> 12.5 ; inválido -> NaN */
  function parseAmount(s) {
    s = String(s == null ? '' : s).trim().replace(/\s|\$/g, '');
    if (!/^\d[\d.,]*$/.test(s)) return NaN;
    var n;
    if (s.indexOf(',') >= 0) {
      if ((s.match(/,/g) || []).length > 1) return NaN;
      var parts = s.split(',');
      if (!/^\d{1,3}(\.\d{3})*$|^\d+$/.test(parts[0])) return NaN;
      if (!/^\d{1,2}$/.test(parts[1])) return NaN;
      n = Number(parts[0].replace(/\./g, '') + '.' + parts[1]);
    } else if (s.indexOf('.') >= 0) {
      if (/^\d{1,3}(\.\d{3})+$/.test(s)) n = Number(s.replace(/\./g, '')); // puntos de miles
      else if (/^\d+\.\d{1,2}$/.test(s)) n = Number(s);                    // decimal con punto
      else return NaN;
    } else n = Number(s);
    return isFinite(n) ? Math.round(n * 100) / 100 : NaN;
  }

  function validateMov(m, now, lists) {
    var errors = [], L = lists || DEFAULT_LISTS;
    if (!m) return { ok: false, errors: ['movimiento vacío'] };
    var maxYear = new Date(now).getFullYear() + 1;
    if (!(Number.isInteger(m.year) && m.year >= 2015 && m.year <= maxYear)) errors.push('Elegí un año válido');
    if (!(Number.isInteger(m.month) && m.month >= 1 && m.month <= 12)) errors.push('Elegí un mes válido');
    if (m.concepto !== 'Egreso' && m.concepto !== 'Ingreso') errors.push('Elegí Gasto o Ingreso');
    else if (L[m.concepto].indexOf(m.categoria) < 0) errors.push('Elegí una categoría');
    if (L.pagos.indexOf(m.pago) < 0) errors.push('Elegí la forma de pago');
    if (typeof m.total !== 'number' || !isFinite(m.total) || m.total <= 0) errors.push('Escribí un monto mayor a cero');
    else if (m.total > MAX_TOTAL) errors.push('El monto es demasiado grande');
    if (typeof m.detalle === 'string' && m.detalle.length > 80) errors.push('El detalle es muy largo (máx. 80)');
    return { ok: !errors.length, errors: errors };
  }

  function newId() {
    if (g.crypto && g.crypto.randomUUID) return g.crypto.randomUUID();
    return 'id-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }

  function find(list, id) { for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i]; return null; }
  function trimRecent(state) {
    while (state.recent.length > MAX_RECENT) {
      var i = state.recent.length - 1;
      while (i >= 0 && state.recent[i].status === 'pending') i--;
      if (i < 0) break;
      state.recent.splice(i, 1);
    }
  }

  function enqueueAdd(state, mov, id, at) {
    id = id || newId();
    state.queue.push({ type: 'add', id: id, mov: mov });
    state.recent.unshift({ id: id, mov: mov, fila: null, status: 'pending', err: null, at: at || null });
    trimRecent(state);
    return id;
  }

  /** Corrige un movimiento ya anotado. Devuelve false si no existe. */
  function editMovement(state, id, mov) {
    var it = find(state.recent, id);
    if (!it) return false;
    it.mov = mov; it.status = 'pending'; it.err = null;
    var q = find(state.queue, id);
    if (q) q.mov = mov;
    else if (it.fila != null) state.queue.push({ type: 'update', id: id, fila: it.fila, mov: mov });
    else state.queue.push({ type: 'add', id: id, mov: mov });
    return true;
  }

  var STOP = { auth: 1, no_pin: 1, locked: 1, busy: 1, server: 1 };
  /** Envía la cola en orden. send(op) -> Promise<resp>; si rechaza = sin conexión. */
  async function sync(state, send) {
    var res = { sent: 0, failed: 0, stopped: null, retryMs: null };
    while (state.queue.length) {
      var op = state.queue[0], r;
      try { r = await send(op); } catch (e) { res.stopped = 'offline'; break; }
      var it = find(state.recent, op.id);
      if (r && r.ok) {
        state.queue.shift(); res.sent++;
        if (it) { it.status = 'sent'; it.err = null; if (r.fila != null) it.fila = r.fila; }
        continue;
      }
      var code = (r && r.error) || 'server';
      if (STOP[code]) { res.stopped = code; res.retryMs = (r && r.retryMs) || null; break; }
      state.queue.shift(); res.failed++;
      if (it) { it.status = 'error'; it.err = (r && r.message) || code; }
    }
    return res;
  }

  function pendingCount(state) { return state.queue.length; }

  /** Une la lista del servidor con lo local: lo pendiente o con error se conserva; lo enviado pasa a ser exactamente lo que hay en el Sheet. */
  function mergeRecent(state, list) {
    var keep = state.recent.filter(function (r) { return r.status !== 'sent'; }), keepIds = {}, serverIds = {}, removed = 0, added = 0;
    keep.forEach(function (r) { keepIds[r.id] = 1; });
    list.forEach(function (x) { serverIds[x.id] = 1; });
    state.recent.forEach(function (r) { if (r.status === 'sent' && !serverIds[r.id]) removed++; });
    var localSent = {}; state.recent.forEach(function (r) { if (r.status === 'sent') localSent[r.id] = 1; });
    var sent = list.filter(function (x) { return !keepIds[x.id]; }).map(function (x) {
      if (!localSent[x.id]) added++;
      return { id: x.id, mov: x.mov, fila: x.fila, status: 'sent', err: null };
    });
    state.recent = keep.concat(sent.slice(0, Math.max(MAX_RECENT - keep.length, 0)));
    return { removed: removed, added: added };
  }

  /** Historial de detalles por categoría para sugerencias. */
  function addHistory(hist, categoria, detalle) {
    detalle = String(detalle || '').trim();
    if (!detalle) return hist;
    var arr = (hist[categoria] || []).filter(function (d) { return d.toLowerCase() !== detalle.toLowerCase(); });
    arr.unshift(detalle);
    hist[categoria] = arr.slice(0, MAX_HIST);
    return hist;
  }
  /** Detalles usados antes en esa categoría que contienen lo escrito (los que empiezan igual, primero). Sin el idéntico a lo escrito. */
  function suggestions(hist, categoria, text) {
    var t = String(text || '').trim().toLowerCase(), all = hist[categoria] || [], starts = [], has = [];
    all.forEach(function (d) {
      var l = d.toLowerCase(); if (l === t) return;
      if (!t || l.indexOf(t) === 0) starts.push(d); else if (l.indexOf(t) > 0) has.push(d);
    });
    return starts.concat(has).slice(0, 6);
  }

  async function hashPin(pin, salt) {
    var data = new TextEncoder().encode(salt + ':' + pin);
    var buf = await g.crypto.subtle.digest('SHA-256', data);
    return Array.prototype.map.call(new Uint8Array(buf), function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
  }

  function round2(n) { return Math.round(n * 100) / 100; }
  function sumOf(a) { return a.reduce(function (x, y) { return x + y; }, 0); }

  /** Porcentajes enteros que siempre suman 100 (método del mayor resto). */
  function percents(vals) {
    var tot = sumOf(vals); if (tot <= 0) return vals.map(function () { return 0; });
    var raw = vals.map(function (v) { return v * 100 / tot; }), fl = raw.map(Math.floor), left = 100 - sumOf(fl);
    raw.map(function (r, i) { return { i: i, f: r - fl[i] }; }).sort(function (a, b) { return b.f - a.f || a.i - b.i; }).slice(0, left).forEach(function (x) { fl[x.i]++; });
    return fl;
  }

  /** {total, cats:[{categoria,total}]} -> las 3 principales (+ "Otras" si hay más) con porcentaje y ancho de barra. */
  function buildBlock(block, topN) {
    topN = topN || 3;
    var pos = (block.cats || []).filter(function (c) { return c.total > 0; }).sort(function (a, b) { return b.total - a.total; });
    var items = pos.slice(0, topN).map(function (c) { return { name: c.categoria, amount: c.total, other: false }; }), rest = pos.slice(topN);
    if (rest.length) items.push({ name: 'Otras', amount: round2(sumOf(rest.map(function (c) { return c.total; }))), other: true, members: rest.map(function (c) { return c.categoria; }) });
    var denom = sumOf(items.map(function (i) { return i.amount; })), pcts = percents(items.map(function (i) { return i.amount; }));
    items.forEach(function (it, i) { it.pct = pcts[i]; it.width = denom ? Math.round(it.amount * 1000 / denom) / 10 : 0; });
    return { total: round2(block.total || 0), items: items };
  }

  /** Las filas de un mes que mandó el servidor + lo que está pendiente de enviar (altas y correcciones, incluso las que traen un movimiento a este mes
   *  o lo sacan de él). Devuelve los movimientos (más recientes arriba) y los totales por concepto y categoría, calculados con ellos. */
  function monthView(rows, state, y, m) {
    var upd = {}, seen = {}, items = [], local = [];
    state.queue.forEach(function (op) { if (op.type === 'update') upd[op.id] = op; });
    function stat(id) { var it = find(state.recent, id); return it && it.status === 'error' ? { status: 'error', err: it.err || '' } : { status: 'pending', err: '' }; }
    function mk(id, fila, mv, st) { return { id: id || null, fila: fila == null ? null : fila, year: y, month: m, concepto: mv.concepto, categoria: mv.categoria || 'Sin categoría', detalle: mv.detalle || '', total: mv.total, pago: mv.pago || '', status: st.status, err: st.err, editable: !!id }; }
    (rows || []).slice().reverse().forEach(function (r) {
      var op = r.id ? upd[r.id] : null;
      if (op) { seen[r.id] = 1; if (op.mov.year === y && op.mov.month === m) items.push(mk(r.id, r.f, op.mov, stat(r.id))); return; }
      if (r.id) seen[r.id] = 1;
      items.push(mk(r.id, r.f, { concepto: r.c, categoria: r.k, detalle: r.d, total: r.t, pago: r.p }, { status: 'sent', err: '' }));
    });
    state.queue.forEach(function (op) {
      var mv = op.mov; if (!mv || mv.year !== y || mv.month !== m || seen[op.id]) return;
      seen[op.id] = 1; local.push(mk(op.id, op.fila, mv, stat(op.id)));
    });
    items = local.reverse().concat(items);
    var acc = { Ingreso: { total: 0, cats: {} }, Egreso: { total: 0, cats: {} } };
    items.forEach(function (i) { var b = acc[i.concepto]; if (!b) return; b.total += i.total; b.cats[i.categoria] = (b.cats[i.categoria] || 0) + i.total; });
    function out(b) {
      var cats = Object.keys(b.cats).map(function (k) { return { categoria: k, total: round2(b.cats[k]) }; });
      cats.sort(function (a, z) { return z.total - a.total || (a.categoria < z.categoria ? -1 : 1); });
      return { total: round2(b.total), cats: cats };
    }
    return { items: items, ingreso: out(acc.Ingreso), egreso: out(acc.Egreso) };
  }

  /** Filtra por tipo ('Ingreso' | 'Egreso') y/o categorías; con categorías, ordena de mayor a menor monto. Devuelve cantidad y totales de lo mostrado. */
  // agrupa por categoría: grupos de mayor a menor subtotal; dentro de cada uno, de mayor a menor monto
  function groupByCat(items) {
    var by = {}, order = [];
    items.forEach(function (i) {
      var k = i.categoria || 'Sin categoría';
      if (!by[k]) { by[k] = { categoria: k, concepto: i.concepto, total: 0, count: 0, items: [] }; order.push(k); }
      var gp = by[k]; gp.total += i.total; gp.count++; gp.items.push(i);
    });
    var gs = order.map(function (k) { var gp = by[k]; gp.total = round2(gp.total); gp.items = gp.items.slice().sort(function (a, b) { return b.total - a.total; }); return gp; });
    gs.sort(function (a, b) { return b.total - a.total || (a.categoria < b.categoria ? -1 : 1); });
    return gs;
  }
  function listView(items, flt) {
    flt = flt || {};
    var list = items.filter(function (i) { return (!flt.tipo || flt.tipo === 'all' || i.concepto === flt.tipo) && (!flt.cats || flt.cats.indexOf(i.categoria) >= 0); });
    // de mayor a menor monto; a igual monto se conserva el orden recibido (el más reciente primero)
    list = list.map(function (it, k) { return { it: it, k: k }; }).sort(function (a, b) { return b.it.total - a.it.total || a.k - b.k; }).map(function (x) { return x.it; });
    var ing = 0, egr = 0;
    list.forEach(function (i) { if (i.concepto === 'Ingreso') ing += i.total; else if (i.concepto === 'Egreso') egr += i.total; });
    return { items: list, count: list.length, ingreso: round2(ing), egreso: round2(egr) };
  }

  /** Cuando el servidor confirma un alta o una corrección, la deja también en las filas guardadas (así no desaparece ni vuelve al valor viejo hasta la próxima consulta). */
  function patchMonths(bals, op, fila) {
    var mv = op.mov; if (!mv) return;
    var key = mv.year + '-' + mv.month, row = { f: fila != null ? fila : (op.fila == null ? null : op.fila), c: mv.concepto, k: mv.categoria || 'Sin categoría', d: mv.detalle || '', t: mv.total, p: mv.pago || '', id: op.id };
    Object.keys(bals).forEach(function (k) {
      var rows = bals[k] && bals[k].rows; if (!rows) return;
      var i = -1; for (var x = 0; x < rows.length; x++) if (rows[x].id === op.id) { i = x; break; }
      if (k === key) { if (i >= 0) rows[i] = row; else rows.push(row); } else if (i >= 0) rows.splice(i, 1);
    });
  }

  /** Para corregir un movimiento que el servidor tiene pero que no está en la lista local: lo suma a "recientes" como ya enviado. */
  function adoptRow(state, id, fila, mov) {
    if (find(state.recent, id)) return;
    state.recent.unshift({ id: id, mov: mov, fila: fila, status: 'sent', err: null });
    trimRecent(state);
  }

  // ---------- Aviso de repetido al anotar ----------
  // Solo avisa si hace pocos minutos se anotó lo mismo (mes, tipo, categoría, monto, detalle y pago). Repetir el mismo monto en otro mes, o el mismo gasto fijo del día a día
  // (cigarrillos, agua) pasadas esas horas, es normal y no avisa. La segunda vez que se toca Guardar, se guarda.
  var DUP_MS = 10 * 60 * 1000;
  function sameMov(a, b) {
    return Number(a.year) === Number(b.year) && Number(a.month) === Number(b.month) && a.concepto === b.concepto && a.categoria === b.categoria && Number(a.total) === Number(b.total) && a.pago === b.pago &&
      String(a.detalle || '').trim().toLowerCase() === String(b.detalle || '').trim().toLowerCase();
  }
  function findRecentDup(state, mov, nowMs) {
    for (var i = 0; i < state.recent.length; i++) { var it = state.recent[i]; if (it.at && nowMs - it.at >= 0 && nowMs - it.at <= DUP_MS && sameMov(it.mov, mov)) return it; }
    return null;
  }

  // ---------- "Comparar con lo habitual" ----------
  // Lo habitual = mediana de los 6 meses anteriores (promedio si la mediana da 0), en pesos del mes elegido (inflación INDEC). Reglas: docs/COMPARAR.md.
  var CMP = { IRR: 1.5, FIJOS: ['Servicios', 'Celular', 'Impuestos'], MIN_HIST: 4, EXCL: 0.4, UP1: 1.15, UP2: 1.30, DN1: 0.70, DN2: 0.50, MAT: 0.03, OTROS: 'Otros ingresos', JUB: 'Jubilación' };
  function cmpMoney(n) { return '$\u00a0' + Math.round(n).toLocaleString('es-AR'); } // espacio que no se parte: el $ no queda solo al final de una línea
  function cmpMedian(a) { if (!a.length) return 0; var s = a.slice().sort(function (x, y) { return x - y; }), h = s.length >> 1; return s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2; }
  function cmpHabit(a) { var md = cmpMedian(a); return md > 0 ? md : (a.length ? sumOf(a) / a.length : 0); }
  function cmpIdx(key) { var a = key.split('-'); return Number(a[0]) * 12 + Number(a[1]) - 1; }
  function cmpKey(i) { return Math.floor(i / 12) + '-' + (i % 12 + 1); }
  function cmpLabel(key) { var a = key.split('-'); return monthLabel(Number(a[0]), Number(a[1])); }
  function cmpState(g, curso, st) {
    if (st.N < CMP.MIN_HIST || st.ratio === null) return { cls: 'n', txt: 'Sin comparar', w: '' };
    if (g) return st.ratio >= CMP.UP2 ? { cls: 'w2', txt: '▲▲ Mucho más de lo habitual', w: 'mucho más de lo habitual' } : st.ratio >= CMP.UP1 ? { cls: 'w1', txt: '▲ Más de lo habitual', w: 'más de lo habitual' } : { cls: 'ok', txt: '✓ Habitual', w: 'dentro de lo habitual' };
    if (curso) return { cls: 'n', txt: st.jubPend ? 'Falta cobrar' : 'En camino', w: '' };
    return st.ratio < CMP.DN2 ? { cls: 'w2', txt: '▼▼ Mucho menos de lo habitual', w: 'mucho menos de lo habitual' } : st.ratio < CMP.DN1 ? { cls: 'w1', txt: '▼ Menos de lo habitual', w: 'menos de lo habitual' } : st.ratio >= CMP.UP1 ? { cls: 'ok', txt: '▲ Más de lo habitual', w: 'más de lo habitual' } : { cls: 'ok', txt: '✓ Habitual', w: 'dentro de lo habitual' };
  }
  /** resp: respuesta de la API `compare` (filas del mes, totales de los 6 meses anteriores y del año pasado, inflación). state: lo pendiente en el aparato (se suma al mes, como en Cuentas).
   *  today: {year, month, day}. tipo: 'Egreso' | 'Ingreso'. Para Ingreso, "Otros ingresos" (ventas de dólares, aportes) no entra en lo habitual y se muestra aparte. */
  function compareModel(resp, state, y, m, today, tipo) {
    var g = tipo === 'Egreso', curso = !!today && today.year === y && today.month === m, key = y + '-' + m, ix = y * 12 + m - 1, i;
    var months = resp.months || {}, infl = resp.infl || {}, ctl = resp.ctl || {}, prev = [];
    for (i = 1; i <= 6; i++) prev.push(cmpKey(ix - i));
    var ly = (y - 1) + '-' + m;
    // pesos del mes elegido si ya tiene índice; si no, los del último mes con índice anterior; sin ningún índice no se ajusta
    var L = null, best = -1;
    if (key in infl) L = key; else Object.keys(infl).forEach(function (k) { var x = cmpIdx(k); if (x < ix && x > best) best = x; });
    if (L === null && best >= 0) L = cmpKey(best);
    var missing = false;
    function factor(k) {
      if (!L) return 1;
      var f = 1, li = cmpIdx(L);
      for (var j = cmpIdx(k) + 1; j <= li; j++) { var kk = cmpKey(j); if (kk in infl) f *= 1 + infl[kk] / 100; else missing = true; }
      return f;
    }
    function keep(c) { return g || c !== CMP.OTROS; }
    function catsOf(k) { var o = (months[k] || {})[tipo] || {}, r = {}; Object.keys(o).forEach(function (c) { if (keep(c)) r[c] = o[c]; }); return r; }
    function tot(o) { return sumOf(Object.keys(o).map(function (c) { return o[c]; })); }
    var mv = monthView(resp.rows || [], state || { queue: [], recent: [] }, y, m), curAll = {}, cur = {}, otros = 0;
    (g ? mv.egreso : mv.ingreso).cats.forEach(function (c) { curAll[c.categoria] = c.total; if (keep(c.categoria)) cur[c.categoria] = c.total; });
    if (!g) otros = curAll[CMP.OTROS] || 0;
    var ms = prev.filter(function (k) { return tot(catsOf(k)) > 0; }), excl = [];
    if (ms.length >= 3) {
      var md = cmpMedian(ms.map(function (k) { return tot(catsOf(k)) * factor(k); }));
      excl = ms.filter(function (k) { return tot(catsOf(k)) * factor(k) < CMP.EXCL * md; });
      ms = ms.filter(function (k) { return excl.indexOf(k) < 0; });
    }
    var N = ms.length, curT = round2(tot(cur)), ref = N ? cmpHabit(ms.map(function (k) { return tot(catsOf(k)) * factor(k); })) : 0;
    var lyV = tot(catsOf(ly)) > 0 ? tot(catsOf(ly)) * factor(ly) : null;
    var names = {}; Object.keys(cur).forEach(function (c) { names[c] = 1; }); ms.forEach(function (k) { Object.keys(catsOf(k)).forEach(function (c) { names[c] = 1; }); });
    var cats = Object.keys(names).map(function (c) {
      var vals = ms.map(function (k) { return (catsOf(k)[c] || 0) * factor(k); }), r = cmpHabit(vals), v = cur[c] || 0;
      // categoría irregular: entre su mejor y su peor mes hay más de 1,5 veces lo habitual (con 4 meses o más)
      var spread = r > 0 && vals.length >= CMP.MIN_HIST ? (Math.max.apply(null, vals) - Math.min.apply(null, vals)) / r : 0;
      return { k: c, cur: v, ref: r, d: v - r, irr: spread >= CMP.IRR };
    });
    var jubPend = !g && cats.some(function (c) { return c.k === CMP.JUB && c.cur === 0 && c.ref > 0; });
    var st = { N: N, ratio: ref ? curT / ref : null, jubPend: jubPend }, S = cmpState(g, curso, st), diff = curT - ref;
    var days = curso ? new Date(y, m, 0).getDate() - today.day : null, marg = S.cls === 'ok' && diff > 0, $ = cmpMoney;
    var out = { g: g, curso: curso, N: N, dias: days, cur: curT, ref: ref, ly: lyV, ratio: st.ratio, st: S, cats: cats, otros: round2(otros), jubPend: jubPend, L: L, excl: excl, headPre: '', headB: '', sub: '', cardLine: '', cardExtra: '', bars: [], listTitle: '', list: [], listEmpty: '', otrosNote: '', fine: [] };
    // frase principal y línea de diferencia
    if (N === 0) { out.headPre = 'Todavía no hay meses anteriores con datos para comparar.'; out.cardLine = 'Todavía no hay meses anteriores para comparar.'; }
    else {
      var dn = days > 1 ? ' Quedan ' + days + ' días.' : days === 1 ? ' Queda 1 día.' : '';
      if (g) {
        out.headPre = (curso ? 'Vas ' : 'Gastaste '); out.headB = S.w;
        if (!S.w) { out.headPre = curso ? 'Llevas ' + $(curT) + ' de unos ' + $(ref) + ' habituales.' : 'Gastaste ' + $(curT) + '; lo habitual son unos ' + $(ref) + '.'; out.headB = ''; }
        out.sub = curso ? (diff < 0 ? 'Te quedan ' + $(-diff) + ' para llegar a lo habitual del mes.' : marg ? 'Estás ' + $(diff) + ' por encima, todavía dentro del margen habitual.' : 'Ya pasaste lo habitual por ' + $(diff) + '.')
          : $(Math.abs(diff)) + ' ' + (diff >= 0 ? 'más' : 'menos') + ' que lo habitual' + (marg ? ', dentro del margen' : '') + '.';
        out.cardLine = curso ? 'Llevas ' + $(curT) + ' de unos ' + $(ref) + ' habituales.' + dn : 'Gastaste ' + $(curT) + '; lo habitual son unos ' + $(ref) + '.';
      } else if (curso) {
        if (jubPend) { out.headPre = 'Todavía falta cobrar '; out.headB = 'la jubilación'; } else { out.headPre = 'Llevas cobrado '; out.headB = $(curT); }
        out.sub = diff < 0 ? 'Falta cobrar ' + $(-diff) + ' para llegar a lo habitual del mes.' : 'Ya cobraste lo habitual del mes.';
        out.cardLine = jubPend ? 'Todavía falta cobrar la jubilación.' : 'Llevas ' + $(curT) + ' de unos ' + $(ref) + ' habituales.';
      } else {
        out.headPre = 'Cobraste '; out.headB = S.w;
        if (!S.w) { out.headPre = 'Cobraste ' + $(curT) + '; lo habitual son unos ' + $(ref) + '.'; out.headB = ''; }
        out.sub = $(Math.abs(diff)) + ' ' + (diff >= 0 ? 'más' : 'menos') + ' que lo habitual.';
        out.cardLine = 'Cobraste ' + $(curT) + '; lo habitual son unos ' + $(ref) + '.';
      }
      if (S.cls === 'n' && S.txt === 'Sin comparar') out.sub = '';
    }
    if (otros > 0) { out.cardExtra = 'Además entraron ' + $(otros) + ' en Otros ingresos.'; out.otrosNote = 'Compara solo tus ingresos propios (Jubilación y ventas): ' + $(curT) + '. Además entraron ' + $(otros) + ' en Otros ingresos, que no se comparan con lo habitual.'; }
    // gráfico de 3 barras del total
    if (N > 0) {
      out.bars = [{ n: 'Este mes', s: curso ? 'hasta hoy' : '', v: curT, kind: 'cur' }, { n: 'Lo habitual', s: N === 6 ? 'últimos 6 meses' : N + ' meses con datos', v: ref, kind: 'ref' }];
      if (lyV !== null) out.bars.push({ n: 'Mismo mes', s: 'año pasado', v: lyV, kind: 'ly' });
    }
    // lo que más cambió: pocas categorías y solo las que pesan (3 % de lo habitual)
    var mat = CMP.MAT * ref, list;
    if (!g && curso) { list = cats.filter(function (c) { return c.k === CMP.JUB && c.cur === 0 && c.ref > 0; }); out.listTitle = 'Lo que falta'; out.listEmpty = 'Nada importante pendiente.'; }
    else {
      list = cats.filter(function (c) { return g ? c.d >= mat : Math.abs(c.d) >= mat; }).sort(function (a, b) { return g ? b.d - a.d : Math.abs(b.d) - Math.abs(a.d); }).slice(0, 3);
      out.listTitle = 'Lo que más cambió'; out.listEmpty = g ? 'Nada se salió de lo habitual.' : 'Nada se movió mucho.';
    }
    if (N === 0) list = [];
    out.list = list.map(function (c) { var base = g || c.d >= 0 ? $(c.d) + ' más que lo habitual' : curso ? 'Todavía falta ' + $(-c.d) : $(-c.d) + ' menos que lo habitual'; return { k: c.k, has: c.cur > 0, ref: c.ref, irr: c.irr, tag: g ? { t: 'Subió', c: 'bad' } : c.d >= 0 ? { t: 'Subió', c: 'good' } : { t: curso ? 'Falta' : 'Bajó', c: 'bad' }, phrase: base + ' (' + $(c.ref) + ')' }; }); // el valor habitual de esa categoría va entre paréntesis
    // gastos del mes en curso: lo llevado hasta hoy se compara con un mes completo
    if (g && curso && N > 0) out.mesNote = 'El mes no terminó: lo que llevas se compara con un mes completo.';
    // fijos y variables (solo gastos); lo habitual de cada grupo sale de sus propios meses, por eso no suma exacto con el total
    out.buckets = [];
    if (g && N > 0) {
      var fj = function (o) { return sumOf(CMP.FIJOS.map(function (c) { return o[c] || 0; })); };
      var bk = function (n, sub, v, r) { var d = v - r; return { n: n, sub: sub, cur: v, ref: r, tag: Math.round(Math.abs(d)) > 0 && Math.abs(d) >= CMP.MAT * r ? (d > 0 ? { t: 'Subió', c: 'bad' } : { t: 'Bajó', c: 'good' }) : null, phrase: (Math.round(Math.abs(d)) === 0 ? 'Igual que lo habitual' : $(Math.abs(d)) + (d > 0 ? ' más' : ' menos') + ' que lo habitual') + ' (' + $(r) + ')' }; };
      var fCur = fj(cur);
      out.buckets = [bk('Fijos', 'Servicios, Celular e Impuestos', fCur, cmpHabit(ms.map(function (k) { return fj(catsOf(k)) * factor(k); }))),
        bk('Variables', 'Todo lo demás', curT - fCur, cmpHabit(ms.map(function (k) { var o = catsOf(k); return (tot(o) - fj(o)) * factor(k); })))];
    }
    // tendencia: los 6 meses anteriores (en pesos del mes elegido) y este mes
    out.trend = [];
    if (N > 0) {
      out.trend = prev.slice().reverse().map(function (k) { var v = tot(catsOf(k)) * factor(k); return { k: k, n: cmpLabel(k).slice(0, 3), v: v, has: v > 0, excl: excl.indexOf(k) >= 0, cur: false }; })
        .concat([{ k: key, n: cmpLabel(key).slice(0, 3), v: curT, has: true, excl: false, cur: true }]);
    }
    // avisos al pie
    if (N > 0 && N < 6) out.fine.push('Basado en ' + N + ' de los 6 meses.' + (N < CMP.MIN_HIST ? ' Con menos de ' + CMP.MIN_HIST + ' meses no se muestran avisos.' : ''));
    excl.forEach(function (k) { out.fine.push('Se dejó afuera ' + cmpLabel(k) + ' de lo habitual: tiene muy pocos datos y parece incompleto.'); });
    if (!L) out.fine.push('No hay índices de inflación cargados: los montos no están ajustados.');
    else {
      out.fine.push('Montos en pesos ' + (curso ? 'de hoy' : 'de ' + cmpLabel(L)) + ', ajustados por inflación (INDEC).' + (missing ? ' Faltan índices de algunos meses: son aproximados.' : ''));
      if (L !== key) out.fine.push(cmpLabel(key).charAt(0).toUpperCase() + cmpLabel(key).slice(1) + ' todavía no tiene inflación publicada: se usa la de ' + cmpLabel(L) + (ctl[L] ? '' : ' (provisoria)') + '.');
      else if (!ctl[L]) out.fine.push('La inflación de ' + cmpLabel(L) + ' todavía no tiene control de INDEC (provisoria).');
    }
    return out;
  }

  function saldoOf(bal) { return round2(bal.ingreso.total - bal.egreso.total); }

  function shouldLock(lastActive, now, limitMs) { return now - lastActive >= limitMs; }

  function monthLabel(y, m) { return MESES[m - 1] + ' ' + y; }

  g.MamCore = {
    MESES: MESES, DEFAULT_LISTS: DEFAULT_LISTS, parseAmount: parseAmount, validateMov: validateMov, newId: newId,
    enqueueAdd: enqueueAdd, editMovement: editMovement, sync: sync, pendingCount: pendingCount, mergeRecent: mergeRecent, percents: percents, groupByCat: groupByCat, buildBlock: buildBlock, monthView: monthView, listView: listView, patchMonths: patchMonths, adoptRow: adoptRow, saldoOf: saldoOf,
    compareModel: compareModel, CMP: CMP, findRecentDup: findRecentDup, DUP_MS: DUP_MS, addHistory: addHistory, suggestions: suggestions, hashPin: hashPin, shouldLock: shouldLock, monthLabel: monthLabel
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);
