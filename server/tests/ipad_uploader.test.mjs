import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const pwa = require('../iephoto_watermark/js/ipad-uploader.js');

test('phpRound matches PHP/Python watermark.py half-away-from-zero rounding', () => {
  assert.equal(pwa.phpRound(2.5), 3);
  assert.equal(pwa.phpRound(3.5), 4);
  assert.equal(pwa.phpRound(-2.5), -3);
  assert.equal(pwa.phpRound(2.49), 2);
});

test('logoBox matches server and desktop coordinates across all 9 positions', () => {
  const cases = [
    ['top-left', [8, 8]],
    ['top-center', [250, 8]],
    ['top-right', [492, 8]],
    ['middle-left', [8, 175]],
    ['center', [250, 175]],
    ['middle-right', [492, 175]],
    ['bottom-left', [8, 342]],
    ['bottom-center', [250, 342]],
    ['bottom-right', [492, 342]],
  ];
  for (const [pos, expected] of cases) {
    assert.deepEqual(pwa.logoBox(600, 400, 100, 50, pos), expected, pos);
  }
  assert.deepEqual(pwa.logoBox(50, 50, 100, 100, 'bottom-right'), [0, 0]);
  assert.deepEqual(pwa.logoBox(50, 50, 100, 100, 'center'), [0, 0]);
  assert.throws(() => pwa.logoBox(600, 400, 100, 50, 'invalid-pos'));
});

test('trimAlphaBounds and tintAndScaleLogoRgba match desktop prepare_logo()', () => {
  // 4x4 RGBA image with non-zero alpha only at (1,1) and (2,2)
  const buf = new Uint8ClampedArray(4 * 4 * 4);
  const idx = (x, y) => (y * 4 + x) * 4;
  buf[idx(1, 1) + 0] = 240;
  buf[idx(1, 1) + 3] = 255;
  buf[idx(2, 2) + 0] = 180;
  buf[idx(2, 2) + 3] = 200;

  assert.deepEqual(pwa.trimAlphaBounds(buf, 4, 4), [1, 1, 3, 3]);
  assert.equal(pwa.trimAlphaBounds(new Uint8ClampedArray(16), 2, 2), null);

  // White at 50% opacity -> RGB=(255,255,255), alpha=phpRound(255*0.5)=128
  const white50 = new Uint8ClampedArray([12, 34, 56, 255]);
  pwa.tintAndScaleLogoRgba(white50, 'white', 50);
  assert.deepEqual(Array.from(white50), [255, 255, 255, 128]);

  // Black at 1% opacity clamps to 10% floor -> alpha=phpRound(255*0.10)=26
  const blackFloor = new Uint8ClampedArray([250, 250, 250, 255]);
  pwa.tintAndScaleLogoRgba(blackFloor, 'black', 1);
  assert.deepEqual(Array.from(blackFloor), [0, 0, 0, 26]);
});

test('parseCredential and explainBadLink match desktop uploader.py', () => {
  const tok = '0123456789abcdef01234567';
  const link = `https://nextcloud.ienas.site/apps/iephoto_watermark/?album=${tok}`;
  assert.equal(pwa.parseCredential(link), `link:${tok}`);
  assert.equal(pwa.parseCredential(`  ${link}&foo=1  `), `link:${tok}`);
  assert.equal(pwa.parseCredential(`?album=${tok}`), `link:${tok}`);
  assert.equal(pwa.parseCredential(`link:${tok}`), `link:${tok}`);
  assert.equal(pwa.parseCredential('https://x/?album=../etc'), 'https://x/?album=../etc');
  assert.equal(pwa.parseCredential('AAAAA-BBBBB-CCCCC-DDDDD'), 'AAAAA-BBBBB-CCCCC-DDDDD');
  assert.equal(pwa.parseCredential(''), '');

  assert.equal(pwa.parseCredential('https://nextcloud.ienas.site/s/9H8WTJ2kXnGdb2G'), 'share:9H8WTJ2kXnGdb2G');
  assert.equal(pwa.parseCredential('  https://nextcloud.ienas.site/index.php/s/9H8WTJ2kXnGdb2G/ '), 'share:9H8WTJ2kXnGdb2G');
  assert.equal(pwa.parseCredential('https://nextcloud.ienas.site/s/9H8WTJ2kXnGdb2G?path=%2Fa'), 'share:9H8WTJ2kXnGdb2G');
  assert.equal(pwa.parseCredential('share:9H8WTJ2kXnGdb2G'), 'share:9H8WTJ2kXnGdb2G');
  assert.equal(pwa.parseCredential('https://x.test/s/short'), 'https://x.test/s/short');

  assert.equal(pwa.explainBadLink(''), null);
  assert.equal(pwa.explainBadLink('AAAAA-BBBBB-CCCCC-DDDDD'), null);
  assert.equal(pwa.explainBadLink(link), null);
  assert.equal(pwa.explainBadLink('https://nextcloud.ienas.site/s/9H8WTJ2kXnGdb2G'), null);
  assert.equal(pwa.explainBadLink('share:9H8WTJ2kXnGdb2G'), null);
  const bad = pwa.explainBadLink('https://example.com/foo');
  assert.ok(bad && bad.includes('/s/'));
});

