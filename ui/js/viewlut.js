// Camera log footage shown as a normal picture: a canvas over the <video> that draws every frame through the same
// three steps ffmpeg uses for the files (curve into linear light, gamut matrix, curve out), on the graphics card.
// Nothing is written anywhere; switch it off and the untouched video is underneath.
import { get } from './api.js';

let inputsP = null;
/** The camera profiles the kit knows: { inputs: [{ id, label, vendor }], rec709 }. Loaded once. */
export function colorInputs() {
  if (!inputsP) inputsP = get('/api/color').catch((e) => { inputsP = null; throw e; });
  return inputsP;
}

const tables = new Map();
function loadTable(input, range) {
  const k = `${input}|${range}`;
  if (!tables.has(k)) tables.set(k, get(`/api/color/preview?input=${encodeURIComponent(input)}&range=${range === 'pc' ? 'pc' : 'tv'}`).catch((e) => { tables.delete(k); throw e; }));
  return tables.get(k);
}

const VERT = `#version 300 es
in vec2 aPos; out vec2 vUv;
void main() { vUv = aPos * 0.5 + 0.5; gl_Position = vec4(aPos, 0.0, 1.0); }`;
const FRAG = `#version 300 es
precision highp float;
uniform sampler2D uVideo; uniform sampler2D uIn; uniform sampler2D uOut; uniform mat3 uMatrix;
in vec2 vUv; out vec4 color;
float look(sampler2D t, float x) {
  float n = float(textureSize(t, 0).x);
  float p = clamp(x, 0.0, 1.0) * (n - 1.0);
  float i = min(floor(p), n - 2.0);
  return mix(texelFetch(t, ivec2(int(i), 0), 0).r, texelFetch(t, ivec2(int(i) + 1, 0), 0).r, p - i);
}
void main() {
  vec3 c = texture(uVideo, vUv).rgb;
  vec3 lin = uMatrix * vec3(look(uIn, c.r), look(uIn, c.g), look(uIn, c.b));
  // the out-curve is stored against the square root of linear light (finer near black)
  color = vec4(look(uOut, sqrt(max(lin.r, 0.0))), look(uOut, sqrt(max(lin.g, 0.0))), look(uOut, sqrt(max(lin.b, 0.0))), 1.0);
}`;

function compile(gl, type, src) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src); gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) || 'shader');
  return s;
}
function curveTexture(gl, unit, values) {
  const t = gl.createTexture();
  gl.activeTexture(gl.TEXTURE0 + unit);
  gl.bindTexture(gl.TEXTURE_2D, t);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32F, values.length, 1, 0, gl.RED, gl.FLOAT, new Float32Array(values));
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return t;
}

/**
 * Attach to a <video>. set({ input, range }) shows it converted, set(null) shows it as it is.
 * `active` says whether the converted picture is on screen right now (false while loading, or without WebGL 2).
 */
export function attachView(video) {
  const canvas = document.createElement('canvas');
  canvas.className = 'lut-canvas hide';
  canvas.setAttribute('aria-hidden', 'true');
  video.after(canvas);
  let gl = null; let prog = null; let texIn = null; let texOut = null; let want = null; let shown = null; let dead = false; let frameReq = 0; let rafReq = 0;

  function init() {
    if (gl) return true;
    try {
      gl = canvas.getContext('webgl2', { premultipliedAlpha: false, antialias: false });
      if (!gl) return false;
      prog = gl.createProgram();
      gl.attachShader(prog, compile(gl, gl.VERTEX_SHADER, VERT)); gl.attachShader(prog, compile(gl, gl.FRAGMENT_SHADER, FRAG));
      gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog) || 'link');
      gl.useProgram(prog);
      const buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
      const loc = gl.getAttribLocation(prog, 'aPos');
      gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      gl.uniform1i(gl.getUniformLocation(prog, 'uVideo'), 0); gl.uniform1i(gl.getUniformLocation(prog, 'uIn'), 1); gl.uniform1i(gl.getUniformLocation(prog, 'uOut'), 2);
      return true;
    } catch { gl = null; return false; }
  }

  function draw() {
    if (dead || !shown || !gl || video.readyState < 2 || !video.videoWidth) return;
    if (canvas.width !== video.videoWidth || canvas.height !== video.videoHeight) { canvas.width = video.videoWidth; canvas.height = video.videoHeight; }
    try {
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.activeTexture(gl.TEXTURE0);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    } catch { /* a frame that cannot be read (for example a link from another site): the plain video stays */ off(); }
  }

  function loop() {
    if (dead || !shown) return;
    draw();
    if (video.requestVideoFrameCallback) frameReq = video.requestVideoFrameCallback(loop);
    else rafReq = requestAnimationFrame(loop);
  }
  const redraw = () => draw();
  for (const ev of ['seeked', 'loadeddata', 'canplay', 'timeupdate']) video.addEventListener(ev, redraw);

  function off() {
    shown = null;
    canvas.classList.add('hide');
    video.classList.remove('lut-under');
    if (frameReq && video.cancelVideoFrameCallback) video.cancelVideoFrameCallback(frameReq);
    cancelAnimationFrame(rafReq);
    frameReq = 0; rafReq = 0;
  }

  return {
    get active() { return !!shown; },
    /** Returns true once the converted picture is showing. */
    async set(view) {
      const k = view && view.input ? `${view.input}|${view.range === 'pc' ? 'pc' : 'tv'}` : null;
      want = k;
      if (!k) { off(); return false; }
      if (shown === k) return true;
      let data;
      try { data = await loadTable(view.input, view.range); } catch { if (want === k) off(); return false; }
      if (dead || want !== k) return false;
      if (!init()) { off(); return false; }
      if (texIn) gl.deleteTexture(texIn);
      if (texOut) gl.deleteTexture(texOut);
      texIn = curveTexture(gl, 1, data.curveIn);
      texOut = curveTexture(gl, 2, data.curveOut);
      const m = data.matrix; // rows; GLSL wants columns
      gl.uniformMatrix3fv(gl.getUniformLocation(prog, 'uMatrix'), false, new Float32Array([m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]]));
      canvas.style.objectFit = getComputedStyle(video).objectFit || 'contain';
      const was = shown;
      shown = k;
      canvas.classList.remove('hide');
      video.classList.add('lut-under');
      if (!was) loop(); else draw();
      return true;
    },
    /** Keep the canvas fitted like the video (call when "fit / fill" changes). */
    refit() { canvas.style.objectFit = getComputedStyle(video).objectFit || 'contain'; },
    destroy() {
      dead = true; off();
      for (const ev of ['seeked', 'loadeddata', 'canplay', 'timeupdate']) video.removeEventListener(ev, redraw);
      canvas.remove();
      if (gl) { const lose = gl.getExtension('WEBGL_lose_context'); if (lose) lose.loseContext(); }
      gl = null;
    },
  };
}
