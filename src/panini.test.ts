import { describe, expect, it } from "vitest";
import {
  isPaniniIdentity,
  paniniEdgeStretch,
  paniniEdgeVerticalFovRad,
  paniniFromHorizontalFov,
  paniniFromSourceTangents,
  paniniMiddleVerticalFovRad,
  paniniOutputRay,
  paniniOutputToSourceNdc,
  paniniRayToOutputNdc,
  paniniSourceFootprint,
  paniniSourceToOutputNdc,
  type PaniniShape,
} from "./panini.js";

const degrees = (value: number): number => (value * Math.PI) / 180;
const toDegrees = (value: number): number => (value * 180) / Math.PI;
const shape = (distance: number, verticalCompensation = 0): PaniniShape => ({ distance, verticalCompensation });
const SHAPES = [0, 0.15, 0.3, 0.5, 1].flatMap(d => [0, 0.25, 1].map(s => shape(d, s)));

/** The 120° vertical slider on a 16:9 screen: 144° across. */
function wide(view: PaniniShape) {
  const tanY = Math.tan(degrees(60));
  return paniniFromSourceTangents(tanY * (16 / 9), tanY, view)!;
}

/**
 * The Godot screenspace_projection add-on's Panini, ported line for line from
 * its shader (panini_forward, panini_inverse_s, and the vertex stage's fill
 * zoom at fill = 1): the source UV, as NDC, that a screen NDC point reads.
 */
function godotSourceNdc(screen: [number, number], maxRect: [number, number], d: number, s: number): [number, number] | null {
  const lonMax = Math.atan(maxRect[0]);
  const xEdge = Math.abs(((d + 1) / (d + Math.cos(lonMax))) * Math.sin(lonMax));
  const zoom = d > 0 ? 1 / (xEdge / maxRect[0]) : 1;
  const projected = [(screen[0] / zoom) * maxRect[0], (screen[1] / zoom) * maxRect[1]];
  const dp1 = d + 1;
  const k = (projected[0] * projected[0]) / (dp1 * dp1);
  const disc = k * k * d * d - (k + 1) * (k * d * d - 1);
  if (disc <= 0) return null;
  const cLon = (-k * d + Math.sqrt(disc)) / (k + 1);
  const S = dp1 / (d + cLon);
  const lat = Math.atan2(projected[1], S), lon = Math.atan2(projected[0], S * cLon);
  const ray = [Math.cos(lat) * Math.sin(lon), Math.sin(lat), Math.cos(lat) * Math.cos(lon)];
  if (ray[2] > 0) {
    const q = (ray[0] / ray[2]) ** 2 / (dp1 * dp1);
    ray[1] *= 1 + s * (1 / Math.sqrt(1 + q) - 1);
  }
  return [ray[0] / ray[2] / maxRect[0], ray[1] / ray[2] / maxRect[1]];
}

/** The warp as the shaders write it, in float64. */
function shaderSourceNdc(x: number, y: number, view: ReturnType<typeof wide>): [number, number] {
  const d = view.distance, dp1 = d + 1;
  const p = [x * view.planeX, y * view.planeY];
  const k = (p[0] * p[0]) / (dp1 * dp1);
  const c = (Math.sqrt(1 + k * (1 - d * d)) - k * d) / (k + 1);
  const sc = (dp1 / (d + c)) * c;
  const t = p[0] / sc;
  const m = 1 + view.verticalCompensation * (1 / Math.sqrt(1 + (t * t) / (dp1 * dp1)) - 1);
  return [t / view.sourceTanX, (m * p[1]) / sc / view.sourceTanY];
}

