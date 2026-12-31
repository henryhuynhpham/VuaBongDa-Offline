// OpenGL ES 1.1 (the subset cocos2d-x uses) on WebGL 1: matrix stacks, client-side vertex arrays, texture
// environment, alpha test and point sprites are done in one shader. Imports for the core's module "gl".
'use strict';

function makeGLES1(canvas, getMemory) {
  const gl = canvas.getContext('webgl', { alpha: false, antialias: false, depth: true, stencil: false, premultipliedAlpha: false, preserveDrawingBuffer: true });
  if (!gl) throw new Error('WebGL is not available in this browser');
  const u8 = () => new Uint8Array(getMemory().buffer);
  const f32At = (p, n) => new Float32Array(getMemory().buffer.slice(p, p + 4 * n));
  const dv = () => new DataView(getMemory().buffer);

  // ---- shader
  const vs = `
attribute vec4 a_pos; attribute vec4 a_color; attribute vec2 a_tex; attribute float a_psize;
uniform mat4 u_mvp; uniform mat4 u_texm; uniform vec4 u_color; uniform float u_useColor; uniform float u_psize; uniform float u_usePsize;
varying vec4 v_color; varying vec2 v_tex;
void main() {
  gl_Position = u_mvp * a_pos;
  v_color = u_useColor > 0.5 ? a_color : u_color;
  v_tex = (u_texm * vec4(a_tex, 0.0, 1.0)).xy;
  gl_PointSize = u_usePsize > 0.5 ? a_psize : u_psize;
}`;
  const fs = `
precision mediump float;
uniform sampler2D u_tex; uniform float u_useTex; uniform int u_env; uniform float u_sprite;
uniform float u_alphaTest; uniform int u_alphaFunc; uniform float u_alphaRef;
varying vec4 v_color; varying vec2 v_tex;
void main() {
  vec4 c = v_color;
  if (u_useTex > 0.5) {
    vec4 t = texture2D(u_tex, u_sprite > 0.5 ? gl_PointCoord : v_tex);
    if (u_env == 1) c = t;                                       // REPLACE
    else if (u_env == 2) c = vec4(mix(c.rgb, t.rgb, t.a), c.a);  // DECAL
    else if (u_env == 3) c = vec4(c.rgb + t.rgb, c.a * t.a);     // ADD
    else c = c * t;                                              // MODULATE (and COMBINE, taken as modulate)
  }
  if (u_alphaTest > 0.5) {
    bool pass = true;
    if (u_alphaFunc == 0) pass = false;
    else if (u_alphaFunc == 1) pass = c.a < u_alphaRef;
    else if (u_alphaFunc == 2) pass = abs(c.a - u_alphaRef) < 0.002;
    else if (u_alphaFunc == 3) pass = c.a <= u_alphaRef;
    else if (u_alphaFunc == 4) pass = c.a > u_alphaRef;
    else if (u_alphaFunc == 5) pass = abs(c.a - u_alphaRef) >= 0.002;
    else if (u_alphaFunc == 6) pass = c.a >= u_alphaRef;
    if (!pass) discard;
  }
  gl_FragColor = c;
}`;
  const sh = (t, src) => { const s = gl.createShader(t); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s)); return s; };
  const prog = gl.createProgram();
  gl.attachShader(prog, sh(gl.VERTEX_SHADER, vs)); gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, fs));
  gl.bindAttribLocation(prog, 0, 'a_pos'); gl.bindAttribLocation(prog, 1, 'a_color'); gl.bindAttribLocation(prog, 2, 'a_tex'); gl.bindAttribLocation(prog, 3, 'a_psize');
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
  gl.useProgram(prog);
  const U = {};
  for (const n of ['u_mvp', 'u_texm', 'u_color', 'u_useColor', 'u_psize', 'u_usePsize', 'u_tex', 'u_useTex', 'u_env', 'u_sprite', 'u_alphaTest', 'u_alphaFunc', 'u_alphaRef']) U[n] = gl.getUniformLocation(prog, n);
  gl.uniform1i(U.u_tex, 0);
  gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);

  // ---- matrices (column-major, like GL)
  const ident = () => { const m = new Float32Array(16); m[0] = m[5] = m[10] = m[15] = 1; return m; };
  const mul = (a, b) => {   // a * b
    const o = new Float32Array(16);
    for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
      let s = 0; for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k]; o[c * 4 + r] = s;
    }
    return o;
  };
  const stacks = { 0x1700: [ident()], 0x1701: [ident()], 0x1702: [ident()] };   // MODELVIEW, PROJECTION, TEXTURE
  let mode = 0x1700;
  const top = () => stacks[mode][stacks[mode].length - 1];
  const setTop = m => { stacks[mode][stacks[mode].length - 1] = m; };
  const apply = m => setTop(mul(top(), m));

  // ---- state
  const caps = new Set();
  const clientOn = new Set();
  const arrays = {};   // kind -> { size, type, stride, ptr, buf }
  let color = [1, 1, 1, 1], pointSize = 1, envMode = 0x2100;
  let alphaFunc = 0x0207, alphaRef = 0;
  const textures = new Map(), buffers = new Map(), fbos = new Map();
  let boundTex = 0, boundArray = 0, boundElement = 0, boundFbo = 0, nextName = 1;
  const texFmt = new Map();
  let unpackAlign = 4;
  const vtxBufs = [gl.createBuffer(), gl.createBuffer(), gl.createBuffer(), gl.createBuffer()];
  const idxBuf = gl.createBuffer();
  let viewport = [0, 0, canvas.width, canvas.height];
  let err = 0;

  const TYPE = { 0x1400: [gl.BYTE, 1], 0x1401: [gl.UNSIGNED_BYTE, 1], 0x1402: [gl.SHORT, 2], 0x1403: [gl.UNSIGNED_SHORT, 2], 0x1406: [gl.FLOAT, 4], 0x140C: [gl.FIXED || gl.FLOAT, 4] };
  const KIND = { 0x8074: 'v', 0x8076: 'c', 0x8078: 't', 0x8B9C: 'p' };
  const ATTR = { v: 0, c: 1, t: 2, p: 3 };

  function bindAttrib(kind, first, count) {
    const a = arrays[kind];
    const loc = ATTR[kind];
    if (!a || !clientOn.has(kind === 'v' ? 0x8074 : kind === 'c' ? 0x8076 : kind === 't' ? 0x8078 : 0x8B9C)) { gl.disableVertexAttribArray(loc); return false; }
    const [gt, bytes] = TYPE[a.type] || [gl.FLOAT, 4];
    const stride = a.stride || a.size * bytes;
    const normalized = kind === 'c' && gt !== gl.FLOAT;
    if (a.buf) {   // a buffer object of the game's
      gl.bindBuffer(gl.ARRAY_BUFFER, buffers.get(a.buf));
      gl.vertexAttribPointer(loc, a.size, gt, normalized, stride, a.ptr);
    } else {
      const start = a.ptr + first * stride, end = a.ptr + (first + count - 1) * stride + a.size * bytes;
      gl.bindBuffer(gl.ARRAY_BUFFER, vtxBufs[loc]);
      gl.bufferData(gl.ARRAY_BUFFER, u8().subarray(start, end), gl.STREAM_DRAW);
      gl.vertexAttribPointer(loc, a.size, gt, normalized, stride, -first * stride);
    }
    gl.enableVertexAttribArray(loc);
    return true;
  }
  // WebGL rejects negative offsets: client arrays are uploaded from vertex `first`, so the draw starts at 0
  function prepare(first, count) {
    gl.uniformMatrix4fv(U.u_mvp, false, mul(stacks[0x1701][stacks[0x1701].length - 1], stacks[0x1700][stacks[0x1700].length - 1]));
    gl.uniformMatrix4fv(U.u_texm, false, stacks[0x1702][stacks[0x1702].length - 1]);
    const useTex = caps.has(0x0DE1) && boundTex && clientOn.has(0x8078) ? 1 : (caps.has(0x0DE1) && boundTex && caps.has(0x8861) ? 1 : 0);
    gl.uniform1f(U.u_useTex, useTex);
    gl.uniform1i(U.u_env, envMode === 0x1E01 ? 1 : envMode === 0x2101 ? 2 : envMode === 0x0104 ? 3 : 0);
    gl.uniform1f(U.u_sprite, caps.has(0x8861) ? 1 : 0);
    gl.uniform4fv(U.u_color, color);
    gl.uniform1f(U.u_psize, pointSize);
    gl.uniform1f(U.u_alphaTest, caps.has(0x0BC0) ? 1 : 0);
    gl.uniform1i(U.u_alphaFunc, alphaFunc - 0x0200);
    gl.uniform1f(U.u_alphaRef, alphaRef);
    for (const k of ['v', 'c', 't', 'p']) {
      const a = arrays[k];
      if (a && !a.buf && clientOn.has({ v: 0x8074, c: 0x8076, t: 0x8078, p: 0x8B9C }[k])) {
        const [gt, bytes] = TYPE[a.type] || [gl.FLOAT, 4];
        const stride = a.stride || a.size * bytes;
        const start = a.ptr + first * stride, end = a.ptr + (first + count - 1) * stride + a.size * bytes;
        const loc = ATTR[k];
        gl.bindBuffer(gl.ARRAY_BUFFER, vtxBufs[loc]);
        gl.bufferData(gl.ARRAY_BUFFER, u8().subarray(start, end), gl.STREAM_DRAW);
        gl.vertexAttribPointer(loc, a.size, gt, k === 'c' && gt !== gl.FLOAT, stride, 0);
        gl.enableVertexAttribArray(loc);
      } else if (a && a.buf && clientOn.has({ v: 0x8074, c: 0x8076, t: 0x8078, p: 0x8B9C }[k])) {
        const [gt, bytes] = TYPE[a.type] || [gl.FLOAT, 4];
        const stride = a.stride || a.size * bytes;
        gl.bindBuffer(gl.ARRAY_BUFFER, buffers.get(a.buf));
        gl.vertexAttribPointer(ATTR[k], a.size, gt, k === 'c' && gt !== gl.FLOAT, stride, a.ptr + first * stride);
        gl.enableVertexAttribArray(ATTR[k]);
      } else gl.disableVertexAttribArray(ATTR[k]);
    }
    const useColor = arrays.c && clientOn.has(0x8076) ? 1 : 0;
    gl.uniform1f(U.u_useColor, useColor);
    gl.uniform1f(U.u_usePsize, arrays.p && clientOn.has(0x8B9C) ? 1 : 0);
    if (!clientOn.has(0x8076)) gl.vertexAttrib4f(1, color[0], color[1], color[2], color[3]);
  }

  const capGL = c => ({ 0x0BE2: gl.BLEND, 0x0C11: gl.SCISSOR_TEST, 0x0B71: gl.DEPTH_TEST, 0x0B44: gl.CULL_FACE, 0x0BD0: gl.DITHER, 0x8037: gl.POLYGON_OFFSET_FILL })[c];
  const glName = (map, id, make) => { if (!map.has(id)) map.set(id, make()); return map.get(id); };
  const pixelsFor = (type, format, w, h, ptr) => {
    if (!ptr) return null;
    const bpp = type === 0x1401 ? ({ 0x1908: 4, 0x1907: 3, 0x1906: 1, 0x1909: 1, 0x190A: 2 })[format] || 4 : 2;
    const rowRaw = w * bpp, row = Math.ceil(rowRaw / unpackAlign) * unpackAlign;
    const n = row * (h - 1) + rowRaw;
    const bytes = u8().slice(ptr, ptr + n);
    return type === 0x1401 ? bytes : new Uint16Array(bytes.buffer, 0, n >> 1);
  };

  const api = {
    glActiveTexture(u) { gl.activeTexture(u); },
    glAlphaFunc(f, r) { alphaFunc = f; alphaRef = r; },
    glBindBuffer(t, id) {
      if (t === 0x8892) boundArray = id; else boundElement = id;
      gl.bindBuffer(t, id ? glName(buffers, id, () => gl.createBuffer()) : null);
    },
    glBindFramebufferOES(t, id) {
      boundFbo = id;
      gl.bindFramebuffer(gl.FRAMEBUFFER, id ? glName(fbos, id, () => gl.createFramebuffer()) : null);
    },
    glBindTexture(t, id) { boundTex = id; gl.bindTexture(gl.TEXTURE_2D, id ? glName(textures, id, () => gl.createTexture()) : null); },
    glBlendFunc(s, d) { gl.blendFunc(s, d); },
    glBufferData(t, size, ptr, usage) { gl.bufferData(t, ptr ? u8().slice(ptr, ptr + size) : size, usage); },
    glBufferSubData(t, off, size, ptr) { gl.bufferSubData(t, off, u8().slice(ptr, ptr + size)); },
    glCheckFramebufferStatusOES() { return 0x8CD5; },
    glClear(m) { gl.clear(m & (gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT)); },
    glClearColor(r, g, b, a) { gl.clearColor(r, g, b, a); },
    glClearDepthf(d) { gl.clearDepth(d); },
    glClientActiveTexture() {},
    glColor4f(r, g, b, a) { color = [r, g, b, a]; },
    glColorPointer(size, type, stride, ptr) { arrays.c = { size, type, stride, ptr, buf: boundArray }; },
    glCompressedTexImage2D() { err = 0x0500; },
    glDeleteBuffers(n, p) { const v = dv(); for (let i = 0; i < n; i++) { const id = v.getUint32(p + 4 * i, true); const b = buffers.get(id); if (b) { gl.deleteBuffer(b); buffers.delete(id); } } },
    glDeleteFramebuffersOES(n, p) { const v = dv(); for (let i = 0; i < n; i++) { const id = v.getUint32(p + 4 * i, true); const f = fbos.get(id); if (f) { gl.deleteFramebuffer(f); fbos.delete(id); } if (id === boundFbo) { boundFbo = 0; gl.bindFramebuffer(gl.FRAMEBUFFER, null); } } },
    glDeleteTextures(n, p) { const v = dv(); for (let i = 0; i < n; i++) { const id = v.getUint32(p + 4 * i, true); const t = textures.get(id); if (t) { gl.deleteTexture(t); textures.delete(id); } } },
    glDepthFunc(f) { gl.depthFunc(f); },
    glDisable(c) { caps.delete(c); const g = capGL(c); if (g) gl.disable(g); },
    glDisableClientState(c) { clientOn.delete(c); },
    glDrawArrays(m, first, count) {
      if (count <= 0 || !clientOn.has(0x8074)) return;
      prepare(first, count);
      gl.drawArrays(m, 0, count);
    },
    glDrawElements(m, count, type, ptr) {
      if (count <= 0 || !clientOn.has(0x8074)) return;
      const isShort = type === 0x1403;
      let idx, maxI = 0, minI = 0x7fffffff;
      if (boundElement) {   // indices in a buffer object: draw everything the client arrays could hold (rare in cocos)
        prepare(0, 65536);
        gl.drawElements(m, count, type, ptr);
        return;
      }
      const m8 = u8();
      if (isShort) idx = new Uint16Array(m8.buffer.slice(ptr, ptr + 2 * count));
      else idx = new Uint8Array(m8.buffer.slice(ptr, ptr + count));
      for (let i = 0; i < idx.length; i++) { const x = idx[i]; if (x > maxI) maxI = x; if (x < minI) minI = x; }
      if (minI > 0) for (let i = 0; i < idx.length; i++) idx[i] -= minI;
      prepare(minI, maxI - minI + 1);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, idxBuf);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STREAM_DRAW);
      gl.drawElements(m, count, isShort ? gl.UNSIGNED_SHORT : gl.UNSIGNED_BYTE, 0);
    },
    glEnable(c) { caps.add(c); const g = capGL(c); if (g) gl.enable(g); },
    glEnableClientState(c) { clientOn.add(c); },
    glFramebufferTexture2DOES(t, att, tt, tex, level) {
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex ? glName(textures, tex, () => gl.createTexture()) : null, 0);
    },
    glFrustumf(l, r, b, t, n, f) {
      const m = new Float32Array(16);
      m[0] = 2 * n / (r - l); m[5] = 2 * n / (t - b); m[8] = (r + l) / (r - l); m[9] = (t + b) / (t - b);
      m[10] = -(f + n) / (f - n); m[11] = -1; m[14] = -2 * f * n / (f - n);
      apply(m);
    },
    glGenBuffers(n, p) { const v = dv(); for (let i = 0; i < n; i++) v.setUint32(p + 4 * i, nextName++, true); },
    glGenFramebuffersOES(n, p) { const v = dv(); for (let i = 0; i < n; i++) v.setUint32(p + 4 * i, nextName++, true); },
    glGenTextures(n, p) { const v = dv(); for (let i = 0; i < n; i++) v.setUint32(p + 4 * i, nextName++, true); },
    glGenerateMipmapOES() { try { gl.generateMipmap(gl.TEXTURE_2D); } catch (e) {} },
    glGetError() { const e = err; err = 0; return e; },
    glGetFloatv(p, ptr) {
      const v = dv();
      if (p === 0x0BA6 || p === 0x0BA7 || p === 0x0BA8) { const m = p === 0x0BA6 ? stacks[0x1700] : p === 0x0BA7 ? stacks[0x1701] : stacks[0x1702]; const t = m[m.length - 1]; for (let i = 0; i < 16; i++) v.setFloat32(ptr + 4 * i, t[i], true); }
      else v.setFloat32(ptr, 0, true);
    },
    glGetIntegerv(p, ptr) {
      const v = dv();
      switch (p) {
        case 0x0BA2: viewport.forEach((x, i) => v.setInt32(ptr + 4 * i, x, true)); break;
        case 0x0D33: v.setInt32(ptr, 4096, true); break;            // MAX_TEXTURE_SIZE
        case 0x8CA6: v.setInt32(ptr, boundFbo, true); break;        // FRAMEBUFFER_BINDING_OES
        case 0x8069: v.setInt32(ptr, boundTex, true); break;        // TEXTURE_BINDING_2D
        case 0x0D3A: v.setInt32(ptr, 4096, true); v.setInt32(ptr + 4, 4096, true); break;
        case 0x0BA3: v.setInt32(ptr, 32, true); break;              // stack depths
        case 0x0D36: v.setInt32(ptr, 32, true); break;
        case 0x0D38: v.setInt32(ptr, 2, true); break;               // MAX_TEXTURE_UNITS
        default: v.setInt32(ptr, 0, true);
      }
    },
    glIsEnabled(c) { return caps.has(c) ? 1 : 0; },
    glLineWidth(w) { gl.lineWidth(w); },
    glLoadIdentity() { setTop(ident()); },
    glMatrixMode(m) { if (stacks[m]) mode = m; },
    glMultMatrixf(ptr) { apply(f32At(ptr, 16)); },
    glOrthof(l, r, b, t, n, f) {
      const m = ident();
      m[0] = 2 / (r - l); m[5] = 2 / (t - b); m[10] = -2 / (f - n);
      m[12] = -(r + l) / (r - l); m[13] = -(t + b) / (t - b); m[14] = -(f + n) / (f - n);
      apply(m);
    },
    glPixelStorei(p, v) { if (p === 0x0CF5) unpackAlign = v; if (p === 0x0CF5 || p === 0x0D05) gl.pixelStorei(p, v); },
    glPointSize(s) { pointSize = s; },
    glPointSizePointerOES(type, stride, ptr) { arrays.p = { size: 1, type, stride, ptr, buf: boundArray }; },
    glPopMatrix() { const s = stacks[mode]; if (s.length > 1) s.pop(); },
    glPushMatrix() { const s = stacks[mode]; s.push(new Float32Array(s[s.length - 1])); },
    glReadPixels(x, y, w, h, format, type, ptr) {
      const out = new Uint8Array(w * h * 4);
      gl.readPixels(x, y, w, h, gl.RGBA, gl.UNSIGNED_BYTE, out);
      u8().set(out, ptr);
    },
    glRotatef(a, x, y, z) {
      const l = Math.hypot(x, y, z) || 1; x /= l; y /= l; z /= l;
      const c = Math.cos(a * Math.PI / 180), s = Math.sin(a * Math.PI / 180), t = 1 - c;
      const m = ident();
      m[0] = x * x * t + c; m[1] = y * x * t + z * s; m[2] = x * z * t - y * s;
      m[4] = x * y * t - z * s; m[5] = y * y * t + c; m[6] = y * z * t + x * s;
      m[8] = x * z * t + y * s; m[9] = y * z * t - x * s; m[10] = z * z * t + c;
      apply(m);
    },
    glScalef(x, y, z) { const m = ident(); m[0] = x; m[5] = y; m[10] = z; apply(m); },
    glScissor(x, y, w, h) { if (w < 0 || h < 0) { err = 0x0501; return; } gl.scissor(x, y, w, h); },   // GL ignores negative sizes too
    glTexCoordPointer(size, type, stride, ptr) { arrays.t = { size, type, stride, ptr, buf: boundArray }; },
    glTexEnvf(t, p, v) { if (p === 0x2200) envMode = v; if (p === 0x8862) { /* COORD_REPLACE */ } },
    glTexEnvi(t, p, v) { if (p === 0x2200) envMode = v; },
    glTexImage2D(t, level, ifmt, w, h, border, format, type, ptr) {
      if (!boundTex) return;
      const f = format === 0x80E1 ? 0x1908 : format;   // BGRA taken as RGBA
      try { gl.texImage2D(gl.TEXTURE_2D, level, f, w, h, 0, f, type, pixelsFor(type, f, w, h, ptr)); }
      catch (e) { err = 0x0500; }
      texFmt.set(boundTex, f);
      if ((w & (w - 1)) || (h & (h - 1))) {   // WebGL 1: a non-power-of-two texture needs clamping and no mipmaps
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      }
    },
    glTexParameteri(t, p, v) {
      if (p === 0x8191) return;   // GENERATE_MIPMAP (GLES1)
      if (v === 0x812D) v = gl.CLAMP_TO_EDGE;   // CLAMP_TO_BORDER
      try { gl.texParameteri(gl.TEXTURE_2D, p, v); } catch (e) {}
    },
    glTexSubImage2D(t, level, x, y, w, h, format, type, ptr) {
      if (!boundTex) return;
      try { gl.texSubImage2D(gl.TEXTURE_2D, level, x, y, w, h, format, type, pixelsFor(type, format, w, h, ptr)); } catch (e) { err = 0x0500; }
    },
    glTranslatef(x, y, z) { const m = ident(); m[12] = x; m[13] = y; m[14] = z; apply(m); },
    glVertexPointer(size, type, stride, ptr) { arrays.v = { size, type, stride, ptr, buf: boundArray }; },
    glViewport(x, y, w, h) { if (w < 0 || h < 0) { err = 0x0501; return; } viewport = [x, y, w, h]; gl.viewport(x, y, w, h); },
  };
  return { api, gl };
}

window.VBD = window.VBD || {};
window.VBD.makeGLES1 = makeGLES1;
