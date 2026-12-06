import {
  Constants,
  Vector3,
  MaterialDefines,
  MaterialPluginBase,
  RegisterMaterialPlugin,
  ShaderLanguage,
  type Camera,
  type Material,
  type Scene,
  type Sprite,
  type UniformBuffer,
} from "@babylonjs/core";
import { isPaniniIdentity, paniniOutputToSourceNdc, paniniSourceToOutputNdc, type PaniniProjection, type PaniniShape } from "../panini.js";
import { paniniProjectionForCamera, paniniWarpProjection } from "./paniniPostProcess.js";

/**
 * Panini drawn directly: one step at the end of the vertex stage moves each
 * vertex from where the camera's rectilinear projection puts it to where the
 * Panini view shows its ray, with the same numbers as `panini.ts` and the warp
 * pass. Nothing is drawn twice and nothing is resampled, so the middle keeps
 * the render's full detail; the camera, its frustum and depth stay
 * rectilinear. Edges between vertices stay straight, so a surface is as true
 * as its triangles are small on the screen.
 *
 * Every StandardMaterial and PBR material in a scene that asks for it carries
 * the plugin. While the projection is rectilinear its code is compiled out, so
 * those shaders are the ones the scene had without it.
 */

const PLUGIN_NAME = "PaniniGeometry";
const TARGET_CLASSES = new Set(["StandardMaterial", "PBRMaterial", "PBRBaseMaterial", "PBRMetallicRoughnessMaterial", "PBRSpecularGlossinessMaterial"]);

interface SceneState {
  shape: PaniniShape | null;
  accepts(camera: Camera): boolean;
  /** The last projection given out, for the camera and projection matrix it was made from. */
  cache: { camera: Camera; matrixFlag: number; shape: PaniniShape; projection: PaniniProjection | null } | null;
}

const states = new WeakMap<Scene, SceneState>();

/** The projection the vertex step draws this camera with, or null where it draws it rectilinear. */
function geometryProjection(scene: Scene, camera: Camera | null): PaniniProjection | null {
  const state = states.get(scene);
  if (!state?.shape || !camera || !state.accepts(camera)) return null;
  const matrixFlag = camera.getProjectionMatrix().updateFlag;
  const cache = state.cache;
  if (cache && cache.camera === camera && cache.matrixFlag === matrixFlag && cache.shape === state.shape) return cache.projection;
  const projection = paniniProjectionForCamera(camera, state.shape);
  state.cache = { camera, matrixFlag, shape: state.shape, projection };
  return projection;
}

function activeProjection(scene: Scene): PaniniProjection | null {
  return geometryProjection(scene, scene.activeCamera);
}

/**
 * The Panini projection this camera's picture is drawn with, by either method,
 * or null where it is rectilinear. A screen point maps through it: the world
 * seen at output NDC o is the camera's rectilinear ray at
 * `paniniOutputToSourceNdc(o)`, and a world point the camera projects to
 * source NDC s is drawn at `paniniSourceToOutputNdc(s)`.
 */
export function paniniDrawnProjection(camera: Camera): PaniniProjection | null {
  return geometryProjection(camera.getScene(), camera) ?? paniniWarpProjection(camera);
}

/**
 * For a point drawn by a shader the vertex step cannot reach, such as
 * Babylon's sprites: the point at the same depth that this camera's
 * rectilinear projection puts where the geometry method draws `point`. The
 * point itself where the camera is drawn rectilinear or by the warp (which
 * moves everything), and behind the eye.
 */
