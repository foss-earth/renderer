import { describe, expect, it } from "vitest";
import { describeShaderOwners } from "../src/shaderOwners.js";

const module = { label: "fragment" };
const effect = (held: object | null, key = "engine-exhaust+engine-exhaust@LIGHT1", defines = "#define LIGHT1\n#define NUM_BONE_INFLUENCERS 0\n") =>
  ({ key, defines, getPipelineContext: () => held === null ? null : ({ stages: held }) });
const material = (name: string, kind: string, plugins: string[] = []) =>
  ({ name, getClassName: () => kind, pluginManager: { _plugins: plugins.map(plugin => ({ name: plugin })) } });
const light = (name: string, kind: string, intensity: number, enabled = true) => ({ name, intensity, getClassName: () => kind, isEnabled: () => enabled });

describe("shader module owners", () => {
  it("names the effect that holds the module, the materials that draw with it, and the lights in the scene", () => {
    const exhaust = material("engine-exhaust", "ShaderMaterial");
    const terrain = material("terrain-tile", "PBRMaterial", ["imagery", "ocean-surface"]);
    const held = effect({ vertexStage: { module: {} }, fragmentStage: { module } });
    const other = effect({ vertexStage: { module: {} }, fragmentStage: { module: {} } }, "sky+sky@");
    const mesh = (name: string, owner: object, using: object) => ({ name, material: owner, subMeshes: [{ effect: null }, { effect: using, getMaterial: () => owner }] });
    const owners = describeShaderOwners({
      engine: { _compiledEffects: { a: other, b: held } },
      scene: { meshes: [mesh("a", exhaust, held), mesh("b", exhaust, held), mesh("c", terrain, other)], materials: [exhaust, terrain],
        lights: [light("sun", "DirectionalLight", 3), light("engine-exhaust-scene-light", "PointLight", 1.5, false)] },
    }, module);
    expect(owners.effects).toEqual([{ stage: "fragment", key: "engine-exhaust+engine-exhaust@LIGHT1", defines: ["#define LIGHT1", "#define NUM_BONE_INFLUENCERS 0"] }]);
    expect(owners.materials).toEqual([{ name: "engine-exhaust", kind: "ShaderMaterial", plugins: [], materials: 1, meshes: 2 }]);
    expect(owners).toMatchObject({ meshesScanned: 3, scanLimited: false });
    expect(owners.scene).toEqual({ meshes: 3, materials: 2, lightCount: 2, lights: [
      { name: "sun", kind: "DirectionalLight", enabled: true, intensity: 3 },
      { name: "engine-exhaust-scene-light", kind: "PointLight", enabled: false, intensity: 1.5 }] });
  });

  it("lists a material's plugins and finds the vertex stage and materials that only expose getEffect", () => {
    const held = effect({ vertexStage: { module }, fragmentStage: { module: {} } });
    const ocean = { ...material("ocean", "PBRMaterial", ["ocean-surface"]), getEffect: () => held };
    const owners = describeShaderOwners({ engine: { _compiledEffects: { held } }, scene: { meshes: [], materials: [ocean], lights: [] } }, module);
    expect(owners.effects[0]).toMatchObject({ stage: "vertex" });
    expect(owners.materials).toEqual([{ name: "ocean", kind: "PBRMaterial", plugins: ["ocean-surface"], materials: 1, meshes: 0 }]);
  });

  it("answers with empty parts when Babylon's internals are missing or throw", () => {
    expect(describeShaderOwners({ engine: {} }, module)).toEqual({ effects: [], materials: [], meshesScanned: 0, scanLimited: false,
      scene: { meshes: null, materials: null, lightCount: null, lights: [] } });
    const hostile = { get _compiledEffects(): never { throw new Error("gone"); } };
    expect(() => describeShaderOwners({ engine: hostile, scene: { get meshes(): never { throw new Error("gone"); }, lights: [{ get name(): never { throw new Error("gone"); } }] } }, module)).not.toThrow();
  });

  it("stops scanning meshes at its limit and says so", () => {
    const held = effect({ fragmentStage: { module } });
    const meshes = Array.from({ length: 50_005 }, () => ({ subMeshes: [] }));
    const owners = describeShaderOwners({ engine: { _compiledEffects: { held } }, scene: { meshes } }, module);
    expect(owners).toMatchObject({ meshesScanned: 50_000, scanLimited: true });
    expect(owners.scene.meshes).toBe(50_005);
  });

  it("groups many materials of one name into one line and shortens a key that is a whole shader source", () => {
    const held = effect({ fragmentStage: { module } }, "x".repeat(5_000));
    const tiles = Array.from({ length: 40 }, () => material("tile", "PBRMaterial", ["imagery"]));
    const meshes = tiles.flatMap(tile => [0, 1].map(() => ({ subMeshes: [{ effect: held, getMaterial: () => tile }] })));
    const owners = describeShaderOwners({ engine: { _compiledEffects: { held } }, scene: { meshes, materials: tiles } }, module);
    expect(owners.materials).toEqual([{ name: "tile", kind: "PBRMaterial", plugins: ["imagery"], materials: 40, meshes: 80 }]);
    expect(owners.effects[0]!.key.length).toBe(160);
  });
});
