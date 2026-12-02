'use strict';
// Camera log footage <-> display-ready Rec.709.
//
// The kit never grades. It does one thing: a fixed, documented, invertible conversion between a camera's log encoding
// and Rec.709, so that (1) dailies and the snippets sent to LetzAI look normal, and (2) a generated result can be put
// back into the camera's log encoding and cut next to the originals.
//
// Everything here is plain arithmetic that ends in .cube files. Pixels are only ever touched by ffmpeg (lut1d, lut3d)
// and, for the live preview in the browser, by a shader doing the very same three steps.
//
// Sources of every constant:
//   S-Log3 / S-Gamut3 / S-Gamut3.Cine  Sony, "Technical Summary for S-Gamut3.Cine/S-Log3 and S-Gamut3/S-Log3"
//   V-Log / V-Gamut                    Panasonic, "VARICAM V-Log/V-Gamut" (2014)
//   LogC3 (EI 800) / ARRI Wide Gamut 3 ARRI, "ALEXA Log C Curve - Usage in VFX"
//   Apple Log                          Apple, "Apple Log Profile White Paper" (2023); primaries are ITU-R BT.2020
//   Blackmagic Film Gen 5 / Wide Gamut Blackmagic Design, "Blackmagic Generation 5 Color Science" (2021)
//   Rec.709 primaries, D65             ITU-R BT.709-6
// The numbers were checked against the colour-science library, which cites the same documents.
const fs = require('fs');
const path = require('path');

const log10 = Math.log10;

// ---- transfer curves: encode(scene linear, 0.18 = mid grey) -> code value, decode is the exact inverse -------------
const CURVES = {
  slog3: {
    encode: (x) => (x >= 0.01125 ? (420 + log10((x + 0.01) / 0.19) * 261.5) / 1023 : (x * (171.2102946929 - 95) / 0.01125 + 95) / 1023),
    decode: (y) => (y >= 171.2102946929 / 1023 ? 10 ** ((y * 1023 - 420) / 261.5) * 0.19 - 0.01 : (y * 1023 - 95) * 0.01125 / (171.2102946929 - 95)),
  },
  vlog: {
    encode: (x) => (x < 0.01 ? 5.6 * x + 0.125 : 0.241514 * log10(x + 0.00873) + 0.598206),
    decode: (y) => (y < 0.181 ? (y - 0.125) / 5.6 : 10 ** ((y - 0.598206) / 0.241514) - 0.00873),
  },
  logc3: (() => {
    const cut = 0.010591; const a = 5.555556; const b = 0.052272; const c = 0.24719; const d = 0.385537; const e = 5.367655; const f = 0.092809;
    return {
      encode: (x) => (x > cut ? c * log10(a * x + b) + d : e * x + f),
      decode: (y) => (y > e * cut + f ? (10 ** ((y - d) / c) - b) / a : (y - f) / e),
    };
  })(),
  applelog: (() => {
    const R0 = -0.05641088; const Rt = 0.01; const c = 47.28711236; const beta = 0.00964052; const gamma = 0.08550479; const delta = 0.69336945;
    const Pt = c * (Rt - R0) ** 2;
    return {
      encode: (x) => (x >= Rt ? gamma * Math.log2(x + beta) + delta : x >= R0 ? c * (x - R0) ** 2 : 0),
      decode: (y) => (y >= Pt ? 2 ** ((y - delta) / gamma) - beta : y >= 0 ? Math.sqrt(y / c) + R0 : R0),
    };
  })(),
  bmdfilm5: (() => {
    const A = 0.08692876065491224; const B = 0.005494072432257808; const C = 0.5300133392291939; const D = 8.283605932402494; const E = 0.09246575342465753; const LIN_CUT = 0.005;
    return {
      encode: (x) => (x < LIN_CUT ? D * x + E : A * Math.log(x + B) + C),
      decode: (y) => (y < D * LIN_CUT + E ? (y - E) / D : Math.exp((y - C) / A) - B),
    };
  })(),
};