export function paniniDisplacedPoint(camera: Camera, point: Vector3, result: Vector3 = new Vector3()): Vector3 {
  result.copyFrom(point);
  const projection = geometryProjection(camera.getScene(), camera);
  if (!projection) return result;
  const view = camera.getViewMatrix().m, p = camera.getProjectionMatrix().m;
  // Row vectors: view-space v = point·view, clip = v·projection, for a perspective projection (m3 = m7 = 0).
  const vx = point.x * view[0] + point.y * view[4] + point.z * view[8] + view[12];
  const vy = point.x * view[1] + point.y * view[5] + point.z * view[9] + view[13];
  const vz = point.x * view[2] + point.y * view[6] + point.z * view[10] + view[14];
  const w = vz * p[11] + p[15];
  if (!(w > 0) || p[0] === 0 || p[5] === 0) return result;
  const sx = (vx * p[0] + vz * p[8] + p[12]) / w, sy = (vy * p[5] + vz * p[9] + p[13]) / w;
  const output = paniniSourceToOutputNdc(sx, sy, projection);
  if (!output) return result;
  const dx = ((output[0] - sx) * w) / p[0], dy = ((output[1] - sy) * w) / p[5];
  // Back to the scene through the view's rotation, whose transpose is its inverse.
  result.x += dx * view[0] + dy * view[1];
  result.y += dx * view[4] + dy * view[5];
  result.z += dx * view[8] + dy * view[9];
  return result;
}

class PaniniGeometryDefines extends MaterialDefines {
  FOSS_PANINI = false;
}

/**
 * `fossPanini(clip, shape, plane)`: a rectilinear clip position to the Panini
 * one, with shape = (d, s, on, 0) and plane = (planeX, planeY, sourceTanX,
 * sourceTanY) from `paniniVertexUniforms`. Depth and w are kept. Off (on = 0),
 * or behind the eye, it returns the position as it is. For shaders the
 * plugin cannot reach, such as a ShaderMaterial's.
 */
export const PANINI_VERTEX_GLSL = `vec4 fossPanini(vec4 clip, vec4 shape, vec4 plane) {
  if (shape.z < 0.5 || clip.w <= 0.0) return clip;
  float d = shape.x;
  float dp1 = d + 1.0;
  vec2 ray = clip.xy / clip.w * plane.zw;
  float c = inversesqrt(1.0 + ray.x * ray.x);
  float scale = dp1 / (d + c) * c;
  float m = 1.0 + shape.y * (inversesqrt(1.0 + ray.x * ray.x / (dp1 * dp1)) - 1.0);
  return vec4(vec2(scale * ray.x / plane.x, scale * ray.y / (m * plane.y)) * clip.w, clip.zw);
}`;

export const PANINI_VERTEX_WGSL = `fn fossPanini(clip: vec4f, shape: vec4f, plane: vec4f) -> vec4f {
  if (shape.z < 0.5 || clip.w <= 0.0) { return clip; }
  let d = shape.x;
  let dp1 = d + 1.0;
  let ray = clip.xy / clip.w * plane.zw;
  let c = inverseSqrt(1.0 + ray.x * ray.x);
  let scale = dp1 / (d + c) * c;
  let m = 1.0 + shape.y * (inverseSqrt(1.0 + ray.x * ray.x / (dp1 * dp1)) - 1.0);
  return vec4f(vec2f(scale * ray.x / plane.x, scale * ray.y / (m * plane.y)) * clip.w, clip.zw);
}`;

const GLSL_DEFINITIONS = `#ifdef FOSS_PANINI\n${PANINI_VERTEX_GLSL}\n#endif`;
const WGSL_DEFINITIONS = `#ifdef FOSS_PANINI\n${PANINI_VERTEX_WGSL}\n#endif`;

const IDENTITY_SHAPE: readonly [number, number, number, number] = Object.freeze([0, 0, 0, 0]);
const IDENTITY_PLANE: readonly [number, number, number, number] = Object.freeze([1, 1, 1, 1]);

/**
 * The `shape` and `plane` arguments of `fossPanini` for the scene's active
 * camera: the identity (on = 0) wherever the scene draws rectilinear.
 */
export function paniniVertexUniforms(scene: Scene): { shape: readonly [number, number, number, number]; plane: readonly [number, number, number, number] } {
  const projection = activeProjection(scene);
  if (!projection) return { shape: IDENTITY_SHAPE, plane: IDENTITY_PLANE };
  return {
    shape: [projection.distance, projection.verticalCompensation, 1, 0],
    plane: [projection.planeX, projection.planeY, projection.sourceTanX, projection.sourceTanY],
  };
}

/** The vertex step on one material; it does nothing until its scene draws Panini. */
export class PaniniGeometryPlugin extends MaterialPluginBase {
  constructor(material: Material) {
    // Last, after any plugin that moves the vertex or sets its depth.
    super(material, PLUGIN_NAME, 1000, new PaniniGeometryDefines(), true, true);
  }

