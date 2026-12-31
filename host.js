// The page around the game core: downloads the game files, builds the file system, starts the WebAssembly core and
// runs its frames, turns mouse and touch into the game's touches, draws text, and answers the network.
'use strict';

const W = 960, H = 640;
const $ = id => document.getElementById(id);
const status = (t, frac) => { $('msg').textContent = t; if (frac != null) $('bar').style.width = (100 * frac).toFixed(1) + '%'; };
const logLines = [];
const log = s => { logLines.push(s); if (logLines.length > 400) logLines.shift(); if (/warn|error|die|refused/i.test(s)) console.warn(s); else console.log(s); };

// ---------------------------------------------------------------- text (Cocos2dxBitmap.createTextBitmap)
const tcan = document.createElement('canvas');
const tctx = tcan.getContext('2d', { willReadFrequently: true });
let lastText = null;
function textRender(mem, p, len, size, align, width, height) {
  const text = new TextDecoder().decode(new Uint8Array(mem.buffer, p, len));
  const px = size > 0 ? size : 20;
  const font = `${px}px Roboto, "Noto Sans", Arial, sans-serif`;
  tctx.font = font;
  const measure = s => Math.ceil(tctx.measureText(s).width);
  const lines = [];
  for (const raw of text.split('\n')) {
    if (width > 0 && measure(raw) > width) {   // wrap at spaces, else at characters
      let cur = '';
      for (const ch of Array.from(raw)) {
        const next = cur + ch;
        if (cur && measure(next) > width) {
          const sp = cur.lastIndexOf(' ');
          if (sp > 0) { lines.push(cur.slice(0, sp)); cur = cur.slice(sp + 1) + ch; }
          else { lines.push(cur); cur = ch; }
        } else cur = next;
      }
      lines.push(cur);
    } else lines.push(raw);
  }
  const lh = Math.ceil(px * 1.17);
  const maxLines = height > 0 ? Math.floor(height / lh) : 0;
  if (maxLines > 0 && lines.length > maxLines) lines.length = maxLines;
  let w = width;
  if (!w) for (const l of lines) w = Math.max(w, measure(l));
  const h = lh * lines.length;
  if (w < 1 || h < 1) { lastText = null; return 0; }
  tcan.width = w; tcan.height = h;
  tctx.font = font;
  tctx.textBaseline = 'alphabetic';
  tctx.clearRect(0, 0, w, h);
  const ascent = Math.round(px * 0.93);
  lines.forEach((l, i) => {
    const lw = measure(l);
    const x = align === 50 ? w - lw : align === 51 ? (w - lw) / 2 : 0;
    const y = ascent + i * lh;
    tctx.fillStyle = '#000';
    for (const [dx, dy] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) tctx.fillText(l, x + dx, y + dy);
    tctx.fillStyle = '#fff';
    tctx.fillText(l, x, y);
  });
  const d = tctx.getImageData(0, 0, w, h).data;
  for (let i = 0; i < d.length; i += 4) {   // premultiply, as Android's bitmap is
    const a = d[i + 3];
    if (a !== 255) { d[i] = d[i] * a / 255 | 0; d[i + 1] = d[i + 1] * a / 255 | 0; d[i + 2] = d[i + 2] * a / 255 | 0; }
  }
  lastText = d;
  return (w << 16) | h;
}

// ---------------------------------------------------------------- the offline server
// The same Java server as the APK's, compiled to JavaScript (server.js, TeaVM): it puts window.vbdServer with
// connect/send/recv/close, and calls back through window.vbdServerHooks. The game's sockets come here.
function makeNet() {
  const srv = window.vbdServer;
  const links = [];
  const pull = L => {
    if (L.closed) return;
    const r = srv.recv(L.sid);
    if (r === null) { L.closed = true; return; }
    if (r.length) L.q.push(new Uint8Array(r.buffer, r.byteOffset, r.length).slice());
  };
  return {
    net_connect(port) {
      const sid = srv.connect(port);
      links.push({ sid, port, q: [], closed: sid < 0 });
      if (sid < 0) log(`net: nothing on port ${port}`);
      return links.length - 1;
    },
    net_send(id, mem, p, n) {
      const L = links[id];
      if (!L || L.closed) return -1;
      if (!srv.send(L.sid, new Int8Array(mem.buffer, p, n).slice())) L.closed = true;
      pull(L);
      return n;
    },
    net_avail(id) { const L = links[id]; if (!L) return -1; pull(L); let n = 0; for (const b of L.q) n += b.length; return n ? n : (L.closed ? -1 : 0); },
    net_recv(id, mem, p, n) {
      const L = links[id];
      if (!L) return 0;
      if (!L.q.length) return L.closed ? 0 : -1;
      const m = new Uint8Array(mem.buffer);
      let k = 0;
      while (k < n && L.q.length) {
        const b = L.q[0], t = Math.min(n - k, b.length);
        m.set(b.subarray(0, t), p + k); k += t;
        if (t === b.length) L.q.shift(); else L.q[0] = b.subarray(t);
      }
      return k;
    },
    net_close(id) { const L = links[id]; if (L) { srv.close(L.sid); L.closed = true; } },
  };
}

