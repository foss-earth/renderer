import { Effect, FreeCamera, NullEngine, Scene, Vector3, type Camera } from "@babylonjs/core";
import { ShaderStore } from "@babylonjs/core/Engines/shaderStore.js";
import type { PostProcess } from "@babylonjs/core/PostProcesses/postProcess.js";
import { describe, expect, it } from "vitest";
import { PANINI_FRAGMENT_GLSL, PANINI_FRAGMENT_WGSL, createPaniniPass, isPaniniWarped, paniniProjectionForCamera } from "./paniniPostProcess.js";
import { createSpatialUpscalingPasses } from "./spatialUpscalingPostProcess.js";

function live(camera: Camera): PostProcess[] {
  return (camera as Camera & { _postProcesses: Array<PostProcess | null> })._postProcesses.filter((pass): pass is PostProcess => pass !== null);
}

function setup(): { engine: NullEngine; scene: Scene; globe: FreeCamera; other: FreeCamera } {
  const engine = new NullEngine({ renderWidth: 1600, renderHeight: 900, textureSize: 512, deterministicLockstep: false, lockstepMaxSteps: 1 });
  const scene = new Scene(engine);
  const globe = new FreeCamera("globe", Vector3.Zero(), scene);
  const other = new FreeCamera("other", Vector3.Zero(), scene);
  scene.activeCamera = globe;
  return { engine, scene, globe, other };
}

describe("Panini pass", () => {
  it("registers the warp in GLSL and WGSL", () => {
    expect(Effect.ShadersStore.paniniWarpPixelShader).toBe(PANINI_FRAGMENT_GLSL);
    expect(ShaderStore.ShadersStore.paniniWarpPixelShader).toBe(PANINI_FRAGMENT_GLSL);
    expect(ShaderStore.ShadersStoreWGSL.paniniWarpPixelShader).toBe(PANINI_FRAGMENT_WGSL);
    for (const source of [PANINI_FRAGMENT_GLSL, PANINI_FRAGMENT_WGSL]) {
      for (const uniform of ["paniniShape", "planeHalf", "sourceTan", "sourceTexel"]) expect(source).toContain(uniform);
    }
  });

  it("takes the source's tangents from the camera's projection", () => {
    const { engine, scene, globe } = setup();
    try {
      const aspect = engine.getAspectRatio(globe);
      globe.fov = 2 * Math.atan(Math.tan(Math.PI / 3) / aspect);
      const view = paniniProjectionForCamera(globe, { distance: 1, verticalCompensation: 0 })!;
      expect(view.sourceTanX).toBeCloseTo(Math.tan(Math.PI / 3), 5);
      expect(view.centreMagnification).toBeCloseTo(1.5, 5);
      expect(paniniProjectionForCamera(globe, { distance: 0.3, verticalCompensation: 0.2 })).toMatchObject({ distance: 0.3, verticalCompensation: 0.2 });
    } finally {
      scene.dispose();
      engine.dispose();
    }
  });

  it("exists only while on with an accepted camera, and follows the active camera", () => {
    const { engine, scene, globe, other } = setup();
    const panini = createPaniniPass(scene, engine, { accepts: camera => camera === globe });
    try {
      expect(live(globe)).toHaveLength(0);
      panini.sync(false);
      expect(live(globe)).toHaveLength(0);
      expect(engine.postProcesses).toHaveLength(0);
      panini.sync(true);
      expect(panini.isAttached()).toBe(true);
      expect(live(globe).map(pass => pass.name)).toEqual(["Panini"]);
      expect(isPaniniWarped(globe)).toBe(true);
      scene.activeCamera = other;
      expect(panini.isAttached()).toBe(false);
      expect(live(globe)).toHaveLength(0);
      expect(live(other)).toHaveLength(0);
      expect(engine.postProcesses).toHaveLength(0);
      scene.activeCamera = globe;
      expect(live(globe).map(pass => pass.name)).toEqual(["Panini"]);
      panini.suspend();
      expect(live(globe)).toHaveLength(0);
      panini.resume();
      expect(live(globe).map(pass => pass.name)).toEqual(["Panini"]);
      panini.sync(false);
      expect(panini.isAttached()).toBe(false);
      expect(isPaniniWarped(globe)).toBe(false);
      expect(live(globe)).toHaveLength(0);
      expect(engine.postProcesses).toHaveLength(0);
    } finally {
      panini.dispose();
      panini.dispose();
      scene.dispose();
      engine.dispose();
    }
  });

  it("stays after the upscaling passes, whichever attaches first", () => {
    const { engine, scene, globe } = setup();
    const panini = createPaniniPass(scene, engine);
    const upscaling = createSpatialUpscalingPasses(scene, engine);
    try {
      panini.sync(true);
      upscaling.sync({ easu: true, rcas: true, attenuation: 1, renderScale: 0.5 });
      panini.sync(true);
      expect(live(globe).map(pass => pass.name)).toEqual(["EASU", "RCAS", "Panini"]);
      upscaling.sync({ easu: false, rcas: false, attenuation: 1, renderScale: 1 });
      expect(live(globe).map(pass => pass.name)).toEqual(["Panini"]);
      upscaling.sync({ easu: true, rcas: false, attenuation: 1, renderScale: 0.5 });
      expect(live(globe).map(pass => pass.name)).toEqual(["EASU", "Panini"]);
    } finally {
      upscaling.dispose();
      panini.dispose();
      scene.dispose();
      engine.dispose();
    }
  });
});
