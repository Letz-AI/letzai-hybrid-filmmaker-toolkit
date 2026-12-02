'use strict';
// Colour through a whole project, with real ffmpeg: a log clip is recognised from its sidecar, cut as Rec.709,
// and a generated result goes back into the camera's log encoding.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-colorproj-'));
process.env.LETZAI_KIT_HOME = path.join(tmp, 'home');
const ff = require('../server/lib/ffmpeg');
const color = require('../server/lib/color');
const { Project } = require('../server/lib/project');
const { Jobs } = require('../server/lib/jobs');
const { until } = require('./helpers/wait');

const loc = ff.locate(true);
const skip = !loc.ok && 'ffmpeg not installed';
const run = (args) => { const r = spawnSync(loc.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); };
const psnr = (a, b) => {
  const r = spawnSync(loc.ffmpeg, ['-hide_banner', '-i', a, '-i', b, '-lavfi', '[0:v]format=yuv444p10le[x];[1:v]format=yuv444p10le[y];[x][y]psnr', '-f', 'null', '-'], { encoding: 'utf8' });
  const m = /average:(\S+)/.exec(r.stderr || '');
  return m ? (m[1] === 'inf' ? 999 : Number(m[1])) : 0;
};
const ctx = { progress() {}, signal: undefined };
const SIDECAR = '<NonRealTimeMeta><AcquisitionRecord><Group name="CameraUnitMetadataSet"><Item name="CaptureGammaEquation" value="s-log3-cine"/><Item name="CaptureColorPrimaries" value="s-gamut3-cine"/></Group></AcquisitionRecord></NonRealTimeMeta>';

test('a log take is recognised, cut as Rec.709, and a result goes back to log', { skip }, async () => {
  const film = path.join(tmp, 'film');
  const day = path.join(film, 'day1');
  fs.mkdirSync(day, { recursive: true });
  // the "scene": a smooth Rec.709 picture. The "camera file" is that picture in S-Log3, with Sony's sidecar next to it.
  const scene = path.join(tmp, 'scene.mkv');
  run(['-f', 'lavfi', '-i', 'gradients=s=320x180:d=2:r=25:seed=3:n=5', '-vf', 'format=gbrp16le,scale=out_color_matrix=bt709:out_range=tv,format=yuv422p10le,setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709', '-c:v', 'ffv1', scene]);
  const take = path.join(day, 'Film-scene1-shot1-take1.mov');
  await ff.toLog(scene, take, { luts: color.lutFiles(path.join(tmp, 'luts'), 'slog3-sgamut3cine', 'toLog', 'tv'), src: { matrix: 'bt709', range: 'tv' }, out: { matrix: 'bt709', tagSpace: 'bt709' } });
  fs.writeFileSync(path.join(day, 'Film-scene1-shot1-take1M01.XML'), SIDECAR);
  // a second clip that says nothing about itself
  const plain = path.join(day, 'Film-scene1-shot2-take1.mov');
  fs.copyFileSync(take, plain);
  fs.utimesSync(plain, new Date(Date.now() - 5000), new Date(Date.now() - 5000)); // its own fingerprint

  const p = await Project.create(film, { name: 'Film', prefix: 'Film', folders: ['day1'] }, { jobs: new Jobs() });
  await p.scan();
  await until(() => !p.library.some((e) => !e.probe), 'every clip to be probed');
  const e1 = p.library.find((e) => e.shot === '1');
  const e2 = p.library.find((e) => e.shot === '2');
  assert.equal(e1.color.input, 'slog3-sgamut3cine');
  assert.equal(e1.color.source, 'detected');
  assert.equal(e1.color.log, true);
  assert.equal(e2.color.input, '', 'a clip that says nothing is left alone');

  // by hand, and the film's default
  await p.setMeta(e2.key, { color: { input: 'vlog' } });
  assert.deepEqual([p.entry(e2.key).color.input, p.entry(e2.key).color.source], ['vlog', 'user']);
  await p.applyColor([e2.key], '');
  assert.equal(p.entry(e2.key).color.input, '');
  await p.updateSettings({ color: { defaultInput: 'slog3-sgamut3cine' } });
  assert.deepEqual([p.entry(e2.key).color.input, p.entry(e2.key).color.source], ['slog3-sgamut3cine', 'default']);
  await p.setMeta(e2.key, { color: { input: 'rec709' } });
  assert.equal(p.entry(e2.key).color.log, false, 'display-ready by hand beats the default');
  await assert.rejects(p.applyColor([e2.key], 'nonsense'), /Unknown camera profile/);

  // the snippet of the log take is the Rec.709 picture again, tagged as such
  const [snip] = await p.makeCuts(e1.key, ctx);
  const sp = await ff.probe(snip);
  assert.deepEqual(sp.color, { transfer: 'bt709', primaries: 'bt709', space: 'bt709', range: 'tv' });
  assert.equal(sp.codec, 'h264');
  const q = psnr(scene, snip);
  assert.ok(q > 38, `snippet matches the scene: ${q} dB`);
  assert.ok(psnr(take, snip) < 30, 'and is not the flat log picture');
  assert.equal(p.entry(e1.key).cutStale, false);
  // turning the conversion off makes the snippets outdated, and a new cut is a plain copy again
  await p.updateSettings({ color: { snippets: false } });
  assert.equal(p.entry(e1.key).cutStale, true);
  const [raw] = await p.makeCuts(e1.key, ctx);
  assert.equal(fs.statSync(raw).size, fs.statSync(take).size, 'copied as it is');
  await p.updateSettings({ color: { snippets: true } });
  // a display-ready clip is never converted
  const [same] = await p.makeCuts(e2.key, ctx);
  assert.equal(fs.statSync(same).size, fs.statSync(plain).size);

  // a generated result (here: the Rec.709 scene itself) goes back to S-Log3 next to it
  const result = path.join(tmp, 'results', 'scene1-shot1-take1_ai.mp4');
  fs.mkdirSync(path.dirname(result), { recursive: true });
  run(['-i', scene, '-c:v', 'libx264', '-crf', '12', '-pix_fmt', 'yuv420p', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', result]);
  const [aiId] = await p.addAi(e1.key, [{ path: result }]);
  const dst = await p.aiToLog(e1.key, aiId, ctx);
  assert.equal(dst, path.join(tmp, 'results', 'ai-log', 'scene1-shot1-take1_ai-slog3-sgamut3cine.mov'));
  const lp = await ff.probe(dst);
  assert.equal(lp.codec, 'prores');
  assert.match(lp.pixFmt, /^yuv422p10/);
  const back = psnr(take, dst);
  assert.ok(back > 36, `the result in log matches the camera file: ${back} dB`);
  const a = p.entry(e1.key).ai[0];
  assert.equal(a.log.path, dst);
  assert.equal(a.log.input, 'slog3-sgamut3cine');
  assert.ok(fs.existsSync(result), 'the result itself is untouched');
  // not for a take without a log profile, and not for a link
  const [ai2] = await p.addAi(e2.key, [{ path: result }]);
  await assert.rejects(p.aiToLog(e2.key, ai2, ctx), /no camera log profile/);
  // the project file keeps the choices
  await p.saveNow();
  const saved = JSON.parse(fs.readFileSync(path.join(film, 'letzai-kit.json'), 'utf8'));
  assert.equal(saved.color.defaultInput, 'slog3-sgamut3cine');
  assert.deepEqual(saved.clips[e2.key].color, { input: 'rec709' });
  assert.equal(saved.clips[e1.key].ai[0].log.path, dst);
});