// files inside a zip (the APK): name -> bytes, for the names `want` accepts
async function unzip(bytes, want) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let e = bytes.length - 22;
  while (e >= 0 && v.getUint32(e, true) !== 0x06054b50) e--;
  if (e < 0) throw new Error('APK: no zip directory');
  const out = {}, dec = new TextDecoder();
  for (let i = 0, p = v.getUint32(e + 16, true), n = v.getUint16(e + 10, true); i < n; i++) {
    const method = v.getUint16(p + 10, true), csize = v.getUint32(p + 20, true), nlen = v.getUint16(p + 28, true);
    const off = v.getUint32(p + 42, true), name = dec.decode(bytes.subarray(p + 46, p + 46 + nlen));
    p += 46 + nlen + v.getUint16(p + 30, true) + v.getUint16(p + 32, true);
    if (!want(name)) continue;
    const at = off + 30 + v.getUint16(off + 26, true) + v.getUint16(off + 28, true), raw = bytes.subarray(at, at + csize);
    out[name] = method === 0 ? raw.slice()
      : new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());
  }
  return out;
}

// the save: in this browser (IndexedDB, and localStorage as a second copy)
const saves = (() => {
  const KEY = 'vbd-offline-save';
  let dbp = null, pending = Promise.resolve();
  const db = () => dbp || (dbp = new Promise((res, rej) => {
    const q = indexedDB.open('vbd-save', 1);
    q.onupgradeneeded = () => q.result.createObjectStore('kv');
    q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error);
  }));
  const tx = async (mode, f) => { const d = await db(); return new Promise((res, rej) => { const t = d.transaction('kv', mode); const q = f(t.objectStore('kv')); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); }); };
  const ls = (f) => { try { return f(window.localStorage); } catch (e) { return null; } };
  return {
    async load() {
      let t = null;
      try { t = await tx('readonly', s => s.get(KEY)); } catch (e) { /* no IndexedDB here */ }
      return t != null ? t : ls(l => l.getItem(KEY));
    },
    write(text) {
      pending = pending.then(async () => {
        if (text == null) {   // Xóa dữ liệu: the old save stays as a backup
          const old = await this.load();
          if (old) { try { await tx('readwrite', s => s.put(old, KEY + '.bak')); } catch (e) { } ls(l => l.setItem(KEY + '.bak', old)); }
          try { await tx('readwrite', s => s.delete(KEY)); } catch (e) { }
          ls(l => l.removeItem(KEY));
          return;
        }
        try { await tx('readwrite', s => s.put(text, KEY)); } catch (e) { }
        ls(l => l.setItem(KEY, text));
      });
      return pending;
    },
    flush() { return pending; },
  };
})();

// main menu season (Season.java on Android): Chọn Máy Chủ's three entries pick winter, summer or by the month; the
// pictures are written over the game's unpacked art, and again for the first minutes in case the game unpacks after us
function makeSeason(vfs, inApk) {
  const KEY = 'vbd-season', dir = '/vbd/sdcard/VuaBongDa_nfb_res/';
  const FILES = [['_scene.ktx', 'ui_mm_obj_scene.ktx'], ['_scene.plist', 'ui_mm_obj_scene.plist'], ['_day.png', 'ui_mm_obj_day.png'], [null, 'ui_loading_background.png']];
  let choice = 0;
  try { choice = Math.max(0, Math.min(2, +(localStorage.getItem(KEY) || 0) || 0)); } catch (e) { }
  const winter = () => choice === 1 || (choice === 0 && [11, 0, 1].includes(new Date().getMonth()));
  const same = (node, b) => {
    if (!node || node.dir || node.size !== b.length) return false;
    if (b.length > 65536) return true;
    for (let i = 0; i < b.length; i++) if (node.data[i] !== b[i]) return false;
    return true;
  };
  const apply = () => {
    const v = winter() ? 'winter' : 'summer', unpacked = !!vfs.get(dir + 'ui_mm_obj_scene.ktx');
    for (const [suffix, name] of FILES) {
      if (!unpacked && suffix) continue;
      const b = inApk['assets/offline/season/' + (suffix ? v + suffix : 'all_loading.png')];
      if (b && !same(vfs.get(dir + name), b)) vfs.put(dir + name, b.slice());
    }
  };
  const t0 = Date.now();
  const watch = setInterval(() => { apply(); if (Date.now() - t0 > 180000) clearInterval(watch); }, 1000);
  return {
    apply,
    choose(k) { if (k !== choice) { choice = k; try { localStorage.setItem(KEY, '' + k); } catch (e) { } } apply(); },
  };
}

