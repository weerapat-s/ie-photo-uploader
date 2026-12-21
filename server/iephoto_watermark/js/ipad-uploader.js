/* global window, document, navigator, localStorage, URL, Image, FormData, fetch, crypto, TextEncoder */
(function (rootFactory) {
  'use strict';
  const api = rootFactory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (typeof window !== 'undefined') {
    window.IEPhotoUploaderPWA = api;
  }
  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => api.bootBrowser());
    } else {
      api.bootBrowser();
    }
  }
})(function () {
  'use strict';

  const VERSION = '1.56.0-pwa';
  const POSITIONS = [
    'top-left', 'top-center', 'top-right',
    'middle-left', 'center', 'middle-right',
    'bottom-left', 'bottom-center', 'bottom-right',
  ];
  const POS_LABELS = {
    'top-left': 'ซ้ายบน', 'top-center': 'กลางบน', 'top-right': 'ขวาบน',
    'middle-left': 'ซ้ายกลาง', 'center': 'กลาง', 'middle-right': 'ขวากลาง',
    'bottom-left': 'ซ้ายล่าง', 'bottom-center': 'กลางล่าง', 'bottom-right': 'ขวาล่าง',
  };
  const SUPPORTED_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp']);
  const SUPPORTED_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);
  const RETRY_DELAYS_MS = [5000, 15000, 45000];
  const PAUSE_MS = 60000;
  const MAX_PAUSES = 5;
  const TRANSIENT_STATUS = new Set([429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 530]);
  const LOGO_MISMATCH = 'โลโก้จากเซิร์ฟเวอร์ไม่ตรงกัน ลองเชื่อมต่อใหม่';
  const GIVE_UP_MSG = 'เชื่อมต่อเซิร์ฟเวอร์ไม่ได้ ลองใหม่ภายหลัง';

  const AUTH_MESSAGES = {
    share_password: 'ลิงก์แชร์นี้มีรหัสผ่าน โปรแกรมใช้ไม่ได้ ให้แอดมินสร้างลิงก์ที่ไม่มีรหัสผ่าน',
    share_read_only: 'ลิงก์แชร์นี้ดูได้อย่างเดียว ส่งรูปไม่ได้ ให้แอดมินตั้งเป็น "แก้ไขได้" หรือ "อัปโหลดอย่างเดียว"',
    share_not_folder: 'ลิงก์แชร์นี้ไม่ใช่โฟลเดอร์ ใช้ส่งรูปไม่ได้',
    active_closed: 'แอดมินยังไม่ได้เปิดรับอัปโหลดโฟลเดอร์ในขณะนี้ (รอแอดมินกดเปิดแล้วแตะ "รีเฟรชโฟลเดอร์")',
    active_missing: 'โฟลเดอร์ที่แอดมินเลือกถูกลบหรือย้ายแล้ว กรุณาแจ้งแอดมินเลือกโฟลเดอร์ใหม่',
    active_changed: 'แอดมินเปลี่ยนโฟลเดอร์ปลายทางแล้ว กรุณาแตะ "รีเฟรชโฟลเดอร์" เพื่ออัปโหลดเข้าโฟลเดอร์ล่าสุด',
  };

  class AuthError extends Error {
    constructor(code) {
      super(code || 'invalid_code');
      this.name = 'AuthError';
      this.code = code || 'invalid_code';
    }
  }

  class TransientError extends Error {
    constructor(message) {
      super(message || 'unreachable');
      this.name = 'TransientError';
    }
  }

  /** PHP round(): halves go away from zero (matches watermark.py php_round). */
  function phpRound(value) {
    if (value >= 0) {
      return Math.floor(value + 0.5);
    }
    return -Math.floor(-value + 0.5);
  }

  /** Mirrors watermark.py logo_box() & UploadService::watermarkCoordinates(). */
  function logoBox(imgW, imgH, logoW, logoH, position, marginRatio) {
    if (!POSITIONS.includes(position)) {
      throw new Error('unknown watermark position: ' + position);
    }
    const ratio = typeof marginRatio === 'number' ? marginRatio : 0.02;
    const margin = phpRound(Math.min(imgW, imgH) * ratio);
    let x;
    if (position.endsWith('-left')) {
      x = margin;
    } else if (position.endsWith('-right')) {
      x = Math.max(0, imgW - logoW - margin);
    } else {
      x = Math.max(0, phpRound((imgW - logoW) / 2));
    }
    let y;
    if (position.startsWith('top-')) {
      y = margin;
    } else if (position.startsWith('bottom-')) {
      y = Math.max(0, imgH - logoH - margin);
    } else {
      y = Math.max(0, phpRound((imgH - logoH) / 2));
    }
    return [x, y];
  }

  /** Mirrors uploader.py parse_credential(). */
  function parseCredential(text) {
    const raw = String(text || '').trim();
    if (!raw) return '';
    if (/^(link|share):[A-Za-z0-9]{8,64}$/.test(raw)) {
      return raw;
    }
    if (raw.includes('album=')) {
      try {
        const urlText = raw.includes('://') ? raw : ('https://x/?' + raw.split('?').slice(1).join('?'));
        const parsed = new URL(urlText);
        const token = (parsed.searchParams.get('album') || '').trim();
        if (/^[A-Za-z0-9]{8,64}$/.test(token)) {
          return 'link:' + token;
        }
      } catch (_) {
        // leave untouched so server or explainBadLink handles it
      }
    }
    const m = raw.match(/^https?:\/\/[^/?#\s]+\/(?:index\.php\/)?s\/([A-Za-z0-9]{8,32})(?:[/?#]|$)/i);
    if (m) {
      return 'share:' + m[1];
    }
    return raw;
  }

  /** Mirrors uploader.py explain_bad_link(). */
  function explainBadLink(text) {
    const raw = String(text || '').trim();
    const parsed = parseCredential(raw);
    const prefix = parsed.split(':', 1)[0];
    if (prefix === 'link' || prefix === 'share' || !/^(https?:\/\/|www\.)/i.test(raw)) {
      return null;
    }
    return 'ลิงก์นี้ใช้ไม่ได้ ให้วางลิงก์แชร์โฟลเดอร์ของ Nextcloud (มี /s/ ในลิงก์) ลิงก์อัปโหลดของงาน หรือรหัสงาน';
  }

  function normalizeCode(code) {
    return String(code || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  }

  /** Bounding box [x0, y0, x1, y1] of pixels with alpha > 0, or null if fully transparent. */
  function trimAlphaBounds(rgba, width, height) {
    let minX = width;
    let minY = height;
    let maxX = -1;
    let maxY = -1;
    for (let y = 0; y < height; y++) {
      const rowOffset = y * width * 4;
      for (let x = 0; x < width; x++) {
        if (rgba[rowOffset + x * 4 + 3] > 0) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    if (maxX < minX || maxY < minY) {
      return null;
    }
    return [minX, minY, maxX + 1, maxY + 1];
  }

  /**
   * Repaint RGBA buffer in-place to pure black or pure white while scaling alpha by
   * clamp(opacity / 100, 0.10, 1.0) using phpRound — matches watermark.py prepare_logo().
   */
  function tintAndScaleLogoRgba(rgba, colour, opacity) {
    const channel = colour === 'white' ? 255 : 0;
    const fraction = Math.max(0.10, Math.min(1.0, Number(opacity) / 100));
    for (let i = 0; i < rgba.length; i += 4) {
      const a = rgba[i + 3];
      if (a === 0) {
        rgba[i] = 0;
        rgba[i + 1] = 0;
        rgba[i + 2] = 0;
        continue;
      }
      rgba[i] = channel;
      rgba[i + 1] = channel;
      rgba[i + 2] = channel;
      rgba[i + 3] = fraction < 1.0 ? phpRound(a * fraction) : a;
    }
    return rgba;
  }

  // --- Pure-JS SHA-256 fallback for plain HTTP origins (e.g. Tailscale http://100.116.118.109:7580)
  // where window.crypto.subtle is disabled by WebKit's Secure Context rules. ---
  const SHA256_K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);

  function sha256PureJs(bytes) {
    const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const len = data.length;
    const bitHi = Math.floor((len * 8) / 0x100000000);
    const bitLo = (len * 8) >>> 0;
    const paddedLen = ((len + 9 + 63) >> 6) << 6;
    const padded = new Uint8Array(paddedLen);
    padded.set(data);
    padded[len] = 0x80;
    const view = new DataView(padded.buffer);
    view.setUint32(paddedLen - 8, bitHi, false);
    view.setUint32(paddedLen - 4, bitLo, false);

    let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
    let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
    const w = new Uint32Array(64);

    for (let offset = 0; offset < paddedLen; offset += 64) {
      for (let i = 0; i < 16; i++) {
        w[i] = view.getUint32(offset + i * 4, false);
      }
      for (let i = 16; i < 64; i++) {
        const w15 = w[i - 15];
        const w2 = w[i - 2];
        const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
        const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
      }
      let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
      for (let i = 0; i < 64; i++) {
        const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
        const ch = (e & f) ^ ((~e) & g);
        const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
        const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const temp2 = (S0 + maj) >>> 0;
        h = g; g = f; f = e;
        e = (d + temp1) >>> 0;
        d = c; c = b; b = a;
        a = (temp1 + temp2) >>> 0;
      }
      h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
      h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
    }

    return [h0, h1, h2, h3, h4, h5, h6, h7]
      .map((n) => n.toString(16).padStart(8, '0'))
      .join('');
  }

  async function sha256Hex(input) {
    let buffer;
    if (typeof input === 'string') {
      buffer = new TextEncoder().encode(input).buffer;
    } else if (input instanceof ArrayBuffer) {
      buffer = input;
    } else if (ArrayBuffer.isView(input)) {
      buffer = input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength);
    } else if (input && typeof input.arrayBuffer === 'function') {
      buffer = await input.arrayBuffer();
    } else {
      throw new Error('unsupported input for sha256');
    }

    if (typeof crypto !== 'undefined' && crypto && crypto.subtle && typeof crypto.subtle.digest === 'function') {
      const digest = await crypto.subtle.digest('SHA-256', buffer);
      const arr = new Uint8Array(digest);
      let hex = '';
      for (let i = 0; i < arr.length; i++) {
        hex += arr[i].toString(16).padStart(2, '0');
      }
      return hex;
    }
    return sha256PureJs(new Uint8Array(buffer));
  }

  function fileExt(name) {
    const base = String(name || '');
    const dot = base.lastIndexOf('.');
    return dot >= 0 ? base.slice(dot).toLowerCase() : '';
  }

  function fileStem(name) {
    const base = String(name || 'photo').split(/[\\/]/).pop() || 'photo';
    const dot = base.lastIndexOf('.');
    return dot > 0 ? base.slice(0, dot) : base;
  }

  function outputFormatForFile(file) {
    const ext = fileExt(file && file.name);
    if (ext === '.jpg' || ext === '.jpeg') {
      return { mime: 'image/jpeg', ext: '.jpg' };
    }
    if (ext === '.png') {
      return { mime: 'image/png', ext: '.png' };
    }
    if (ext === '.webp') {
      return { mime: 'image/webp', ext: '.webp' };
    }
    const mime = String((file && file.type) || '').toLowerCase();
    if (mime === 'image/jpeg') return { mime: 'image/jpeg', ext: '.jpg' };
    if (mime === 'image/png') return { mime: 'image/png', ext: '.png' };
    if (mime === 'image/webp') return { mime: 'image/webp', ext: '.webp' };
    return null;
  }

  function uploadNameForBlob(originalName, blobType, fallbackExt) {
    const stem = fileStem(originalName);
    const mime = String(blobType || '').toLowerCase();
    if (mime === 'image/jpeg') return stem + '.jpg';
    if (mime === 'image/png') return stem + '.png';
    if (mime === 'image/webp') return stem + '.webp';
    return stem + (fallbackExt || '.jpg');
  }

  /**
   * Filter to supported image files, skip macOS/iPadOS AppleDouble `._*` files and empty files,
   * and sort deterministically by folder depth then path (matching pipeline.py scan()).
   */
  function filterSupportedFiles(fileList) {
    const valid = [];
    for (const file of Array.from(fileList || [])) {
      if (!file || typeof file.size !== 'number' || file.size <= 0) continue;
      const baseName = String(file.name || '').split(/[\\/]/).pop() || '';
      if (!baseName || baseName.startsWith('.')) continue;
      const ext = fileExt(baseName);
      if (!SUPPORTED_EXTS.has(ext) && !SUPPORTED_MIMES.has(String(file.type || '').toLowerCase())) {
        continue;
      }
      valid.push(file);
    }
    valid.sort((a, b) => {
      const pa = String(a.webkitRelativePath || a.name || '');
      const pb = String(b.webkitRelativePath || b.name || '');
      const da = pa.split('/').length;
      const db = pb.split('/').length;
      if (da !== db) return da - db;
      return pa.toLowerCase().localeCompare(pb.toLowerCase(), 'en', { numeric: true });
    });
    return valid;
  }

  /** Per-code localStorage state tracking { sha256: allocatedName } for instant resume on iPad. */
  class SeenState {
    constructor(code, storage) {
      this.store = storage || (typeof localStorage !== 'undefined' ? localStorage : null);
      this.code = normalizeCode(code);
      this.map = {};
      this.key = '';
    }

    async init() {
      const digest = (await sha256Hex(this.code)).slice(0, 12);
      this.key = 'iephoto_pwa_seen_' + digest;
      if (!this.store) return this;
      try {
        const raw = this.store.getItem(this.key);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === 'object') {
            this.map = parsed;
          }
        }
      } catch (_) {
        this.map = {};
      }
      return this;
    }

    has(sha) {
      return Object.prototype.hasOwnProperty.call(this.map, sha);
    }

    mark(sha, serverName) {
      this.map[sha] = String(serverName || '');
      if (!this.store || !this.key) return;
      try {
        const keys = Object.keys(this.map);
        if (keys.length > 8000) {
          for (let i = 0; i < keys.length - 7000; i++) {
            delete this.map[keys[i]];
          }
        }
        this.store.setItem(this.key, JSON.stringify(this.map));
      } catch (_) {
        // Safari Private Browsing or quota full: server-side DesktopSeenLog still prevents duplicates.
      }
    }
  }

  function cancellableSleep(ms, signal) {
    if (!ms || ms <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      if (signal && signal.stopped) { resolve(); return; }
      const timer = setTimeout(() => {
        if (signal) signal.off(onStop);
        resolve();
      }, ms);
      function onStop() {
        clearTimeout(timer);
        resolve();
      }
      if (signal) signal.on(onStop);
    });
  }

  function makeStopSignal() {
    const listeners = new Set();
    return {
      stopped: false,
      stop() {
        if (this.stopped) return;
        this.stopped = true;
        for (const fn of Array.from(listeners)) {
          try { fn(); } catch (_) { /* ignore */ }
        }
        listeners.clear();
      },
      on(fn) {
        if (this.stopped) fn();
        else listeners.add(fn);
      },
      off(fn) {
        listeners.delete(fn);
      },
    };
  }

  /** HTTP client talking to /desktop/config and /desktop/upload with exact retry parity. */
  class UploadClient {
    constructor(opts) {
      this.configUrl = opts.configUrl;
      this.uploadUrl = opts.uploadUrl;
      this.code = opts.code;
      this.fetchImpl = opts.fetchImpl || (typeof fetch !== 'undefined' ? fetch.bind(globalThis) : null);
      this.sleep = opts.sleep || cancellableSleep;
      this.retryDelays = opts.retryDelays || RETRY_DELAYS_MS;
    }

    async _send(url, initFactory, signal) {
      let last = 'unreachable';
      for (let attempt = 0; attempt <= this.retryDelays.length; attempt++) {
        if (signal && signal.stopped) {
          throw new TransientError('stopped');
        }
        try {
          const init = initFactory();
          init.credentials = 'omit';
          init.headers = Object.assign({}, init.headers || {}, {
            'X-IEPhoto-Code': this.code,
          });
          const resp = await this.fetchImpl(url, init);
          if (resp.status === 401) {
            let reason = 'invalid_code';
            try {
              const body = await resp.json();
              if (body && body.error) reason = String(body.error);
            } catch (_) { /* keep invalid_code */ }
            throw new AuthError(reason);
          }
          if (!TRANSIENT_STATUS.has(resp.status)) {
            return resp;
          }
          last = 'HTTP ' + resp.status;
        } catch (err) {
          if (err instanceof AuthError) throw err;
          last = err && err.message ? err.message : String(err);
        }
        if (attempt < this.retryDelays.length) {
          await this.sleep(this.retryDelays[attempt], signal);
        }
      }
      throw new TransientError(last);
    }

    async config() {
      const resp = await this._send(this.configUrl, () => ({
        method: 'GET',
        headers: { Accept: 'application/json' },
      }));
      if (!resp.ok) {
        throw new Error('HTTP ' + resp.status);
      }
      return resp.json();
    }

    async fetchLogoBytes(primaryUrl, fallbackUrl) {
      const urls = [primaryUrl, fallbackUrl].filter(Boolean);
      let lastErr = null;
      for (const u of urls) {
        try {
          const resp = await this.fetchImpl(u, { credentials: 'omit', cache: 'no-cache' });
          if (resp.ok) {
            return await resp.arrayBuffer();
          }
          lastErr = new Error('HTTP ' + resp.status);
        } catch (err) {
          lastErr = err;
        }
      }
      throw lastErr || new Error('โหลดโลโก้ลายน้ำไม่สำเร็จ');
    }

    async upload(blob, uploadFileName, sha256, uploader, sport, position, signal, targetId) {
      const resp = await this._send(this.uploadUrl, () => {
        const form = new FormData();
        form.append('photo', blob, uploadFileName);
        form.append('sha256', sha256);
        form.append('uploader', uploader);
        form.append('sport', sport);
        form.append('position', position);
        form.append('originalName', uploadFileName);
        if (targetId) form.append('targetId', targetId);
        return { method: 'POST', body: form };
      }, signal);

      if (resp.status === 200) {
        let body = null;
        try {
          body = await resp.json();
        } catch (_) {
          body = null;
        }
        const name = body && typeof body.name === 'string' ? body.name : '';
        if (!name) {
          return { ok: false, error: 'ตอบกลับจากเซิร์ฟเวอร์ไม่ถูกต้อง' };
        }
        return { ok: true, name, duplicate: Boolean(body.duplicate) };
      }

      let errText = 'HTTP ' + resp.status;
      try {
        const body = await resp.json();
        if (body && body.error) errText = String(body.error);
      } catch (_) { /* keep HTTP status */ }
      return { ok: false, error: errText };
    }
  }

  /**
   * Concurrent pipeline with strict memory backpressure for iPad Safari:
   * - Hashing & watermarking run sequentially (1 full-res canvas at a time so WebKit GPU RAM stays low)
   * - Up to `uploadConcurrency` (3) encoded Blobs upload in parallel
   * - Watermarker waits whenever `inFlight.size >= uploadConcurrency` so RAM never accumulates Blobs.
   */
  async function runUploadPipeline(opts) {
    const files = opts.files || [];
    const client = opts.client;
    const state = opts.state;
    const watermarkFile = opts.watermarkFile;
    const hashFile = opts.hashFile || sha256Hex;
    const settings = opts.settings;
    const signal = opts.signal || makeStopSignal();
    const onEvent = opts.onEvent || function () {};
    const uploadConcurrency = Math.max(1, opts.uploadConcurrency || 3);
    const pauseMs = typeof opts.pauseMs === 'number' ? opts.pauseMs : PAUSE_MS;
    const sleep = opts.sleep || cancellableSleep;

    const summary = {
      total: files.length,
      uploaded: 0,
      skipped: 0,
      failed: [], // [{ file, name, error }]
      authError: null,
      stopped: false,
      seconds: 0,
    };
    const started = Date.now();
    const seenInRun = new Set();
    const inFlight = new Set();
    let abortedByAuth = false;

    function emitProgress() {
      const done = summary.uploaded + summary.skipped + summary.failed.length;
      onEvent({
        kind: 'progress',
        done,
        total: summary.total,
        uploaded: summary.uploaded,
        skipped: summary.skipped,
        failedCount: summary.failed.length,
      });
    }

    function recordFail(file, message) {
      const item = { file, name: file.name || 'photo', error: message };
      summary.failed.push(item);
      onEvent({ kind: 'failed', file, name: item.name, message });
      emitProgress();
    }

    async function uploadOne(file, sha, blob, uploadName) {
      let pauses = 0;
      while (!signal.stopped && !abortedByAuth) {
        try {
          const res = await client.upload(
            blob,
            uploadName,
            sha,
            settings.uploader,
            settings.sport,
            settings.position,
            signal,
            settings.targetId || ''
          );
          if (signal.stopped || abortedByAuth) return;
          if (res.ok) {
            state.mark(sha, res.name);
            summary.uploaded += 1;
            emitProgress();
          } else {
            recordFail(file, res.error || 'ไม่ทราบสาเหตุ');
          }
          return;
        } catch (err) {
          if (err instanceof AuthError) {
            abortedByAuth = true;
            summary.authError = err.code;
            signal.stop();
            onEvent({ kind: 'auth_error', code: err.code });
            return;
          }
          if (err instanceof TransientError) {
            if (signal.stopped) return;
            if (pauses >= MAX_PAUSES) {
              recordFail(file, GIVE_UP_MSG);
              return;
            }
            pauses += 1;
            onEvent({
              kind: 'paused',
              message: `เน็ตสะดุด (${err.message}) พักรอแล้วจะส่งต่ออัตโนมัติ… (ครั้งที่ ${pauses}/${MAX_PAUSES})`,
            });
            await sleep(pauseMs, signal);
            continue;
          }
          recordFail(file, err && err.message ? err.message : String(err));
          return;
        }
      }
    }

    for (const file of files) {
      if (signal.stopped || abortedByAuth) break;

      while (inFlight.size >= uploadConcurrency && !signal.stopped && !abortedByAuth) {
        await Promise.race(inFlight);
      }
      if (signal.stopped || abortedByAuth) break;

      let sha;
      try {
        sha = await hashFile(file);
      } catch (err) {
        recordFail(file, 'อ่านไฟล์ไม่ได้: ' + (err && err.message ? err.message : String(err)));
        continue;
      }

      if (state.has(sha) || seenInRun.has(sha)) {
        seenInRun.add(sha);
        summary.skipped += 1;
        emitProgress();
        continue;
      }

      let rendered;
      try {
        rendered = await watermarkFile(file, settings);
      } catch (err) {
        recordFail(file, 'ใส่ลายน้ำไม่สำเร็จ: ' + (err && err.message ? err.message : String(err)));
        continue;
      }

      seenInRun.add(sha);
      const task = uploadOne(file, sha, rendered.blob, rendered.uploadName).finally(() => {
        inFlight.delete(task);
      });
      inFlight.add(task);
    }

    await Promise.all(Array.from(inFlight));
    summary.stopped = signal.stopped && !abortedByAuth;
    summary.seconds = Math.max(0.001, (Date.now() - started) / 1000);
    onEvent({ kind: 'done', summary });
    return summary;
  }

  // ---------------- Browser Canvas Watermark Engine (iPadOS Safari safe) ----------------

  function loadImageFromBlob(blob) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.decoding = 'async';
      img.onload = () => {
        URL.revokeObjectURL(url);
        resolve(img);
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('เปิดไฟล์รูปไม่ได้ หรือไฟล์เสียหาย'));
      };
      img.src = url;
    });
  }

  function canvasToBlob(canvas, mime, quality) {
    return new Promise((resolve, reject) => {
      canvas.toBlob((blob) => {
        if (!blob || blob.size < 64) {
          reject(new Error('หน่วยความจำรูปภาพบนเบราว์เซอร์ไม่พอ ลองปิดแท็บอื่นแล้วส่งใหม่'));
          return;
        }
        resolve(blob);
      }, mime, quality);
    });
  }

  /** Decode watermark.png once and crop transparent padding to match Imagick::trimImage(0). */
  async function prepareTrimmedLogoCanvas(logoBytes) {
    const blob = new Blob([logoBytes], { type: 'image/png' });
    const img = await loadImageFromBlob(blob);
    const w = img.naturalWidth;
    const h = img.naturalHeight;
    const scratch = document.createElement('canvas');
    scratch.width = w;
    scratch.height = h;
    const ctx = scratch.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0);
    const data = ctx.getImageData(0, 0, w, h).data;
    const bounds = trimAlphaBounds(data, w, h) || [0, 0, w, h];
    const tw = Math.max(1, bounds[2] - bounds[0]);
    const th = Math.max(1, bounds[3] - bounds[1]);
    const trimmed = document.createElement('canvas');
    trimmed.width = tw;
    trimmed.height = th;
    trimmed.getContext('2d').drawImage(scratch, bounds[0], bounds[1], tw, th, 0, 0, tw, th);
    scratch.width = 0;
    scratch.height = 0;
    return trimmed;
  }

  /** Step-down 2x halving resize + exact RGB tint & alpha multiply to match Lanczos prepare_logo(). */
  function buildLogoStamp(trimmedLogo, targetWidth, colour, opacity) {
    const tw = Math.max(1, targetWidth);
    const th = Math.max(1, phpRound(trimmedLogo.height * (tw / trimmedLogo.width)));

    let cur = trimmedLogo;
    let curW = trimmedLogo.width;
    let curH = trimmedLogo.height;
    const temps = [];
    while (curW * 0.5 > tw && curH * 0.5 > th) {
      const nextW = Math.max(tw, Math.round(curW * 0.5));
      const nextH = Math.max(th, Math.round(curH * 0.5));
      const step = document.createElement('canvas');
      step.width = nextW;
      step.height = nextH;
      const sctx = step.getContext('2d');
      sctx.imageSmoothingEnabled = true;
      sctx.imageSmoothingQuality = 'high';
      sctx.drawImage(cur, 0, 0, curW, curH, 0, 0, nextW, nextH);
      temps.push(step);
      cur = step;
      curW = nextW;
      curH = nextH;
    }

    const out = document.createElement('canvas');
    out.width = tw;
    out.height = th;
    const octx = out.getContext('2d', { willReadFrequently: true });
    octx.imageSmoothingEnabled = true;
    octx.imageSmoothingQuality = 'high';
    octx.drawImage(cur, 0, 0, curW, curH, 0, 0, tw, th);
    for (const t of temps) {
      t.width = 0;
      t.height = 0;
    }

    const imgData = octx.getImageData(0, 0, tw, th);
    tintAndScaleLogoRgba(imgData.data, colour, opacity);
    octx.putImageData(imgData, 0, 0);
    return out;
  }

  /** Probe maximum single-canvas pixel budget supported by this iPad/browser WebKit build. */
  let cachedMaxCanvasPixels = 0;
  function getMaxCanvasPixels() {
    if (cachedMaxCanvasPixels > 0) return cachedMaxCanvasPixels;
    // Test descending area tiers: 67 MP (M-series / modern iPad), 33.5 MP, 25 MP, 16.7 MP (older iPad).
    const candidates = [
      [8192, 8192],
      [7040, 4760],
      [6000, 4000],
      [4096, 4096],
    ];
    for (const [w, h] of candidates) {
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      const ctx = c.getContext('2d');
      let ok = false;
      if (ctx) {
        try {
          ctx.fillStyle = '#123456';
          ctx.fillRect(w - 1, h - 1, 1, 1);
          ok = ctx.getImageData(w - 1, h - 1, 1, 1).data[3] === 255;
        } catch (_) {
          ok = false;
        }
      }
      c.width = 0;
      c.height = 0;
      if (ok) {
        cachedMaxCanvasPixels = w * h;
        return cachedMaxCanvasPixels;
      }
    }
    cachedMaxCanvasPixels = 4096 * 4096;
    return cachedMaxCanvasPixels;
  }

  function renderWatermarkedCanvas(img, trimmedLogo, settings, maxEdge) {
    const natW = img.naturalWidth;
    const natH = img.naturalHeight;
    if (!natW || !natH) {
      throw new Error('ขนาดรูปไม่ถูกต้อง');
    }
    let scale = 1;
    if (maxEdge && Math.max(natW, natH) > maxEdge) {
      scale = maxEdge / Math.max(natW, natH);
    } else {
      const maxPixels = getMaxCanvasPixels();
      if (natW * natH > maxPixels) {
        scale = Math.sqrt((maxPixels * 0.98) / (natW * natH));
      }
    }
    const w = Math.max(1, Math.round(natW * scale));
    const h = Math.max(1, Math.round(natH * scale));

    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      canvas.width = 0;
      canvas.height = 0;
      throw new Error('เบราว์เซอร์สร้างพื้นที่วาดรูปไม่สำเร็จ');
    }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, w, h);

    if (trimmedLogo) {
      const widthRatio = settings.widthRatio || 0.07;
      const marginRatio = settings.marginRatio || 0.02;
      const stamp = buildLogoStamp(
        trimmedLogo,
        phpRound(w * widthRatio),
        settings.colour,
        settings.opacity
      );
      const [x, y] = logoBox(w, h, stamp.width, stamp.height, settings.position, marginRatio);
      ctx.drawImage(stamp, x, y);
      stamp.width = 0;
      stamp.height = 0;
    }
    return canvas;
  }

  async function watermarkPhotoInBrowser(file, settings) {
    const fmt = outputFormatForFile(file);
    if (!fmt) {
      throw new Error('รองรับเฉพาะไฟล์ JPG, PNG และ WebP');
    }
    const img = await loadImageFromBlob(file);
    const canvas = renderWatermarkedCanvas(img, settings.trimmedLogo, settings, 0);
    try {
      const quality = (settings.jpegQuality || 96) / 100;
      const blob = await canvasToBlob(canvas, fmt.mime, fmt.mime === 'image/png' ? undefined : quality);
      const uploadName = uploadNameForBlob(file.name, blob.type, fmt.ext);
      return { blob, uploadName };
    } finally {
      // Immediately release WebKit GPU backing store so 1,000+ photos never exhaust iPad RAM.
      canvas.width = 0;
      canvas.height = 0;
    }
  }

  /** Recursively read dropped folders/files (supports iPad Split-View & desktop Finder/Explorer drag). */
  async function extractDroppedFiles(dataTransfer) {
    const items = Array.from((dataTransfer && dataTransfer.items) || []);
    const entries = items
      .map((item) => (typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null))
      .filter(Boolean);

    if (!entries.length) {
      return Array.from((dataTransfer && dataTransfer.files) || []);
    }

    const collected = [];
    async function walkEntry(entry, prefix) {
      if (entry.isFile) {
        const file = await new Promise((res, rej) => entry.file(res, rej)).catch(() => null);
        if (file) {
          if (prefix && !file.webkitRelativePath) {
            try {
              Object.defineProperty(file, 'webkitRelativePath', {
                value: prefix + file.name,
                configurable: true,
              });
            } catch (_) { /* read-only in some engines, safe to ignore */ }
          }
          collected.push(file);
        }
        return;
      }
      if (entry.isDirectory) {
        const reader = entry.createReader();
        while (true) {
          const batch = await new Promise((res, rej) => reader.readEntries(res, rej)).catch(() => []);
          if (!batch.length) break;
          for (const child of batch) {
            await walkEntry(child, prefix + entry.name + '/');
          }
        }
      }
    }
    for (const entry of entries) {
      await walkEntry(entry, '');
    }
    return collected;
  }

  // ---------------- DOM Controller for /apps/iephoto_watermark/uploader ----------------

  function bootBrowser() {
    const root = document.getElementById('iephoto-pwa');
    if (!root) return;

    const configUrl = root.dataset.configUrl || '';
    const uploadUrl = root.dataset.uploadUrl || '';
    const fallbackLogoUrl = root.dataset.watermarkUrl || '';
    const initialCred = root.dataset.initialCredential || '';

    const $ = (sel) => root.querySelector(sel);
    const codeInput = $('[data-code-input]');
    const pasteBtn = $('[data-paste-btn]');
    const uploaderInput = $('[data-uploader-input]');
    const nameChips = Array.from(root.querySelectorAll('[data-name-chip]'));
    const connectBtn = $('[data-connect-btn]');
    const connStatus = $('[data-conn-status]');
    const laneBadge = $('[data-lane-badge]');
    const a2hsBanner = $('[data-a2hs-banner]');
    const a2hsDismiss = $('[data-a2hs-dismiss]');

    const sportSelect = $('[data-sport-select]');
    const colourHint = $('[data-colour-hint]');
    const posCells = Array.from(root.querySelectorAll('[data-pos-cell]'));
    const posLabel = $('[data-pos-label]');
    const opacityInput = $('[data-opacity-input]');
    const opacityLabel = $('[data-opacity-label]');

    const dropzone = $('[data-dropzone]');
    const pickPhotos = $('[data-pick-photos]');
    const pickFolder = $('[data-pick-folder]');
    const triggerPhotos = $('[data-trigger-photos]');
    const triggerFolder = $('[data-trigger-folder]');
    const dropTitle = $('[data-drop-title]');
    const dropSubtitle = $('[data-drop-subtitle]');
    const fileActions = $('[data-file-actions]');
    const addFilesBtn = $('[data-add-files]');
    const clearFilesBtn = $('[data-clear-files]');

    const previewBar = $('[data-preview-bar]');
    const prevPhotoBtn = $('[data-prev-photo]');
    const nextPhotoBtn = $('[data-next-photo]');
    const previewCaption = $('[data-preview-caption]');
    const previewCanvas = $('[data-preview-canvas]');
    const previewEmpty = $('[data-preview-empty]');

    const startBtn = $('[data-start-btn]');
    const stopBtn = $('[data-stop-btn]');
    const progressFill = $('[data-progress-fill]');
    const statusText = $('[data-status-text]');
    const percentText = $('[data-percent-text]');
    const wakelockHint = $('[data-wakelock-hint]');
    const failedWrap = $('[data-failed-wrap]');
    const failedCount = $('[data-failed-count]');
    const failedList = $('[data-failed-list]');
    const retryFailedBtn = $('[data-retry-failed]');

    const PREFS_KEY = 'iephoto_pwa_prefs_v1';
    let client = null;
    let configData = null;
    let trimmedLogo = null;
    let selectedPosition = 'top-left';
    let files = [];
    let failedFiles = [];
    let previewIndex = 0;
    let previewSourceImg = null;
    let previewToken = 0;
    let running = false;
    let stopSignal = null;
    let wakeLock = null;

    // Show whether user is on Tailscale fast lane or Internet
    const isFastLane = /^(100\.|192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(window.location.hostname);
    if (laneBadge) {
      laneBadge.hidden = false;
      laneBadge.textContent = isFastLane ? '⚡ ช่องทางด่วน (Tailscale/LAN)' : '🌐 อินเทอร์เน็ต';
      laneBadge.classList.toggle('is-fast', isFastLane);
    }

    // Show iPad Add-to-Home-Screen tip when running inside Safari browser tab on touch devices
    const isStandalone = (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches)
      || window.navigator.standalone === true;
    const isAppleTouch = /iPad|iPhone|Macintosh/.test(navigator.userAgent || '') && navigator.maxTouchPoints > 1;
    let a2hsHidden = false;
    try { a2hsHidden = localStorage.getItem('iephoto_pwa_a2hs_dismissed') === '1'; } catch (_) { /* ignore */ }
    if (a2hsBanner && !isStandalone && isAppleTouch && !a2hsHidden) {
      a2hsBanner.hidden = false;
    }
    if (a2hsDismiss) {
      a2hsDismiss.addEventListener('click', () => {
        a2hsBanner.hidden = true;
        try { localStorage.setItem('iephoto_pwa_a2hs_dismissed', '1'); } catch (_) { /* ignore */ }
      });
    }

    let appendNextPick = false;

    function hasSavedPrefs() {
      try {
        return Boolean(localStorage.getItem(PREFS_KEY));
      } catch (_) {
        return false;
      }
    }

    // Load saved settings
    function loadPrefs() {
      try {
        const raw = localStorage.getItem(PREFS_KEY);
        if (!raw) return;
        const p = JSON.parse(raw);
        if (!initialCred && p.codeInput) codeInput.value = p.codeInput;
        if (p.uploader) uploaderInput.value = p.uploader;
        if (p.position && POSITIONS.includes(p.position)) setPosition(p.position);
        if (typeof p.opacity === 'number' && p.opacity >= 10 && p.opacity <= 100) {
          opacityInput.value = String(p.opacity);
          opacityLabel.textContent = p.opacity + '%';
        }
      } catch (_) { /* ignore */ }
      syncNameChips();
    }

    function savePrefs() {
      try {
        localStorage.setItem(PREFS_KEY, JSON.stringify({
          codeInput: codeInput.value.trim(),
          uploader: uploaderInput.value.trim(),
          position: selectedPosition,
          opacity: Number(opacityInput.value) || 100,
        }));
      } catch (_) { /* ignore */ }
    }

    function syncNameChips() {
      const current = uploaderInput.value.trim();
      nameChips.forEach((chip) => {
        chip.classList.toggle('is-active', chip.dataset.nameChip === current);
      });
    }

    function setConn(text, kind) {
      connStatus.textContent = text;
      connStatus.className = 'iepu-conn is-' + kind;
    }

    function currentSportRecord() {
      if (!configData || !Array.isArray(configData.sports)) return null;
      const idx = Number(sportSelect.value);
      return Number.isInteger(idx) && configData.sports[idx] ? configData.sports[idx] : configData.sports[0] || null;
    }

    function currentColour() {
      const rec = currentSportRecord();
      return rec && rec.colour === 'white' ? 'white' : 'black';
    }

    function updateColourHint() {
      if (!configData) {
        colourHint.textContent = 'สีลายน้ำตามสนามจะแสดงหลังเชื่อมต่อ';
        return;
      }
      const white = currentColour() === 'white';
      colourHint.textContent = 'สีลายน้ำตามสนาม: ' + (white ? '○ สีขาว (ในร่ม/ภาพมืด)' : '● สีดำ (กลางแจ้ง/ภาพสว่าง)');
    }

    function setPosition(pos) {
      if (!POSITIONS.includes(pos)) return;
      selectedPosition = pos;
      posCells.forEach((cell) => {
        const on = cell.dataset.posCell === pos;
        cell.classList.toggle('is-active', on);
        cell.setAttribute('aria-checked', on ? 'true' : 'false');
      });
      if (posLabel) posLabel.textContent = POS_LABELS[pos] || pos;
      drawPreview();
    }

    function updateControlsState() {
      const ready = Boolean(
        client
        && trimmedLogo
        && files.length > 0
        && uploaderInput.value.trim()
        && currentSportRecord()
        && !running
      );
      startBtn.disabled = !ready;
      stopBtn.disabled = !running;
      connectBtn.disabled = running;
      triggerPhotos.disabled = running;
      triggerFolder.disabled = running;
      if (addFilesBtn) addFilesBtn.disabled = running;
      if (clearFilesBtn) clearFilesBtn.disabled = running;
      if (retryFailedBtn) retryFailedBtn.disabled = running;
    }

    async function loadPreviewImage(index) {
      if (!files.length) {
        previewSourceImg = null;
        previewBar.hidden = true;
        drawPreview();
        return;
      }
      previewIndex = ((index % files.length) + files.length) % files.length;
      const file = files[previewIndex];
      previewBar.hidden = files.length <= 1;
      previewCaption.textContent = `ตัวอย่างรูปที่ ${previewIndex + 1} / ${files.length.toLocaleString()} · ${file.name}`;
      const myToken = ++previewToken;
      try {
        const img = await loadImageFromBlob(file);
        if (myToken !== previewToken) return;
        previewSourceImg = img;
        drawPreview();
      } catch (_) {
        if (myToken !== previewToken) return;
        previewSourceImg = null;
        drawPreview();
      }
    }

    function drawPreview() {
      updateColourHint();
      if (!previewSourceImg) {
        previewCanvas.hidden = true;
        previewEmpty.hidden = false;
        return;
      }
      try {
        const rendered = renderWatermarkedCanvas(previewSourceImg, trimmedLogo, {
          position: selectedPosition,
          opacity: Number(opacityInput.value) || 100,
          colour: currentColour(),
          widthRatio: (configData && configData.widthRatio) || 0.07,
          marginRatio: (configData && configData.marginRatio) || 0.02,
        }, 1280);
        previewCanvas.width = rendered.width;
        previewCanvas.height = rendered.height;
        const ctx = previewCanvas.getContext('2d');
        ctx.clearRect(0, 0, rendered.width, rendered.height);
        ctx.drawImage(rendered, 0, 0);
        rendered.width = 0;
        rendered.height = 0;
        previewCanvas.hidden = false;
        previewEmpty.hidden = true;
      } catch (_) {
        previewCanvas.hidden = true;
        previewEmpty.hidden = false;
      }
    }

    function setFiles(incoming, append) {
      const filtered = filterSupportedFiles(incoming);
      if (append && files.length) {
        const existingKeys = new Set(files.map((f) => `${f.webkitRelativePath || f.name}:${f.size}:${f.lastModified}`));
        const merged = files.slice();
        for (const f of filtered) {
          const k = `${f.webkitRelativePath || f.name}:${f.size}:${f.lastModified}`;
          if (!existingKeys.has(k)) {
            existingKeys.add(k);
            merged.push(f);
          }
        }
        files = filterSupportedFiles(merged);
      } else {
        files = filtered;
      }

      if (files.length > 0) {
        const totalMb = (files.reduce((acc, f) => acc + (f.size || 0), 0) / (1024 * 1024)).toFixed(1);
        dropTitle.textContent = `เลือกแล้ว ${files.length.toLocaleString()} รูป (${totalMb} MB)`;
        dropSubtitle.textContent = 'แตะปุ่มด้านล่างเพื่อเลือกชุดใหม่ หรือลากรูปมาวางเพิ่มได้';
        fileActions.hidden = false;
      } else {
        dropTitle.textContent = incoming && incoming.length
          ? 'ไม่พบไฟล์รูปที่รองรับในรายการที่เลือก (รับเฉพาะ JPG, PNG, WebP)'
          : 'เลือกรูปจาก iPad หรือลากไฟล์มาวาง';
        dropSubtitle.textContent = 'รองรับทั้งแอปรูปภาพ (Photos), แอปไฟล์ (Files) และตัวอ่าน SD Card · ไฟล์ต้นฉบับในเครื่องไม่ถูกแก้ไข';
        fileActions.hidden = true;
      }

      loadPreviewImage(0);
      updateControlsState();
    }

    async function connect() {
      if (running) return;
      const rawText = codeInput.value.trim();
      if (rawText) {
        const bad = explainBadLink(rawText);
        if (bad) {
          setConn(bad, 'error');
          return;
        }
      }
      const parsedCode = rawText ? parseCredential(rawText) : 'active';
      setConn(rawText ? 'กำลังเชื่อมต่องาน…' : 'กำลังตรวจสอบโฟลเดอร์ที่แอดมินเปิดรับ…', 'busy');
      connectBtn.disabled = true;

      try {
        const nextClient = new UploadClient({ configUrl, uploadUrl, code: parsedCode });
        const cfg = await nextClient.config();
        const logoBytes = await nextClient.fetchLogoBytes(cfg.logoUrl, fallbackLogoUrl);
        const expectedSha = String(cfg.logoSha256 || '').trim().toLowerCase();
        if (expectedSha) {
          const actualSha = await sha256Hex(logoBytes);
          if (actualSha !== expectedSha) {
            client = null;
            trimmedLogo = null;
            setConn(LOGO_MISMATCH, 'error');
            updateControlsState();
            return;
          }
        }
        trimmedLogo = await prepareTrimmedLogoCanvas(logoBytes);
        client = nextClient;
        configData = cfg;

        sportSelect.innerHTML = '';
        const sports = Array.isArray(cfg.sports) ? cfg.sports : [];
        sports.forEach((s, idx) => {
          const opt = document.createElement('option');
          opt.value = String(idx);
          opt.textContent = s.label || s.name;
          sportSelect.appendChild(opt);
        });
        sportSelect.disabled = sports.length <= 1;

        if (cfg.defaultPosition && POSITIONS.includes(cfg.defaultPosition) && !hasSavedPrefs()) {
          setPosition(cfg.defaultPosition);
        }

        savePrefs();
        const via = isFastLane ? 'ช่องทางด่วน' : 'อินเทอร์เน็ต';
        const targetText = cfg.mode === 'active'
          ? `โฟลเดอร์แอดมิน: ${cfg.targetPath || cfg.label}`
          : `งาน: ${cfg.label}`;
        setConn(`เชื่อมต่อแล้ว · ${targetText} · ผ่าน${via}`, 'ok');
        drawPreview();
      } catch (err) {
        client = null;
        configData = null;
        if (err instanceof AuthError) {
          setConn(AUTH_MESSAGES[err.code] || 'ลิงก์หรือรหัสงานไม่ถูกต้องหรือหมดอายุ ขอใหม่จากแอดมิน', 'error');
        } else {
          setConn('เชื่อมต่อเซิร์ฟเวอร์ไม่ได้: ' + (err && err.message ? err.message : String(err)), 'error');
        }
      } finally {
        connectBtn.disabled = running;
        updateControlsState();
      }
    }

    async function acquireWakeLock() {
      if (!navigator.wakeLock || typeof navigator.wakeLock.request !== 'function') return;
      try {
        wakeLock = await navigator.wakeLock.request('screen');
        if (wakelockHint) wakelockHint.hidden = false;
        wakeLock.addEventListener('release', () => {
          wakeLock = null;
        });
      } catch (_) {
        wakeLock = null;
      }
    }

    async function releaseWakeLock() {
      if (wakelockHint) wakelockHint.hidden = true;
      if (!wakeLock) return;
      try { await wakeLock.release(); } catch (_) { /* ignore */ }
      wakeLock = null;
    }

    document.addEventListener('visibilitychange', () => {
      if (running && document.visibilityState === 'visible' && !wakeLock) {
        acquireWakeLock();
      }
    });

    window.addEventListener('beforeunload', (ev) => {
      if (running) {
        ev.preventDefault();
        ev.returnValue = '';
      }
    });

    async function startBatch(batchFiles) {
      if (running || !client || !trimmedLogo || !batchFiles.length) return;
      const uploader = uploaderInput.value.trim();
      if (!uploader) {
        statusText.textContent = 'กรุณาใส่ชื่อช่างภาพก่อนเริ่มส่งรูป';
        uploaderInput.focus();
        return;
      }
      const sportRec = currentSportRecord();
      if (!sportRec) {
        statusText.textContent = 'ไม่พบรายการกีฬา/โฟลเดอร์ปลายทาง กรุณาเชื่อมต่อใหม่';
        return;
      }

      savePrefs();
      running = true;
      stopSignal = makeStopSignal();
      failedFiles = [];
      failedList.innerHTML = '';
      failedWrap.hidden = true;
      progressFill.style.width = '0%';
      percentText.textContent = '0%';
      startBtn.textContent = 'กำลังใส่ลายน้ำและส่งรูป…';
      statusText.textContent = `กำลังเตรียมส่ง ${batchFiles.length.toLocaleString()} รูป…`;
      updateControlsState();
      await acquireWakeLock();

      const stateKey = (configData && configData.targetId) ? ('target_' + configData.targetId) : client.code;
      const state = await new SeenState(stateKey).init();
      const settings = {
        uploader,
        sport: sportRec.name,
        position: selectedPosition,
        opacity: Number(opacityInput.value) || 100,
        colour: sportRec.colour === 'white' ? 'white' : 'black',
        trimmedLogo,
        widthRatio: (configData && configData.widthRatio) || 0.07,
        marginRatio: (configData && configData.marginRatio) || 0.02,
        jpegQuality: (configData && configData.jpegQuality) || 96,
        targetId: (configData && configData.targetId) || '',
      };

      const batchStartedAt = Date.now();
      try {
        await runUploadPipeline({
          files: batchFiles,
          client,
          state,
          watermarkFile: watermarkPhotoInBrowser,
          settings,
          signal: stopSignal,
          uploadConcurrency: 3,
          onEvent(ev) {
            if (ev.kind === 'progress') {
              const frac = ev.done / Math.max(1, ev.total);
              const pct = Math.round(frac * 100);
              progressFill.style.width = pct + '%';
              percentText.textContent = pct + '%';
              const elapsedSec = Math.max(0.5, (Date.now() - batchStartedAt) / 1000);
              const rate = ev.uploaded > 0 ? (ev.uploaded / elapsedSec) : 0;
              const remaining = Math.max(0, ev.total - ev.done);
              const etaSec = rate > 0.05 ? Math.round(remaining / rate) : 0;
              const etaText = etaSec > 60
                ? ` · เหลือประมาณ ${Math.ceil(etaSec / 60)} นาที`
                : (etaSec > 0 ? ` · เหลือประมาณ ${etaSec} วินาที` : '');
              const skipText = ev.skipped > 0 ? ` (ข้ามรูปซ้ำ ${ev.skipped.toLocaleString()})` : '';
              statusText.textContent = `ส่งแล้ว ${ev.done.toLocaleString()} / ${ev.total.toLocaleString()} รูป${skipText}${etaText}`;
            } else if (ev.kind === 'failed') {
              failedFiles.push(ev.file);
              failedCount.textContent = String(failedFiles.length);
              failedWrap.hidden = false;
              const li = document.createElement('li');
              li.textContent = `${ev.name}: ${ev.message}`;
              failedList.appendChild(li);
            } else if (ev.kind === 'paused') {
              statusText.textContent = ev.message;
            } else if (ev.kind === 'auth_error') {
              const msg = AUTH_MESSAGES[ev.code] || 'ลิงก์หรือรหัสงานไม่ถูกต้องหรือหมดอายุ ขอใหม่จากแอดมิน';
              setConn(msg, 'error');
              statusText.textContent = msg;
            } else if (ev.kind === 'done') {
              const s = ev.summary;
              const rate = s.seconds > 0 ? (s.uploaded / s.seconds).toFixed(1) : '0.0';
              if (!s.failed.length && !s.stopped && !s.authError) {
                progressFill.style.width = '100%';
                percentText.textContent = '100%';
              }
              if (!s.authError) {
                const prefix = s.stopped ? 'หยุดแล้ว' : 'เสร็จสิ้น';
                statusText.textContent = `${prefix}: ส่งสำเร็จ ${s.uploaded.toLocaleString()} · ข้าม (เคยส่งแล้ว) ${s.skipped.toLocaleString()} · ไม่สำเร็จ ${s.failed.length.toLocaleString()} · ${rate} รูป/วินาที`;
              }
            }
          },
        });
      } finally {
        running = false;
        stopSignal = null;
        startBtn.textContent = 'เริ่มใส่ลายน้ำ + อัปโหลด';
        await releaseWakeLock();
        updateControlsState();
      }
    }

    // --- Wire up UI events ---
    if (pasteBtn) {
      pasteBtn.addEventListener('click', async () => {
        if (!navigator.clipboard || typeof navigator.clipboard.readText !== 'function') {
          codeInput.focus();
          setConn('แตะค้างที่ช่องรหัสงานแล้วกด "วาง" (Paste) ได้เลย', 'idle');
          return;
        }
        try {
          const clip = (await navigator.clipboard.readText()).trim();
          if (clip) {
            codeInput.value = clip;
            savePrefs();
          }
        } catch (_) {
          codeInput.focus();
          setConn('Safari ขอสิทธิ์คลิปบอร์ด — แตะค้างในช่องแล้วกด "วาง" ได้เลย', 'idle');
        }
      });
    }

    codeInput.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        connect();
      }
    });

    uploaderInput.addEventListener('input', () => {
      syncNameChips();
      updateControlsState();
    });

    nameChips.forEach((chip) => {
      chip.addEventListener('click', () => {
        if (running) return;
        uploaderInput.value = chip.dataset.nameChip || '';
        syncNameChips();
        savePrefs();
        updateControlsState();
      });
    });

    connectBtn.addEventListener('click', connect);

    sportSelect.addEventListener('change', () => {
      drawPreview();
      updateControlsState();
    });

    posCells.forEach((cell) => {
      cell.addEventListener('click', () => {
        setPosition(cell.dataset.posCell || 'top-left');
        savePrefs();
      });
    });

    opacityInput.addEventListener('input', () => {
      opacityLabel.textContent = opacityInput.value + '%';
      drawPreview();
    });
    opacityInput.addEventListener('change', savePrefs);

    triggerPhotos.addEventListener('click', () => {
      if (!running) {
        appendNextPick = false;
        pickPhotos.click();
      }
    });
    triggerFolder.addEventListener('click', () => {
      if (!running) {
        appendNextPick = false;
        pickFolder.click();
      }
    });
    if (addFilesBtn) {
      addFilesBtn.addEventListener('click', () => {
        if (!running) {
          appendNextPick = true;
          pickPhotos.click();
        }
      });
    }

    pickPhotos.addEventListener('change', () => {
      if (pickPhotos.files && pickPhotos.files.length) {
        setFiles(pickPhotos.files, appendNextPick);
      }
      appendNextPick = false;
      pickPhotos.value = '';
    });

    pickFolder.addEventListener('change', () => {
      if (pickFolder.files && pickFolder.files.length) {
        setFiles(pickFolder.files, false);
      }
      pickFolder.value = '';
    });

    if (clearFilesBtn) {
      clearFilesBtn.addEventListener('click', () => {
        if (running) return;
        setFiles([], false);
      });
    }

    // Split-View / Finder / Files app drag-and-drop
    dropzone.addEventListener('dragover', (ev) => {
      ev.preventDefault();
      if (!running) dropzone.classList.add('is-dragover');
    });
    dropzone.addEventListener('dragleave', () => {
      dropzone.classList.remove('is-dragover');
    });
    dropzone.addEventListener('drop', async (ev) => {
      ev.preventDefault();
      dropzone.classList.remove('is-dragover');
      if (running) return;
      const dropped = await extractDroppedFiles(ev.dataTransfer);
      if (dropped.length) {
        setFiles(dropped, files.length > 0);
      }
    });

    prevPhotoBtn.addEventListener('click', () => loadPreviewImage(previewIndex - 1));
    nextPhotoBtn.addEventListener('click', () => loadPreviewImage(previewIndex + 1));

    startBtn.addEventListener('click', () => startBatch(files));
    stopBtn.addEventListener('click', () => {
      if (stopSignal) {
        statusText.textContent = 'กำลังหยุดหลังส่งรูปปัจจุบันเสร็จ… (กดเริ่มใหม่เพื่อส่งต่อจากจุดเดิมได้)';
        stopSignal.stop();
      }
    });
    if (retryFailedBtn) {
      retryFailedBtn.addEventListener('click', () => {
        if (!running && failedFiles.length) {
          startBatch(failedFiles.slice());
        }
      });
    }

    loadPrefs();
    updateControlsState();
    connect();
  }

  return {
    VERSION,
    POSITIONS,
    POS_LABELS,
    AUTH_MESSAGES,
    LOGO_MISMATCH,
    AuthError,
    TransientError,
    phpRound,
    logoBox,
    parseCredential,
    explainBadLink,
    normalizeCode,
    trimAlphaBounds,
    tintAndScaleLogoRgba,
    sha256PureJs,
    sha256Hex,
    outputFormatForFile,
    uploadNameForBlob,
    filterSupportedFiles,
    SeenState,
    makeStopSignal,
    UploadClient,
    runUploadPipeline,
    bootBrowser,
  };
});
