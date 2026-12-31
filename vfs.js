// An in-memory file system and the WASI calls the game core uses (wasi_snapshot_preview1).
// Files are Uint8Arrays; everything lives in this page (the game's downloads, what it writes, its saves).
'use strict';

const E = { SUCCESS: 0, BADF: 8, EXIST: 20, INVAL: 28, ISDIR: 31, NOENT: 44, NOSYS: 52, NOTDIR: 54, NOTEMPTY: 55 };

class VFS {
  constructor() {
    this.nodes = new Map();   // path -> { dir: true } | { data: Uint8Array, size }
    this.nodes.set('/', { dir: true });
    this.ino = new Map();
  }
  norm(p) {
    const out = [];
    for (const part of p.split('/')) {
      if (!part || part === '.') continue;
      if (part === '..') out.pop(); else out.push(part);
    }
    return '/' + out.join('/');
  }
  parent(p) { const i = p.lastIndexOf('/'); return i <= 0 ? '/' : p.slice(0, i); }
  mkdirs(p) {
    p = this.norm(p);
    if (this.nodes.has(p)) return;
    this.mkdirs(this.parent(p));
    this.nodes.set(p, { dir: true });
  }
  put(p, data) {   // add a file (whole contents)
    p = this.norm(p);
    this.mkdirs(this.parent(p));
    this.nodes.set(p, { data, size: data.length });
  }
  get(p) { return this.nodes.get(this.norm(p)); }
  children(p) {
    p = this.norm(p);
    const pre = p === '/' ? '/' : p + '/';
    const out = [];
    for (const k of this.nodes.keys()) if (k !== p && k.startsWith(pre) && k.indexOf('/', pre.length) < 0) out.push(k.slice(pre.length));
    return out;
  }
  inode(p) { if (!this.ino.has(p)) this.ino.set(p, this.ino.size + 10); return this.ino.get(p); }
}

// grow a file's buffer to hold `need` bytes
function ensure(node, need) {
  if (node.data.length >= need) return;
  const n = new Uint8Array(Math.max(need, Math.min(node.data.length * 2, node.data.length + 64 * 1024 * 1024), 4096));
  n.set(node.data.subarray(0, node.size));
  node.data = n;
}