describe("Panini projection", () => {
  it("is the rectilinear identity at d = 0 and s = 0", () => {
    const view = wide(shape(0));
    expect(isPaniniIdentity(view)).toBe(true);
    expect(view.centreMagnification).toBeCloseTo(1, 12);
    for (const [x, y] of [[0, 0], [1, 1], [-0.7, 0.3], [0.25, -1]]) {
      const [sx, sy] = paniniOutputToSourceNdc(x, y, view);
      expect(sx).toBeCloseTo(x, 12);
      expect(sy).toBeCloseTo(y, 12);
    }
  });

  it("has the standard Panini's constants at d = 1", () => {
    const view = paniniFromHorizontalFov(degrees(120), 16 / 9, shape(1))!;
    // u = 2·tan(λ/2) on the standard Panini plane.
    expect(view.planeX).toBeCloseTo(2 * Math.tan(degrees(30)), 12);
    expect(view.planeY).toBeCloseTo(view.planeX / (16 / 9), 12);
    expect(view.centreMagnification).toBeCloseTo(1.5, 12);
    // The d = 1 closed form the first prototype drew: source = output·(1 − k)/(1 − k·x²), k = u²/4.
    const k = (view.planeX * view.planeX) / 4;
    for (const [x, y] of [[0.3, 0.8], [-1, 1], [0.9, -0.2]]) {
      const [sx, sy] = paniniOutputToSourceNdc(x, y, view);
      expect(sx).toBeCloseTo((x * (1 - k)) / (1 - k * x * x), 12);
      expect(sy).toBeCloseTo((y * (1 - k)) / (1 - k * x * x), 12);
    }
  });

  it("matches the Godot add-on's shader at fill 1", () => {
    for (const view of SHAPES.map(wide)) {
      for (const [x, y] of [[0, 0], [0.5, 0.5], [1, 1], [-0.9, 0.2], [0.2, -1]]) {
        const ours = paniniOutputToSourceNdc(x, y, view);
        const godot = godotSourceNdc([x, y], [view.sourceTanX, view.sourceTanY], view.distance, view.verticalCompensation)!;
        expect(ours[0]).toBeCloseTo(godot[0], 10);
        expect(ours[1]).toBeCloseTo(godot[1], 10);
        const shader = shaderSourceNdc(x, y, view);
        expect(shader[0]).toBeCloseTo(ours[0], 12);
        expect(shader[1]).toBeCloseTo(ours[1], 12);
      }
    }
  });

  it("reads inside one rectilinear render for every shape, its side edges on the source's", () => {
    for (const view of SHAPES.map(wide)) {
      for (const [x, y] of [[1, 1], [-1, -1], [1, 0], [0, 1], [0.6, 0.95]]) {
        const [sx, sy] = paniniOutputToSourceNdc(x, y, view);
        expect(Math.abs(sx)).toBeLessThanOrEqual(1 + 1e-12);
        expect(Math.abs(sy)).toBeLessThanOrEqual(1 + 1e-12);
      }
      expect(paniniOutputToSourceNdc(1, 0, view)[0]).toBeCloseTo(1, 12);
      // Without compensation the corners are the source's corners.
      if (view.verticalCompensation === 0) expect(paniniOutputToSourceNdc(1, 1, view)[1]).toBeCloseTo(1, 12);
    }
  });

  it("inverts exactly, on and off screen", () => {
    for (const view of SHAPES.map(wide)) {
      for (const [x, y] of [[0, 0], [0.37, -0.81], [-1, 1], [1.3, 0.4], [-0.05, 2]]) {
        const [sx, sy] = paniniOutputToSourceNdc(x, y, view);
        const [ox, oy] = paniniSourceToOutputNdc(sx, sy, view)!;
        expect(ox).toBeCloseTo(x, 10);
        expect(oy).toBeCloseTo(y, 10);
        const ray = paniniOutputRay(x, y, view);
        const back = paniniRayToOutputNdc(ray[0] * 3, ray[1] * 3, ray[2] * 3, view)!;
        expect(back[0]).toBeCloseTo(x, 10);
        expect(back[1]).toBeCloseTo(y, 10);
      }
      expect(paniniRayToOutputNdc(0, 1, 0, view)).toBeNull();
    }
  });

  it("shows less top to bottom through the middle as d grows, and the same with compensation", () => {
    const middle = [0, 0.15, 0.3, 0.5, 1].map(d => toDegrees(paniniMiddleVerticalFovRad(wide(shape(d)))));
    expect(middle[0]).toBeCloseTo(120, 9);
    expect(middle[4]).toBeCloseTo(78.5, 1);
    for (let i = 1; i < middle.length; i++) expect(middle[i]).toBeLessThan(middle[i - 1]);
    expect(paniniMiddleVerticalFovRad(wide(shape(0.3, 0.5)))).toBeCloseTo(paniniMiddleVerticalFovRad(wide(shape(0.3))), 12);
    // At the side edges, the source's own coverage, less what compensation squeezes out.
    const edge = toDegrees(paniniEdgeVerticalFovRad(wide(shape(0.3))));
    expect(edge).toBeCloseTo(toDegrees(paniniEdgeVerticalFovRad(wide(shape(0)))), 9);
    expect(toDegrees(paniniEdgeVerticalFovRad(wide(shape(0.3, 0.5))))).toBeLessThan(edge);
  });

  it("gives the source's footprint as the warp's derivative", () => {
    const h = 1e-6;
    for (const view of SHAPES.map(wide)) {
      for (const x of [0, 0.4, 0.95]) {
        const footprint = paniniSourceFootprint(x, view);
        const alongX = (paniniOutputToSourceNdc(x + h, 0.3, view)[0] - paniniOutputToSourceNdc(x - h, 0.3, view)[0]) / (2 * h);
        const alongY = (paniniOutputToSourceNdc(x, 0.3 + h, view)[1] - paniniOutputToSourceNdc(x, 0.3 - h, view)[1]) / (2 * h);
        expect(footprint.alongX).toBeCloseTo(alongX, 5);
        expect(footprint.alongY).toBeCloseTo(alongY, 5);
      }
      expect(paniniSourceFootprint(0, view).alongX).toBeCloseTo(1 / view.centreMagnification, 12);
    }
  });

  it("stretches the side edges less as d grows, keeping shapes at d = 1", () => {
    const rect = paniniEdgeStretch(wide(shape(0)));
    const cos = 1 / Math.sqrt(1 + wide(shape(0)).sourceTanX ** 2);
    expect(rect.horizontal).toBeCloseTo(1 / (cos * cos), 9);
    expect(rect.vertical).toBeCloseTo(1 / cos, 9);
    expect(paniniEdgeStretch(wide(shape(1))).elongation).toBeCloseTo(1, 12);
    const stretches = [0, 0.15, 0.3, 0.5, 1].map(d => paniniEdgeStretch(wide(shape(d))).horizontal);
    for (let i = 1; i < stretches.length; i++) expect(stretches[i]).toBeLessThan(stretches[i - 1]);
    // The derivative it stands for: output NDC per radian of longitude at the edge, against the centre.
    const view = wide(shape(0.3));
    const at = (lambda: number) => paniniRayToOutputNdc(Math.sin(lambda), 0, Math.cos(lambda), view)![0];
    const edge = Math.atan(view.sourceTanX), h = 1e-6;
    expect(paniniEdgeStretch(view).horizontal).toBeCloseTo((at(edge + h) - at(edge - h)) / (at(h) - at(-h)), 5);
  });

  it("rejects views no rectilinear source can hold", () => {
    expect(paniniFromSourceTangents(0, 1)).toBeNull();
    expect(paniniFromSourceTangents(1, Number.POSITIVE_INFINITY)).toBeNull();
    expect(paniniFromHorizontalFov(degrees(180), 1)).toBeNull();
    expect(paniniFromSourceTangents(1, 1, shape(Number.NaN, 2))).toMatchObject({ distance: 0, verticalCompensation: 1 });
  });
});