test('sha256PureJs matches WebCrypto/Node SHA-256 across sizes (Tailscale HTTP fallback)', async () => {
  const samples = [
    new Uint8Array(0),
    new TextEncoder().encode('ทดสอบภาษาไทย IE-PHOTO ชอล์กเกมส์ 2569'),
    crypto.randomBytes(64),
    crypto.randomBytes(65),
    crypto.randomBytes(1024 * 256 + 17),
  ];
  for (const sample of samples) {
    const expected = crypto.createHash('sha256').update(sample).digest('hex');
    assert.equal(pwa.sha256PureJs(sample), expected);
    assert.equal(await pwa.sha256Hex(sample), expected);
  }
});

test('filterSupportedFiles handles iPad Photos HEIC->JPEG transcode, skips AppleDouble ._ files, and sorts naturally', () => {
  const items = [
    { name: '._DSC0001.JPG', size: 4096, type: 'image/jpeg' },
    { name: '.DS_Store', size: 6148, type: '' },
    { name: 'DSC0010.JPG', size: 5000000, type: 'image/jpeg' },
    { name: 'DSC0002.JPG', size: 5000000, type: 'image/jpeg' },
    { name: 'RAW0001.ARW', size: 25000000, type: 'image/x-sony-arw' },
    { name: 'EMPTY.JPG', size: 0, type: 'image/jpeg' },
    { name: 'IMG_8899.HEIC', size: 3200000, type: 'image/jpeg' }, // iPadOS Photo Library on-the-fly JPEG transcode
    { name: 'sub/DSC0001.JPG', webkitRelativePath: 'card/sub/DSC0001.JPG', size: 4000000, type: 'image/jpeg' },
  ];
  const out = pwa.filterSupportedFiles(items);
  assert.deepEqual(out.map((f) => f.name), [
    'DSC0002.JPG',
    'DSC0010.JPG',
    'IMG_8899.HEIC',
    'sub/DSC0001.JPG',
  ]);

  // Output format & upload filename normalization so server isCompleteImage() always matches actual encoded bytes
  const heicTranscoded = pwa.outputFormatForFile({ name: 'IMG_8899.HEIC', type: 'image/jpeg' });
  assert.deepEqual(heicTranscoded, { mime: 'image/jpeg', ext: '.jpg' });
  assert.equal(pwa.uploadNameForBlob('IMG_8899.HEIC', 'image/jpeg', '.jpg'), 'IMG_8899.jpg');
  // Safari fallback if canvas.toBlob('image/webp') yields 'image/png'
  assert.equal(pwa.uploadNameForBlob('clip.webp', 'image/png', '.webp'), 'clip.png');
});

