/* Interfaz de "Cuentas de mamá". Se monta con MamApp.start({root, storage, fetch, now, hash}). */
(function (g) {
  'use strict';
  var C = g.MamCore;
  var MIN_YEAR = 2015, MAX_MONTHS = 14, LOCK_MS = 5 * 60 * 1000, LOCAL_FAILS = 5, LOCAL_LOCK_MS = 60 * 1000, SYNC_EVERY_MS = 30000, TIMEOUT_MS = 30000;

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  var VERSION = '0.9.1'; // se muestra en el Inicio; subirla con cada publicación (y el service worker)
  function fmt(n) { return '$ ' + Number(n).toLocaleString('es-AR', { maximumFractionDigits: 2 }); }
  function hhmm(ts) { return new Date(ts).toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit' }); }

  function start(o) {
    var root = o.root, store = o.storage, doFetch = o.fetch || g.fetch.bind(g), now = o.now || Date.now;
    var S = {
      cfg: j('mam.cfg', null), pin: j('mam.pin', null), lists: j('mam.lists', C.DEFAULT_LISTS),
      state: j('mam.state', { queue: [], recent: [] }), hist: j('mam.hist', {}), lastPago: store.getItem('mam.lastpago') || '',
      screen: 'main', locked: true, sessionPin: null, lastActive: now(), keypad: '', msg: '', toast: '', syncing: false, syncMsg: '',
      fails: 0, failUntil: 0, form: null, mode: null, newPin: null, changing: false,
      view: 'home', stack: [], skipPop: 0, mf: null, mtipo: 'all', mlim: 100, balLoading: false, balErr: ''
    };
    var hist = o.history !== undefined ? o.history : g.history;
    function j(k, d) { try { var v = store.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } }
    function save(k, v) {
      try { store.setItem(k, JSON.stringify(v)); } catch (e) {
        if (k !== 'mam.bals' && k !== 'mam.cmps') throw e;
        Object.keys(v).sort(function (a, c) { return v[c].at - v[a].at; }).slice(3).forEach(function (x) { delete v[x]; }); // sin lugar: se guardan menos meses
        try { store.setItem(k, JSON.stringify(v)); } catch (e2) { /* sigue sin lugar: se usa lo que hay en memoria */ }
      }
    }
    function saveState() { save('mam.state', S.state); }
    S.bals = j('mam.bals', {}); S.cm = null; S.balTok = 0; // filas de cada mes consultado: {"2026-12": {rows, at}}
    Object.keys(S.bals).forEach(function (k) { if (!S.bals[k] || !Array.isArray(S.bals[k].rows)) delete S.bals[k]; }); // formato viejo (solo totales): se vuelve a pedir
    S.cmps = j('mam.cmps', {}); S.cmpTok = 0; S.cmpLoading = false; S.cmpErr = ''; S.ctab = 'Egreso'; // "Comparar": lo que devolvió la API por mes {"2026-12": {rows, months, infl, ctl, at}}
    Object.keys(S.cmps).forEach(function (k) { var x = S.cmps[k]; if (!x || !Array.isArray(x.rows) || !x.months || typeof x.months !== 'object') delete S.cmps[k]; });
    function cleanLists(l) { l.pagos = (l.pagos || []).filter(function (x) { return x !== 'Pago'; }); return l; } // "Pago" es un estado de cobro, no un medio de pago
    cleanLists(S.lists);

    // --- enlace de instalación: #k=CLAVE&u=URL ---
    // acepta el enlace completo (https://…/#k=…&u=…) o solo la parte desde "#"; devuelve true si lo instaló
    function installFrom(text) {
      var t = String(text || '').trim(), i = t.indexOf('#'), h = i >= 0 ? t.slice(i + 1) : t.replace(/^#/, '');
      if (!h) return false;
      var p = new URLSearchParams(h), k = p.get('k'), u = p.get('u');
      if (!k || !u || !/^https?:\/\/\S+$/.test(u)) return false;
      S.cfg = { key: k, url: u }; save('mam.cfg', S.cfg);
      store.removeItem('mam.pin'); S.pin = null; return true;
    }
    if (installFrom(o.hash) && o.clearHash) o.clearHash();

    function today() { var d = new Date(now()); return { year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate() }; }
    function freshForm(keep) {
      var t = today(), f = keep || {};
      return { concepto: f.concepto || 'Egreso', categoria: null, pago: f.pago || S.lastPago || '', detalle: '', total: '', year: f.year || t.year, month: f.month || t.month, editId: null, errors: [] };
    }
    S.form = freshForm();
    S.mode = S.pin ? 'unlock' : 'checking'; // unlock | enter | create1/2 | change1/2 | checking | offline

    // --- red ---
    function apiErr(kind, detail) { var e = new Error(kind); e.kind = kind; e.detail = detail; return e; }
    function netMsg(e) { S.detail = (e && e.detail) || ''; return e && e.kind === 'respuesta' ? 'El servidor respondió algo inesperado.' : 'Necesito internet para la primera vez.'; }
    function api(action, extra) {
      var body = Object.assign({ key: S.cfg.key, pin: S.sessionPin, action: action }, extra || {});
      var ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      var to = ctl ? setTimeout(function () { ctl.abort(); }, TIMEOUT_MS) : null;
      return doFetch(S.cfg.url, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(body), redirect: 'follow', signal: ctl && ctl.signal })
        .then(function (r) {
          return r.json().then(function (x) { return x; }, function () { throw apiErr('respuesta', 'el servidor no devolvió datos válidos (HTTP ' + r.status + ')'); });
        }, function (e) {
          if (e && e.name === 'AbortError') throw apiErr('timeout', 'tiempo de espera agotado');
          throw apiErr('red', 'no se pudo conectar (' + ((e && e.message) || 'error') + ')');
        })
        .then(function (x) { if (to) clearTimeout(to); return x; }, function (e) { if (to) clearTimeout(to); throw e; });
    }

    function applyStop(code, retryMs) {
      if (code === 'auth') { S.syncMsg = 'El PIN cambió. Volvé a ingresarlo.'; forgetPin('enter'); }
      else if (code === 'no_pin') { S.syncMsg = ''; forgetPin('checking'); checkStatus(); }
      else if (code === 'locked') S.syncMsg = 'Demasiados intentos. Probá en ' + Math.ceil((retryMs || 0) / 60000) + ' min.';
      else if (code === 'busy') S.syncMsg = 'Ocupado, reintento en un momento.';
      else if (code === 'offline') S.syncMsg = 'Sin conexión: se enviará después.';
      else S.syncMsg = 'No se pudo completar. Probá de nuevo.';
    }
    async function doSync() {
      if (S.syncing || !S.cfg || S.locked || !S.sessionPin) return;
      S.syncing = true; render();
      try {
        var res = await C.sync(S.state, function (op) {
          return api(op.type, { id: op.id, fila: op.fila, mov: op.mov }).then(function (r) { if (r && r.ok) { C.patchMonths(S.bals, op, r.fila); C.patchMonths(S.cmps, op, r.fila); } return r; }); // lo confirmado queda también en las filas guardadas
        });
        S.syncMsg = '';
        if (res.stopped) applyStop(res.stopped, res.retryMs);
        else if (res.failed) S.syncMsg = res.failed + ' movimiento(s) no se aceptaron. Revisalos abajo.';
        saveState(); if (res.sent) { save('mam.bals', S.bals); save('mam.cmps', S.cmps); }
        if (!res.stopped) refreshLists();
      } finally { S.syncing = false; render(); }
    }
    // --- navegación por niveles (Inicio → Anotar | Cuentas | Movimientos; Cuentas → Movimientos). Atrás sube un nivel en vez de cerrar la app ---
    function popView() {
      if (S.view === 'form' && S.form.editId) S.form = freshForm({ concepto: S.form.concepto, pago: S.form.pago, year: S.form.year, month: S.form.month });
      S.view = S.stack.length ? S.stack.pop() : 'home';
      render(); if (g.scrollTo) g.scrollTo(0, 0);
    }
    function go(v) {
      if (S.view === v) return;
      S.stack.push(S.view);
      if (hist && hist.pushState) hist.pushState({ v: v }, '');
      S.view = v; render(); if (g.scrollTo) g.scrollTo(0, 0);
    }
    function back() {
      if (!S.stack.length) return;
      popView();
      if (hist && hist.back) { S.skipPop++; setTimeout(function () { S.skipPop = 0; }, 800); hist.back(); } // el popstate que provoca este back() no debe subir otro nivel
    }
    function onPop() { if (S.skipPop > 0) { S.skipPop--; return; } if (S.stack.length) popView(); }

    // --- cuentas por mes (arranca en el mes en curso; se puede ir a meses anteriores) ---
    function ymKey(y, m) { return y + '-' + m; }
    function ymIdx(y, m) { return y * 12 + m - 1; }
    async function loadBalance(fresh) {
      if (S.locked || !S.sessionPin || !S.cfg) return;
      var tok = ++S.balTok, y = S.cm.year, m = S.cm.month; S.balLoading = true; S.balErr = ''; S.syncMsg = ''; render();
      try {
        if (C.pendingCount(S.state)) await doSync();
        if (S.locked || !S.sessionPin) return;
        var r = await api('balance', { year: y, month: m, fresh: !!fresh });
        if (r && r.ok) {
          S.bals[ymKey(y, m)] = Array.isArray(r.rows) ? { rows: r.rows, sinMonto: r.sinMonto || 0, at: now() } : { rows: [], legacy: { ingreso: r.ingreso, egreso: r.egreso }, at: now() }; // servidor viejo: solo totales
          var ks = Object.keys(S.bals).sort(function (a, c) { return S.bals[c].at - S.bals[a].at; });
          ks.slice(MAX_MONTHS).forEach(function (k) { delete S.bals[k]; });
          save('mam.bals', S.bals);
        } else if (tok === S.balTok) applyStop(r && r.error, r && r.retryMs);
      } catch (e) { if (tok === S.balTok) S.balErr = 'offline'; }
      finally { if (tok === S.balTok) { S.balLoading = false; render(); } } // si el usuario ya cambió de mes, esta respuesta no pisa la pantalla
    }
    /** Comparar: pide a la API el mes contra los 6 anteriores y el año pasado. Lo pendiente local se suma al mes al mostrarlo, así que no hace falta enviarlo antes. */
    async function loadCompare(fresh) {
      if (S.locked || !S.sessionPin || !S.cfg) return;
      var tok = ++S.cmpTok, y = S.cm.year, m = S.cm.month; S.cmpLoading = true; S.cmpErr = ''; render();
      try {
        var r = await api('compare', { year: y, month: m, fresh: !!fresh });
        if (S.locked || !S.sessionPin) return;
        if (r && r.ok && r.months) {
          S.cmps[ymKey(y, m)] = { rows: Array.isArray(r.rows) ? r.rows : [], months: r.months, infl: r.infl || {}, ctl: r.ctl || {}, at: now() };
          Object.keys(S.cmps).sort(function (a, c) { return S.cmps[c].at - S.cmps[a].at; }).slice(MAX_MONTHS).forEach(function (k) { delete S.cmps[k]; });
          save('mam.cmps', S.cmps);
        } else if (tok === S.cmpTok) { if (r && r.error === 'bad_request') S.cmpErr = 'api'; else applyStop(r && r.error, r && r.retryMs); } // servidor sin la acción `compare` (API vieja)
      } catch (e) { if (tok === S.cmpTok) S.cmpErr = 'offline'; }
      finally { if (tok === S.cmpTok) { S.cmpLoading = false; render(); } }
    }
    /** Vuelve a pedir lo que muestra la pantalla actual: Comparar, o Cuentas (con sus tarjetas de comparación) o Movimientos. */
    function loadMonth(fresh) { if (S.view === 'cmp') loadCompare(fresh); else { loadBalance(fresh); if (S.view === 'cuentas') loadCompare(fresh); } }
    function shiftMonth(d) {
      var t = today(), i = ymIdx(S.cm.year, S.cm.month) + d;
      if (i > ymIdx(t.year, t.month) || i < ymIdx(MIN_YEAR, 1)) return;
      S.cm = { year: Math.floor(i / 12), month: i % 12 + 1 }; S.mlim = 100; loadMonth();
    }
    function currentMonth() { S.cm = today(); S.mlim = 100; loadMonth(); }
    function openCuentas() { S.cm = today(); go('cuentas'); loadMonth(); }
    function openCmp() { S.cm = today(); S.ctab = 'Egreso'; go('cmp'); loadCompare(); } // desde el Inicio: mes en curso, Gastos
    function openCmpTab(tipo) { S.ctab = tipo === 'Ingreso' ? 'Ingreso' : 'Egreso'; go('cmp'); if (!S.cmps[ymKey(S.cm.year, S.cm.month)]) loadCompare(); } // desde una tarjeta de Cuentas: el mes que se estaba mirando
    /** Desde Comparar: los movimientos de una categoría del mes que se está mirando. */
    function cmpDrill(concepto, cat) { var cm = S.cm || today(); S.mf = { concepto: concepto, cats: [cat], label: cat }; S.mtipo = 'all'; S.mlim = 100; go('movs'); if (!S.bals[ymKey(cm.year, cm.month)]) loadBalance(); }
    function openMovs() { S.cm = today(); S.mf = null; S.mtipo = 'all'; S.mlim = 100; go('movs'); loadBalance(); }
    /** Desde Cuentas: ver los movimientos de una categoría (o de las "Otras", o de todo un tipo) del mes que se está mirando. */
    function drill(concepto, name, other) {
      var cm = S.cm || today(), ent = S.bals[ymKey(cm.year, cm.month)]; if (!ent) return;
      if (ent.legacy) return;
      var v = C.monthView(ent.rows, S.state, cm.year, cm.month), blk = C.buildBlock(concepto === 'Ingreso' ? v.ingreso : v.egreso, 3), label, cats = null;
      if (other) { var o = blk.items.filter(function (i) { return i.other; })[0]; cats = o ? o.members : []; label = concepto === 'Ingreso' ? 'Otros ingresos agrupados' : 'Otros gastos agrupados'; }
      else if (name) { cats = [name]; label = name; }
      else label = concepto === 'Ingreso' ? 'Todos los ingresos' : 'Todos los gastos';
      S.mf = { concepto: concepto, cats: cats, label: label }; S.mtipo = 'all'; S.mlim = 100; go('movs');
    }

    function flash(msg) { S.toast = msg; render(); setTimeout(function () { S.toast = ''; render(); }, 2500); }
    /** Botón ↻: envía lo pendiente y reemplaza la lista de enviados por lo que hay hoy en el Sheet. */
    async function refreshRecent() {
      if (S.refreshing || S.locked || !S.sessionPin || !S.cfg) return;
      S.refreshing = true; S.syncMsg = ''; render();
      try {
        await doSync();
        if (S.locked || !S.sessionPin) return;
        if (C.pendingCount(S.state) && S.syncMsg) return; // no se pudo enviar lo pendiente: no se toca la lista
        var r = await api('recent');
        if (r && r.ok) { C.mergeRecent(S.state, r.list); saveState(); flash('Lista actualizada ✓'); }
        else applyStop(r && r.error, r && r.retryMs);
      } catch (e) { S.syncMsg = 'Sin conexión: no se pudo actualizar.'; }
      finally { S.refreshing = false; render(); }
    }
    async function refreshLists() {
      try { var r = await api('lists'); if (r && r.ok && r.lists && r.lists.Egreso.length) { S.lists = cleanLists(r.lists); save('mam.lists', S.lists); render(); } } catch (e) { /* sin red */ }
    }

    // --- PIN / bloqueo ---
    function lock() { S.locked = true; S.sessionPin = null; S.keypad = ''; S.msg = ''; S.changing = false; S.newPin = null; S.view = 'home'; S.stack = []; if (S.pin) S.mode = 'unlock'; }
    function forgetPin(mode) { lock(); S.pin = null; store.removeItem('mam.pin'); S.mode = mode; }
    async function storePin(pin) { var salt = C.newId(); S.pin = { salt: salt, hash: await C.hashPin(pin, salt) }; save('mam.pin', S.pin); }
    async function checkStatus() {
      if (!S.cfg || S.pin) return;
      S.mode = 'checking'; S.msg = ''; S.detail = ''; render();
      try {
        var r = await api('status');
        if (r && r.ok) S.mode = r.hasPin ? 'enter' : 'create1';
        else { S.mode = 'offline'; S.msg = r && r.error === 'locked' ? 'Demasiados intentos. Probá más tarde.' : 'La clave de instalación no es válida. Pedí un enlace nuevo.'; }
      } catch (e) { S.mode = 'offline'; S.msg = netMsg(e); }
      render();
    }
    function touch() { S.lastActive = now(); }
    function tick() { if (!S.locked && C.shouldLock(S.lastActive, now(), LOCK_MS)) { lock(); render(); } }

    async function pinEntered(pin) {
      if (S.busy) return; S.busy = true;
      try { await pinEntered_(pin); } finally { S.busy = false; }
    }
    async function pinEntered_(pin) {
      if (!S.cfg) return;
      var m = S.mode;
      if (m === 'create1' || m === 'change1') { S.newPin = pin; S.mode = m === 'create1' ? 'create2' : 'change2'; S.msg = ''; S.keypad = ''; render(); return; }
      if (m === 'create2' || m === 'change2') {
        var back = m === 'create2' ? 'create1' : 'change1';
        if (pin !== S.newPin) { S.newPin = null; S.mode = back; S.msg = 'Los PIN no coinciden. Probá de nuevo.'; S.keypad = ''; render(); return; }
        try {
          var r2 = m === 'create2' ? await api('setup', { newPin: pin }) : await api('changepin', { newPin: pin });
          if (r2 && r2.ok) {
            await storePin(pin); S.sessionPin = pin; S.locked = false; S.changing = false; S.mode = 'unlock'; S.msg = ''; S.keypad = ''; S.newPin = null; touch();
            S.toast = m === 'change2' ? 'PIN cambiado ✓' : ''; render(); refreshLists(); doSync(); return;
          }
          S.newPin = null; S.keypad = '';
          if (r2 && r2.error === 'already_set') { S.mode = 'enter'; S.msg = 'Ya hay un PIN. Ingresalo.'; }
          else { S.mode = back; S.msg = r2 && r2.error === 'locked' ? 'Demasiados intentos. Probá más tarde.' : 'No se pudo guardar el PIN.'; }
        } catch (e) { S.newPin = null; S.mode = back; S.keypad = ''; S.msg = 'Necesito internet para guardar el PIN.'; }
        render(); return;
      }
      if (m === 'enter') { // aparato nuevo, el servidor ya tiene PIN: se valida y se guarda el hash local
        S.sessionPin = pin;
        try {
          var r = await api('auth');
          if (r && r.ok) { await storePin(pin); S.locked = false; S.mode = 'unlock'; S.msg = ''; S.keypad = ''; touch(); render(); refreshLists(); doSync(); return; }
          S.sessionPin = null;
          if (r && r.error === 'no_pin') { S.keypad = ''; await checkStatus(); return; }
          S.msg = r && r.error === 'locked' ? 'Demasiados intentos. Probá más tarde.' : 'PIN incorrecto.';
        } catch (e) { S.sessionPin = null; S.msg = netMsg(e); }
        S.keypad = ''; render(); return;
      }
      if (now() < S.failUntil) { S.msg = 'Esperá un minuto.'; S.keypad = ''; render(); return; }
      var hash = await C.hashPin(pin, S.pin.salt);
      if (hash === S.pin.hash) {
        S.fails = 0; S.locked = false; S.sessionPin = pin; S.msg = ''; S.keypad = ''; touch(); render(); doSync(); return;
      }
      S.fails++; S.keypad = '';
      if (S.fails >= LOCAL_FAILS) { S.failUntil = now() + LOCAL_LOCK_MS; S.fails = 0; S.msg = 'Demasiados intentos. Esperá un minuto.'; }
      else S.msg = 'PIN incorrecto.';
      render();
    }

    // --- acciones del formulario ---
    function readForm() {
      var f = S.form, amt = C.parseAmount(f.total);
      return { year: f.year, month: f.month, concepto: f.concepto, categoria: f.categoria, detalle: (f.detalle || '').trim(), total: amt, pago: f.pago };
    }
    function movSig(m) { return JSON.stringify([Number(m.year), Number(m.month), m.concepto, m.categoria, m.total, String(m.detalle || '').toLowerCase(), m.pago]); }
    function dupNote() {
      if (!S.dupSig || movSig(readForm()) !== S.dupSig) return '';
      var m = readForm(), min = Math.max(1, Math.round((Number(now()) - S.dupAt) / 60000));
      return '<p class="note" data-k="dup">Hace ' + min + ' min anotaste lo mismo (' + esc(m.categoria) + ' · ' + fmt(m.total) + '). Si es otro movimiento, toca Guardar otra vez.</p>';
    }
    function save1() {
      var f = S.form, mov = readForm();
      var v = C.validateMov(mov, now(), S.lists);
      if (isNaN(mov.total)) { v.ok = false; v.errors = v.errors.filter(function (e) { return e.indexOf('monto') < 0; }); v.errors.push('El monto no se entiende. Ejemplo: 1500 o 1.500,50'); }
      if (!v.ok) { f.errors = v.errors; render(); return; }
      if (!f.editId) { // aviso de repetido: lo mismo anotado hace pocos minutos; al tocar Guardar otra vez se guarda
        var dup = C.findRecentDup(S.state, mov, Number(now())), sig = movSig(mov);
        if (dup && S.dupSig !== sig) { S.dupSig = sig; S.dupAt = dup.at; render(); return; }
      }
      S.dupSig = null;
      if (f.editId) C.editMovement(S.state, f.editId, mov); else C.enqueueAdd(S.state, mov, undefined, Number(now()));
      S.state.recent = S.state.recent.slice(); S.hist = C.addHistory(S.hist, mov.categoria, mov.detalle); save('mam.hist', S.hist);
      S.lastPago = mov.pago; store.setItem('mam.lastpago', S.lastPago);
      saveState();
      S.toast = (mov.concepto === 'Egreso' ? 'Gasto' : 'Ingreso') + (f.editId ? ' corregido: ' : ' guardado: ') + fmt(mov.total) + ' ✓';
      S.form = freshForm({ concepto: mov.concepto, pago: mov.pago, year: mov.year, month: mov.month });
      touch(); back(); doSync();
      setTimeout(function () { S.toast = ''; render(); }, 2500);
    }
    function edit(id) {
      var it = S.state.recent.filter(function (x) { return x.id === id; })[0];
      if (!it) { // movimiento del Sheet que no está en la lista local (otro aparato, o más viejo que los últimos 30)
        var cm = S.cm || today(), ent = S.bals[ymKey(cm.year, cm.month)];
        var row = ent && C.monthView(ent.rows, S.state, cm.year, cm.month).items.filter(function (x) { return x.id === id; })[0];
        if (!row) return;
        C.adoptRow(S.state, id, row.fila, { year: row.year, month: row.month, concepto: row.concepto, categoria: row.categoria, detalle: row.detalle, total: row.total, pago: row.pago }); saveState();
        it = S.state.recent.filter(function (x) { return x.id === id; })[0];
      }
      var m = it.mov;
      S.form = { concepto: m.concepto, categoria: m.categoria, pago: m.pago, detalle: m.detalle || '', total: String(m.total).replace('.', ','), year: m.year, month: m.month, editId: id, errors: [] };
      if (S.view === 'form') render(); else go('form');
    }

    // --- vistas ---
    var TITLES = { unlock: 'Ingresá tu PIN', enter: 'Ingresá tu PIN', create1: 'Elegí un PIN de 4 números', create2: 'Repetí el PIN', change1: 'Elegí el PIN nuevo', change2: 'Repetí el PIN nuevo' };
    function viewPin() {
      if (!S.cfg) return '<div class="card" data-k="install"><h1>Cuentas de mamá</h1><p>Esta app todavía no está instalada en este aparato. Pegá acá el enlace de instalación que te pasó Ale.</p>' +
        '<input data-k="link" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="Pegá el enlace acá">' +
        (S.msg ? '<p class="err" data-k="install-msg">' + esc(S.msg) + '</p>' : '') + '<button class="btn primary" data-act="install-link" data-k="install-link">Instalar</button></div>';
      if (S.mode === 'checking') return '<div class="card"><h1>Cuentas de mamá</h1><p data-k="pin-msg">Conectando…</p></div>';
      if (S.mode === 'offline') return '<div class="card"><h1>Cuentas de mamá</h1><p class="err" data-k="pin-msg">' + esc(S.msg) + '</p>' + (S.detail ? '<p><small data-k="pin-detail">Detalle: ' + esc(S.detail) + '</small></p>' : '') + '<button class="btn" data-act="retry">Reintentar</button></div>';
      var dots = ''; for (var i = 0; i < 4; i++) dots += '<span class="dot' + (i < S.keypad.length ? ' on' : '') + '"></span>';
      var keys = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '', '0', '⌫'].map(function (k) {
        return k === '' ? '<span></span>' : '<button class="key" data-act="key" data-v="' + k + '">' + k + '</button>';
      }).join('');
      return '<div class="card pin"><h1>' + TITLES[S.mode] + '</h1><div class="dots">' + dots + '</div><p class="err" data-k="pin-msg">' + esc(S.msg || S.syncMsg) + '</p><div class="keys">' + keys + '</div>' +
        (S.changing ? '<p><button class="btn small" data-act="cancel-pin">Cancelar</button></p>' : '') + '</div>';
    }
    function chips(items, sel, act) {
      return items.map(function (x) { return '<button class="chip' + (x === sel ? ' sel' : '') + '" data-act="' + act + '" data-v="' + esc(x) + '">' + esc(x) + '</button>'; }).join('');
    }
    function toast() { return '<div class="toast' + (S.toast ? ' show' : '') + '" data-k="toast">' + esc(S.toast) + '</div>'; }
    function refreshBtn(act, label) {
      return '<button class="refresh' + (S.refreshing || (S.view === 'cmp' ? S.cmpLoading : S.balLoading) ? ' spin' : '') + '" data-act="' + act + '" data-k="' + (act === 'refresh' ? 'refresh' : 'reload-bal') + '" aria-label="' + label + '" title="Actualizar"' + (S.refreshing || (S.view === 'cmp' ? S.cmpLoading : S.balLoading) ? ' disabled' : '') + '>↻</button>';
    }
    function liHtml(mv, status, err, id, editable) {
      var st = status === 'sent' ? '✓' : status === 'error' ? '⚠ ' + esc(err) : '⏳ pendiente';
      return '<li class="' + status + ' ' + (mv.concepto === 'Egreso' ? 'egr' : 'ing') + '"><div><b>' + (mv.concepto === 'Egreso' ? '− ' : '+ ') + fmt(mv.total) + '</b> · ' + esc(mv.categoria) + (mv.detalle ? ' · ' + esc(mv.detalle) : '') +
        '<br><small>' + (mv.concepto === 'Egreso' ? 'Gasto' : 'Ingreso') + ' · ' + esc(C.monthLabel(mv.year, mv.month)) + ' · ' + esc(mv.pago) + ' · ' + st + '</small></div>' +
        (editable ? '<button class="btn small" data-act="edit" data-v="' + esc(id) + '">Corregir</button>' : '') + '</li>';
    }
    function viewHome() {
      var t = today(), pend = C.pendingCount(S.state);
      var recent = S.state.recent.slice(0, 15).map(function (r) { return liHtml(r.mov, r.status, r.err, r.id, true); }).join('');
      return '<div data-k="home"><header><h1>Cuentas de mamá</h1><button class="badge' + (pend ? ' warn' : '') + '" data-act="sync" data-k="pending">' + (S.syncing ? 'Enviando…' : pend ? pend + ' sin enviar' : 'Todo enviado ✓') + '</button></header>' +
        (S.syncMsg ? '<p class="note">' + esc(S.syncMsg) + '</p>' : '') +
        '<button class="bigbtn nav" data-act="open-cuentas" data-k="open-cuentas"><span>Cuentas de ' + C.MESES[t.month - 1] + '</span><span>›</span></button>' +
        '<button class="bigbtn nav" data-act="open-cmp" data-k="open-cmp"><span>Comparar con lo habitual</span><span>›</span></button>' +
        '<button class="bigbtn nav" data-act="open-movs" data-k="open-movs"><span>Movimientos de ' + C.MESES[t.month - 1] + '</span><span>›</span></button>' +
        '<button class="bigbtn primary" data-act="go-form" data-k="go-form">+ Anotar</button>' +
        '<div class="h2row"><h2>Últimas anotaciones</h2>' + refreshBtn('refresh', 'Actualizar la lista') + '</div>' +
        (recent ? '<ul class="recent" data-k="recent">' + recent + '</ul>' : '<p class="muted">Todavía no hay movimientos en este aparato.</p>') +
        '<p class="foot"><button class="linkbtn" data-act="change-pin" data-k="change-pin">Cambiar PIN</button></p><p class="ver" data-k="ver">Versión ' + VERSION + '</p>' + toast() + '</div>';
    }
    function blockHtml(title, cls, blk, empty, concepto, items, chip, extra) {
      var n = items.filter(function (i) { return i.concepto === concepto; }).length;
      var rows = blk.items.map(function (it) {
        return '<button class="barrow" data-act="drill" data-c="' + concepto + '" data-v="' + (it.other ? '' : esc(it.name)) + '"' + (it.other ? ' data-o="1"' : '') + '><span class="bartop"><span>' + esc(it.name) + '</span><span>' + fmt(it.amount) + ' · ' + it.pct + '%</span></span><span class="bar' + (it.other ? ' other' : '') + '"><i style="width:' + it.width + '%"></i></span></button>';
      }).join('');
      return '<section class="blk ' + cls + '" data-k="blk-' + cls + '"><div class="blkhd"><h2>' + title + '</h2>' + (chip || '') + '</div><div class="amt">' + fmt(blk.total) + '</div>' + (extra || '') + (rows || '<p class="muted">' + esc(empty) + '</p>') +
        (n ? '<button class="seeall" data-act="drill" data-c="' + concepto + '" data-v="" data-k="all-' + cls + '">Ver ' + (n === 1 ? 'el movimiento' : 'los ' + n + ' movimientos') + ' ›</button>' : '') + '</section>';
    }
    function mname(y, m) { return C.MESES[m - 1] + ' ' + y; }
    /** Selector de mes (Cuentas, Movimientos y Comparar): el mes que se mira es el bloque azul oscuro del centro (solo el mes en curso lleva el subtítulo "mes en curso");
     *  flechas claras a los lados con el mes al que llevan; y, solo si se mira otro mes, un botón claro "Mes en curso". */
    function monthNav(cm, t) {
      var i = ymIdx(cm.year, cm.month), it = ymIdx(t.year, t.month), pi = i - 1, ni = i + 1, pm = { year: Math.floor(pi / 12), month: pi % 12 + 1 }, nm = { year: Math.floor(ni / 12), month: ni % 12 + 1 };
      var ab = function (x) { return C.MESES[x.month - 1].slice(0, 3) + (x.year !== cm.year ? ' ' + x.year : ''); }, noPrev = i <= ymIdx(MIN_YEAR, 1), noNext = i >= it, nm0 = mname(cm.year, cm.month);
      var arr = function (act, glyph, sub, dis, label) { return '<button class="arr" data-act="' + act + '" data-k="' + act + '" aria-label="' + label + '"' + (dis ? ' disabled' : '') + '><b>' + glyph + '</b><small>' + sub + '</small></button>'; };
      return '<div data-k="mnav"><div class="mm">' + arr('prev-month', '‹', noPrev ? '&nbsp;' : ab(pm), noPrev, noPrev ? 'No hay meses anteriores' : 'Mes anterior: ' + mname(pm.year, pm.month)) +
        '<div class="mes" data-k="mes"><span class="n" data-k="mes-n">' + nm0.charAt(0).toUpperCase() + nm0.slice(1) + '</span>' + (i === it ? '<span class="s">mes en curso</span>' : '') + '</div>' +
        arr('next-month', '›', noNext ? '&nbsp;' : ab(nm), noNext, noNext ? 'No hay meses futuros' : 'Mes siguiente: ' + mname(nm.year, nm.month)) + '</div>' +
        (i === it ? '' : '<button class="volver" data-act="cur-month" data-k="cur-month">Mes en curso</button>') + '</div>';
    }
    function noData(name) { return '<p class="muted" data-k="bal-msg">' + (S.balLoading ? 'Cargando…' : S.balErr ? 'Sin conexión. No tengo guardados los datos de ' + esc(name) + '.' : 'No se pudieron cargar los datos.') + '</p>'; }
    function viewCuentas() {
      var t = today(), cm = S.cm || t, name = mname(cm.year, cm.month), ent = S.bals[ymKey(cm.year, cm.month)], body, foot = '';
      if (ent) {
        var v = ent.legacy ? { items: [], ingreso: ent.legacy.ingreso, egreso: ent.legacy.egreso } : C.monthView(ent.rows, S.state, cm.year, cm.month), sal = C.saldoOf(v), sign = sal > 0 ? '+ ' : sal < 0 ? '− ' : '', empty = 'Sin movimientos en ' + name + '.';
        var oi = v.ingreso.cats.filter(function (x) { return x.categoria === 'Otros ingresos'; })[0], otros = oi ? oi.total : 0, propios = v.ingreso.total - otros, sal2 = sal - otros;
        var ingNote = otros > 0 ? '<p class="cmpfine ingnote" data-k="ing-nota">Propios ' + fmt(propios) + ' + Otros ingresos ' + fmt(otros) + '</p>' : '';
        body = blockHtml('Ingresos', 'ing', C.buildBlock(v.ingreso, 3), empty, 'Ingreso', v.items, cmpChip(cm, 'Ingreso'), ingNote) + blockHtml('Gastos', 'egr', C.buildBlock(v.egreso, 3), empty, 'Egreso', v.items, cmpChip(cm, 'Egreso')) +
          '<section class="blk saldo" data-k="blk-saldo"><h2>Saldo</h2><div class="amt ' + (sal > 0 ? 'pos' : sal < 0 ? 'neg' : '') + '" data-k="saldo">' + sign + fmt(Math.abs(sal)) + '</div>' + (otros > 0 ? '<p class="cmpfine ingnote" data-k="saldo-sin">Sin Otros ingresos: ' + (sal2 > 0 ? '+ ' : sal2 < 0 ? '− ' : '') + fmt(Math.abs(sal2)) + '</p>' : '') + '</section>' +
          (ent.sinMonto > 0 ? '<p class="note" data-k="sin-monto">⚠ ' + (ent.sinMonto === 1 ? '1 movimiento de este mes no tiene un monto válido y no suma' : ent.sinMonto + ' movimientos de este mes no tienen un monto válido y no suman') + ' en los totales.</p>' : '');
        foot = '<p class="muted" data-k="bal-at">' + (S.balErr ? 'Sin conexión. Datos de las ' : 'Actualizado a las ') + hhmm(ent.at) + '</p>';
      } else {
        body = '<section class="blk ing"><h2>Ingresos</h2></section><section class="blk egr"><h2>Gastos</h2></section><section class="blk saldo"><h2>Saldo</h2></section>' + noData(name);
      }
      return '<div data-k="cuentas"><div class="topbar"><button class="back" data-act="back" data-k="back">‹ Volver</button>' + refreshBtn('reload-bal', 'Actualizar las cuentas') + '</div>' +
        '<h1 class="ttl" data-k="ttl">Cuentas</h1>' + monthNav(cm, t) + body + foot + toast() + '</div>';
    }
    function movsList(lv, grouped, lim) {
      var one = function (i) { return liHtml(i, i.status, i.err, i.id, i.editable); };
      if (!grouped) return '<ul class="recent" data-k="movs-list">' + lv.items.slice(0, lim).map(one).join('') + '</ul>';
      var left = lim;
      return '<div data-k="movs-list">' + C.groupByCat(lv.items).map(function (gp) {
        if (left <= 0) return '';
        var part = gp.items.slice(0, left); left -= part.length;
        return '<h3 class="grp ' + (gp.concepto === 'Ingreso' ? 'ing' : 'egr') + '" data-k="grp">' + esc(gp.categoria) + '</h3><p class="grpsub">' + gp.count + (gp.count === 1 ? ' movimiento' : ' movimientos') + ' · ' + fmt(gp.total) + '</p><ul class="recent">' + part.map(one).join('') + '</ul>';
      }).join('') + '</div>';
    }
    // --- Comparar con lo habitual (modelo y textos en core.js: MamCore.compareModel) ---
    function money(n) { return '$\u00a0' + Math.round(n).toLocaleString('es-AR'); } // espacio que no se parte
    function cmpModel(cm, tipo) { var ent = S.cmps[ymKey(cm.year, cm.month)], t = today(); return ent ? C.compareModel(ent, S.state, cm.year, cm.month, t, tipo) : null; }
    /** Palabra de estado dentro del bloque de Ingresos y de Gastos de Cuentas; tocarla abre Comparar en ese tab. Solo si ya llegó la comparación del mes. */
    function cmpChip(cm, tipo) {
      if (!S.cmps[ymKey(cm.year, cm.month)]) return '';
      var md = cmpModel(cm, tipo);
      return '<button class="cmpchip ' + md.st.cls + '" data-act="cmp-card" data-v="' + tipo + '" data-k="chip-' + (tipo === 'Egreso' ? 'egr' : 'ing') + '">' + esc(md.st.txt) + ' ›</button>';
    }
    function tagHtml(t) { return t ? '<span class="tag ' + t.c + '" data-k="tag">' + esc(t.t) + '</span>' : ''; }
    function cmpShort(n) { return n >= 1e6 ? (n / 1e6).toFixed(1).replace('.', ',') + ' M' : Math.round(n / 1000) + ' mil'; }
    /** Tendencia: los 6 meses anteriores (en pesos del mes elegido) y este mes, con la línea de lo habitual. */
    function cmpTrend(md) {
      if (!md.trend.length) return '';
      var H = 130, mx = Math.max.apply(null, md.trend.map(function (b) { return b.v; }).concat([md.ref, 1])) * 1.08, cls = md.g ? 'egr' : 'ing';
      return '<div class="cmpsec" data-k="cmp-trend-t">Últimos meses</div><div class="cmpchart" data-k="cmp-trend"><div class="trow" style="height:' + H + 'px" role="img" aria-label="' +
        esc(md.trend.map(function (b) { return b.n + ' ' + (b.has ? money(b.v) : 'sin datos'); }).join('; ') + '; lo habitual ' + money(md.ref)) + '">' +
        '<div class="tref" style="bottom:' + Math.round(md.ref / mx * H) + 'px"><span>lo habitual</span></div>' +
        md.trend.map(function (b) { return '<div class="tcol"><div class="tbr ' + (b.cur ? cls : b.excl ? 'ly' : 'ref') + '" style="height:' + (b.has ? Math.max(Math.round(b.v / mx * H), 3) : 0) + 'px"></div></div>'; }).join('') + '</div>' +
        '<div class="tlb">' + md.trend.map(function (b) { return '<div' + (b.cur ? ' class="on"' : '') + '>' + esc(b.n) + '</div>'; }).join('') + '</div>' +
        '<p class="cmpfine" data-k="cmp-trend-n">' + (md.curso ? 'Este mes, hasta hoy: ' : 'Este mes: ') + money(md.cur) + ' · lo habitual: ' + money(md.ref) + '. Barras claras: meses dejados afuera de lo habitual.</p></div>';
    }
    /** Fijos y variables (solo Gastos). */
    function cmpBuckets(md) {
      if (!md.buckets.length) return '';
      return '<div class="cmpsec" data-k="cmp-bk-t">Fijos y variables</div><div data-k="cmp-bk">' + md.buckets.map(function (b) {
        return '<div class="cmpmv" data-k="bk-' + (b.n === 'Fijos' ? 'fijos' : 'var') + '"><span class="cmpn"><span class="cmpt"><span>' + esc(b.n) + '</span>' + tagHtml(b.tag) + '</span><span>' + money(b.cur) + '</span></span><span class="cmpsub">' + esc(b.sub) + '</span><span class="cmpp">' + esc(b.phrase) + '</span></div>';
      }).join('') + '</div>';
    }
    function cmpChart(md) {
      if (!md.bars.length) return '';
      var mx = Math.max.apply(null, md.bars.map(function (b) { return b.v; }).concat([1])), cls = { cur: md.g ? 'egr' : 'ing', ref: 'ref', ly: 'ly' };
      return '<div class="cmpchart" data-k="cmp-chart"><div class="cmprow" role="img" aria-label="' + esc(md.bars.map(function (b) { return b.n + ' ' + money(b.v); }).join('; ')) + '">' +
        md.bars.map(function (b) { return '<div class="cmpcol"><div class="cmpv">' + money(b.v) + '</div><div class="cmpbr ' + cls[b.kind] + '" style="height:' + Math.max(b.v / mx * 150, 3) + 'px"></div></div>'; }).join('') + '</div>' +
        '<div class="cmplb">' + md.bars.map(function (b) { return '<div>' + esc(b.n) + (b.s ? '<small>' + esc(b.s) + '</small>' : '') + '</div>'; }).join('') + '</div></div>';
    }
    function noCmp(name) {
      return '<p class="muted" data-k="cmp-msg">' + (S.cmpLoading ? 'Cargando…' : S.cmpErr === 'api' ? 'Esta función todavía no está disponible en el servidor.' : S.cmpErr ? 'Sin conexión. No tengo guardados los datos de ' + esc(name) + '.' : 'No se pudieron cargar los datos.') + '</p>';
    }
    function viewCmp() {
      var t = today(), cm = S.cm || t, name = mname(cm.year, cm.month), ent = S.cmps[ymKey(cm.year, cm.month)], g = S.ctab === 'Egreso', body, foot = '';
      var tabs = '<div class="seg" data-k="ctabs">' + [['Egreso', 'Gastos'], ['Ingreso', 'Ingresos']].map(function (x) { return '<button class="' + (S.ctab === x[0] ? 'sel ' + (x[0] === 'Egreso' ? 'egr' : 'ing') : '') + '" data-act="ctab" data-v="' + x[0] + '" aria-pressed="' + (S.ctab === x[0]) + '">' + x[1] + '</button>'; }).join('') + '</div>';
      if (ent) {
        var md = cmpModel(cm, S.ctab), concepto = g ? 'Egreso' : 'Ingreso';
        var items = md.list.map(function (it) {
          var inner = '<span class="cmpn"><span class="cmpt"><span>' + esc(it.k) + '</span>' + tagHtml(it.tag) + '</span>' + (it.has ? '<span class="cmpgo">›</span>' : '') + '</span><span class="cmpp">' + esc(it.phrase) + '</span>' + (it.irr ? '<span class="cmpsub" data-k="irr">varía mucho de un mes a otro</span>' : '');
          return it.has ? '<button class="cmpmv" data-act="cmp-cat" data-c="' + concepto + '" data-v="' + esc(it.k) + '">' + inner + '</button>' : '<div class="cmpmv">' + inner + '</div>';
        }).join('');
        body = '<div class="cmpbig" data-k="cmp-head">' + esc(md.headPre) + (md.headB ? '<b>' + esc(md.headB) + '</b>' : '') + (md.sub ? '<span class="sub">' + esc(md.sub) + '</span>' : '') + '</div>' + (md.otrosNote ? '<p class="cmpfine" data-k="cmp-otros">' + esc(md.otrosNote) + '</p>' : '') + cmpChart(md) + (md.mesNote ? '<p class="cmpfine" data-k="cmp-mesnote">' + esc(md.mesNote) + '</p>' : '') + cmpTrend(md) + cmpBuckets(md) +
          (md.N ? '<div class="cmpsec" data-k="cmp-list-t">' + esc(md.listTitle) + '</div><div data-k="cmp-list">' + (items || '<div class="cmpnone">' + esc(md.listEmpty) + '</div>') + '</div>' : '') +
          '<p class="cmpfine" data-k="cmp-fine">' + md.fine.map(esc).join(' ') + '</p>';
        foot = '<p class="muted" data-k="bal-at">' + (S.cmpErr ? 'Sin conexión. Datos de las ' : 'Actualizado a las ') + hhmm(ent.at) + '</p>';
      } else body = noCmp(name);
      return '<div data-k="cmp"><div class="topbar"><button class="back" data-act="back" data-k="back">‹ Volver</button>' + refreshBtn('reload-bal', 'Actualizar la comparación') + '</div>' +
        '<h1 class="ttl" data-k="ttl">Comparar</h1>' + monthNav(cm, t) + tabs + body + foot + toast() + '</div>';
    }
    function viewMovs() {
      var t = today(), cm = S.cm || t, name = mname(cm.year, cm.month), ent = S.bals[ymKey(cm.year, cm.month)], mf = S.mf, body, foot = '';
      var bar = mf ? '<p class="filt" data-k="filtro">Solo: <b>' + esc(mf.label) + '</b> <button class="linkbtn" data-act="mf-clear" data-k="mf-clear">Ver todos</button></p>' :
        '<div class="seg" data-k="tipos">' + [['all', 'Todos'], ['Egreso', 'Gastos'], ['Ingreso', 'Ingresos']].map(function (x) { return '<button class="' + (S.mtipo === x[0] ? 'sel' + (x[0] === 'Egreso' ? ' egr' : x[0] === 'Ingreso' ? ' ing' : '') : '') + '" data-act="mtipo" data-v="' + x[0] + '">' + x[1] + '</button>'; }).join('') + '</div>';
      if (ent) {
        var v = C.monthView(ent.rows, S.state, cm.year, cm.month), kind = mf ? mf.concepto : S.mtipo, lv = C.listView(v.items, mf ? { tipo: mf.concepto, cats: mf.cats } : { tipo: S.mtipo });
        var tot = kind === 'Ingreso' ? 'Total ' + fmt(lv.ingreso) : kind === 'Egreso' ? 'Total ' + fmt(lv.egreso) : 'Ingresos ' + fmt(lv.ingreso) + ' · Gastos ' + fmt(lv.egreso);
        body = '<p class="sumline" data-k="movs-sum">' + lv.count + (lv.count === 1 ? ' movimiento' : ' movimientos') + (lv.count ? ' · ' + tot : '') + '</p>' +
          (lv.count ? movsList(lv, mf && (!mf.cats || mf.cats.length > 1), S.mlim) +
            (lv.count > S.mlim ? '<button class="btn" data-act="mmore" data-k="mmore">Mostrar más (' + (lv.count - S.mlim) + ')</button>' : '') :
            '<p class="muted" data-k="movs-empty">Sin movimientos' + (mf ? ' de esta categoría' : '') + ' en ' + esc(name) + '.</p>');
        foot = '<p class="muted" data-k="bal-at">' + (S.balErr ? 'Sin conexión. Datos de las ' : 'Actualizado a las ') + hhmm(ent.at) + '</p>';
      } else body = noData(name);
      if (ent && ent.legacy) body = '<p class="err" data-k="movs-old">Falta actualizar el servidor para ver los movimientos. Avisale a Ale.</p>';
      return '<div data-k="movs"><div class="topbar"><button class="back" data-act="back" data-k="back">‹ Volver</button>' + refreshBtn('reload-bal', 'Actualizar los movimientos') + '</div>' +
        '<h1 class="ttl" data-k="ttl">' + (mf ? esc(mf.label) : 'Movimientos') + '</h1>' + monthNav(cm, t) + bar + body + foot + toast() + '</div>';
    }
    // selector propio de mes y año (botones): las listas nativas no abren en el ícono de iOS 15
    function cap(x) { return x.charAt(0).toUpperCase() + x.slice(1); }
    // sugerencias de detalle: botones propios (la lista nativa del navegador mezclaba sus sugerencias con el teclado de iOS)
    function sugHtml(f) {
      return C.suggestions(S.hist, f.categoria || '', f.detalle).map(function (d) { return '<button class="chip sugchip" data-act="sug" data-v="' + esc(d) + '">' + esc(d) + '</button>'; }).join('');
    }
    function monthPicker(f, t) {
      var months = C.MESES.map(function (m, i) {
        var n = i + 1; return '<button class="pick' + (n === f.month ? ' sel' : '') + (n === t.month && f.year === t.year ? ' now' : '') + '" data-act="month" data-v="' + n + '" aria-pressed="' + (n === f.month) + '">' + cap(m.slice(0, 3)) + '</button>';
      }).join('');
      var years = []; for (var y = MIN_YEAR; y <= t.year + 1; y++) years.push(y);
      var other = f.month !== t.month || f.year !== t.year;
      return '<p class="sumline' + (other ? ' warn' : '') + '" data-k="mes-sel">' + (other ? '⚠ Anotando en ' : 'Anotando en ') + '<b>' + esc(C.MESES[f.month - 1] + ' ' + f.year) + '</b>' + (other ? ' (no es el mes actual)' : '') + '</p>' +
        '<div class="mgrid" data-k="months">' + months + '</div>' +
        '<h2>Año</h2><select data-k="year">' + years.map(function (y) { return '<option' + (y === f.year ? ' selected' : '') + '>' + y + '</option>'; }).join('') + '</select>';
    }
    function viewForm() {
      var f = S.form, cats = S.lists[f.concepto] || [], t = today();
      var errs = f.errors.length ? '<div class="err" data-k="errors">' + f.errors.map(esc).join('<br>') + '</div>' : '';
      return '<div data-k="form"><div class="topbar"><button class="back" data-act="back" data-k="back">‹ Volver</button></div><h1 class="ttl">' + (f.editId ? 'Corregir' : 'Anotar') + '</h1>' +
        (f.editId ? '<div class="banner">Estás corrigiendo un movimiento <button class="btn small" data-act="cancel-edit">Cancelar</button></div>' : '') +
        '<div class="seg" data-k="concepto"><button class="' + (f.concepto === 'Egreso' ? 'sel egr' : '') + '" data-act="concepto" data-v="Egreso">Gasto</button><button class="' + (f.concepto === 'Ingreso' ? 'sel ing' : '') + '" data-act="concepto" data-v="Ingreso">Ingreso</button></div>' +
        '<h2>Categoría</h2><div class="chips" data-k="cats">' + chips(cats, f.categoria, 'cat') + '</div>' +
        '<h2>Monto</h2><input data-k="total" class="big" inputmode="decimal" autocomplete="off" placeholder="$ 0" value="' + esc(f.total) + '">' +
        '<h2>Detalle <small>(opcional)</small></h2><input data-k="detalle" maxlength="80" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" enterkeyhint="done" placeholder="Ej: super" value="' + esc(f.detalle) + '"><div class="chips sugs" data-k="sugs">' + sugHtml(f) + '</div>' +
        '<h2>Pago</h2><div class="chips" data-k="pagos">' + chips(S.lists.pagos, f.pago, 'pago') + '</div>' +
        '<h2>Mes</h2>' + monthPicker(f, t) +
        errs + dupNote() + '<button class="btn primary" data-act="save" data-k="save">' + (f.editId ? 'Guardar corrección' : f.concepto === 'Ingreso' ? 'Guardar ingreso' : 'Guardar gasto') + '</button>' + toast() + '</div>';
    }
    function viewMain() { return S.view === 'form' ? viewForm() : S.view === 'cuentas' ? viewCuentas() : S.view === 'cmp' ? viewCmp() : S.view === 'movs' ? viewMovs() : viewHome(); }
    function render() {
      var focus = root.querySelector && root.querySelector(':focus');
      var fk = focus && focus.getAttribute && focus.getAttribute('data-k'), pos = focus && focus.selectionStart;
      root.innerHTML = S.locked || !S.cfg || S.changing ? viewPin() : viewMain();
      if (fk) { var el = root.querySelector('[data-k="' + fk + '"]'); if (el && el.focus) { el.focus(); try { el.setSelectionRange(pos, pos); } catch (e) { /* select */ } } }
    }

    // --- eventos (delegados) ---
    root.addEventListener('click', function (e) {
      var b = e.target.closest ? e.target.closest('[data-act]') : null; if (!b) return;
      touch(); var a = b.getAttribute('data-act'), v = b.getAttribute('data-v'), f = S.form;
      if (a === 'key') {
        if (v === '⌫') S.keypad = S.keypad.slice(0, -1); else if (S.keypad.length < 4) S.keypad += v;
        if (S.keypad.length === 4) { var pin = S.keypad; render(); pinEntered(pin); return; }
        render();
      } else if (a === 'concepto') { f.concepto = v; f.categoria = null; f.errors = []; render(); }
      else if (a === 'cat') { f.categoria = v; f.errors = []; render(); }
      else if (a === 'pago') { f.pago = v; f.errors = []; render(); }
      else if (a === 'save') save1();
      else if (a === 'edit') edit(v);
      else if (a === 'cancel-edit') { S.form = freshForm({ concepto: f.concepto, pago: f.pago, year: f.year, month: f.month }); back(); }
      else if (a === 'sug') { f.detalle = v; render(); }
      else if (a === 'month') { f.month = Number(v); render(); }
      else if (a === 'go-form') { S.form = freshForm({ concepto: f.concepto, pago: f.pago, year: f.year, month: f.month }); go('form'); }
      else if (a === 'open-cuentas') openCuentas();
      else if (a === 'reload-bal') loadMonth(true);
      else if (a === 'open-cmp') openCmp();
      else if (a === 'cmp-card') openCmpTab(v);
      else if (a === 'ctab') { S.ctab = v === 'Ingreso' ? 'Ingreso' : 'Egreso'; render(); }
      else if (a === 'cmp-cat') cmpDrill(b.getAttribute('data-c'), v);
      else if (a === 'open-movs') openMovs();
      else if (a === 'drill') drill(b.getAttribute('data-c'), v, b.getAttribute('data-o') === '1');
      else if (a === 'mtipo') { S.mtipo = v; S.mlim = 100; render(); }
      else if (a === 'mf-clear') { S.mf = null; S.mtipo = 'all'; S.mlim = 100; render(); }
      else if (a === 'mmore') { S.mlim += 100; render(); }
      else if (a === 'prev-month') shiftMonth(-1);
      else if (a === 'next-month') shiftMonth(1);
      else if (a === 'cur-month') currentMonth();
      else if (a === 'install-link') {
        var el = root.querySelector('[data-k="link"]');
        if (installFrom(el && el.value)) { S.msg = ''; S.mode = null; render(); checkStatus(); }
        else { S.msg = 'Ese enlace no sirve. Copialo completo, desde "https" hasta el final.'; render(); }
      }
      else if (a === 'back') back();
      else if (a === 'sync') doSync();
      else if (a === 'retry') checkStatus();
      else if (a === 'refresh') refreshRecent();
      else if (a === 'change-pin') { S.changing = true; S.mode = 'change1'; S.keypad = ''; S.msg = ''; S.newPin = null; render(); }
      else if (a === 'cancel-pin') { S.changing = false; S.mode = 'unlock'; S.keypad = ''; S.msg = ''; S.newPin = null; render(); }
    });
    root.addEventListener('input', function (e) {
      touch(); var k = e.target.getAttribute && e.target.getAttribute('data-k');
      if (k === 'total') S.form.total = e.target.value;
      else if (k === 'detalle') { S.form.detalle = e.target.value; var sg = root.querySelector('[data-k="sugs"]'); if (sg) sg.innerHTML = sugHtml(S.form); } // solo se redibujan las sugerencias, nunca el campo que se está escribiendo
    });
    root.addEventListener('change', function (e) {
      touch(); var k = e.target.getAttribute && e.target.getAttribute('data-k');
      if (k === 'year') S.form.year = Number(e.target.value);
    });
    if (o.autoTimers !== false) {
      setInterval(tick, 10000); setInterval(doSync, SYNC_EVERY_MS);
      if (g.addEventListener) {
        g.addEventListener('popstate', onPop);
        g.addEventListener('online', doSync);
        g.document && g.document.addEventListener('visibilitychange', function () { if (!g.document.hidden) { tick(); doSync(); } });
      }
    }
    render();
    if (S.cfg && !S.pin) checkStatus();
    return { S: S, render: render, tick: tick, doSync: doSync, pinEntered: pinEntered, refreshRecent: refreshRecent, popstate: onPop, loadBalance: loadBalance, loadCompare: loadCompare };
  }
  g.MamApp = { start: start };
})(typeof globalThis !== 'undefined' ? globalThis : window);
