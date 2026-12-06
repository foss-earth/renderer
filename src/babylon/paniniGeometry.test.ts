import { FreeCamera, NullEngine, PBRMaterial, Scene, ShaderMaterial, ShaderLanguage, Sprite, SpriteManager, StandardMaterial, Vector3, type UniformBuffer } from "@babylonjs/core";
import { describe, expect, it } from "vitest";
import { paniniFromSourceTangents, paniniSourceToOutputNdc, type PaniniProjection } from "../panini.js";
import { createPaniniGeometry, paniniDisplacedPoint, paniniDrawnProjection, PaniniGeometryPlugin, paniniPickCoordinates } from "./paniniGeometry.js";
import { createPaniniPass } from "./paniniPostProcess.js";

/** The shader's `fossPanini`, line for line. */
function shaderPanini(clip: [number, number, number, number], view: PaniniProjection): [number, number, number, number] {
  const [x, y, z, w] = clip;
  if (w <= 0) return clip;
  const d = view.distance, dp1 = d + 1;
  const rayX = (x / w) * view.sourceTanX, rayY = (y / w) * view.sourceTanY;
  const c = 1 / Math.sqrt(1 + rayX * rayX);
  const scale = (dp1 / (d + c)) * c;
  const m = 1 + view.verticalCompensation * (1 / Math.sqrt(1 + (rayX * rayX) / (dp1 * dp1)) - 1);
  return [((scale * rayX) / view.planeX) * w, ((scale * rayY) / (m * view.planeY)) * w, z, w];
}

function setup() {
  const engine = new NullEngine({ renderWidth: 1600, renderHeight: 900, textureSize: 512, deterministicLockstep: false, lockstepMaxSteps: 1 });
  const scene = new Scene(engine);
  const globe = new FreeCamera("globe", Vector3.Zero(), scene);
  const other = new FreeCamera("other", Vector3.Zero(), scene);
  scene.activeCamera = globe;
  return { engine, scene, globe, other };
}

function plugin(material: { pluginManager?: { getPlugin(name: string): unknown } }): PaniniGeometryPlugin | null {
  const found = material.pluginManager?.getPlugin("PaniniGeometry");
  return found instanceof PaniniGeometryPlugin ? found : null;
}

function bound(material: StandardMaterial | PBRMaterial, scene: Scene): Record<string, number[]> {
  const values: Record<string, number[]> = {};
  const ubo = { updateFloat4: (name: string, ...xyzw: number[]) => { values[name] = xyzw; } } as unknown as UniformBuffer;
  plugin(material)!.bindForSubMesh(ubo, scene);
  return values;
}

