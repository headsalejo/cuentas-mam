/* Interfaz de "Cuentas de mamá". Se monta con MamApp.start({root, storage, fetch, now, hash}). */
(function (g) {
  'use strict';
  var C = g.MamCore;
  var MIN_YEAR = 2015, MAX_MONTHS = 14, LOCK_MS = 5 * 60 * 1000, LOCAL_FAILS = 5, LOCAL_LOCK_MS = 60 * 1000, SYNC_EVERY_MS = 30000, TIMEOUT_MS = 30000;

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function fmt(n) { return '$ ' + Number(n).toLocaleString('es-AR', { maximumFractionDigits: 2 }); }
  function hhmm(ts) { return new Date(ts).toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit' }); }

  function start(o) {
    var root = o.root, store = o.storage, doFetch = o.fetch || g.fetch.bind(g), now = o.now || Date.now;
    var S = {
      cfg: j('mam.cfg', null), pin: j('mam.pin', null), lists: j('mam.lists', C.DEFAULT_LISTS),
      state: j('mam.state', { queue: [], recent: [] }), hist: j('mam.hist', {}), lastPago: store.getItem('mam.lastpago') || '',
      screen: 'main', locked: true, sessionPin: null, lastActive: now(), keypad: '', msg: '', toast: '', syncing: false, syncMsg: '',
      fails: 0, failUntil: 0, form: null, mode: null, newPin: null, changing: false,
      view: 'home', depth: 0, yw: null, balLoading: false, balErr: ''
    };
    var hist = o.history !== undefined ? o.history : g.history;
    function j(k, d) { try { var v = store.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } }
    function save(k, v) { store.setItem(k, JSON.stringify(v)); }
    function saveState() { save('mam.state', S.state); }
    S.bals = j('mam.bals', {}); S.cm = null; S.balTok = 0; // cuentas por mes: {"2026-12": {data, at}}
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

    function today() { var d = new Date(now()); return { year: d.getFullYear(), month: d.getMonth() + 1 }; }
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
        var res = await C.sync(S.state, function (op) { return api(op.type, { id: op.id, fila: op.fila, mov: op.mov }); });
        S.syncMsg = '';
        if (res.stopped) applyStop(res.stopped, res.retryMs);
        else if (res.failed) S.syncMsg = res.failed + ' movimiento(s) no se aceptaron. Revisalos abajo.';
        saveState();
        if (!res.stopped) refreshLists();
      } finally { S.syncing = false; render(); }
    }
    // --- navegación (el botón Atrás de Android vuelve al inicio en vez de cerrar la app) ---
    function toHome() {
      S.view = 'home'; S.depth = 0;
      if (S.form.editId) S.form = freshForm({ concepto: S.form.concepto, pago: S.form.pago, year: S.form.year, month: S.form.month });
      render(); if (g.scrollTo) g.scrollTo(0, 0);
    }
    function go(v) {
      if (v === 'form') S.yw = null; // la ventana de años se recalcula al abrir el formulario
      if (S.view === v) return;
      if (S.view === 'home' && hist && hist.pushState) hist.pushState({ v: v }, '');
      S.view = v; S.depth = 1; render(); if (g.scrollTo) g.scrollTo(0, 0);
    }
    function back() { var hadDepth = S.depth; toHome(); if (hadDepth && hist && hist.back) hist.back(); }
    function onPop() { toHome(); }

    // --- cuentas por mes (arranca en el mes en curso; se puede ir a meses anteriores) ---
    function ymKey(y, m) { return y + '-' + m; }
    function ymIdx(y, m) { return y * 12 + m - 1; }
    async function loadBalance() {
      if (S.locked || !S.sessionPin || !S.cfg) return;
      var tok = ++S.balTok, y = S.cm.year, m = S.cm.month; S.balLoading = true; S.balErr = ''; S.syncMsg = ''; render();
      try {
        if (C.pendingCount(S.state)) await doSync();
        if (S.locked || !S.sessionPin) return;
        var r = await api('balance', { year: y, month: m });
        if (r && r.ok) {
          S.bals[ymKey(y, m)] = { data: { ingreso: r.ingreso, egreso: r.egreso }, at: now() };
          var ks = Object.keys(S.bals).sort(function (a, c) { return S.bals[c].at - S.bals[a].at; });
          ks.slice(MAX_MONTHS).forEach(function (k) { delete S.bals[k]; });
          save('mam.bals', S.bals);
        } else if (tok === S.balTok) applyStop(r && r.error, r && r.retryMs);
      } catch (e) { if (tok === S.balTok) S.balErr = 'offline'; }
      finally { if (tok === S.balTok) { S.balLoading = false; render(); } } // si el usuario ya cambió de mes, esta respuesta no pisa la pantalla
    }
    function shiftMonth(d) {
      var t = today(), i = ymIdx(S.cm.year, S.cm.month) + d;
      if (i > ymIdx(t.year, t.month) || i < ymIdx(MIN_YEAR, 1)) return;
      S.cm = { year: Math.floor(i / 12), month: i % 12 + 1 }; loadBalance();
    }
    function currentMonth() { S.cm = today(); loadBalance(); }
    function openCuentas() { S.cm = today(); go('cuentas'); loadBalance(); }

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
    function lock() { S.locked = true; S.sessionPin = null; S.keypad = ''; S.msg = ''; S.changing = false; S.newPin = null; S.view = 'home'; S.depth = 0; if (S.pin) S.mode = 'unlock'; }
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
    function save1() {
      var f = S.form, mov = readForm();
      var v = C.validateMov(mov, now(), S.lists);
      if (isNaN(mov.total)) { v.ok = false; v.errors = v.errors.filter(function (e) { return e.indexOf('monto') < 0; }); v.errors.push('El monto no se entiende. Ejemplo: 1500 o 1.500,50'); }
      if (!v.ok) { f.errors = v.errors; render(); return; }
      if (f.editId) C.editMovement(S.state, f.editId, mov); else C.enqueueAdd(S.state, mov);
      S.state.recent = S.state.recent.slice(); S.hist = C.addHistory(S.hist, mov.categoria, mov.detalle); save('mam.hist', S.hist);
      S.lastPago = mov.pago; store.setItem('mam.lastpago', S.lastPago);
      saveState();
      S.toast = f.editId ? 'Corregido ✓' : 'Guardado ✓';
      S.form = freshForm({ concepto: mov.concepto, pago: mov.pago, year: mov.year, month: mov.month });
      touch(); back(); doSync();
      setTimeout(function () { S.toast = ''; render(); }, 2500);
    }
    function edit(id) {
      var it = S.state.recent.filter(function (x) { return x.id === id; })[0]; if (!it) return;
      var m = it.mov;
      S.form = { concepto: m.concepto, categoria: m.categoria, pago: m.pago, detalle: m.detalle || '', total: String(m.total).replace('.', ','), year: m.year, month: m.month, editId: id, errors: [] };
      S.yw = null; if (S.view === 'form') render(); else go('form');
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
      return '<button class="refresh' + (S.refreshing || S.balLoading ? ' spin' : '') + '" data-act="' + act + '" data-k="' + (act === 'refresh' ? 'refresh' : 'reload-bal') + '" aria-label="' + label + '" title="Actualizar"' + (S.refreshing || S.balLoading ? ' disabled' : '') + '>↻</button>';
    }
    function viewHome() {
      var t = today(), pend = C.pendingCount(S.state);
      var recent = S.state.recent.slice(0, 15).map(function (r) {
        var st = r.status === 'sent' ? '✓' : r.status === 'error' ? '⚠ ' + esc(r.err) : '⏳ pendiente';
        return '<li class="' + r.status + '"><div><b>' + fmt(r.mov.total) + '</b> · ' + esc(r.mov.categoria) + (r.mov.detalle ? ' · ' + esc(r.mov.detalle) : '') +
          '<br><small>' + (r.mov.concepto === 'Egreso' ? 'Gasto' : 'Ingreso') + ' · ' + esc(C.monthLabel(r.mov.year, r.mov.month)) + ' · ' + esc(r.mov.pago) + ' · ' + st + '</small></div>' +
          '<button class="btn small" data-act="edit" data-v="' + esc(r.id) + '">Corregir</button></li>';
      }).join('');
      return '<div data-k="home"><header><h1>Cuentas de mamá</h1><button class="badge' + (pend ? ' warn' : '') + '" data-act="sync" data-k="pending">' + (S.syncing ? 'Enviando…' : pend ? pend + ' sin enviar' : 'Todo enviado ✓') + '</button></header>' +
        (S.syncMsg ? '<p class="note">' + esc(S.syncMsg) + '</p>' : '') +
        '<button class="bigbtn nav" data-act="open-cuentas" data-k="open-cuentas"><span>Cuentas de ' + C.MESES[t.month - 1] + '</span><span>›</span></button>' +
        '<button class="bigbtn primary" data-act="go-form" data-k="go-form">+ Anotar</button>' +
        '<div class="h2row"><h2>Últimas anotaciones</h2>' + refreshBtn('refresh', 'Actualizar la lista') + '</div>' +
        (recent ? '<ul class="recent" data-k="recent">' + recent + '</ul>' : '<p class="muted">Todavía no hay movimientos en este aparato.</p>') +
        '<p class="foot"><button class="linkbtn" data-act="change-pin" data-k="change-pin">Cambiar PIN</button></p>' + toast() + '</div>';
    }
    function blockHtml(title, cls, blk, empty) {
      var rows = blk.items.map(function (it) {
        return '<div class="barrow"><div class="bartop"><span>' + esc(it.name) + '</span><span>' + fmt(it.amount) + ' · ' + it.pct + '%</span></div><div class="bar' + (it.other ? ' other' : '') + '"><i style="width:' + it.width + '%"></i></div></div>';
      }).join('');
      return '<section class="blk ' + cls + '" data-k="blk-' + cls + '"><h2>' + title + '</h2><div class="amt">' + fmt(blk.total) + '</div>' + (rows || '<p class="muted">' + esc(empty) + '</p>') + '</section>';
    }
    function mname(y, m) { return C.MESES[m - 1] + ' ' + y; }
    function navBtn(act, label, sub, dis, cls) {
      return '<button class="' + (cls || '') + '" data-act="' + act + '" data-k="' + act + '"' + (dis ? ' disabled' : '') + '>' + label + '<small>' + sub + '</small></button>';
    }
    function viewCuentas() {
      var t = today(), cm = S.cm || t, i = ymIdx(cm.year, cm.month), it = ymIdx(t.year, t.month), name = mname(cm.year, cm.month);
      var pi = i - 1, ni = i + 1, pm = { year: Math.floor(pi / 12), month: pi % 12 + 1 }, nm = { year: Math.floor(ni / 12), month: ni % 12 + 1 };
      var ab = function (x) { return C.MESES[x.month - 1].slice(0, 3) + (x.year !== cm.year ? ' ' + x.year : ''); };
      var ent = S.bals[ymKey(cm.year, cm.month)], b = ent ? C.applyPending(ent.data, S.state, cm.year, cm.month) : null, body, foot = '';
      if (b) {
        var sal = C.saldoOf(b), sign = sal > 0 ? '+ ' : sal < 0 ? '− ' : '', empty = 'Sin movimientos en ' + name + '.';
        body = blockHtml('Ingresos', 'ing', C.buildBlock(b.ingreso, 3), empty) + blockHtml('Gastos', 'egr', C.buildBlock(b.egreso, 3), empty) +
          '<section class="blk saldo" data-k="blk-saldo"><h2>Saldo</h2><div class="amt ' + (sal > 0 ? 'pos' : sal < 0 ? 'neg' : '') + '" data-k="saldo">' + sign + fmt(Math.abs(sal)) + '</div></section>';
        foot = '<p class="muted" data-k="bal-at">' + (S.balErr ? 'Sin conexión. Datos de las ' : 'Actualizado a las ') + hhmm(ent.at) + '</p>';
      } else {
        body = '<section class="blk ing"><h2>Ingresos</h2></section><section class="blk egr"><h2>Gastos</h2></section><section class="blk saldo"><h2>Saldo</h2></section>' +
          '<p class="muted" data-k="bal-msg">' + (S.balLoading ? 'Cargando…' : S.balErr ? 'Sin conexión. No tengo guardados los datos de ' + esc(name) + '.' : 'No se pudieron cargar las cuentas.') + '</p>';
      }
      return '<div data-k="cuentas"><div class="topbar"><button class="back" data-act="back" data-k="back">‹ Volver</button>' + refreshBtn('reload-bal', 'Actualizar las cuentas') + '</div>' +
        '<div class="mnav" data-k="mnav">' + navBtn('prev-month', '‹ Anterior', i <= ymIdx(MIN_YEAR, 1) ? '&nbsp;' : ab(pm), i <= ymIdx(MIN_YEAR, 1)) + navBtn('cur-month', 'Mes en curso', i === it ? 'estás acá' : ab(t), i === it, 'cur') + navBtn('next-month', 'Siguiente ›', i >= it ? '&nbsp;' : ab(nm), i >= it) + '</div>' +
        '<h1 class="ttl" data-k="ttl">Cuentas de ' + name + '</h1>' + body + foot + toast() + '</div>';
    }
    // selector propio de mes y año (botones): las listas nativas no abren en el ícono de iOS 15
    function cap(x) { return x.charAt(0).toUpperCase() + x.slice(1); }
    function monthPicker(f, t) {
      var maxStart = t.year - 3, ys = S.yw;
      if (ys == null) ys = Math.min(Math.max(f.year - 2, MIN_YEAR), maxStart);
      S.yw = ys = Math.min(Math.max(ys, MIN_YEAR), Math.max(maxStart, MIN_YEAR));
      var months = C.MESES.map(function (m, i) {
        var n = i + 1; return '<button class="pick' + (n === f.month ? ' sel' : '') + (n === t.month && f.year === t.year ? ' now' : '') + '" data-act="month" data-v="' + n + '" aria-pressed="' + (n === f.month) + '">' + cap(m.slice(0, 3)) + '</button>';
      }).join('');
      var years = '<button class="pick arrow" data-act="year-prev" aria-label="Años anteriores"' + (ys <= MIN_YEAR ? ' disabled' : '') + '>‹</button>';
      for (var y = ys; y <= ys + 4; y++) years += '<button class="pick' + (y === f.year ? ' sel' : '') + '" data-act="year" data-v="' + y + '" aria-pressed="' + (y === f.year) + '">' + y + '</button>';
      years += '<button class="pick arrow" data-act="year-next" aria-label="Años siguientes"' + (ys >= maxStart ? ' disabled' : '') + '>›</button>';
      var other = f.month !== t.month || f.year !== t.year;
      return '<p class="sumline' + (other ? ' warn' : '') + '" data-k="mes-sel">' + (other ? '⚠ Anotando en ' : 'Anotando en ') + '<b>' + esc(C.MESES[f.month - 1] + ' ' + f.year) + '</b>' + (other ? ' (no es el mes actual)' : '') + '</p>' +
        '<div class="mgrid" data-k="months">' + months + '</div><div class="ybar" data-k="years">' + years + '</div>';
    }
    function viewForm() {
      var f = S.form, cats = S.lists[f.concepto] || [], t = today();
      var sug = C.suggestions(S.hist, f.categoria || '', '').map(function (d) { return '<option value="' + esc(d) + '">'; }).join('');
      var errs = f.errors.length ? '<div class="err" data-k="errors">' + f.errors.map(esc).join('<br>') + '</div>' : '';
      return '<div data-k="form"><div class="topbar"><button class="back" data-act="back" data-k="back">‹ Volver</button></div><h1 class="ttl">' + (f.editId ? 'Corregir' : 'Anotar') + '</h1>' +
        (f.editId ? '<div class="banner">Estás corrigiendo un movimiento <button class="btn small" data-act="cancel-edit">Cancelar</button></div>' : '') +
        '<div class="seg"><button class="' + (f.concepto === 'Egreso' ? 'sel' : '') + '" data-act="concepto" data-v="Egreso">Gasto</button><button class="' + (f.concepto === 'Ingreso' ? 'sel' : '') + '" data-act="concepto" data-v="Ingreso">Ingreso</button></div>' +
        '<h2>Categoría</h2><div class="chips" data-k="cats">' + chips(cats, f.categoria, 'cat') + '</div>' +
        '<h2>Monto</h2><input data-k="total" class="big" inputmode="decimal" autocomplete="off" placeholder="$ 0" value="' + esc(f.total) + '">' +
        '<h2>Detalle <small>(opcional)</small></h2><input data-k="detalle" list="sug" maxlength="80" autocomplete="off" placeholder="Ej: super" value="' + esc(f.detalle) + '"><datalist id="sug">' + sug + '</datalist>' +
        '<h2>Pago</h2><div class="chips" data-k="pagos">' + chips(S.lists.pagos, f.pago, 'pago') + '</div>' +
        '<h2>Mes</h2>' + monthPicker(f, t) +
        errs + '<button class="btn primary" data-act="save" data-k="save">' + (f.editId ? 'Guardar corrección' : 'Guardar') + '</button>' + toast() + '</div>';
    }
    function viewMain() { return S.view === 'form' ? viewForm() : S.view === 'cuentas' ? viewCuentas() : viewHome(); }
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
      else if (a === 'month') { f.month = Number(v); render(); }
      else if (a === 'year') { f.year = Number(v); render(); }
      else if (a === 'year-prev') { S.yw -= 5; render(); }
      else if (a === 'year-next') { S.yw += 5; render(); }
      else if (a === 'go-form') { S.form = freshForm({ concepto: f.concepto, pago: f.pago, year: f.year, month: f.month }); go('form'); }
      else if (a === 'open-cuentas') openCuentas();
      else if (a === 'reload-bal') loadBalance();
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
      if (k === 'total') S.form.total = e.target.value; else if (k === 'detalle') S.form.detalle = e.target.value;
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
    return { S: S, render: render, tick: tick, doSync: doSync, pinEntered: pinEntered, refreshRecent: refreshRecent, popstate: onPop, loadBalance: loadBalance };
  }
  g.MamApp = { start: start };
})(typeof globalThis !== 'undefined' ? globalThis : window);