// ---------------------------------------------------------------- page boxes (Giftcode, save code, text input)
function box(title, text, build) {
  const back = document.createElement('div'); back.className = 'dlg';
  const panel = document.createElement('div'); panel.className = 'panel'; panel.setAttribute('role', 'dialog'); panel.setAttribute('aria-label', title);
  const h = document.createElement('h2'); h.textContent = title; panel.append(h);
  if (text) { const p = document.createElement('p'); p.textContent = text; panel.append(p); }
  const row = document.createElement('div'); row.className = 'row';
  const close = () => back.remove();
  const button = (label, kind, f) => { const b = document.createElement('button'); b.textContent = label; b.className = kind || ''; b.onclick = () => f(b); row.append(b); return b; };
  build(panel, button, close);
  panel.append(row); back.append(panel);
  $('stage').append(back);
  return close;
}
const isCode = t => t.replace(/\s/g, '').startsWith('VBD1-');
const codeIn = t => { const i = t.indexOf('VBD1-'); if (i < 0) return null; const m = t.slice(i).match(/VBD1-[A-Za-z0-9_\-\s]+/); return m ? m[0].replace(/\s/g, '') : null; };

function pasteBox() {
  box('Giftcode', 'Nhập Giftcode, hoặc dán mã dữ liệu (Cài Đặt > Lấy Dữ Liệu ở máy khác, kể cả bản Android), rồi bấm OK.', (panel, button, close) => {
    const ta = document.createElement('textarea'); ta.rows = 4; ta.placeholder = 'Giftcode hoặc VBD1-...'; ta.spellcheck = false;
    const st = document.createElement('p'); st.className = 'note';
    panel.append(ta, st);
    const file = document.createElement('input'); file.type = 'file'; file.accept = '.txt,text/plain'; file.hidden = true; panel.append(file);
    file.onchange = async () => { const f = file.files[0]; if (!f) return; const c = codeIn(await f.text()); if (c) ta.value = c; else st.textContent = 'Tệp này không có mã dữ liệu.'; };
    button('Đọc tệp', 'blue', () => file.click());
    if (navigator.clipboard && navigator.clipboard.readText)
      button('Dán', '', async () => { try { ta.value = await navigator.clipboard.readText(); } catch (e) { st.textContent = 'Trình duyệt không cho đọc bộ nhớ tạm: hãy bấm vào ô rồi dán (Ctrl+V hoặc giữ ngón tay).'; } });
    button('Hủy', '', close);
    ta.onkeydown = e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); ok.click(); } };
    const ok = button('OK', 'green', () => {
      const t = ta.value.trim();
      close();
      if (!t) return;
      if (!isCode(t)) { window.vbdServer.pasted(t); return; }
      box('Mã dữ liệu', 'Nạp mã này? Tiến độ trong trình duyệt này sẽ được thay bằng tiến độ trong mã (bản hiện tại được giữ làm bản sao lưu), rồi game tự mở lại.', (p2, b2, c2) => {
        b2('Hủy', '', c2);
        b2('Nạp', 'green', () => { c2(); window.vbdServer.pasted(t); });
      });
    });
    setTimeout(() => ta.focus(), 50);
  });
}

function codeBox(code) {
  box('Mã dữ liệu', 'Chép mã này rồi dán vào Cài Đặt > Giftcode ở máy khác (bản Android hoặc trình duyệt khác) để chuyển tiến độ sang đó.', (panel, button, close) => {
    const ta = document.createElement('textarea'); ta.rows = 5; ta.readOnly = true; ta.value = code; ta.spellcheck = false;
    const st = document.createElement('p'); st.className = 'note'; st.textContent = code.length + ' ký tự';
    panel.append(ta, st);
    button('Chép', 'blue', async () => {
      ta.select();
      try { await navigator.clipboard.writeText(code); st.textContent = 'Đã chép.'; }
      catch (e) { try { st.textContent = document.execCommand('copy') ? 'Đã chép.' : 'Hãy chép bằng tay (mã đã được chọn).'; } catch (x) { st.textContent = 'Hãy chép bằng tay (mã đã được chọn).'; } }
    });
    button('Lưu tệp', '', () => {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([code + '\n'], { type: 'text/plain' }));
      a.download = 'VuaBongDa_ma_du_lieu.txt'; a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    });
    button('Đóng', 'green', close);
  });
}

// the game opened its keyboard: a text box of the page types into it
let imeClose = null;
function imeBox(X, cstr) {
  if (imeClose) return;
  imeClose = box('Nhập chữ', '', (panel, button, close) => {
    const inp = document.createElement('input'); inp.type = 'text'; inp.maxLength = 40; inp.autocomplete = 'off';
    panel.append(inp);
    const done = (send) => { const t = inp.value; close(); imeClose = null; X.vbd_ime_text(cstr(send ? t : '')); };
    inp.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); done(true); } };
    button('Hủy', '', () => done(false));
    button('OK', 'green', () => done(true));
    setTimeout(() => inp.focus(), 50);
  });
}

