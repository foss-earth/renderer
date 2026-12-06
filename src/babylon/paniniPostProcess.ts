import type { AbstractEngine } from "@babylonjs/core/Engines/abstractEngine.js";
import { Constants } from "@babylonjs/core/Engines/constants.js";
import { ShaderStore } from "@babylonjs/core/Engines/shaderStore.js";
import type { Camera } from "@babylonjs/core/Cameras/camera.js";
import { Effect } from "@babylonjs/core/Materials/effect.js";
import { ShaderLanguage } from "@babylonjs/core/Materials/shaderLanguage.js";
import { PostProcess } from "@babylonjs/core/PostProcesses/postProcess.js";
import type { Scene } from "@babylonjs/core/scene.js";
import { STANDARD_PANINI_SHAPE, paniniFromSourceTangents, type PaniniProjection, type PaniniShape } from "../panini.js";

/**
 * General Panini (distance d, vertical compensation s) as one inverse warp over
 * the camera's own rectilinear picture. The scene is drawn once with the
 * camera's projection, which is the tight source for a Panini view of the
 * same horizontal field of view; each output pixel finds the ray it shows on
 * the Panini plane and reads the source there (see `../panini.ts`). Where the
 * source is shrunk across the side edges, a second bilinear tap along x widens
 * the filter to the footprint; where it is enlarged, both taps coincide and
 * the result is plain bilinear.
 */
export const PANINI_FRAGMENT_GLSL = `varying vec2 vUV;
uniform sampler2D textureSampler;
uniform vec2 paniniShape;
uniform vec2 planeHalf;
uniform vec2 sourceTan;
uniform vec2 sourceTexel;
void main(void) {
  float d = paniniShape.x;
  float dp1 = d + 1.0;
  vec2 p = (vUV * 2.0 - 1.0) * planeHalf;
  float k = p.x * p.x / (dp1 * dp1);
  float c = (sqrt(1.0 + k * (1.0 - d * d)) - k * d) / (k + 1.0);
  float sc = dp1 / (d + c) * c;
  float t = p.x / sc;
  float m = 1.0 + paniniShape.y * (inversesqrt(1.0 + t * t / (dp1 * dp1)) - 1.0);
  vec2 uv = vec2(t, m * p.y / sc) / sourceTan * 0.5 + 0.5;
  float footprint = (d + c) * (d + c) / (c * c * dp1 * (1.0 + d * c)) * planeHalf.x / sourceTan.x;
  vec2 offset = vec2(0.5 * max(footprint - 1.0, 0.0) * sourceTexel.x, 0.0);
  gl_FragColor = 0.5 * (texture2D(textureSampler, uv - offset) + texture2D(textureSampler, uv + offset));
}`;

export const PANINI_FRAGMENT_WGSL = `varying vUV: vec2f;
var textureSamplerSampler: sampler;
var textureSampler: texture_2d<f32>;
uniform paniniShape: vec2f;
uniform planeHalf: vec2f;
uniform sourceTan: vec2f;
uniform sourceTexel: vec2f;
@fragment
fn main(input: FragmentInputs) -> FragmentOutputs {
  let d = uniforms.paniniShape.x;
  let dp1 = d + 1.0;
  let p = (input.vUV * 2.0 - 1.0) * uniforms.planeHalf;
  let k = p.x * p.x / (dp1 * dp1);
  let c = (sqrt(1.0 + k * (1.0 - d * d)) - k * d) / (k + 1.0);
  let sc = dp1 / (d + c) * c;
  let t = p.x / sc;
  let m = 1.0 + uniforms.paniniShape.y * (inverseSqrt(1.0 + t * t / (dp1 * dp1)) - 1.0);
  let uv = vec2f(t, m * p.y / sc) / uniforms.sourceTan * 0.5 + 0.5;
  let footprint = (d + c) * (d + c) / (c * c * dp1 * (1.0 + d * c)) * uniforms.planeHalf.x / uniforms.sourceTan.x;
  let offset = vec2f(0.5 * max(footprint - 1.0, 0.0) * uniforms.sourceTexel.x, 0.0);
  let left = textureSampleLevel(textureSampler, textureSamplerSampler, uv - offset, 0.0);
  let right = textureSampleLevel(textureSampler, textureSamplerSampler, uv + offset, 0.0);
  fragmentOutputs.color = 0.5 * (left + right);
}`;

const PANINI_KEY = "paniniWarpPixelShader";

/** Registers both languages. Barrel index files are not imported: their side effects are stripped. */
export function registerPaniniShaders(): void {
  Effect.ShadersStore[PANINI_KEY] = PANINI_FRAGMENT_GLSL;
  ShaderStore.ShadersStore[PANINI_KEY] = PANINI_FRAGMENT_GLSL;
  ShaderStore.ShadersStoreWGSL[PANINI_KEY] = PANINI_FRAGMENT_WGSL;
}

registerPaniniShaders();

export interface PaniniPassOptions {
  /** The cameras that take the warp; others keep their rectilinear picture. Every camera when absent. */
  accepts?(camera: Camera): boolean;
  /** The shape to draw, read every frame the pass draws. The standard Panini (d = 1) when absent. */
  shape?(): PaniniShape;
}

export interface PaniniPass {
  /** The pass exists, and is the camera's last post-process, only while enabled with an accepted camera active. */
  sync(enabled: boolean): void;
  isAttached(): boolean;
  /** The projection of the last frame the pass drew, or null before one. */
  lastProjection(): PaniniProjection | null;
  /** Drops GPU resources across a device loss without forgetting the last request. */
  suspend(): void;
  resume(): void;
  dispose(): void;
}

