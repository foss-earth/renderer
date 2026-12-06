/**
 * General Panini over a tight rectilinear source, as plain numbers: no engine,
 * so the warp pass, pointer rays and world-to-screen projection share one
 * definition.
 *
 * A camera-local ray (+z ahead) at longitude λ (atan2(x, z)) and with tangent
 * elevation e = y / √(x² + z²) is shown on the Panini plane at
 *   u = S·sin λ,  v = S·e / m,  with S = (d + 1) / (d + cos λ)
 * (Sharpless, Postle and German, "Pannini: a new projection for rendering wide
 * angle perspective images", 2010). d = 0 is rectilinear and d = 1 is the
 * standard Panini. m is the vertical compensation of the Godot
 * screenspace_projection add-on (`panini_s`):
 *   m = 1 + s·(1/√(1 + tan²λ / (d + 1)²) − 1),
 * 1 down the middle and shrinking toward the sides, so horizontal lines above
 * and below the middle bow less; s = 0 leaves the projection as it is.
 *
 * The output holds the source's horizontal coverage: its side edges show the
 * source's side edges. With source tangent half-extents (Tx, Ty) and the same
 * aspect, the plane spans u ∈ ±U, v ∈ ±V with U = S·sin λ at tan λ = Tx and
 * V = U·Ty/Tx. Every output point then reads inside the source for any d in
 * [0, 1] and s in [0, 1]: an output corner reads the source corner scaled by m
 * vertically, so one rectilinear render at the existing resolution holds the
 * whole Panini view. The middle is magnified by Tx / U, and the vertical
 * coverage through the middle is 2·atan(V).
 */

/** The two numbers that choose a Panini view; both 0 is rectilinear. */
export interface PaniniShape {
  /** Sharpless's d, 0 to 1: 0 is rectilinear, 1 the standard Panini. */
  distance: number;
  /** Godot's `panini_s`, 0 to 1: how far off-centre rays are squeezed vertically toward the sides. */
  verticalCompensation: number;
}

/** The constants of one Panini view. */
export interface PaniniProjection extends PaniniShape {
  /** Output half-width on the Panini plane, U. */
  planeX: number;
  /** Output half-height on the Panini plane, V = U·Ty/Tx. */
  planeY: number;
  /** The tight rectilinear source's horizontal tangent half-extent, tan(H/2). */
  sourceTanX: number;
  /** The tight rectilinear source's vertical tangent half-extent. */
  sourceTanY: number;
  /** Tx / U: how much the middle of the source is enlarged, 1 for rectilinear. */
  centreMagnification: number;
}

export const RECTILINEAR_SHAPE: PaniniShape = Object.freeze({ distance: 0, verticalCompensation: 0 });
export const STANDARD_PANINI_SHAPE: PaniniShape = Object.freeze({ distance: 1, verticalCompensation: 0 });

/** Below 180°: at 180° the edge ray lies in the image plane and no rectilinear source can hold it. */
export const PANINI_MAX_HORIZONTAL_FOV_RAD = (170 * Math.PI) / 180;

const clamp01 = (value: number): number => (Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0);

/** The shape with both numbers inside 0…1; anything not a finite number counts as 0. */
export function clampPaniniShape(shape: Partial<PaniniShape> | null | undefined): PaniniShape {
  return { distance: clamp01(shape?.distance ?? 0), verticalCompensation: clamp01(shape?.verticalCompensation ?? 0) };
}

/** Whether the shape changes the picture at all: no pass is needed when it does not. */
export function isPaniniIdentity(shape: PaniniShape): boolean {
  return !(shape.distance > 0) && !(shape.verticalCompensation > 0);
}

/** S = (d + 1)/(d + cos λ) · sin λ written from tan λ = t, stable at t = 0. */
function planeOfTangent(t: number, d: number): number {
  const c = 1 / Math.sqrt(1 + t * t);
  return ((d + 1) * t * c) / (d + c);
}

/** m for a ray of horizontal tangent t. */
function compensation(t: number, d: number, s: number): number {
  if (!(s > 0)) return 1;
  const q = (t * t) / ((d + 1) * (d + 1));
  return 1 + s * (1 / Math.sqrt(1 + q) - 1);
}

/**
 * The Panini view whose tight source is a rectilinear camera with these
 * tangent half-extents, as a projection matrix gives them (1/m00, 1/m11).
 * Null when they are not positive and finite.
 */
export function paniniFromSourceTangents(sourceTanX: number, sourceTanY: number, shape: PaniniShape = STANDARD_PANINI_SHAPE): PaniniProjection | null {
  if (!(sourceTanX > 0) || !(sourceTanY > 0) || !Number.isFinite(sourceTanX) || !Number.isFinite(sourceTanY)) return null;
  const { distance, verticalCompensation } = clampPaniniShape(shape);
  const planeX = planeOfTangent(sourceTanX, distance);
  const planeY = (planeX * sourceTanY) / sourceTanX;
  return { distance, verticalCompensation, planeX, planeY, sourceTanX, sourceTanY, centreMagnification: sourceTanX / planeX };
}

/** The Panini view of horizontal field of view `horizontalFovRad` on an output of aspect `aspect` (width / height). */
export function paniniFromHorizontalFov(horizontalFovRad: number, aspect: number, shape: PaniniShape = STANDARD_PANINI_SHAPE): PaniniProjection | null {
  if (!(horizontalFovRad > 0) || !(horizontalFovRad <= PANINI_MAX_HORIZONTAL_FOV_RAD) || !(aspect > 0) || !Number.isFinite(aspect)) return null;
  const sourceTanX = Math.tan(horizontalFovRad / 2);
  return paniniFromSourceTangents(sourceTanX, sourceTanX / aspect, shape);
}