describe("Panini geometry", () => {
  it("moves a vertex to the same place the warp shows its ray", () => {
    for (const shape of [{ distance: 0.15, verticalCompensation: 0.25 }, { distance: 0.3, verticalCompensation: 0.5 }, { distance: 1, verticalCompensation: 0 }]) {
      const view = paniniFromSourceTangents(Math.tan((72 * Math.PI) / 180), Math.tan((60 * Math.PI) / 180) * 0.9, shape)!;
      for (const [sx, sy] of [[0, 0], [0.3, -0.7], [-1, 1], [0.95, 0.2], [-0.6, -1]]) {
        for (const w of [0.01, 1, 4e6]) {
          const out = shaderPanini([sx * w, sy * w, 0.25 * w, w], view);
          const expected = paniniSourceToOutputNdc(sx, sy, view)!;
          expect(out[0] / out[3]).toBeCloseTo(expected[0], 9);
          expect(out[1] / out[3]).toBeCloseTo(expected[1], 9);
          expect(out[2]).toBe(0.25 * w);
          expect(out[3]).toBe(w);
        }
      }
    }
  });

  it("writes the same steps in GLSL and WGSL, compiled out until asked for", () => {
    const { engine, scene } = setup();
    const geometry = createPaniniGeometry(scene);
    try {
      const material = new StandardMaterial("ground", scene);
      const glsl = plugin(material)!.getCustomCode("vertex", ShaderLanguage.GLSL)!;
      const wgsl = plugin(material)!.getCustomCode("vertex", ShaderLanguage.WGSL)!;
      for (const code of [glsl, wgsl]) {
        expect(code.CUSTOM_VERTEX_DEFINITIONS).toMatch(/^#ifdef FOSS_PANINI\n[\s\S]*\n#endif$/);
        expect(code.CUSTOM_VERTEX_MAIN_END).toMatch(/^#ifdef FOSS_PANINI\n.*fossPanini\(.*\n#endif$/);
        expect(code.CUSTOM_VERTEX_DEFINITIONS).toContain("dp1 / (d + c) * c");
        expect(code.CUSTOM_VERTEX_DEFINITIONS).toContain("1.0 + ray.x * ray.x / (dp1 * dp1)");
      }
      expect(glsl.CUSTOM_VERTEX_MAIN_END).toContain("gl_Position = fossPanini(gl_Position,");
      expect(wgsl.CUSTOM_VERTEX_MAIN_END).toContain("vertexOutputs.position = fossPanini(vertexOutputs.position, uniforms.");
      expect(plugin(material)!.getCustomCode("fragment")).toBeNull();
    } finally {
      geometry.dispose();
      scene.dispose();
      engine.dispose();
    }
  });

  it("joins Standard and PBR materials made before and after, and nothing else", () => {
    const { engine, scene } = setup();
    const before = new StandardMaterial("before", scene);
    const elsewhere = setup();
    const geometry = createPaniniGeometry(scene);
    try {
      const after = new StandardMaterial("after", scene);
      const tile = new PBRMaterial("tile", scene);
      const mask = new ShaderMaterial("mask", scene, "mask", {});
      const unrelated = new StandardMaterial("unrelated", elsewhere.scene);
      expect(plugin(before)).not.toBeNull();
      expect(plugin(after)).not.toBeNull();
      expect(plugin(tile)).not.toBeNull();
      expect(plugin(mask)).toBeNull();
      expect(plugin(unrelated)).toBeNull();
    } finally {
      geometry.dispose();
      scene.dispose();
      engine.dispose();
      elsewhere.scene.dispose();
      elsewhere.engine.dispose();
    }
  });

  it("switches the define only on and off, and draws only the accepted camera", () => {
    const { engine, scene, globe, other } = setup();
    globe.fov = 2 * Math.atan(Math.tan((72 * Math.PI) / 180) / engine.getAspectRatio(globe));
    const geometry = createPaniniGeometry(scene, { accepts: camera => camera === globe });
    const material = new StandardMaterial("ground", scene);
    const defines = { FOSS_PANINI: false };
    const prepare = () => plugin(material)!.prepareDefines(defines as never, scene);
    try {
      prepare();
      expect(defines.FOSS_PANINI).toBe(false);
      expect(geometry.isActive()).toBe(false);
      expect(geometry.projection()).toBeNull();

      geometry.sync({ distance: 0, verticalCompensation: 0 });
      expect(geometry.isActive()).toBe(false);

      geometry.sync({ distance: 0.15, verticalCompensation: 0.25 });
      prepare();
      expect(defines.FOSS_PANINI).toBe(true);
      const view = geometry.projection()!;
      expect(view.sourceTanX).toBeCloseTo(Math.tan((72 * Math.PI) / 180), 5);
      expect(view.distance).toBe(0.15);
      expect(bound(material, scene)).toEqual({
        fossPaniniShape: [0.15, 0.25, 1, 0],
        fossPaniniPlane: [view.planeX, view.planeY, view.sourceTanX, view.sourceTanY],
      });

      // A new shape is new uniforms, on the next bind.
      geometry.sync({ distance: 0.3, verticalCompensation: 0.5 });
      expect(bound(material, scene).fossPaniniShape).toEqual([0.3, 0.5, 1, 0]);

      scene.activeCamera = other;
      expect(geometry.projection()).toBeNull();
      expect(bound(material, scene).fossPaniniShape).toEqual([0, 0, 0, 0]);
      scene.activeCamera = globe;

      geometry.sync(null);
      prepare();
      expect(defines.FOSS_PANINI).toBe(false);
      expect(bound(material, scene)).toEqual({});
    } finally {
      geometry.dispose();
      scene.dispose();
      engine.dispose();
    }
  });

  it("tells where the picture is drawn by either method, for taps and markers", () => {
    const { engine, scene, globe, other } = setup();
    globe.fov = 2 * Math.atan(Math.tan((72 * Math.PI) / 180) / engine.getAspectRatio(globe));
    const shape = { distance: 0.15, verticalCompensation: 0.25 };
    const geometry = createPaniniGeometry(scene, { accepts: camera => camera === globe });
    const warp = createPaniniPass(scene, engine, { accepts: camera => camera === globe, shape: () => shape });
    try {
      expect(paniniDrawnProjection(globe)).toBeNull();
      geometry.sync(shape);
      expect(paniniDrawnProjection(globe)).toMatchObject(shape);
      expect(paniniDrawnProjection(other)).toBeNull();
      geometry.sync(null);
      warp.sync(true);
      expect(paniniDrawnProjection(globe)).toMatchObject(shape);
      warp.sync(false);
      expect(paniniDrawnProjection(globe)).toBeNull();
    } finally {
      warp.dispose();
      geometry.dispose();
      scene.dispose();
      engine.dispose();
    }
  });

  it("moves a sprite's point to where the geometry method draws it, at the same depth", () => {
    const { engine, scene, globe } = setup();
    globe.position.set(10, -4, 3);
    globe.setTarget(new Vector3(40, 2, 60));
    globe.fov = 2 * Math.atan(Math.tan((72 * Math.PI) / 180) / engine.getAspectRatio(globe));
    const geometry = createPaniniGeometry(scene, { accepts: camera => camera === globe });
    const rectNdc = (point: Vector3): [number, number, number] => {
      const view = Vector3.TransformCoordinates(point, globe.getViewMatrix());
      const clip = Vector3.TransformCoordinates(view, globe.getProjectionMatrix());
      return [clip.x, clip.y, view.z];
    };
    try {
      const point = new Vector3(55, 14, 62);
      expect(paniniDisplacedPoint(globe, point).equals(point)).toBe(true);
      geometry.sync({ distance: 0.15, verticalCompensation: 0.25 });
      const view = geometry.projection()!;
      const moved = paniniDisplacedPoint(globe, point);
      const [sx, sy, depth] = rectNdc(point);
      const [mx, my, movedDepth] = rectNdc(moved);
      const expected = paniniSourceToOutputNdc(sx, sy, view)!;
      // Babylon keeps its matrices in float32.
      expect(mx).toBeCloseTo(expected[0], 5);
      expect(my).toBeCloseTo(expected[1], 5);
      expect(movedDepth).toBeCloseTo(depth, 4);
      expect(Math.abs(sx)).toBeLessThan(1);
      expect(Math.abs(sy)).toBeLessThan(1);
      expect(Math.hypot(mx - sx, my - sy)).toBeGreaterThan(0.01);
    } finally {
      geometry.dispose();
      scene.dispose();
      engine.dispose();
    }
  });

  it("picks through the picture's point, and draws sprites displaced only while drawing", () => {
    const { engine, scene, globe } = setup();
    globe.position.set(10, -4, 3);
    globe.setTarget(new Vector3(40, 2, 60));
    globe.fov = 2 * Math.atan(Math.tan((72 * Math.PI) / 180) / engine.getAspectRatio(globe));
    const geometry = createPaniniGeometry(scene, { accepts: camera => camera === globe });
    const manager = new SpriteManager("points", "", 4, 16, scene);
    const sprite = new Sprite("point", manager);
    const point = new Vector3(55, 14, 62);
    sprite.position.copyFrom(point);
    const width = engine.getRenderWidth(), height = engine.getRenderHeight();
    const pixel = (ndc: readonly number[]): [number, number] => [((ndc[0] + 1) / 2) * width, ((1 - ndc[1]) / 2) * height];
    try {
      expect(paniniPickCoordinates(scene, 300, 200)).toEqual([300, 200]);
      geometry.sync({ distance: 0.15, verticalCompensation: 0.25 });
      const view = geometry.projection()!;
      const clip = Vector3.TransformCoordinates(point, globe.getTransformationMatrix());
      const shown = pixel(paniniSourceToOutputNdc(clip.x, clip.y, view)!);
      const [x, y] = paniniPickCoordinates(scene, shown[0], shown[1]);
      expect(x).toBeCloseTo(pixel([clip.x, clip.y])[0], 3);
      expect(y).toBeCloseTo(pixel([clip.x, clip.y])[1], 3);

      scene.onBeforeDrawPhaseObservable.notifyObservers(scene);
      expect(sprite.position.equalsWithEpsilon(paniniDisplacedPoint(globe, point), 1e-9)).toBe(true);
      expect(sprite.position.equalsWithEpsilon(point, 1e-3)).toBe(false);
      scene.onAfterDrawPhaseObservable.notifyObservers(scene);
      expect(sprite.position.equals(point)).toBe(true);

      geometry.sync(null);
      scene.onBeforeDrawPhaseObservable.notifyObservers(scene);
      expect(sprite.position.equals(point)).toBe(true);
      scene.onAfterDrawPhaseObservable.notifyObservers(scene);
    } finally {
      geometry.dispose();
      manager.dispose();
      scene.dispose();
      engine.dispose();
    }
  });
});
