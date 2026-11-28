import { describe, expect, it } from 'vitest';
import {
  DEFAULT_HELIX,
  SLOW_FRAME_MS,
  cameraFor,
  damp,
  helixLayout,
  isSoftwareRenderer,
  isTooSlow,
  lookAt,
  multiply,
  parseHexColor,
  perspective,
  pointerToNdc,
  scrollProgress,
  tiltFor,
  transformPoint,
} from './hero-gl';

const IDENTITY = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

describe('matrices (column-major, as WebGL expects)', () => {
  it('perspective: focal length, aspect and the near/far planes', () => {
    const m = perspective(Math.PI / 2, 2, 1, 10);
    expect(m[0]).toBeCloseTo(0.5);
    expect(m[5]).toBeCloseTo(1);
    expect(m[11]).toBe(-1);
    // A point on the near plane maps to NDC z = -1, on the far plane to +1.
    const near = transformPoint(m, [0, 0, -1]);
    const far = transformPoint(m, [0, 0, -10]);
    expect(near[2] / near[3]).toBeCloseTo(-1);
    expect(far[2] / far[3]).toBeCloseTo(1);
  });

  it('lookAt: the eye goes to the origin and the target lies straight ahead (-z)', () => {
    const view = lookAt([0, 2, 10], [0, 2, 0]);
    const eye = transformPoint(view, [0, 2, 10]);
    expect(eye[0]).toBeCloseTo(0);
    expect(eye[1]).toBeCloseTo(0);
    expect(eye[2]).toBeCloseTo(0);
    const target = transformPoint(view, [0, 2, 0]);
    expect(target[0]).toBeCloseTo(0);
    expect(target[1]).toBeCloseTo(0);
    expect(target[2]).toBeCloseTo(-10);
  });

  it('multiply: identity is neutral and the camera target projects to the screen centre', () => {
    const p = perspective(0.6, 1.5, 1, 40);
    expect(Array.from(multiply(IDENTITY, p))).toEqual(Array.from(p));
    const { eye, target } = cameraFor(0.3);
    const clip = transformPoint(multiply(p, lookAt(eye, target)), target);
    expect(clip[0] / clip[3]).toBeCloseTo(0);
    expect(clip[1] / clip[3]).toBeCloseTo(0);
  });
});

describe('helixLayout', () => {
  it('is deterministic and sized steps × rows', () => {
    const a = helixLayout();
    const b = helixLayout();
    expect(a.count).toBe(DEFAULT_HELIX.steps * DEFAULT_HELIX.rows);
    expect(a.instances).toHaveLength(a.count * 4);
    expect(a.seeds).toHaveLength(a.count);
    expect(Array.from(a.instances)).toEqual(Array.from(b.instances));
  });

  it('keeps every tile on the radius, centred vertically, with valid states', () => {
    const { instances, count, height } = helixLayout();
    let minY = Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < count; i++) {
      const y = instances[i * 4 + 1] as number;
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
      expect(instances[i * 4 + 2]).toBeCloseTo(DEFAULT_HELIX.radius);
      expect([0, 0.45, 1]).toContain(Number((instances[i * 4 + 3] as number).toFixed(2)));
    }
    expect(minY).toBeCloseTo(-height / 2);
    expect(maxY).toBeLessThanOrEqual(height / 2);
  });

  it('completes more days towards the recent end (top) of the helix', () => {
    const { instances, count } = helixLayout();
    const half = Math.floor(count / 2);
    const completed = (from: number, to: number) => {
      let n = 0;
      for (let i = from; i < to; i++) if (instances[i * 4 + 3] === 1) n++;
      return n;
    };
    expect(completed(half, count)).toBeGreaterThan(completed(0, half));
  });

  it('changes with the seed', () => {
    const other = helixLayout({ ...DEFAULT_HELIX, seed: 7 });
    expect(Array.from(other.instances)).not.toEqual(Array.from(helixLayout().instances));
  });
});

describe('pointer, tilt and scroll', () => {
  it('normalises the pointer to [-1, 1] and mirrors x for RTL', () => {
    expect(pointerToNdc(0, 0, 200, 100, false)).toEqual([-1, -1]);
    expect(pointerToNdc(200, 100, 200, 100, false)).toEqual([1, 1]);
    expect(pointerToNdc(150, 50, 200, 100, false)).toEqual([0.5, 0]);
    expect(pointerToNdc(150, 50, 200, 100, true)).toEqual([-0.5, 0]);
    expect(pointerToNdc(-500, 900, 200, 100, false)).toEqual([-1, 1]);
    expect(pointerToNdc(10, 10, 0, 0, false).every(Number.isFinite)).toBe(true);
  });

  it('tilts gently (never more than ~17°)', () => {
    const { tiltX, tiltY } = tiltFor([1, 1]);
    expect(Math.abs(tiltX)).toBeLessThan(0.3);
    expect(Math.abs(tiltY)).toBeLessThan(0.31);
    expect(tiltFor([0, 0])).toEqual({ tiltX: 0, tiltY: 0 });
  });

  it('scroll progress is clamped to [0, 1]', () => {
    expect(scrollProgress(0, 800)).toBe(0);
    expect(scrollProgress(400, 800)).toBe(0.5);
    expect(scrollProgress(5000, 800)).toBe(1);
    expect(scrollProgress(-20, 800)).toBe(0);
    expect(scrollProgress(100, 0)).toBe(0);
  });

  it('the camera dollies in and drifts down as the page scrolls', () => {
    const top = cameraFor(0);
    const down = cameraFor(1);
    expect(down.eye[2]).toBeLessThan(top.eye[2]);
    expect(down.eye[1]).toBeLessThan(top.eye[1]);
    expect(cameraFor(2)).toEqual(down);
  });

  it('damp moves towards the target independently of the frame rate', () => {
    expect(damp(0, 1, 4, 0)).toBe(0);
    const oneStep = damp(0, 1, 4, 0.1);
    const twoSteps = damp(damp(0, 1, 4, 0.05), 1, 4, 0.05);
    expect(oneStep).toBeCloseTo(twoSteps, 10);
    expect(damp(0, 1, 4, 100)).toBeCloseTo(1);
  });
});

describe('colours and fallbacks', () => {
  it('parses the #rrggbb tokens and rejects anything else', () => {
    expect(parseHexColor('#ff0080')).toEqual([1, 0, 128 / 255]);
    expect(parseHexColor('  #FFFFFF ')).toEqual([1, 1, 1]);
    expect(parseHexColor('')).toBeNull();
    expect(parseHexColor('red')).toBeNull();
    expect(parseHexColor('#fff')).toBeNull();
  });

  it('recognises software renderers', () => {
    expect(
      isSoftwareRenderer('ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device), SwiftShader driver)'),
    ).toBe(true);
    expect(isSoftwareRenderer('llvmpipe (LLVM 15.0.7, 256 bits)')).toBe(true);
    expect(isSoftwareRenderer('Microsoft Basic Render Driver')).toBe(true);
    expect(
      isSoftwareRenderer('ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)'),
    ).toBe(false);
    expect(isSoftwareRenderer(null)).toBe(false);
  });

  it('gives way to a still frame when the median frame takes longer than 50 ms', () => {
    expect(SLOW_FRAME_MS).toBe(50);
    expect(isTooSlow([])).toBe(false);
    expect(isTooSlow([16, 17, 16, 120, 18])).toBe(false);
    expect(isTooSlow([60, 70, 16, 80, 90])).toBe(true);
  });
});