// ---------------------------------------------------------------- windows drawn for the server (Ui.java): GM panel, player choice, notices
// The server sends each window as rows of texts, buttons and text boxes; a tap goes back with what the boxes hold.
function makeUi(pics) {
  const wins = new Map();
  const show = json => {
    const w = JSON.parse(json);
    const old = wins.get(w.name);
    const scroll = old ? old.querySelector('.uibody').scrollTop : 0;
    const focus = old && old.contains(document.activeElement) && document.activeElement.dataset ? document.activeElement.dataset.key : null;
    const el = document.createElement('div'); el.className = 'ui ' + w.kind;
    const panel = document.createElement('div'); panel.className = 'uipanel';
    const head = document.createElement('div'); head.className = 'uihead';
    const body = document.createElement('div'); body.className = 'uibody';
    const inputs = [], wantPics = [];
    const tap = id => window.vbdServer.ui(w.name, id, inputs.map(i => i.dataset.key).join('\u0001'), inputs.map(i => i.value).join('\u0001'));
    const node = n => {
      switch (n.t) {
        case 'text': { const d = document.createElement('div'); d.className = 'uitext'; d.textContent = n.s; d.style.fontSize = n.size + 'px'; d.style.color = n.color; if (n.center) d.style.textAlign = 'center'; return d; }
        case 'button': { const b = document.createElement('button'); b.type = 'button'; b.textContent = n.s; b.style.background = n.bg; b.onclick = () => tap(n.id); return b; }
        case 'input': {
          const i = document.createElement('input'); i.dataset.key = n.key; i.placeholder = n.hint; i.value = n.v; i.autocomplete = 'off';
          if (n.num) i.inputMode = 'numeric';
          inputs.push(i); return i;
        }
        case 'row': { const d = document.createElement('div'); d.className = 'uirow'; for (const c of n.c) d.append(node(c)); return d; }
        case 'grid': { const d = document.createElement('div'); d.className = 'uigrid'; d.style.setProperty('--per', n.per); for (const c of n.c) d.append(node(c)); return d; }
        case 'card': {
          const c = document.createElement(n.id >= 0 ? 'button' : 'div'); c.className = 'uicard'; c.style.background = n.bg;
          if (n.id >= 0) { c.type = 'button'; c.onclick = () => tap(n.id); }
          for (const t of n.lines) c.append(node(t));
          const img = document.createElement('img'); img.alt = ''; img.loading = 'lazy'; c.append(img); wantPics.push([n.pic, img]);
          for (const t of n.under) c.append(node(t));
          if (n.bar != null) { const b = document.createElement('div'); b.className = 'uibar'; const f = document.createElement('i'); f.style.width = Math.min(100, 100 * n.bar / Math.max(1, n.barMax)) + '%'; b.append(f); c.append(b); }
          return c;
        }
      }
      return document.createElement('span');
    };
    for (const n of w.head) head.append(node(n));
    for (const n of w.body) body.append(node(n));
    if (w.head.length) panel.append(head);
    panel.append(body); el.append(panel);
    if (old) old.replaceWith(el); else $('stage').append(el);
    wins.set(w.name, el);
    body.scrollTop = scroll;
    if (focus) { const f = inputs.find(i => i.dataset.key === focus); if (f) f.focus(); }
    if (w.toast) toast(w.toast);
    if (wantPics.length) pics.fill(wantPics);
  };
  const close = name => { const el = wins.get(name); if (el) el.remove(); wins.delete(name); };
  return { show, close, open: () => wins.size > 0 };
}

// players' pictures (c_p_*.png): from the game's unpacked art, else from the APK's icon bundle, as Album.java does
function makePics(vfs, apk) {
  const urls = new Map();
  let bundle = null;
  const fromBundle = async names => {
    if (!bundle) bundle = unzip(apk, n => n === 'assets/resourceClient_icon.bin').then(o => o['assets/resourceClient_icon.bin']);
    const z = await bundle;
    if (!z) return {};
    const want = new Set(names.map(n => n + '.png'));
    const got = await unzip(z, n => want.has(n.slice(n.lastIndexOf('/') + 1)));
    const out = {};
    for (const [k, v] of Object.entries(got)) out[k.slice(k.lastIndexOf('/') + 1, -4)] = v;
    return out;
  };
  const url = b => URL.createObjectURL(new Blob([b], { type: 'image/png' }));
  return {
    async fill(list) {
      const missing = [];
      for (const [icon, img] of list) {
        if (!icon) continue;
        if (!urls.has(icon)) {
          const node = vfs.get('/vbd/sdcard/VuaBongDa_nfb_res/' + icon + '.png');
          if (node && node.data) urls.set(icon, url(node.data.slice(0, node.size)));
          else { missing.push(icon); continue; }
        }
        img.src = urls.get(icon);
      }
      if (!missing.length) return;
      try {
        const got = await fromBundle([...new Set(missing)]);
        for (const [k, v] of Object.entries(got)) urls.set(k, url(v));
      } catch (e) { log('pictures: ' + e); }
      for (const [icon, img] of list) if (urls.has(icon) && !img.src) img.src = urls.get(icon);
    },
  };
}

