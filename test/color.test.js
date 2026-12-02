'use strict';
// Camera log <-> Rec.709: the published reference points of every curve, the matrices, the tables, and (with real
// ffmpeg) that a picture sent to log and back comes out as it went in, tagged as intended.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const color = require('../server/lib/color');
const ff = require('../server/lib/ffmpeg');

const near = (a, b, tol, what) => assert.ok(Math.abs(a - b) <= tol, `${what}: ${a} is not within ${tol} of ${b}`);

// Where the manufacturers' documents put 0 %, 18 % and 90 % reflectance.
const POINTS = {
  slog3: [[0, 95 / 1023], [0.18, 420 / 1023], [0.9, 598 / 1023]], // Sony: code values 95, 420, 598
  vlog: [[0, 128 / 1023], [0.18, 433 / 1023], [0.9, 602 / 1023]], // Panasonic: code values 128, 433, 602
  logc3: [[0, 0.0928], [0.18, 0.391], [0.9, 0.5594]], // ARRI: 18 % grey at 0.391 for EI 800
  applelog: [[0.18, 0.4883]],
  bmdfilm5: [[0, 0.0925], [0.18, 0.384]], // Blackmagic: 18 % grey at 38.4 %
};

test('each curve passes through the reference points of its specification', () => {
  for (const [id, pts] of Object.entries(POINTS)) for (const [lin, code] of pts) near(color.CURVES[id].encode(lin), code, 0.0006, `${id} at ${lin}`);
});

test('decode is the inverse of encode, across the toe and far into the highlights', () => {
  for (const [id, c] of Object.entries(color.CURVES)) {
    for (const x of [0, 0.001, 0.005, 0.0101, 0.0113, 0.02, 0.18, 0.9, 4, 12]) near(c.decode(c.encode(x)), x, 1e-6 * (1 + x), `${id} at ${x}`);
  }
});

test('curves are continuous where the linear toe meets the log part', () => {
  const cuts = { slog3: 0.01125, vlog: 0.01, logc3: 0.010591, applelog: 0.01, bmdfilm5: 0.005 };
  for (const [id, cut] of Object.entries(cuts)) near(color.CURVES[id].encode(cut - 1e-7), color.CURVES[id].encode(cut + 1e-7), 2e-4, `${id} at its cut`);
});

test('gamut matrices keep white white and are undone by their inverse', () => {
  for (const g of Object.keys(color.GAMUTS)) {
    const m = color.gamutMatrix(g, 'rec709');
    for (const row of m) near(row[0] + row[1] + row[2], 1, 1e-9, `${g} row sum`);
    const back = color.gamutMatrix('rec709', g);
    const v = [0.3, 0.5, 0.1];
    const there = m.map((r) => r[0] * v[0] + r[1] * v[1] + r[2] * v[2]);
    const again = back.map((r) => r[0] * there[0] + r[1] * there[1] + r[2] * there[2]);
    again.forEach((x, i) => near(x, v[i], 1e-9, `${g} round trip`));
  }
});

test('the display transform puts mid grey near the middle, never clips, and has an exact inverse', () => {
  near(color.display(0.18), 0.488, 0.005, 'mid grey');
  near(color.display(color.TONE.white), 1, 1e-9, 'white');
  assert.strictEqual(color.display(500), 1, 'light above white clips');
  near(color.undisplay(1), color.TONE.white, 1e-6, 'picture white is a finite amount of light');
  let last = -1;
  for (let x = 0; x <= 12; x += 0.05) { const y = color.display(x); assert.ok(y > last, `rises at ${x}`); last = y; }
  for (const x of [0, 0.01, 0.18, 0.9, 3, 10, 11.5]) near(color.undisplay(color.display(x)), x, 1e-6 * (1 + x), `display round trip at ${x}`);
});

test('a neutral grey stays neutral and a round trip returns the code value, for every profile and range', () => {
  for (const inp of color.INPUTS) for (const range of ['tv', 'pc']) {
    const to709 = color.converter(inp.id, 'to709', range);
    const toLog = color.converter(inp.id, 'toLog', range);
    for (const code of [0.2, 0.3, 0.45, 0.6]) {
      const out = to709([code, code, code]);
      near(out[0], out[1], 1e-9, `${inp.id} grey r=g`); near(out[1], out[2], 1e-9, `${inp.id} grey g=b`);
      toLog(out).forEach((v) => near(v, code, 1e-6, `${inp.id} ${range} round trip at ${code}`));
    }
    // a colour that sits inside Rec.709 comes back too
    const col = toLog([0.5, 0.35, 0.25]);
    to709(col).forEach((v, i) => near(v, [0.5, 0.35, 0.25][i], 1e-6, `${inp.id} colour round trip`));
  }
});