// ---- gamuts: xy chromaticities of red, green, blue; the white point is D65 for all of them -------------------------
const D65 = [0.3127, 0.329];
const GAMUTS = {
  rec709: [[0.64, 0.33], [0.3, 0.6], [0.15, 0.06]],
  rec2020: [[0.708, 0.292], [0.17, 0.797], [0.131, 0.046]],
  sgamut3: [[0.73, 0.28], [0.14, 0.855], [0.1, -0.05]],
  sgamut3cine: [[0.766, 0.275], [0.225, 0.8], [0.089, -0.087]],
  vgamut: [[0.73, 0.28], [0.165, 0.84], [0.1, -0.03]],
  awg3: [[0.684, 0.313], [0.221, 0.848], [0.0861, -0.102]],
  bmdwg: [[0.7177215, 0.3171181], [0.228041, 0.861569], [0.1005841, -0.0820452]],
};

const mul = (a, b) => a.map((r) => [0, 1, 2].map((j) => r[0] * b[0][j] + r[1] * b[1][j] + r[2] * b[2][j]));
const apply = (m, v) => [m[0][0] * v[0] + m[0][1] * v[1] + m[0][2] * v[2], m[1][0] * v[0] + m[1][1] * v[1] + m[1][2] * v[2], m[2][0] * v[0] + m[2][1] * v[1] + m[2][2] * v[2]];
function invert(m) {
  const [[a, b, c], [d, e, f], [g, h, i]] = m;
  const A = e * i - f * h; const B = -(d * i - f * g); const C = d * h - e * g;
  const det = a * A + b * B + c * C;
  return [[A / det, -(b * i - c * h) / det, (b * f - c * e) / det], [B / det, (a * i - c * g) / det, -(a * f - c * d) / det], [C / det, -(a * h - b * g) / det, (a * e - b * d) / det]];
}
const xyz = ([x, y]) => [x / y, 1, (1 - x - y) / y];
/** RGB -> XYZ for a set of primaries, scaled so that equal RGB is the white point. */
function toXyz(prim) {
  const p = prim.map(xyz);
  const cols = [[p[0][0], p[1][0], p[2][0]], [p[0][1], p[1][1], p[2][1]], [p[0][2], p[1][2], p[2][2]]];
  const s = apply(invert(cols), xyz(D65));
  return cols.map((r) => [r[0] * s[0], r[1] * s[1], r[2] * s[2]]);
}
const gamutMatrix = (from, to) => mul(invert(toXyz(GAMUTS[to])), toXyz(GAMUTS[from]));

// ---- what a clip can be shot in --------------------------------------------------------------------------------------
// `code` says what the curve's code value is measured in. 'cv' = the 10-bit code value in the file divided by 1023
// (Sony and Panasonic publish their curves that way: S-Log3 black is code 95, which a waveform shows as 3.5 IRE).
// 'signal' = the normalised video signal (0 at code 64, 1 at code 940 in a video-range file).
const INPUTS = [
  { id: 'slog3-sgamut3cine', label: 'Sony S-Log3 / S-Gamut3.Cine', vendor: 'Sony', curve: 'slog3', gamut: 'sgamut3cine', code: 'cv' },
  { id: 'slog3-sgamut3', label: 'Sony S-Log3 / S-Gamut3', vendor: 'Sony', curve: 'slog3', gamut: 'sgamut3', code: 'cv' },
  { id: 'bmdfilm5', label: 'Blackmagic Film Gen 5', vendor: 'Blackmagic', curve: 'bmdfilm5', gamut: 'bmdwg', code: 'signal' },
  { id: 'applelog', label: 'Apple Log', vendor: 'Apple', curve: 'applelog', gamut: 'rec2020', code: 'signal' },
  { id: 'vlog', label: 'Panasonic V-Log / V-Gamut', vendor: 'Panasonic', curve: 'vlog', gamut: 'vgamut', code: 'cv' },
  { id: 'logc3', label: 'ARRI LogC3 (EI 800) / Wide Gamut 3', vendor: 'ARRI', curve: 'logc3', gamut: 'awg3', code: 'signal' },
];
const REC709 = 'rec709'; // "already display-ready": no conversion
const inputById = (id) => INPUTS.find((i) => i.id === id) || null;
const isLog = (id) => !!inputById(id);
const labelOf = (id) => (id === REC709 ? 'Display-ready (Rec.709)' : (inputById(id) || {}).label || '');