function makeWasi(vfs, getMemory, log) {
  const fds = new Map();
  fds.set(0, { kind: 'tty' }); fds.set(1, { kind: 'tty' }); fds.set(2, { kind: 'tty' });
  fds.set(3, { kind: 'dir', path: '/', preopen: true });
  let nextFd = 4;
  const dv = () => new DataView(getMemory().buffer);
  const u8 = () => new Uint8Array(getMemory().buffer);
  const str = (p, n) => new TextDecoder().decode(u8().subarray(p, p + n));
  const resolve = (dirfd, p, n) => {
    const d = fds.get(dirfd);
    if (!d || d.kind !== 'dir') return null;
    const s = str(p, n);
    return vfs.norm(s.startsWith('/') ? s : d.path + '/' + s);
  };
  let lineBuf = '';
  const td = new TextDecoder();
  const writeTty = bytes => {
    lineBuf += td.decode(bytes, { stream: true });
    let i;
    while ((i = lineBuf.indexOf('\n')) >= 0) { log(lineBuf.slice(0, i)); lineBuf = lineBuf.slice(i + 1); }
  };
  const iovs = (ptr, len) => { const v = dv(), out = []; for (let i = 0; i < len; i++) out.push([v.getUint32(ptr + 8 * i, true), v.getUint32(ptr + 8 * i + 4, true)]); return out; };
  const statOut = (buf, path, node) => {
    const v = dv();
    v.setBigUint64(buf, 1n, true); v.setBigUint64(buf + 8, BigInt(vfs.inode(path)), true);
    v.setUint8(buf + 16, node.dir ? 3 : 4); v.setBigUint64(buf + 24, 1n, true);
    v.setBigUint64(buf + 32, BigInt(node.dir ? 4096 : node.size), true);
    const t = BigInt(Date.now()) * 1000000n;
    v.setBigUint64(buf + 40, t, true); v.setBigUint64(buf + 48, t, true); v.setBigUint64(buf + 56, t, true);
  };

  const wasi = {
    environ_sizes_get(cnt, size) { dv().setUint32(cnt, 0, true); dv().setUint32(size, 0, true); return 0; },
    environ_get() { return 0; },
    clock_time_get(id, prec, out) {
      const ns = id === 0 ? BigInt(Date.now()) * 1000000n : BigInt(Math.round(performance.now() * 1e6));
      dv().setBigUint64(out, ns, true);
      return 0;
    },
    fd_prestat_get(fd, buf) {
      const f = fds.get(fd);
      if (!f || !f.preopen) return E.BADF;
      dv().setUint8(buf, 0); dv().setUint32(buf + 4, 1, true);
      return 0;
    },
    fd_prestat_dir_name(fd, p, n) { u8()[p] = 47; return 0; },
    path_open(dirfd, dirflags, p, n, oflags, rb, ri, fdflags, out) {
      const path = resolve(dirfd, p, n);
      if (!path) return E.BADF;
      let node = vfs.nodes.get(path);
      const creat = oflags & 1, directory = oflags & 2, excl = oflags & 4, trunc = oflags & 8;
      if (node && excl && creat) return E.EXIST;
      if (!node) {
        if (!creat) return E.NOENT;
        const par = vfs.nodes.get(vfs.parent(path));
        if (!par || !par.dir) return E.NOENT;
        node = { data: new Uint8Array(4096), size: 0 };
        vfs.nodes.set(path, node);
      }
      if (directory && !node.dir) return E.NOTDIR;
      if (node.dir) { const fd = nextFd++; fds.set(fd, { kind: 'dir', path }); dv().setUint32(out, fd, true); return 0; }
      if (trunc) node.size = 0;
      const fd = nextFd++;
      fds.set(fd, { kind: 'file', path, node, pos: 0, append: !!(fdflags & 1) });
      dv().setUint32(out, fd, true);
      return 0;
    },
    fd_close(fd) { if (!fds.has(fd)) return E.BADF; fds.delete(fd); return 0; },
    fd_renumber(from, to) { const f = fds.get(from); if (!f) return E.BADF; fds.set(to, f); fds.delete(from); return 0; },
    fd_read(fd, iov, len, nread) {
      const f = fds.get(fd);
      if (!f) return E.BADF;
      if (f.kind !== 'file') { dv().setUint32(nread, 0, true); return f.kind === 'dir' ? E.ISDIR : 0; }
      let total = 0;
      const m = u8();
      for (const [p, l] of iovs(iov, len)) {
        const k = Math.max(0, Math.min(l, f.node.size - f.pos));
        if (k) m.set(f.node.data.subarray(f.pos, f.pos + k), p);
        f.pos += k; total += k;
        if (k < l) break;
      }
      dv().setUint32(nread, total, true);
      return 0;
    },
    fd_pread(fd, iov, len, off, nread) {
      const f = fds.get(fd);
      if (!f || f.kind !== 'file') return E.BADF;
      let pos = Number(off), total = 0;
      const m = u8();
      for (const [p, l] of iovs(iov, len)) {
        const k = Math.max(0, Math.min(l, f.node.size - pos));
        if (k) m.set(f.node.data.subarray(pos, pos + k), p);
        pos += k; total += k;
        if (k < l) break;
      }
      dv().setUint32(nread, total, true);
      return 0;
    },
    fd_write(fd, iov, len, nw) {
      const f = fds.get(fd);
      if (!f) return E.BADF;
      let total = 0;
      const m = u8();
      for (const [p, l] of iovs(iov, len)) {
        if (f.kind === 'tty') writeTty(m.slice(p, p + l));
        else if (f.kind === 'file') {
          if (f.append) f.pos = f.node.size;
          ensure(f.node, f.pos + l);
          f.node.data.set(m.subarray(p, p + l), f.pos);
          f.pos += l;
          if (f.pos > f.node.size) f.node.size = f.pos;
        } else return E.BADF;
        total += l;
      }
      dv().setUint32(nw, total, true);
      return 0;
    },
    fd_seek(fd, off, whence, out) {
      const f = fds.get(fd);
      if (!f || f.kind !== 'file') return E.BADF;
      const o = Number(off);
      const base = whence === 0 ? 0 : whence === 1 ? f.pos : f.node.size;
      if (base + o < 0) return E.INVAL;
      f.pos = base + o;
      dv().setBigUint64(out, BigInt(f.pos), true);
      return 0;
    },
    fd_tell(fd, out) { const f = fds.get(fd); if (!f || f.kind !== 'file') return E.BADF; dv().setBigUint64(out, BigInt(f.pos), true); return 0; },
    fd_fdstat_get(fd, buf) {
      const f = fds.get(fd);
      if (!f) return E.BADF;
      const v = dv();
      v.setUint8(buf, f.kind === 'dir' ? 3 : f.kind === 'file' ? 4 : 2);
      v.setUint16(buf + 2, f.append ? 1 : 0, true);
      v.setBigUint64(buf + 8, 0xffffffffffffffffn, true);
      v.setBigUint64(buf + 16, 0xffffffffffffffffn, true);
      return 0;
    },
    fd_fdstat_set_flags(fd, flags) { const f = fds.get(fd); if (!f) return E.BADF; f.append = !!(flags & 1); return 0; },
    fd_filestat_get(fd, buf) {
      const f = fds.get(fd);
      if (!f) return E.BADF;
      if (f.kind === 'tty') { new Uint8Array(getMemory().buffer, buf, 64).fill(0); dv().setUint8(buf + 16, 2); return 0; }
      statOut(buf, f.path, f.kind === 'dir' ? { dir: true } : f.node);
      return 0;
    },
    path_filestat_get(dirfd, flags, p, n, buf) {
      const path = resolve(dirfd, p, n);
      if (!path) return E.BADF;
      const node = vfs.nodes.get(path);
      if (!node) return E.NOENT;
      statOut(buf, path, node);
      return 0;
    },
    fd_readdir(fd, buf, len, cookie, used) {
      const f = fds.get(fd);
      if (!f || f.kind !== 'dir') return E.BADF;
      const names = ['.', '..', ...vfs.children(f.path)];
      const m = u8(), v = dv();
      let off = 0;
      for (let i = Number(cookie); i < names.length; i++) {
        const nb = new TextEncoder().encode(names[i]);
        const child = names[i] === '.' ? f.path : names[i] === '..' ? vfs.parent(f.path) : vfs.norm(f.path + '/' + names[i]);
        const node = vfs.nodes.get(child) || { dir: true };
        const hdr = new Uint8Array(24);
        const hv = new DataView(hdr.buffer);
        hv.setBigUint64(0, BigInt(i + 1), true); hv.setBigUint64(8, BigInt(vfs.inode(child)), true);
        hv.setUint32(16, nb.length, true); hv.setUint8(20, node.dir ? 3 : 4);
        const ent = new Uint8Array(24 + nb.length);
        ent.set(hdr); ent.set(nb, 24);
        const k = Math.min(ent.length, len - off);
        m.set(ent.subarray(0, k), buf + off);
        off += k;
        if (off >= len) break;
      }
      v.setUint32(used, off, true);
      return 0;
    },
    path_create_directory(dirfd, p, n) {
      const path = resolve(dirfd, p, n);
      if (!path) return E.BADF;
      if (vfs.nodes.has(path)) return E.EXIST;
      const par = vfs.nodes.get(vfs.parent(path));
      if (!par || !par.dir) return E.NOENT;
      vfs.nodes.set(path, { dir: true });
      return 0;
    },
    path_remove_directory(dirfd, p, n) {
      const path = resolve(dirfd, p, n);
      const node = path && vfs.nodes.get(path);
      if (!node) return E.NOENT;
      if (!node.dir) return E.NOTDIR;
      if (vfs.children(path).length) return E.NOTEMPTY;
      vfs.nodes.delete(path);
      return 0;
    },
    path_unlink_file(dirfd, p, n) {
      const path = resolve(dirfd, p, n);
      const node = path && vfs.nodes.get(path);
      if (!node) return E.NOENT;
      if (node.dir) return E.ISDIR;
      vfs.nodes.delete(path);
      return 0;
    },
    path_rename(fd1, p1, n1, fd2, p2, n2) {
      const a = resolve(fd1, p1, n1), b = resolve(fd2, p2, n2);
      const node = a && vfs.nodes.get(a);
      if (!node) return E.NOENT;
      if (node.dir) {
        const pre = a + '/';
        for (const k of [...vfs.nodes.keys()]) if (k.startsWith(pre)) { vfs.nodes.set(b + k.slice(a.length), vfs.nodes.get(k)); vfs.nodes.delete(k); }
      }
      vfs.nodes.delete(a);
      vfs.nodes.set(b, node);
      return 0;
    },
    poll_oneoff(inp, out, n, nevents) { dv().setUint32(nevents, 0, true); return 0; },
    proc_exit(code) { throw new Error('the game exited (' + code + ')'); },
  };
  return wasi;
}

window.VBD = window.VBD || {};
window.VBD.VFS = VFS;
window.VBD.makeWasi = makeWasi;