type CameraPasses = Camera & { _postProcesses: Array<PostProcess | null> };

/** The projection each warped camera is drawn with, while its pass is attached. */
const warpedCameras = new WeakMap<Camera, () => PaniniProjection | null>();

/** The Panini projection the warp draws this camera with, or null without a warp on it. */
export function paniniWarpProjection(camera: Camera): PaniniProjection | null {
  return warpedCameras.get(camera)?.() ?? null;
}

function passesOf(camera: Camera): Array<PostProcess | null> {
  return (camera as CameraPasses)._postProcesses;
}

function lastLive(camera: Camera): PostProcess | null {
  const list = passesOf(camera);
  for (let index = list.length - 1; index >= 0; index--) {
    const pass = list[index];
    if (pass) return pass;
  }
  return null;
}

/**
 * Whether the warp is on this camera. Anything drawn into the scene at a
 * place on the screen, such as a depth mask, lands somewhere else after it.
 */
export function isPaniniWarped(camera: Camera): boolean {
  return passesOf(camera).some(pass => pass?.name === "Panini");
}

/** The Panini view of a camera's current projection: 1/m00 and 1/m11 are the source's tangent half-extents. */
export function paniniProjectionForCamera(camera: Camera, shape: PaniniShape = STANDARD_PANINI_SHAPE): PaniniProjection | null {
  const m = camera.getProjectionMatrix().m;
  return paniniFromSourceTangents(1 / Math.abs(m[0]), 1 / Math.abs(m[5]), shape);
}

/**
 * Appends the warp to the active camera, after any upscaling passes, so the
 * scene is drawn once into its input and warped to the screen. When off, or
 * when the active camera is not accepted, no pass exists.
 */
export function createPaniniPass(scene: Scene, engine: AbstractEngine, options: PaniniPassOptions = {}): PaniniPass {
  let disposed = false;
  let suspended = false;
  let wanted = false;
  let camera: Camera | null = null;
  let pass: PostProcess | null = null;
  let projection: PaniniProjection | null = null;

  const accepted = (candidate: Camera | null): candidate is Camera => candidate !== null && (options.accepts?.(candidate) ?? true);
  const attachedTo = (target: Camera | null): boolean => target !== null && pass !== null && passesOf(target).includes(pass);
  const detach = (): void => {
    if (!camera || !pass) return;
    warpedCameras.delete(camera);
    const list = passesOf(camera);
    const index = list.indexOf(pass);
    camera.detachPostProcess(pass);
    if (index !== -1 && list[index] === null) list.splice(index, 1);
  };
  const destroy = (): void => {
    if (!pass) return;
    detach();
    pass.dispose(camera ?? undefined);
    pass = null;
  };
  const create = (): PostProcess => {
    const created = new PostProcess("Panini", "paniniWarp", {
      uniforms: ["paniniShape", "planeHalf", "sourceTan", "sourceTexel"],
      size: 1,
      samplingMode: Constants.TEXTURE_BILINEAR_SAMPLINGMODE,
      engine,
      shaderLanguage: engine.isWebGPU ? ShaderLanguage.WGSL : ShaderLanguage.GLSL,
      blockCompilation: false,
    });
    created.onApply = effect => {
      projection = camera ? paniniProjectionForCamera(camera, options.shape?.() ?? STANDARD_PANINI_SHAPE) : null;
      // Without a projection the warp is the identity: d = s = 0 and plane = source.
      const view = projection ?? { distance: 0, verticalCompensation: 0, planeX: 1, planeY: 1, sourceTanX: 1, sourceTanY: 1 };
      effect.setFloat2("paniniShape", view.distance, view.verticalCompensation);
      effect.setFloat2("planeHalf", view.planeX, view.planeY);
      effect.setFloat2("sourceTan", view.sourceTanX, view.sourceTanY);
      effect.setFloat2("sourceTexel", 1 / Math.max(created.width, 1), 1 / Math.max(created.height, 1));
    };
    return created;
  };
  const reconcile = (): void => {
    if (disposed || suspended) return;
    const next = scene.activeCamera;
    if (camera !== next) {
      detach();
      camera = next;
    }
    if (!wanted || !accepted(camera)) {
      destroy();
      return;
    }
    pass ??= create();
    if (attachedTo(camera) && lastLive(camera) !== pass) detach();
    if (!attachedTo(camera)) camera.attachPostProcess(pass, null);
    const warped = camera;
    warpedCameras.set(warped, () => paniniProjectionForCamera(warped, options.shape?.() ?? STANDARD_PANINI_SHAPE));
  };

  const cameraObserver = scene.onActiveCameraChanged.add(() => reconcile());
  const resizeObserver = engine.onResizeObservable.add(() => pass?.markTextureDirty());

  return {
    sync(enabled) {
      if (disposed) return;
      wanted = enabled;
      reconcile();
    },
    isAttached: () => attachedTo(camera),
    lastProjection: () => projection,
    suspend() {
      suspended = true;
      destroy();
    },
    resume() {
      if (disposed) return;
      suspended = false;
      reconcile();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      suspended = true;
      scene.onActiveCameraChanged.remove(cameraObserver);
      engine.onResizeObservable.remove(resizeObserver);
      destroy();
    },
  };
}