// ---- the kit's display transform ---------------------------------------------------------------------------------------
// Scene light -> Rec.709 picture. One curve, the same for every camera, then gamma 2.4:
//   v = g*x,  r = v * (1 + v / w^2) / (1 + v),  y = r ^ p        (w = g * white)
// It rises all the way to `white` (scene light 12, six stops over mid grey, the most Apple Log can hold) and reaches exactly 1 there, so
// every picture value from black to white has one scene value: that is what makes the trip back possible. Light
// above `white` clips. Mid grey (0.18) lands on 49 %, a 90 % white on 79 %.
const TONE = { gain: 2, power: 1.3, gamma: 2.4, white: 12 };
const W2 = (TONE.gain * TONE.white) ** 2;
const tone = (x) => { const v = Math.min(TONE.white, Math.max(0, x)) * TONE.gain; return (v * (1 + v / W2) / (1 + v)) ** TONE.power; };
const untone = (y) => {
  const r = Math.min(1, Math.max(0, y)) ** (1 / TONE.power);
  // the positive root of v^2 / w^2 + v * (1 - r) - r = 0
  const v = (-(1 - r) + Math.sqrt((1 - r) ** 2 + 4 * r / W2)) * W2 / 2;
  return v / TONE.gain;
};
const display = (x) => tone(x) ** (1 / TONE.gamma);
const undisplay = (v) => untone(Math.min(1, Math.max(0, v)) ** TONE.gamma);

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
// A video-range file decoded by ffmpeg gives the normalised signal; a 'cv' curve wants the code value / 1023.
const signalToCv = (s) => (64 + 876 * s) / 1023;
const cvToSignal = (c) => (c * 1023 - 64) / 876;

/**
 * The colour of one pixel, one way or the other.
 * `range` is how the file stores its values: 'tv' (video range, the usual) or 'pc' (full range).
 */
function converter(inputId, direction, range = 'tv') {
  const inp = inputById(inputId);
  if (!inp) throw new Error(`Unknown camera profile: ${inputId}`);
  const curve = CURVES[inp.curve];
  const remap = inp.code === 'cv' && range !== 'pc';
  if (direction === 'to709') {
    const m = gamutMatrix(inp.gamut, 'rec709');
    return (rgb) => apply(m, rgb.map((v) => curve.decode(remap ? signalToCv(v) : v))).map((v) => clamp01(display(v)));
  }
  if (direction === 'toLog') {
    const m = gamutMatrix('rec709', inp.gamut);
    return (rgb) => apply(m, rgb.map(undisplay)).map((v) => { const c = curve.encode(v); return clamp01(remap ? cvToSignal(c) : c); });
  }
  throw new Error(`Unknown direction: ${direction}`);
}

/** The table itself: size^3 RGB triples, red changing fastest (the .cube order). */
function table(inputId, direction, range, size) {
  const f = converter(inputId, direction, range);
  const out = new Float32Array(size * size * size * 3);
  let o = 0;
  const n = size - 1;
  for (let b = 0; b < size; b++) for (let g = 0; g < size; g++) for (let r = 0; r < size; r++) {
    const v = f([r / n, g / n, b / n]);
    out[o++] = v[0]; out[o++] = v[1]; out[o++] = v[2];
  }
  return out;
}

function cubeText(inputId, direction, range, size) {
  const t = table(inputId, direction, range, size);
  const lines = [`TITLE "LetzAI Kit ${inputId} ${direction} (${range})"`, `LUT_3D_SIZE ${size}`, 'DOMAIN_MIN 0.0 0.0 0.0', 'DOMAIN_MAX 1.0 1.0 1.0'];
  for (let i = 0; i < t.length; i += 3) lines.push(`${t[i].toFixed(6)} ${t[i + 1].toFixed(6)} ${t[i + 2].toFixed(6)}`);
  return `${lines.join('\n')}\n`;
}

const LUT_VERSION = 1; // bump when the curve, the matrices or the display transform change: cached files are rebuilt
const FILE_SIZE = 65;

/** Path of the .cube for this conversion, written on first use. */
function cubeFile(dir, inputId, direction, range = 'tv') {
  const r = range === 'pc' ? 'pc' : 'tv';
  const file = path.join(dir, `v${LUT_VERSION}-${inputId}-${direction}-${r}-${FILE_SIZE}.cube`);
  if (!fs.existsSync(file)) {
    fs.mkdirSync(dir, { recursive: true });
    const part = `${file}.${process.pid}.part`;
    fs.writeFileSync(part, cubeText(inputId, direction, r, FILE_SIZE));
    fs.renameSync(part, file);
  }
  return file;
}