// sound: the game's music and effects (Cocos2dxActivity on Android), from the files the game unpacked
function makeAudio(vfs) {
  let ctx = null, music = null, musicWant = false, musicVol = 1, fxVol = 1, nextId = 1;
  const buffers = new Map(), urls = new Map(), playing = new Map();
  const ac = () => { if (!ctx) { try { ctx = new (window.AudioContext || window.webkitAudioContext)(); } catch (e) { ctx = null; } } return ctx; };
  const unlock = () => { const c = ac(); if (c && c.state === 'suspended' && !document.hidden) c.resume().catch(() => { }); if (music && musicWant && music.paused) music.play().catch(() => { }); };
  window.addEventListener('pointerdown', unlock, true);
  window.addEventListener('keydown', unlock, true);
  document.addEventListener('visibilitychange', () => {   // the game pauses its sound when it goes to the background
    if (document.hidden) { if (music) music.pause(); if (ctx) ctx.suspend().catch(() => { }); }
    else unlock();
  });
  const bytes = p => { const n = vfs.get(p); return n && n.data ? n.data.slice(0, n.size) : null; };
  const url = p => {
    if (!urls.has(p)) { const b = bytes(p); if (!b) return null; urls.set(p, URL.createObjectURL(new Blob([b], { type: p.endsWith('.ogg') ? 'audio/ogg' : 'audio/mpeg' }))); }
    return urls.get(p);
  };
  const buffer = p => {
    if (!buffers.has(p)) { const b = bytes(p), c = ac(); buffers.set(p, b && c ? c.decodeAudioData(b.buffer).catch(() => null) : Promise.resolve(null)); }
    return buffers.get(p);
  };
  const stopMusic = () => { if (music) { music.pause(); music = null; } musicWant = false; };
  return (op, path, i, f) => {
    switch (op) {
      case 'playBackgroundMusic': {
        stopMusic();
        const u = url(path); if (!u) return 0;
        music = new Audio(u); music.loop = !!i; music.volume = musicVol; musicWant = true;
        if (!document.hidden) music.play().catch(() => { });
        return 0;
      }
      case 'stopBackgroundMusic': stopMusic(); return 0;
      case 'pauseBackgroundMusic': if (music) music.pause(); musicWant = false; return 0;
      case 'resumeBackgroundMusic': if (music) { musicWant = true; music.play().catch(() => { }); } return 0;
      case 'rewindBackgroundMusic': if (music) { music.currentTime = 0; musicWant = true; music.play().catch(() => { }); } return 0;
      case 'isBackgroundMusicPlaying': return music && musicWant ? 1 : 0;
      case 'getBackgroundMusicVolume': return musicVol;
      case 'setBackgroundMusicVolume': musicVol = Math.max(0, Math.min(1, f)); if (music) music.volume = musicVol; return 0;
      case 'preloadBackgroundMusic': url(path); return 0;
      case 'playEffect': {
        const id = nextId++;
        buffer(path).then(b => {
          const c = ac(); if (!b || !c || c.state !== 'running') return;
          const src = c.createBufferSource(), g = c.createGain();
          src.buffer = b; src.loop = !!i; g.gain.value = fxVol;
          src.connect(g); g.connect(c.destination); src.start();
          playing.set(id, src); src.onended = () => playing.delete(id);
        });
        return id;
      }
      case 'stopEffect': { const s = playing.get(i); if (s) { try { s.stop(); } catch (e) { } playing.delete(i); } return 0; }
      case 'stopAllEffects': for (const s of playing.values()) { try { s.stop(); } catch (e) { } } playing.clear(); return 0;
      case 'pauseAllEffects': case 'pauseEffect': return 0;
      case 'resumeAllEffects': case 'resumeEffect': return 0;
      case 'getEffectsVolume': return fxVol;
      case 'setEffectsVolume': fxVol = Math.max(0, Math.min(1, f)); return 0;
      case 'preloadEffect': buffer(path); return 0;
      case 'unloadEffect': buffers.delete(path); return 0;
      case 'end': stopMusic(); for (const s of playing.values()) { try { s.stop(); } catch (e) { } } playing.clear(); return 0;
    }
    return 0;
  };
}