/**
 * The longitude of a plane point: cos λ and sin λ from u (Sharpless's inverse).
 * k = u²/(d+1)², cos λ = (−k·d + √(1 + k·(1 − d²)))/(k + 1).
 */
function longitudeOfPlane(u: number, d: number): { cos: number; sin: number; scale: number } {
  const k = (u * u) / ((d + 1) * (d + 1));
  const cos = (-k * d + Math.sqrt(1 + k * (1 - d * d))) / (k + 1);
  const scale = (d + 1) / (d + cos);
  return { cos, sin: u / scale, scale };
}

/** The camera-local ray (+z ahead) an output NDC point sees, unnormalized, with unit horizontal length. */
export function paniniOutputRay(x: number, y: number, projection: PaniniProjection): [number, number, number] {
  const { distance: d, verticalCompensation: s } = projection;
  const { cos, sin, scale } = longitudeOfPlane(x * projection.planeX, d);
  const tangent = sin / cos;
  const elevation = (compensation(tangent, d, s) * y * projection.planeY) / scale;
  return [sin, elevation, cos];
}

/**
 * The inverse warp: the source NDC that an output NDC shows. This is what the
 * pass samples; a pointer at the output point looks along the source ray there.
 */
export function paniniOutputToSourceNdc(x: number, y: number, projection: PaniniProjection): [number, number] {
  const [rx, ry, rz] = paniniOutputRay(x, y, projection);
  return [rx / rz / projection.sourceTanX, ry / rz / projection.sourceTanY];
}

/**
 * The output NDC point that shows a camera-local direction (+z ahead), or null
 * for one the projection cannot show (at or past the side where d + cos λ ≤ 0).
 */
export function paniniRayToOutputNdc(rx: number, ry: number, rz: number, projection: PaniniProjection): [number, number] | null {
  const { distance: d, verticalCompensation: s } = projection;
  const horizontal = Math.hypot(rx, rz);
  if (!(horizontal > 0) || !(projection.planeX > 0) || !(projection.planeY > 0)) return null;
  const cos = rz / horizontal, sin = rx / horizontal;
  if (!(d + cos > 0)) return null;
  const scale = (d + 1) / (d + cos);
  // Past 90° the tangent grows without bound; m tends to 1 − s there.
  const m = cos > 0 ? compensation(sin / cos, d, s) : 1 - s;
  if (!(m > 0)) return null;
  return [(scale * sin) / projection.planeX, (scale * (ry / horizontal)) / m / projection.planeY];
}

/** The forward warp: where a source NDC point is shown. Exact inverse of `paniniOutputToSourceNdc`, including points off screen. */
export function paniniSourceToOutputNdc(sx: number, sy: number, projection: PaniniProjection): [number, number] | null {
  return paniniRayToOutputNdc(sx * projection.sourceTanX, sy * projection.sourceTanY, 1, projection);
}

/**
 * Source pixels per output pixel at an output NDC point, along x and y, for a
 * source and output of the same pixel size: below 1 where the source is
 * enlarged (the middle, by 1/centreMagnification), above 1 where it is shrunk.
 */
export function paniniSourceFootprint(x: number, projection: PaniniProjection): { alongX: number; alongY: number } {
  const { distance: d, verticalCompensation: s } = projection;
  const { cos } = longitudeOfPlane(x * projection.planeX, d);
  const tangent = Math.sqrt(Math.max(0, 1 - cos * cos)) / cos;
  const alongX = ((d + cos) * (d + cos)) / (cos * cos * (d + 1) * (1 + d * cos)) / projection.centreMagnification;
  const alongY = (compensation(tangent, d, s) * (d + cos)) / ((d + 1) * cos) / projection.centreMagnification;
  return { alongX, alongY };
}

/** The angle shown top to bottom down the middle of the output, in radians. */
export function paniniMiddleVerticalFovRad(projection: PaniniProjection): number {
  return 2 * Math.atan(projection.planeY);
}

/** The angle shown top to bottom down a side edge of the output, in radians: the source's there, less the compensation. */
export function paniniEdgeVerticalFovRad(projection: PaniniProjection): number {
  const [, elevation] = paniniOutputRay(1, 1, projection);
  return 2 * Math.atan(elevation);
}

/**
 * How a small object on the horizon line at a side edge is drawn, against one
 * at the centre: `horizontal` and `vertical` are its width and height there
 * relative to the centre, which are also how much faster than the centre
 * things cross the edge as the view turns or tilts; `elongation` is
 * horizontal / vertical (1 keeps shapes, rectilinear at 144° is about 3.2).
 */
export function paniniEdgeStretch(projection: PaniniProjection): { horizontal: number; vertical: number; elongation: number } {
  const { distance: d, verticalCompensation: s } = projection;
  const cos = 1 / Math.sqrt(1 + projection.sourceTanX * projection.sourceTanX);
  const horizontal = ((d + 1) * (1 + d * cos)) / ((d + cos) * (d + cos));
  const vertical = (d + 1) / (d + cos) / compensation(projection.sourceTanX, d, s);
  return { horizontal, vertical, elongation: horizontal / vertical };
}