  override isCompatible(shaderLanguage: ShaderLanguage): boolean {
    return shaderLanguage === ShaderLanguage.GLSL || shaderLanguage === ShaderLanguage.WGSL;
  }

  override prepareDefines(defines: PaniniGeometryDefines, scene: Scene): void {
    defines.FOSS_PANINI = states.get(scene)?.shape != null;
  }

  override getUniforms(shaderLanguage: ShaderLanguage = ShaderLanguage.GLSL) {
    return {
      ubo: [
        { name: "fossPaniniShape", size: 4, type: "vec4" },
        { name: "fossPaniniPlane", size: 4, type: "vec4" },
      ],
      vertex: shaderLanguage === ShaderLanguage.WGSL
        ? "#ifdef FOSS_PANINI\nuniform fossPaniniShape: vec4f;\nuniform fossPaniniPlane: vec4f;\n#endif"
        : "#ifdef FOSS_PANINI\nuniform vec4 fossPaniniShape;\nuniform vec4 fossPaniniPlane;\n#endif",
    };
  }

  override bindForSubMesh(uniformBuffer: UniformBuffer, scene: Scene): void {
    if (!states.get(scene)?.shape) return;
    // Cameras the scene does not warp (render targets, other views) get the identity: shape.z = 0.
    const { shape, plane } = paniniVertexUniforms(scene);
    uniformBuffer.updateFloat4("fossPaniniShape", shape[0], shape[1], shape[2], shape[3]);
    uniformBuffer.updateFloat4("fossPaniniPlane", plane[0], plane[1], plane[2], plane[3]);
  }

  override getCustomCode(shaderType: string, shaderLanguage: ShaderLanguage = ShaderLanguage.GLSL): { [pointName: string]: string } | null {
    if (shaderType !== "vertex") return null;
    return shaderLanguage === ShaderLanguage.WGSL
      ? {
        CUSTOM_VERTEX_DEFINITIONS: WGSL_DEFINITIONS,
        CUSTOM_VERTEX_MAIN_END: "#ifdef FOSS_PANINI\nvertexOutputs.position = fossPanini(vertexOutputs.position, uniforms.fossPaniniShape, uniforms.fossPaniniPlane);\n#endif",
      }
      : {
        CUSTOM_VERTEX_DEFINITIONS: GLSL_DEFINITIONS,
        CUSTOM_VERTEX_MAIN_END: "#ifdef FOSS_PANINI\ngl_Position = fossPanini(gl_Position, fossPaniniShape, fossPaniniPlane);\n#endif",
      };
  }

  override getClassName(): string {
    return "PaniniGeometryPlugin";
  }
}

function isTarget(material: Material): boolean {
  return TARGET_CLASSES.has(material.getClassName()) && typeof material.getScene === "function" && states.has(material.getScene());
}

function attach(material: Material): PaniniGeometryPlugin | null {
  if (!isTarget(material)) return null;
  // A plugin of this name from another copy of this module already does the job; Babylon refuses a second.
  const existing = material.pluginManager?.getPlugin(PLUGIN_NAME);
  if (existing) return existing instanceof PaniniGeometryPlugin ? existing : null;
  return new PaniniGeometryPlugin(material);
}

/**
 * The on-screen point to give Babylon's own picking (`scene.pick`,
 * `scene.pickSprite`, `createPickingRay`) for the point (x, y) of the
 * picture, in the same units: where the camera's rectilinear projection sees
 * the ray the picture shows at (x, y), by either method. (x, y) itself where
 * the picture is rectilinear.
 */
export function paniniPickCoordinates(scene: Scene, x: number, y: number, camera: Camera | null = scene.activeCamera): [number, number] {
  const projection = camera ? paniniDrawnProjection(camera) : null;
  if (!camera || !projection) return [x, y];
  const engine = scene.getEngine();
  const renderHeight = engine.getRenderHeight();
  // As Babylon's CreatePickingRayToRef: its viewport from the bottom, the point from the top.
  const { x: vx, y: vy, width, height } = camera.viewport.toGlobal(engine.getRenderWidth(), renderHeight);
  if (!(width > 0) || !(height > 0)) return [x, y];
  const level = engine.getHardwareScalingLevel();
  const top = renderHeight - vy - height;
  const ndcX = ((x / level - vx) / width) * 2 - 1;
  const ndcY = 1 - ((y / level - top) / height) * 2;
  const [sx, sy] = paniniOutputToSourceNdc(ndcX, ndcY, projection);
  return [(((sx + 1) / 2) * width + vx) * level, (((1 - sy) / 2) * height + top) * level];
}