// phones: "compact" drops the header; held upright ("turned") the game area is turned 90° clockwise to fill the
// screen, since the game itself is drawn sideways. --sw/--sh are the screen's size for the CSS.
const view = { turned: false };
(function layout() {
  const coarse = matchMedia('(pointer: coarse)');
  const apply = () => {
    const w = innerWidth, h = innerHeight, phone = coarse.matches || Math.min(w, h) < 500;
    view.turned = phone && h > w;
    document.documentElement.style.setProperty('--sw', w + 'px');
    document.documentElement.style.setProperty('--sh', h + 'px');
    document.body.classList.toggle('compact', phone);
    document.body.classList.toggle('turned', view.turned);
  };
  addEventListener('resize', apply);
  addEventListener('orientationchange', () => setTimeout(apply, 100));
  if (screen.orientation) screen.orientation.addEventListener('change', apply);
  apply();
  // full screen: hides the browser's bars; on Android it also locks the screen sideways
  const root = document.documentElement;
  const can = !!(root.requestFullscreen || root.webkitRequestFullscreen);
  const isFull = () => !!(document.fullscreenElement || document.webkitFullscreenElement);
  const go = async () => {
    try {
      if (isFull()) { (document.exitFullscreen || document.webkitExitFullscreen).call(document); return; }
      await (root.requestFullscreen ? root.requestFullscreen({ navigationUI: 'hide' }) : root.webkitRequestFullscreen());
      if (screen.orientation && screen.orientation.lock) await screen.orientation.lock('landscape').catch(() => { });
    } catch (e) { toast('Trình duyệt này không cho chơi toàn màn hình.'); }
  };
  const btns = ['fshead', 'fsfloat', 'fscover'].map(id => $(id));
  const sync = () => {
    const full = isFull();
    $('fshead').hidden = !can; $('fshead').textContent = full ? '⛶ Thoát toàn màn hình' : '⛶ Toàn màn hình';
    $('fsfloat').hidden = !can || full || !document.body.classList.contains('compact');
    $('fscover').hidden = !can || full || !document.body.classList.contains('compact');
    setTimeout(apply, 50);
  };
  for (const b of btns) b.addEventListener('click', go);
  document.addEventListener('fullscreenchange', sync);
  document.addEventListener('webkitfullscreenchange', sync);
  addEventListener('resize', () => { $('fsfloat').hidden = !can || isFull() || !document.body.classList.contains('compact'); });
  sync();
})();

// the GM button over the game (hidden until the Giftcode GM), draggable like the Android one
function makeGmButton() {
  const b = document.createElement('button');
  b.type = 'button'; b.id = 'gmbtn'; b.textContent = 'GM'; b.hidden = true;
  $('stage').append(b);
  let sx = 0, sy = 0, ox = 0, oy = 0, moved = false, down = false;
  b.addEventListener('pointerdown', e => { down = true; moved = false; sx = e.clientX; sy = e.clientY; ox = b.offsetLeft; oy = b.offsetTop; b.setPointerCapture(e.pointerId); e.preventDefault(); });
  b.addEventListener('pointermove', e => {
    if (!down) return;
    if (Math.abs(e.clientX - sx) + Math.abs(e.clientY - sy) > 12) moved = true;
    const dx = view.turned ? e.clientY - sy : e.clientX - sx, dy = view.turned ? sx - e.clientX : e.clientY - sy;   // turned: screen moves are the game's turned 90°
    if (moved) { b.style.left = (ox + dx) + 'px'; b.style.top = (oy + dy) + 'px'; b.style.bottom = 'auto'; b.style.transform = 'none'; }
  });
  b.addEventListener('pointerup', () => { if (down && !moved) window.vbdServer.gmOpen(); down = false; });
  return on => { b.hidden = !on; };
}

function toast(t) {
  const d = document.createElement('div'); d.className = 'toast'; d.textContent = t; $('stage').append(d);
  setTimeout(() => d.remove(), 4000);
}