test('UploadClient and runUploadPipeline retry transients, skip seen SHA-256, isolate 422, and halt on 401', async () => {
  const memoryStore = new Map();
  const storage = {
    getItem: (k) => (memoryStore.has(k) ? memoryStore.get(k) : null),
    setItem: (k, v) => { memoryStore.set(k, v); },
  };

  const slept = [];
  let attemptForB = 0;
  const mockFetch = async (url, init) => {
    assert.equal(init.headers['X-IEPhoto-Code'], 'CODE-1234');
    if (url.endsWith('/config')) {
      return {
        status: 200,
        ok: true,
        json: async () => ({ label: 'ChalkGames', sports: [{ name: 'ฟุตบอล', colour: 'black' }] }),
      };
    }
    const orig = init.body.get('originalName');
    if (orig === 'b.jpg' && attemptForB === 0) {
      attemptForB += 1;
      return { status: 503, ok: false, json: async () => ({}) };
    }
    if (orig === 'corrupt.jpg') {
      return { status: 422, ok: false, json: async () => ({ error: 'ไฟล์ไม่สมบูรณ์' }) };
    }
    return {
      status: 200,
      ok: true,
      json: async () => ({ name: 'IEPHOTO@KMTIL_' + orig, duplicate: false }),
    };
  };

  const client = new pwa.UploadClient({
    configUrl: 'https://nextcloud.ienas.site/apps/iephoto_watermark/desktop/config',
    uploadUrl: 'https://nextcloud.ienas.site/apps/iephoto_watermark/desktop/upload',
    code: 'CODE-1234',
    fetchImpl: mockFetch,
    sleep: async (ms) => { slept.push(ms); },
  });

  const cfg = await client.config();
  assert.equal(cfg.label, 'ChalkGames');

  const state = await new pwa.SeenState('CODE-1234', storage).init();
  state.mark('a'.repeat(64), 'IEPHOTO@KMTIL_0001.jpg'); // already uploaded in an earlier session

  const fakeFiles = [
    { name: 'already.jpg', sha: 'a'.repeat(64) },
    { name: 'b.jpg', sha: 'b'.repeat(64) },
    { name: 'b_copy.jpg', sha: 'b'.repeat(64) }, // duplicate within same batch
    { name: 'corrupt.jpg', sha: 'c'.repeat(64) },
    { name: 'd.jpg', sha: 'd'.repeat(64) },
  ];

  const summary = await pwa.runUploadPipeline({
    files: fakeFiles,
    client,
    state,
    hashFile: async (f) => f.sha,
    watermarkFile: async (f) => ({ blob: new Blob(['jpeg-bytes'], { type: 'image/jpeg' }), uploadName: f.name }),
    settings: { uploader: 'สมชาย', sport: 'ฟุตบอล', position: 'top-left', opacity: 100, colour: 'black' },
    uploadConcurrency: 2,
    sleep: async () => {},
  });

  assert.equal(summary.total, 5);
  assert.equal(summary.uploaded, 2); // b.jpg (after 1 retry) + d.jpg
  assert.equal(summary.skipped, 2);  // already.jpg + b_copy.jpg
  assert.equal(summary.failed.length, 1);
  assert.equal(summary.failed[0].name, 'corrupt.jpg');
  assert.equal(summary.failed[0].error, 'ไฟล์ไม่สมบูรณ์');
  assert.deepEqual(slept, [5000]);
  assert.equal(state.has('b'.repeat(64)), true);
  assert.equal(state.has('d'.repeat(64)), true);
  assert.equal(state.has('c'.repeat(64)), false);

  // Verify 401 AuthError halts queue immediately
  const authClient = new pwa.UploadClient({
    configUrl: '/cfg',
    uploadUrl: '/upl',
    code: 'share:READONLYTOKEN',
    fetchImpl: async () => ({ status: 401, ok: false, json: async () => ({ error: 'share_read_only' }) }),
    sleep: async () => {},
  });
  const authSummary = await pwa.runUploadPipeline({
    files: [{ name: '1.jpg', sha: '1'.repeat(64) }, { name: '2.jpg', sha: '2'.repeat(64) }],
    client: authClient,
    state: await new pwa.SeenState('share:READONLYTOKEN', storage).init(),
    hashFile: async (f) => f.sha,
    watermarkFile: async (f) => ({ blob: new Blob(['x']), uploadName: f.name }),
    settings: { uploader: 'สมชาย', sport: 'อัลบั้ม', position: 'top-left' },
    uploadConcurrency: 1,
  });
  assert.equal(authSummary.authError, 'share_read_only');
  assert.equal(authSummary.uploaded, 0);
});

test('active-target mode sends targetId and surfaces active_closed / active_changed errors', async () => {
  assert.ok(pwa.AUTH_MESSAGES.active_closed);
  assert.ok(pwa.AUTH_MESSAGES.active_missing);
  assert.ok(pwa.AUTH_MESSAGES.active_changed);

  let seenTargetId = null;
  let seenHeader = null;
  const activeClient = new pwa.UploadClient({
    configUrl: '/cfg',
    uploadUrl: '/upl',
    code: 'active',
    fetchImpl: async (url, init) => {
      seenHeader = init.headers['X-IEPhoto-Code'];
      seenTargetId = init.body.get('targetId');
      return { status: 401, ok: false, json: async () => ({ error: 'active_changed' }) };
    },
    sleep: async () => {},
  });

  const summary = await pwa.runUploadPipeline({
    files: [{ name: 'a.jpg', sha: 'e'.repeat(64) }],
    client: activeClient,
    state: await new pwa.SeenState('target_abc123', { getItem: () => null, setItem: () => {} }).init(),
    hashFile: async (f) => f.sha,
    watermarkFile: async (f) => ({ blob: new Blob(['x']), uploadName: f.name }),
    settings: { uploader: 'สมชาย', sport: 'ฟุตบอล', position: 'top-left', targetId: 'abc123def456' },
    uploadConcurrency: 1,
  });
  assert.equal(seenHeader, 'active');
  assert.equal(seenTargetId, 'abc123def456');
  assert.equal(summary.authError, 'active_changed');
  assert.equal(summary.uploaded, 0);
});