/**
 * Babylon's sprites are drawn by a shader of its own, which the vertex step
 * cannot reach: for the draw phase of a camera drawn by the geometry method,
 * every visible sprite stands at its displaced point, and goes back after.
 * Outside drawing, sprites are where their owners put them, so picking them
 * goes through `paniniPickCoordinates` like everything else.
 */
function displaceSprites(scene: Scene, isOn: () => boolean): () => void {
  const moved: Sprite[] = [];
  const saved: Vector3[] = [];
  let count = 0;
  const restore = (): void => {
    for (let index = 0; index < count; index++) moved[index].position.copyFrom(saved[index]);
    moved.length = 0;
    count = 0;
  };
  const before = scene.onBeforeDrawPhaseObservable.add(() => {
    restore();
    const camera = scene.activeCamera;
    if (!isOn() || !camera || !geometryProjection(scene, camera)) return;
    for (const manager of scene.spriteManagers ?? []) {
      const sprites = (manager as { sprites?: unknown }).sprites;
      if (!Array.isArray(sprites)) continue;
      for (const sprite of sprites as Sprite[]) {
        if (!sprite.isVisible) continue;
        const original = (saved[count] ??= new Vector3()).copyFrom(sprite.position);
        moved[count++] = sprite;
        paniniDisplacedPoint(camera, original, sprite.position);
      }
    }
  });
  const after = scene.onAfterDrawPhaseObservable.add(restore);
  return () => {
    restore();
    scene.onBeforeDrawPhaseObservable.remove(before);
    scene.onAfterDrawPhaseObservable.remove(after);
  };
}

export interface PaniniGeometryOptions {
  /** The cameras that draw Panini; others draw rectilinear. Every camera when absent. */
  accepts?(camera: Camera): boolean;
}

export interface PaniniGeometry {
  /** Draws this shape from the next frame, or rectilinear with null (or an identity shape). */
  sync(shape: PaniniShape | null): void;
  /** Whether the scene's materials currently draw Panini. */
  isActive(): boolean;
  /** The projection drawn for the active camera, or null where it is drawn rectilinear. */
  projection(): PaniniProjection | null;
  dispose(): void;
}

/**
 * Lets a scene draw Panini in its materials' vertex stage. Materials made
 * before or after this call take part. Switching shape only changes uniforms;
 * switching on or off compiles each material's other variant once.
 */
export function createPaniniGeometry(scene: Scene, options: PaniniGeometryOptions = {}): PaniniGeometry {
  const state: SceneState = { shape: null, accepts: options.accepts ?? (() => true), cache: null };
  states.set(scene, state);
  // Babylon forgets every registration once all engines are disposed; registering again replaces, never doubles.
  RegisterMaterialPlugin(PLUGIN_NAME, material => attach(material));
  for (const material of scene.materials) attach(material);
  const stopSprites = displaceSprites(scene, () => state.shape !== null);
  let disposed = false;
  return {
    sync(shape) {
      if (disposed) return;
      const next = shape && !isPaniniIdentity(shape) ? { ...shape } : null;
      const switched = (state.shape === null) !== (next === null);
      state.shape = next;
      state.cache = null;
      if (switched) scene.markAllMaterialsAsDirty(Constants.MATERIAL_MiscDirtyFlag);
    },
    isActive: () => state.shape !== null,
    projection: () => activeProjection(scene),
    dispose() {
      if (disposed) return;
      disposed = true;
      stopSprites();
      const wasActive = state.shape !== null;
      state.shape = null;
      if (wasActive) scene.markAllMaterialsAsDirty(Constants.MATERIAL_MiscDirtyFlag);
      states.delete(scene);
    },
  };
}