// ---- how the kit actually converts: curve, matrix, curve -----------------------------------------------------------------
// One 3D table for the whole conversion is what a .cube usually is, and it is what cubeFile() exports for other
// programs. For its own work the kit does not use it: where a colour sits near the edge of Rec.709, one channel is a
// small difference of large numbers, and a 65-point lattice gets it wrong by up to a quarter of the range (bright
// saturated colours come out pale). The three steps done separately are exact apart from the curves' own sampling:
// a 1D table into linear light, the gamut matrix (as a 2-point 3D table, which interpolates a matrix exactly), and a
// 1D table out. Linear light is carried divided by SCALE so it stays between 0 and 1.
const SCALE = 32;
const N_IN = 4096;
const N_OUT = 65536; // the largest 1D table ffmpeg reads: the out-curve is sampled evenly in linear light

function stagesOf(inputId, direction, range = 'tv') {
  const inp = inputById(inputId);
  if (!inp) throw new Error(`Unknown camera profile: ${inputId}`);
  const curve = CURVES[inp.curve];
  const remap = inp.code === 'cv' && range !== 'pc';
  if (direction === 'to709') {
    return {
      curveIn: (x) => clamp01(Math.max(0, curve.decode(remap ? signalToCv(x) : x)) / SCALE),
      matrix: gamutMatrix(inp.gamut, 'rec709'),
      curveOut: (x) => clamp01(display(x * SCALE)),
    };
  }
  if (direction === 'toLog') {
    return {
      curveIn: (x) => undisplay(x) / SCALE,
      matrix: gamutMatrix('rec709', inp.gamut),
      curveOut: (x) => { const c = curve.encode(x * SCALE); return clamp01(remap ? cvToSignal(c) : c); },
    };
  }
  throw new Error(`Unknown direction: ${direction}`);
}

const cube1d = (n, f) => { const rows = [`LUT_1D_SIZE ${n}`]; for (let i = 0; i < n; i++) { const v = f(i / (n - 1)).toFixed(7); rows.push(`${v} ${v} ${v}`); } return `${rows.join('\n')}\n`; };
const cubeMatrix = (m) => {
  const rows = ['LUT_3D_SIZE 2'];
  for (let b = 0; b < 2; b++) for (let g = 0; g < 2; g++) for (let r = 0; r < 2; r++) rows.push(m.map((row) => (row[0] * r + row[1] * g + row[2] * b).toFixed(9)).join(' '));
  return `${rows.join('\n')}\n`;
};

/** The three files ffmpeg runs a picture through, written on first use: { curveIn, matrix, curveOut }. */
function lutFiles(dir, inputId, direction, range = 'tv') {
  const r = range === 'pc' ? 'pc' : 'tv';
  const base = path.join(dir, `v${LUT_VERSION}-${inputId}-${direction}-${r}`);
  const files = { curveIn: `${base}-1-curve.cube`, matrix: `${base}-2-matrix.cube`, curveOut: `${base}-3-curve.cube` };
  if (!Object.values(files).every((f) => fs.existsSync(f))) {
    fs.mkdirSync(dir, { recursive: true });
    const s = stagesOf(inputId, direction, r);
    const text = { curveIn: cube1d(N_IN, s.curveIn), matrix: cubeMatrix(s.matrix), curveOut: cube1d(N_OUT, s.curveOut) };
    for (const k of Object.keys(files)) {
      const part = `${files[k]}.${process.pid}.part`;
      fs.writeFileSync(part, text[k]);
      fs.renameSync(part, files[k]);
    }
  }
  return files;
}

/**
 * The same three steps for the preview shader in the browser. The out-curve is sampled evenly in the square root of
 * linear light, so a table of a few thousand entries is as fine near black as ffmpeg's large one.
 */
function previewData(inputId, range = 'tv') {
  const s = stagesOf(inputId, 'to709', range === 'pc' ? 'pc' : 'tv');
  const nIn = 1024; const nOut = 4096;
  const round = (v) => Math.round(v * 1e6) / 1e6;
  return {
    input: inputId,
    curveIn: Array.from({ length: nIn }, (_, i) => round(s.curveIn(i / (nIn - 1)))),
    matrix: s.matrix.flat(),
    curveOut: Array.from({ length: nOut }, (_, i) => round(s.curveOut((i / (nOut - 1)) ** 2))),
  };
}

