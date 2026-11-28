/**
 * The landing hero's 3D scene (ADR-0033): a helix of calendar-day tiles in vanilla WebGL2 — no
 * library, no new dependency. Gold tiles are completed days, dim ones the rest. A light follows
 * the pointer, the helix tilts towards it, the camera dollies with the scroll position and depth
 * fog fades the far side into the page canvas.
 *
 * Budget and fallbacks: the loop runs only while the canvas is on screen and the tab is visible;
 * DPR is capped; one still frame is drawn instead of a loop for reduced motion, for software
 * renderers (SwiftShader, llvmpipe) and when the first frames take longer than 50 ms. Colours
 * come from the design tokens at runtime (`--token-landing-*`), so themes apply and no raw colour
 * lives in code. The pure maths below is exported for unit tests.
 */

export type SceneMode = 'gl' | 'still';

export interface HeroGlOptions {
  /** Right-to-left page: mirror pointer tilt and rotation direction. */
  mirror: boolean;
  reducedMotion: boolean;
  onMode?: (mode: SceneMode) => void;
}

export interface HeroGlHandle {
  mode: () => SceneMode;
  stop: () => void;
}

export type Mat4 = Float32Array;

// ─── Pure maths (unit-tested) ───────────────────────────────────────────────────────────────

export function perspective(fovYRadians: number, aspect: number, near: number, far: number): Mat4 {
  const f = 1 / Math.tan(fovYRadians / 2);
  const nf = 1 / (near - far);
  // Column-major, as WebGL expects.
  // prettier-ignore
  return new Float32Array([
    f / aspect, 0, 0, 0,
    0, f, 0, 0,
    0, 0, (far + near) * nf, -1,
    0, 0, 2 * far * near * nf, 0,
  ]);
}

type Vec3 = readonly [number, number, number];

function sub(a: Vec3, b: Vec3): [number, number, number] {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}
function cross(a: Vec3, b: Vec3): [number, number, number] {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}
function normalize(v: Vec3): [number, number, number] {
  const length = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / length, v[1] / length, v[2] / length];
}
function dot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

export function lookAt(eye: Vec3, target: Vec3, up: Vec3 = [0, 1, 0]): Mat4 {
  const z = normalize(sub(eye, target));
  const x = normalize(cross(up, z));
  const y = cross(z, x);
  // prettier-ignore
  return new Float32Array([
    x[0], y[0], z[0], 0,
    x[1], y[1], z[1], 0,
    x[2], y[2], z[2], 0,
    -dot(x, eye), -dot(y, eye), -dot(z, eye), 1,
  ]);
}

/** Column-major `a × b`. */
export function multiply(a: Mat4, b: Mat4): Mat4 {
  const out = new Float32Array(16);
  for (let col = 0; col < 4; col++) {
    for (let row = 0; row < 4; row++) {
      let sum = 0;
      for (let k = 0; k < 4; k++) sum += (a[k * 4 + row] as number) * (b[col * 4 + k] as number);
      out[col * 4 + row] = sum;
    }
  }
  return out;
}

/** Applies a column-major matrix to a point (w = 1) and returns clip coordinates. */
export function transformPoint(m: Mat4, p: Vec3): [number, number, number, number] {
  const r = (i: number) =>
    (m[i] as number) * p[0] +
    (m[4 + i] as number) * p[1] +
    (m[8 + i] as number) * p[2] +
    (m[12 + i] as number);
  return [r(0), r(1), r(2), r(3)];
}

export interface HelixOptions {
  /** Tiles along the strand. */
  steps: number;
  /** Tiles across the ribbon (stacked vertically). */
  rows: number;
  radius: number;
  /** Height gained per step. */
  pitch: number;
  /** Angle per step, radians. */
  turn: number;
  seed: number;
}

/** Vertical distance between the rows of the ribbon. */
const ROW_GAP = 0.34;

export const DEFAULT_HELIX: HelixOptions = {
  steps: 132,
  rows: 3,
  radius: 3.1,
  pitch: 0.082,
  turn: (Math.PI * 2) / 26,
  seed: 1405,
};

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Per-tile instance data: `[angle, y, radius, state]` × count plus a seed per tile. `state` is
 * 1 for a completed day, 0.45 for partial progress and 0 otherwise; completed days grow more
 * frequent towards the top (the recent end), like a habit settling in. Deterministic.
 */