test('Sony and Panasonic curves are read in code values: black of a video-range file is 3.5 and 7.3 IRE', () => {
  const lin = (id, signal) => color.CURVES[color.inputById(id).curve].decode((64 + 876 * signal) / 1023);
  near(lin('slog3-sgamut3cine', 0.0354), 0, 2e-4, 'S-Log3 black at 3.5 IRE');
  near(lin('vlog', 0.0731), 0, 2e-4, 'V-Log black at 7.3 IRE');
  near(color.converter('slog3-sgamut3cine', 'to709', 'tv')([0.4064, 0.4064, 0.4064])[0], color.display(0.18), 0.002, 'S-Log3 18 % grey at 41 IRE');
});

test('a .cube file is well formed and cached', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-lut-'));
  const f = color.cubeFile(dir, 'vlog', 'to709', 'tv');
  const lines = fs.readFileSync(f, 'utf8').trim().split('\n');
  assert.strictEqual(lines[1], 'LUT_3D_SIZE 65');
  assert.strictEqual(lines.length, 4 + 65 ** 3);
  assert.match(lines[4], /^\d\.\d{6} \d\.\d{6} \d\.\d{6}$/);
  const t = fs.statSync(f).mtimeMs;
  assert.strictEqual(color.cubeFile(dir, 'vlog', 'to709', 'tv'), f);
  assert.strictEqual(fs.statSync(f).mtimeMs, t, 'not written twice');
  const pv = color.previewData('vlog', 'tv');
  assert.strictEqual(pv.curveIn.length, 1024); assert.strictEqual(pv.curveOut.length, 4096); assert.strictEqual(pv.matrix.length, 9);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('detection: a Sony sidecar is trusted, loose hints are only suggestions', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-sidecar-'));
  fs.writeFileSync(path.join(dir, 'C0001.MP4'), '');
  fs.writeFileSync(path.join(dir, 'C0001M01.XML'), '<NonRealTimeMeta><AcquisitionRecord><Group name="CameraUnitMetadataSet"><Item name="CaptureGammaEquation" value="s-log3-cine"/><Item name="CaptureColorPrimaries" value="s-gamut3-cine"/></Group></AcquisitionRecord></NonRealTimeMeta>');
  const sidecar = color.readSidecar(path.join(dir, 'C0001.MP4'));
  assert.deepStrictEqual({ gamma: sidecar.gamma, primaries: sidecar.primaries }, { gamma: 's-log3-cine', primaries: 's-gamut3-cine' });
  const d = color.detect({ sidecar });
  assert.strictEqual(d.input, 'slog3-sgamut3cine'); assert.strictEqual(d.sure, true);
  assert.strictEqual(color.detect({ sidecar: { file: 'x', gamma: 's-log3', primaries: 's-gamut3' } }).input, 'slog3-sgamut3');
  assert.strictEqual(color.detect({ sidecar: { file: 'x', gamma: 'rec709', primaries: 'rec709' } }).input, 'rec709');
  const arri = color.detect({ vendorTags: { 'com.arri.camera.ColorGammaSxS': 'LOG-C' } });
  assert.strictEqual(arri.input, 'logc3'); assert.strictEqual(arri.sure, false);
  assert.strictEqual(color.detect({ color: { transfer: 'arib-std-b67' } }).unsupported, 'HLG');
  assert.strictEqual(color.detect({ color: { transfer: 'bt709' }, vendorTags: {} }), null);
  assert.strictEqual(color.readSidecar(path.join(dir, 'nothing.mp4')), null);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('untagged files are read the way players read them', () => {
  assert.deepStrictEqual(color.decodeParams({ height: 1080, color: {} }), { matrix: 'bt709', range: 'tv', tagSpace: 'bt709' });
  assert.strictEqual(color.decodeParams({ height: 480, color: {} }).matrix, 'bt601');
  assert.deepStrictEqual(color.decodeParams({ height: 2160, color: { space: 'bt2020nc', range: 'pc' } }), { matrix: 'bt2020', range: 'pc', tagSpace: 'bt2020nc' });
});

// ---- with real ffmpeg --------------------------------------------------------------------------------------------------
const loc = ff.locate();
const run = (args) => spawnSync(loc.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { encoding: 'utf8' });
const psnr = (a, b) => {
  const r = spawnSync(loc.ffmpeg, ['-hide_banner', '-i', a, '-i', b, '-lavfi', '[0:v]format=yuv444p10le[x];[1:v]format=yuv444p10le[y];[x][y]psnr', '-f', 'null', '-'], { encoding: 'utf8' });
  const m = /average:(\S+)/.exec(r.stderr || '');
  return m ? (m[1] === 'inf' ? 999 : Number(m[1])) : 0;
};

test('ffmpeg: Rec.709 -> log -> Rec.709 returns the picture, 10 bit and tagged', { skip: !loc.ok }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-color-'));
  const src = path.join(dir, 'src.mkv');
  // a smooth, in-gamut picture, written once so both sides of the comparison read the same frames
  let r = run(['-f', 'lavfi', '-i', 'gradients=s=320x180:d=0.2:r=25:seed=3:n=5', '-vf', 'format=gbrp16le,scale=out_color_matrix=bt709:out_range=tv,format=yuv422p10le,setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709', '-c:v', 'ffv1', src]);
  assert.strictEqual(r.status, 0, r.stderr);
  const srcProbe = await ff.probe(src);
  assert.deepStrictEqual(srcProbe.color, { transfer: 'bt709', primaries: 'bt709', space: 'bt709', range: 'tv' });

  for (const id of ['slog3-sgamut3cine', 'logc3']) {
    const log = path.join(dir, `${id}.mov`);
    await ff.toLog(src, log, { luts: color.lutFiles(dir, id, 'toLog', 'tv'), src: color.decodeParams(srcProbe), out: { matrix: 'bt709', tagSpace: 'bt709' } });
    const p = await ff.probe(log);
    assert.strictEqual(p.codec, 'prores');
    assert.match(p.pixFmt, /^yuv422p10/);
    assert.strictEqual(p.color.space, 'bt709'); // QuickTime stores no range: video range is what readers assume
    assert.strictEqual(color.decodeParams(p).range, 'tv');
    // the log file is flat: it must differ a lot from the picture it was made from
    assert.ok(psnr(src, log) < 30, `${id}: the log file should not look like the Rec.709 picture`);

    const back = path.join(dir, `${id}-back.mp4`);
    await ff.cut(log, back, { start: 0, len: null, lossless: false, height: 0, preference: 'cpu', color: { luts: color.lutFiles(dir, id, 'to709', 'tv'), ...color.decodeParams(p) } });
    const b = await ff.probe(back);
    assert.deepStrictEqual(b.color, { transfer: 'bt709', primaries: 'bt709', space: 'bt709', range: 'tv' });
    const q = psnr(src, back);
    assert.ok(q > 40, `${id}: round trip PSNR ${q} dB`);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('curve, matrix, curve agrees with the exact conversion, saturated colours included', () => {
  const lerp = (f, n, x) => { const p = Math.min(1, Math.max(0, x)) * (n - 1); const i = Math.min(n - 2, Math.floor(p)); return f(i / (n - 1)) * (1 - (p - i)) + f((i + 1) / (n - 1)) * (p - i); };
  let seed = 5; const rnd = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
  for (const inp of color.INPUTS) {
    const exact = color.converter(inp.id, 'to709', 'tv');
    const toLog = color.converter(inp.id, 'toLog', 'tv');
    const s = color.stagesOf(inp.id, 'to709', 'tv');
    let worst = 0;
    for (let k = 0; k < 3000; k++) {
      const want = k < 8 ? [k & 1, (k >> 1) & 1, (k >> 2) & 1] : [rnd(), rnd(), rnd()];
      const log = toLog(want);
      const lin = log.map((v) => lerp(s.curveIn, 4096, v));
      const mixed = s.matrix.map((r) => r[0] * lin[0] + r[1] * lin[1] + r[2] * lin[2]);
      const got = mixed.map((v) => lerp(s.curveOut, 65536, v));
      const ref = exact(log);
      got.forEach((v, j) => { worst = Math.max(worst, Math.abs(v - ref[j])); });
    }
    assert.ok(worst < 0.012, `${inp.id}: worst difference ${worst}`);
  }
});