// ---- how ffmpeg should read a file ----------------------------------------------------------------------------------------
/** The YCbCr matrix and range of a file, for swscale. Untagged files are read the way players read them. */
function decodeParams(probe) {
  const c = (probe && probe.color) || {};
  const space = String(c.space || '').toLowerCase();
  let matrix;
  if (space === 'bt709') matrix = 'bt709';
  else if (space.startsWith('bt2020')) matrix = 'bt2020';
  else if (space === 'smpte170m' || space === 'bt470bg') matrix = 'bt601';
  else matrix = (probe && probe.height >= 720) || !probe ? 'bt709' : 'bt601';
  const range = String(c.range || '').toLowerCase() === 'pc' ? 'pc' : 'tv';
  // what to write back so a converted file carries the same YCbCr tags as its original
  const tagSpace = matrix === 'bt2020' ? 'bt2020nc' : matrix === 'bt601' ? 'smpte170m' : 'bt709';
  return { matrix, range, tagSpace };
}

// ---- which profile a clip was shot in ------------------------------------------------------------------------------------
/** Sony cameras write <clip>M01.XML next to the clip; it names the gamma and the gamut. */
function readSidecar(file) {
  const dir = path.dirname(file);
  const stem = path.basename(file, path.extname(file));
  for (const name of [`${stem}M01.XML`, `${stem}M01.xml`, `${stem}.XML`, `${stem}.xml`]) {
    const f = path.join(dir, name);
    try {
      if (!fs.existsSync(f) || fs.statSync(f).size > 2e6) continue;
      const text = fs.readFileSync(f, 'utf8');
      const item = (n) => (new RegExp(`name="${n}"[^>]*value="([^"]*)"`, 'i').exec(text) || [])[1] || '';
      const gamma = item('CaptureGammaEquation');
      const primaries = item('CaptureColorPrimaries');
      if (gamma || primaries) return { file: name, gamma, primaries };
    } catch { /* unreadable sidecar: no hint */ }
  }
  return null;
}

/**
 * Best guess from what the file says about itself.
 * sure = the file names its profile, so the kit applies it. Otherwise it is only offered as a suggestion.
 */
function detect(probe) {
  if (!probe) return null;
  const sc = probe.sidecar;
  if (sc && /s-?log3/i.test(sc.gamma)) {
    const cine = /cine/i.test(`${sc.gamma} ${sc.primaries}`);
    return { input: cine ? 'slog3-sgamut3cine' : 'slog3-sgamut3', sure: true, why: `The camera's ${sc.file} says ${sc.gamma}${sc.primaries ? ` / ${sc.primaries}` : ''}` };
  }
  if (sc && sc.gamma && /709|hlg|std|still/i.test(sc.gamma)) return { input: REC709, sure: true, why: `The camera's ${sc.file} says ${sc.gamma}` };
  const c = probe.color || {};
  const trc = String(c.transfer || '').toLowerCase();
  if (trc === 'arib-std-b67' || trc === 'smpte2084') return { input: '', sure: true, unsupported: trc === 'smpte2084' ? 'HDR (PQ)' : 'HLG', why: `The file is tagged ${trc === 'smpte2084' ? 'PQ' : 'HLG'}, which the kit does not convert yet` };
  const tags = Object.entries(probe.vendorTags || {}).map(([k, v]) => `${k}=${v}`).join('\n');
  if (/blackmagic/i.test(tags) && /gen(eration)?\s*5/i.test(tags) && /film/i.test(tags)) return { input: 'bmdfilm5', sure: false, why: 'Blackmagic tags mention Film and Generation 5' };
  if (/arri/i.test(tags) && /log\s*-?c\s*4|logc4/i.test(tags)) return { input: '', sure: false, unsupported: 'ARRI LogC4', why: 'ARRI tags mention LogC4, which the kit does not convert yet' };
  if (/arri/i.test(tags) && /log\s*-?c/i.test(tags)) return { input: 'logc3', sure: false, why: 'ARRI tags mention Log C' };
  const model = String((probe.camera && probe.camera.model) || '');
  if (/iphone/i.test(model) && probe.codec === 'prores' && /bt2020/i.test(String(c.primaries || '')) && trc !== 'bt709') return { input: 'applelog', sure: false, why: 'iPhone ProRes with wide-gamut primaries, which is how Apple Log is recorded' };
  return null;
}

module.exports = {
  CURVES, GAMUTS, INPUTS, REC709, TONE, LUT_VERSION, SCALE,
  inputById, isLog, labelOf, gamutMatrix, converter, table, cubeText, cubeFile, stagesOf, lutFiles, previewData, decodeParams, readSidecar, detect,
  display, undisplay,
};