export function helixLayout(options: HelixOptions = DEFAULT_HELIX): {
  instances: Float32Array;
  seeds: Float32Array;
  count: number;
  height: number;
} {
  const count = options.steps * options.rows;
  const instances = new Float32Array(count * 4);
  const seeds = new Float32Array(count);
  const random = mulberry32(options.seed);
  const height = options.steps * options.pitch + (options.rows - 1) * ROW_GAP;
  let i = 0;
  for (let step = 0; step < options.steps; step++) {
    const progress = step / Math.max(1, options.steps - 1);
    for (let row = 0; row < options.rows; row++) {
      const r = random();
      const completedChance = 0.38 + progress * 0.42;
      const state = r < completedChance ? 1 : r < completedChance + 0.14 ? 0.45 : 0;
      instances[i * 4] = step * options.turn;
      instances[i * 4 + 1] = step * options.pitch + row * ROW_GAP - height / 2;
      instances[i * 4 + 2] = options.radius;
      instances[i * 4 + 3] = state;
      seeds[i] = random();
      i++;
    }
  }
  return { instances, seeds, count, height };
}

/** Pointer position → normalised `[-1, 1]` (x mirrored for RTL), clamped. */
export function pointerToNdc(
  clientX: number,
  clientY: number,
  width: number,
  height: number,
  mirror: boolean,
): [number, number] {
  const clamp = (v: number) => Math.max(-1, Math.min(1, v));
  const x = clamp((clientX / Math.max(1, width)) * 2 - 1);
  const y = clamp((clientY / Math.max(1, height)) * 2 - 1);
  return [mirror ? -x : x, y];
}

/** Tilt (radians) for a normalised pointer: small, so the helix leans rather than spins. */
export function tiltFor([x, y]: readonly [number, number]): { tiltX: number; tiltY: number } {
  return { tiltX: y * 0.16, tiltY: x * 0.3 };
}

/** How far the hero has scrolled out of view: 0 at the top, 1 once it has fully left. */
export function scrollProgress(scrollY: number, heroHeight: number): number {
  if (heroHeight <= 0) return 0;
  return Math.max(0, Math.min(1, scrollY / heroHeight));
}

/** The camera for a scroll progress: dollies in and drifts down the helix as the page scrolls. */
export function cameraFor(progress: number): { eye: Vec3; target: Vec3 } {
  const p = Math.max(0, Math.min(1, progress));
  return { eye: [0, 0.6 - p * 1.8, 14.2 - p * 2.8], target: [0, -0.2 - p * 1.4, 0] };
}

/** Exponential smoothing that is frame-rate independent. */
export function damp(current: number, target: number, lambda: number, dtSeconds: number): number {
  return current + (target - current) * (1 - Math.exp(-lambda * dtSeconds));
}

/** `#rrggbb` (as the tokens are written) → linear-ish 0..1 RGB for the shader. */
export function parseHexColor(value: string): [number, number, number] | null {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(value.trim());
  if (!match) return null;
  return [1, 2, 3].map((i) => Number.parseInt(match[i] as string, 16) / 255) as [
    number,
    number,
    number,
  ];
}

/** Software rasterisers draw a 3D frame at ~1 fps: render one still frame there instead. */
export function isSoftwareRenderer(renderer: string | null | undefined): boolean {
  return !!renderer && /swiftshader|llvmpipe|softpipe|software|basic render/i.test(renderer);
}

/** The median of the measured frame times, in ms; above 50 ms the loop gives way to a still. */
export const SLOW_FRAME_MS = 50;
export function isTooSlow(frameTimesMs: readonly number[]): boolean {
  if (frameTimesMs.length === 0) return false;
  const sorted = [...frameTimesMs].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)] as number;
  return median > SLOW_FRAME_MS;
}

// ─── WebGL ──────────────────────────────────────────────────────────────────────────────────