// ---------------------------------------------------------------- downloads
async function fetchBytes(url, onBytes) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: ${r.status}`);
  const reader = r.body.getReader();
  const parts = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value); n += value.length; onBytes(value.length);
  }
  const out = new Uint8Array(n);
  let k = 0;
  for (const p of parts) { out.set(p, k); k += p.length; }
  return out;
}
// downloaded files are kept in this browser (IndexedDB), so the next visit starts at once
const cache = (() => {
  let dbp = null;
  const db = () => dbp || (dbp = new Promise((res, rej) => {
    const r = indexedDB.open('vbd-web', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('files');
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  }));
  const tx = async (mode, f) => { const d = await db(); return new Promise((res, rej) => { const t = d.transaction('files', mode); const q = f(t.objectStore('files')); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); }); };
  return {
    get: async k => { try { return await tx('readonly', s => s.get(k)); } catch (e) { return undefined; } },
    put: async (k, v) => { try { await tx('readwrite', s => s.put(v, k)); } catch (e) { /* no room or no IndexedDB: just download next time */ } },
    // the first test pages kept a whole copy per page version ("<version>/<file>"): drop those
    tidy: async () => { try { const keys = await tx('readonly', s => s.getAllKeys()); for (const k of keys) if (String(k).includes('/')) await tx('readwrite', s => s.delete(k)); } catch (e) { } },
  };
})();
// one copy per file, kept until that file changes (its hash in manifest.json), so an update only downloads what changed
async function cachedBytes(url, hash, size, onBytes) {
  const hit = await cache.get(url);
  if (hit && hit.h === hash && hit.b && hit.b.byteLength === size) { onBytes(size); return new Uint8Array(hit.b); }
  const b = await fetchBytes(url, onBytes);
  await cache.put(url, { h: hash, b: b.buffer });
  return b;
}
async function gunzip(bytes) {
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) return bytes;   // already unpacked on the way
  const s = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(s).arrayBuffer());
}

// ---------------------------------------------------------------- start
async function start() {
  const manifest = await (await fetch('manifest.json')).json();
  let got = 0;
  const total = manifest.total;
  const tick = n => { got += n; status(`Đang tải dữ liệu game… ${(got / 1e6).toFixed(0)} / ${(total / 1e6).toFixed(0)} MB`, got / total); };
  const vfs = new VBD.VFS();
  const sz = manifest.sizes, hv = f => (manifest.hashes || {})[f] || manifest.version;
  cache.tidy();
  const apkParts = await Promise.all(manifest.apk.map(f => cachedBytes(f, hv(f), sz[f], tick)));
  let apkLen = 0; for (const p of apkParts) apkLen += p.length;
  const apk = new Uint8Array(apkLen);
  { let k = 0; for (const p of apkParts) { apk.set(p, k); k += p.length; } }
  vfs.put('/game/game.apk', apk);
  for (const [name, file] of Object.entries(manifest.libs)) vfs.put('/game/lib/' + name, await gunzip(await cachedBytes(file, hv(file), sz[file], tick)));
  const wasmBytes = await cachedBytes(manifest.wasm, hv(manifest.wasm), sz[manifest.wasm], tick);
  vfs.mkdirs('/vbd/data/files'); vfs.mkdirs('/vbd/sdcard');
  status('Đang khởi động máy chủ offline…', 1);

  // the offline server: its data files and the season pictures ride in the APK, as on Android
  const inApk = await unzip(apk, n => n.startsWith('assets/offline/'));
  await new Promise((res, rej) => { const sc = document.createElement('script'); sc.src = 'server.js?v=' + hv('server.js'); sc.onload = res; sc.onerror = () => rej(new Error('server.js')); document.head.append(sc); });
  window.main([]);
  for (const f of ['schema.txt', 'players.txt', 'world.txt', 'codex.txt']) {
    const b = inApk['assets/offline/' + f];
    if (!b) throw new Error('APK: no ' + f);
    window.vbdServer.data(f, new Int8Array(b.buffer, b.byteOffset, b.length));
  }
  const season = makeSeason(vfs, inApk);
  const ui = makeUi(makePics(vfs, apk)), gmButton = makeGmButton(), audio = makeAudio(vfs);
  let X = null, cstr = null;
  window.vbdServerHooks = {
    log: t => log('server: ' + t),
    saved: t => { saves.write(t); return true; },
    reload: () => { status('Đang mở lại game…', 1); $('cover').hidden = false; saves.flush().then(() => location.reload()); return true; },
    copy: t => { try { navigator.clipboard.writeText(t).catch(() => { }); } catch (e) { } return true; },
    paste: () => null,
    askPaste: () => { pasteBox(); return true; },
    showCode: code => { codeBox(code); return true; },
    gm: on => { gmButton(!!on); return true; },
    toast: t => { toast(t); return true; },
    ui: json => { ui.show(json); return true; },
    uiClose: name => { ui.close(name); return true; },
    season: k => { season.choose(+k); return true; },
  };
  const saved = await saves.load();
  const err = window.vbdServer.start(saved);
  if (err) throw new Error('máy chủ offline: ' + err);
  season.apply();
  status('Đang khởi động…', 1);
  const net = makeNet();

  const canvas = $('game');
  canvas.width = W; canvas.height = H;
  let memory = null;
  const getMemory = () => memory;
  const { api: glApi } = VBD.makeGLES1(canvas, getMemory);
  const imports = {
    wasi_snapshot_preview1: VBD.makeWasi(vfs, getMemory, log),
    gl: glApi,
    vbd: {
      net_connect: port => net.net_connect(port),
      net_send: (id, p, n) => net.net_send(id, memory, p, n),
      net_recv: (id, p, n) => net.net_recv(id, memory, p, n),
      net_avail: id => net.net_avail(id),
      net_close: id => net.net_close(id),
      ime: open => { if (open) imeBox(X, cstr); },
      audio: (op, ol, path, pl, i, f) => {
        const m = new Uint8Array(memory.buffer), dec = new TextDecoder();
        try { return audio(dec.decode(m.subarray(op, op + ol)), dec.decode(m.subarray(path, path + pl)), i, f); } catch (e) { return 0; }
      },
      text_render: (p, len, size, align, w, h) => textRender(memory, p, len, size, align, w, h),
      text_pixels: dst => { if (lastText) new Uint8Array(memory.buffer).set(lastText, dst); },
    },
  };
  const { instance } = await WebAssembly.instantiate(wasmBytes, imports);
  memory = instance.exports.memory;
  X = instance.exports;
  X._initialize();
  cstr = s => { const b = new TextEncoder().encode(s + '\0'); const p = X.vbd_alloc(b.length); new Uint8Array(memory.buffer).set(b, p); return p; };
  const t0 = performance.now();
  if (!X.vbd_boot(cstr('/game/game.apk'), cstr('/game/lib'), W, H, 0)) throw new Error('the game core did not start');
  $('cover').hidden = true;
  window.VBD.exports = X; window.VBD.vfs = vfs; window.VBD.logLines = logLines;

  // input: one finger, in the game's 960 x 640 coordinates
  let down = false;
  const pos = e => {
    if (view.turned) {   // the game area is turned 90° clockwise: screen (x, y) is the area's (y, width - x)
      const lx = e.clientY, ly = innerWidth - e.clientX;
      return [(lx - canvas.offsetLeft) * W / canvas.offsetWidth, (ly - canvas.offsetTop) * H / canvas.offsetHeight];
    }
    const r = canvas.getBoundingClientRect(); return [(e.clientX - r.left) * W / r.width, (e.clientY - r.top) * H / r.height];
  };
  const queue = [];
  canvas.addEventListener('pointerdown', e => { down = true; canvas.setPointerCapture(e.pointerId); queue.push([0, ...pos(e)]); e.preventDefault(); });
  canvas.addEventListener('pointermove', e => { if (down) queue.push([1, ...pos(e)]); });
  canvas.addEventListener('pointerup', e => { if (down) { down = false; queue.push([2, ...pos(e)]); } });
  canvas.addEventListener('pointercancel', e => { if (down) { down = false; queue.push([2, ...pos(e)]); } });

  // Esc is the phone's back button (when no box of the page is open)
  window.addEventListener('keydown', e => { if (e.key === 'Escape' && !document.querySelector('.dlg') && !ui.open()) { e.preventDefault(); X.vbd_key_back(); } });

  // frames: the game's render, then its own threads with the time that is left
  let frames = 0, last = performance.now(), crashed = false;
  const stats = $('stats');
  // At most 60 frames a second, as on Android (the game asks for 1/60 and its renderer waits for it). The match clock
  // moves by frames, so a 120 Hz screen would otherwise play matches twice as fast. ?fps=N lowers the cap for testing.
  const step = 1000 / Math.min(60, +(new URLSearchParams(location.search).get('fps') || 60));
  let due = 0;
  const loop = () => {
    if (crashed) return;
    const now0 = performance.now();
    if (now0 < due - 2) {   // a fast screen between two game frames: the game's own threads get the time
      try { if (due - now0 > 4) X.vbd_threads(Math.min(6, due - now0 - 3)); } catch (e) { }
      requestAnimationFrame(loop); return;
    }
    due = now0 - due > 100 ? now0 + step : due + step;
    const f0 = performance.now();
    try {
      while (queue.length) { const [k, x, y] = queue.shift(); X.vbd_touch(k, x, y); }
      X.vbd_frame();
      const used = performance.now() - f0;
      // the game's other threads (match clock, loading, network) run between frames; on a phone they have cores of
      // their own, here they share this one, so they always get a fair slice even when a frame is slow
      X.vbd_threads(Math.max(6, step - 2 - used));
    } catch (e) {
      crashed = true;
      if (/the game exited/.test(e.message)) {   // Đồng ý thoát > OK: the game ends itself, as it closes on a phone
        if (window.vbdServerHooks) saves.flush();
        status('Đã thoát game.', 1); $('cover').hidden = false;
        const b = document.createElement('button'); b.className = 'again'; b.textContent = 'Vào lại game';
        b.onclick = () => saves.flush().then(() => location.reload());
        $('cover').append(b);
        return;
      }
      status('Game dừng: ' + e.message, 1);
      $('cover').hidden = false;
      log('crash: ' + e.stack);
      return;
    }
    frames++;
    const now = performance.now();
    if (now - last > 1000) {
      stats.textContent = `${(frames * 1000 / (now - last)).toFixed(0)} fps · ${((now - t0) / 1000).toFixed(0)} s`;
      frames = 0; last = now;
    }
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
}

start().catch(e => { status('Không chạy được: ' + e.message); console.error(e); });