const VERTEX = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPos;
layout(location = 1) in vec3 aNormal;
layout(location = 2) in vec4 aInst;
layout(location = 3) in float aSeed;
uniform mat4 uProj;
uniform mat4 uView;
uniform float uTime;
uniform float uRot;
uniform float uTiltX;
uniform float uTiltY;
uniform float uMirror;
out vec3 vNormal;
out vec3 vWorld;
out float vState;
out float vDepth;
out float vSeed;
mat3 rotY(float a) { float c = cos(a), s = sin(a); return mat3(c, 0.0, -s, 0.0, 1.0, 0.0, s, 0.0, c); }
mat3 rotX(float a) { float c = cos(a), s = sin(a); return mat3(1.0, 0.0, 0.0, 0.0, c, s, 0.0, -s, c); }
mat3 rotZ(float a) { float c = cos(a), s = sin(a); return mat3(c, s, 0.0, -s, c, 0.0, 0.0, 0.0, 1.0); }
void main() {
  float angle = aInst.x * uMirror + uRot;
  vec3 local = aPos * vec3(0.3, 0.13, 0.05);
  float lift = (0.04 + 0.08 * aInst.w) * (0.5 + 0.5 * sin(uTime * 0.8 + aSeed * 6.2831));
  mat3 r = rotY(angle);
  vec3 p = r * (local + vec3(0.0, 0.0, aInst.z + lift)) + vec3(0.0, aInst.y, 0.0);
  // The helix leans (towards the text side, mirrored in RTL) and is seen slightly from above,
  // so its spiral reads as a ribbon rather than a wall.
  mat3 t = rotX(uTiltX + 0.2) * rotY(uTiltY) * rotZ(-0.3 * uMirror);
  p = t * p;
  vec4 view = uView * vec4(p, 1.0);
  vNormal = t * (r * aNormal);
  vWorld = p;
  vState = aInst.w;
  vDepth = -view.z;
  vSeed = aSeed;
  gl_Position = uProj * view;
}`;

const FRAGMENT = `#version 300 es
precision highp float;
in vec3 vNormal;
in vec3 vWorld;
in float vState;
in float vDepth;
in float vSeed;
uniform vec3 uLight;
uniform vec3 uEye;
uniform vec3 uGold;
uniform vec3 uGoldBright;
uniform vec3 uBase;
uniform vec3 uFogColor;
uniform float uFogNear;
uniform float uFogFar;
uniform float uTime;
out vec4 outColor;
void main() {
  vec3 n = normalize(vNormal);
  vec3 toLight = uLight - vWorld;
  float dist = length(toLight);
  vec3 l = toLight / max(dist, 1e-3);
  vec3 v = normalize(uEye - vWorld);
  float diffuse = max(dot(n, l), 0.0);
  float rim = pow(1.0 - clamp(dot(n, v), 0.0, 1.0), 3.0);
  vec3 h = normalize(l + v);
  float spec = pow(max(dot(n, h), 0.0), 40.0);
  float att = 1.0 / (1.0 + 0.035 * dist * dist);
  vec3 albedo = mix(uBase, uGold, vState);
  vec3 color = albedo * (0.16 + 0.9 * diffuse * att);
  color += mix(albedo, uGoldBright, 0.5) * spec * att * (0.2 + 0.4 * vState);
  color += uGold * rim * 0.14;
  color += uGold * vState * 0.1 * (0.7 + 0.3 * sin(uTime * 1.2 + vSeed * 6.2831));
  float fog = smoothstep(uFogNear, uFogFar, vDepth);
  color = mix(color, uFogColor, fog);
  outColor = vec4(clamp(color, 0.0, 1.0), 1.0);
}`;

/** A unit box: 36 vertices, `[x, y, z, nx, ny, nz]`. */
function boxGeometry(): Float32Array {
  const faces: [Vec3, Vec3, Vec3][] = [
    [
      [0, 0, 1],
      [1, 0, 0],
      [0, 1, 0],
    ],
    [
      [0, 0, -1],
      [-1, 0, 0],
      [0, 1, 0],
    ],
    [
      [1, 0, 0],
      [0, 0, -1],
      [0, 1, 0],
    ],
    [
      [-1, 0, 0],
      [0, 0, 1],
      [0, 1, 0],
    ],
    [
      [0, 1, 0],
      [1, 0, 0],
      [0, 0, -1],
    ],
    [
      [0, -1, 0],
      [1, 0, 0],
      [0, 0, 1],
    ],
  ];
  const data: number[] = [];
  for (const [n, u, v] of faces) {
    const corner = (su: number, sv: number) => [
      n[0] + u[0] * su + v[0] * sv,
      n[1] + u[1] * su + v[1] * sv,
      n[2] + u[2] * su + v[2] * sv,
      ...n,
    ];
    const a = corner(-1, -1),
      b = corner(1, -1),
      c = corner(1, 1),
      d = corner(-1, 1);
    data.push(...a, ...b, ...c, ...a, ...c, ...d);
  }
  return new Float32Array(data);
}

function compile(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

function readPalette(
  element: Element,
): Record<'gold' | 'goldBright' | 'base' | 'fog', [number, number, number]> {
  const style = getComputedStyle(element);
  const read = (name: string, fallback: [number, number, number]) =>
    parseHexColor(style.getPropertyValue(name)) ?? fallback;
  return {
    gold: read('--token-landing-gold', [0.85, 0.67, 0.32]),
    goldBright: read('--token-landing-gold-bright', [0.91, 0.74, 0.41]),
    base: read('--token-landing-surface-3', [0.1, 0.1, 0.09]),
    fog: read('--token-landing-canvas', [0.035, 0.04, 0.035]),
  };
}

/**
 * Starts the scene on `canvas`. Returns `null` when WebGL2 is unavailable or the shaders do not
 * compile — the caller keeps its CSS fallback then.
 */
export function startHeroGl(
  canvas: HTMLCanvasElement,
  options: HeroGlOptions,
): HeroGlHandle | null {
  let gl: WebGL2RenderingContext | null = null;
  try {
    gl = canvas.getContext('webgl2', {
      antialias: true,
      alpha: true,
      premultipliedAlpha: true,
      powerPreference: 'low-power',
      depth: true,
    });
  } catch {
    gl = null;
  }
  if (!gl) return null;

  const vs = compile(gl, gl.VERTEX_SHADER, VERTEX);
  const fs = compile(gl, gl.FRAGMENT_SHADER, FRAGMENT);
  const program = gl.createProgram();
  if (!vs || !fs || !program) return null;
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;

  const debug = gl.getExtension('WEBGL_debug_renderer_info');
  const renderer = debug ? (gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) as string) : null;

  const geometry = boxGeometry();
  const layout = helixLayout();
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  const geometryBuffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, geometryBuffer);
  gl.bufferData(gl.ARRAY_BUFFER, geometry, gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0);
  gl.enableVertexAttribArray(1);
  gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 24, 12);
  const instanceBuffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, instanceBuffer);
  gl.bufferData(gl.ARRAY_BUFFER, layout.instances, gl.STATIC_DRAW);
  gl.enableVertexAttribArray(2);
  gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 16, 0);
  gl.vertexAttribDivisor(2, 1);
  const seedBuffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, seedBuffer);
  gl.bufferData(gl.ARRAY_BUFFER, layout.seeds, gl.STATIC_DRAW);
  gl.enableVertexAttribArray(3);
  gl.vertexAttribPointer(3, 1, gl.FLOAT, false, 4, 0);
  gl.vertexAttribDivisor(3, 1);
  gl.bindVertexArray(null);

  const u = (name: string) => gl.getUniformLocation(program, name);
  const uniforms = {
    proj: u('uProj'),
    view: u('uView'),
    time: u('uTime'),
    rot: u('uRot'),
    tiltX: u('uTiltX'),
    tiltY: u('uTiltY'),
    mirror: u('uMirror'),
    light: u('uLight'),
    eye: u('uEye'),
    gold: u('uGold'),
    goldBright: u('uGoldBright'),
    base: u('uBase'),
    fogColor: u('uFogColor'),
    fogNear: u('uFogNear'),
    fogFar: u('uFogFar'),
  };

  let palette = readPalette(canvas);
  let mode: SceneMode = options.reducedMotion || isSoftwareRenderer(renderer) ? 'still' : 'gl';
  let running = false;
  let visible = true;
  let frame = 0;
  let last = 0;
  let elapsed = 0;
  const frameTimes: number[] = [];
  const pointer = { x: 0, y: 0, tx: 0, ty: 0 };
  const scroll = { value: 0, target: 0 };
  const mirror = options.mirror ? -1 : 1;

  function resize(): boolean {
    const dpr = Math.min(window.devicePixelRatio || 1, 1.75);
    const width = Math.max(1, Math.round(canvas.clientWidth * dpr));
    const height = Math.max(1, Math.round(canvas.clientHeight * dpr));
    if (canvas.width === width && canvas.height === height) return false;
    canvas.width = width;
    canvas.height = height;
    return true;
  }

  function draw(time: number) {
    if (!gl) return;
    resize();
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    gl.enable(gl.CULL_FACE);
    gl.useProgram(program);
    const aspect = canvas.width / canvas.height;
    // Narrow canvases (phones) get a wider lens so the helix still fits.
    const fov = aspect < 0.8 ? 0.82 : 0.58;
    const camera = cameraFor(scroll.value);
    const { tiltX, tiltY } = tiltFor([pointer.x, pointer.y]);
    gl.uniformMatrix4fv(uniforms.proj, false, perspective(fov, aspect, 1, 40));
    gl.uniformMatrix4fv(uniforms.view, false, lookAt(camera.eye, camera.target));
    gl.uniform1f(uniforms.time, time);
    gl.uniform1f(uniforms.rot, (time * 0.11 + scroll.value * 1.4) * mirror);
    gl.uniform1f(uniforms.tiltX, tiltX);
    gl.uniform1f(uniforms.tiltY, tiltY);
    gl.uniform1f(uniforms.mirror, mirror);
    // The light follows the pointer on screen (pointer.x is mirrored for RTL tilt; undo that).
    gl.uniform3f(uniforms.light, pointer.x * 6 * mirror, 1.4 - pointer.y * 4, 6.5);
    gl.uniform3f(uniforms.eye, camera.eye[0], camera.eye[1], camera.eye[2]);
    gl.uniform3fv(uniforms.gold, palette.gold);
    gl.uniform3fv(uniforms.goldBright, palette.goldBright);
    gl.uniform3fv(uniforms.base, palette.base);
    gl.uniform3fv(uniforms.fogColor, palette.fog);
    gl.uniform1f(uniforms.fogNear, 11);
    gl.uniform1f(uniforms.fogFar, 18);
    gl.bindVertexArray(vao);
    gl.drawArraysInstanced(gl.TRIANGLES, 0, 36, layout.count);
    gl.bindVertexArray(null);
  }

  /** The still frame: a fixed moment, pointer centred, current scroll. */
  function drawStill() {
    pointer.x = pointer.tx = 0;
    pointer.y = pointer.ty = 0;
    draw(2.4);
  }

  function setMode(next: SceneMode) {
    mode = next;
    options.onMode?.(next);
  }

  function tick(now: number) {
    frame = 0;
    if (!running) return;
    const dt = last ? Math.min(0.1, (now - last) / 1000) : 1 / 60;
    if (last) {
      frameTimes.push(now - last);
      // Measure frames 6..35, then decide once whether this device keeps up.
      if (frameTimes.length === 35) {
        if (isTooSlow(frameTimes.slice(5))) {
          running = false;
          setMode('still');
          drawStill();
          return;
        }
      }
    }
    last = now;
    elapsed += dt;
    pointer.x = damp(pointer.x, pointer.tx, 4, dt);
    pointer.y = damp(pointer.y, pointer.ty, 4, dt);
    scroll.value = damp(scroll.value, scroll.target, 6, dt);
    draw(elapsed + 2.4);
    frame = requestAnimationFrame(tick);
  }

  function updateLoop() {
    const shouldRun = mode === 'gl' && visible && !document.hidden;
    if (shouldRun && !running) {
      running = true;
      last = 0;
      frame = requestAnimationFrame(tick);
    } else if (!shouldRun && running) {
      running = false;
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
    }
  }

  const hero = canvas.closest('[data-hero]') as HTMLElement | null;
  function onPointer(event: PointerEvent) {
    const [x, y] = pointerToNdc(
      event.clientX,
      event.clientY,
      window.innerWidth,
      window.innerHeight,
      options.mirror,
    );
    pointer.tx = x;
    pointer.ty = y;
  }
  function onScroll() {
    scroll.target = scrollProgress(window.scrollY, hero?.offsetHeight ?? window.innerHeight);
    if (mode === 'still') {
      scroll.value = scroll.target;
    }
  }
  function onVisibility() {
    updateLoop();
  }
  function onThemeChange() {
    palette = readPalette(canvas);
    if (mode === 'still') drawStill();
  }
  function onResize() {
    if (mode === 'still' && resize()) drawStill();
  }

  const io =
    typeof IntersectionObserver === 'function'
      ? new IntersectionObserver((entries) => {
          visible = entries.some((e) => e.isIntersecting);
          updateLoop();
        })
      : null;
  io?.observe(canvas);
  const themeObserver = new MutationObserver(onThemeChange);
  themeObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme'],
  });
  const colorScheme = window.matchMedia?.('(prefers-color-scheme: light)');
  colorScheme?.addEventListener?.('change', onThemeChange);
  const resizeObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(onResize) : null;
  resizeObserver?.observe(canvas);
  function onContextLost(event: Event) {
    event.preventDefault();
    running = false;
    if (frame) cancelAnimationFrame(frame);
    canvas.dataset.lost = 'true';
  }
  canvas.addEventListener('webglcontextlost', onContextLost);

  onScroll();
  if (mode === 'gl') {
    window.addEventListener('pointermove', onPointer, { passive: true });
    window.addEventListener('scroll', onScroll, { passive: true });
    document.addEventListener('visibilitychange', onVisibility);
    draw(2.4);
    updateLoop();
  } else {
    drawStill();
  }
  setMode(mode);

  return {
    mode: () => mode,
    stop() {
      running = false;
      if (frame) cancelAnimationFrame(frame);
      window.removeEventListener('pointermove', onPointer);
      window.removeEventListener('scroll', onScroll);
      document.removeEventListener('visibilitychange', onVisibility);
      colorScheme?.removeEventListener?.('change', onThemeChange);
      canvas.removeEventListener('webglcontextlost', onContextLost);
      io?.disconnect();
      themeObserver.disconnect();
      resizeObserver?.disconnect();
    },
  };
}
