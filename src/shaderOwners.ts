import type { ShaderOwners } from "./shaderCompilation.js";

/**
 * Names the Babylon effects, materials and lights behind a failed shader module.
 *
 * Babylon 8.56.2 keeps each module in its effect's pipeline context
 * (`effect.getPipelineContext().stages`), and every effect in the engine's
 * `_compiledEffects`. Those are internals, so every read is guarded: a missing
 * field leaves that part of the answer empty and never throws. No Babylon
 * runtime is imported; the source is read structurally.
 */

type Bag = Record<string, unknown>;

const bag = (value: unknown): Bag | null => typeof value === "object" && value !== null ? value as Bag : null;
const words = (value: unknown, limit = 80): string | null => typeof value === "string" ? (value.length > limit ? `${value.slice(0, limit - 1)}…` : value) : null;
const call = (target: unknown, name: string): unknown => {
  const method = bag(target)?.[name];
  return typeof method === "function" ? Reflect.apply(method, target, []) : undefined;
};
const guarded = <T>(read: () => T, fallback: T): T => { try { return read(); } catch { return fallback; } };

const MESH_SCAN_LIMIT = 50_000;
const MATERIALS_LISTED = 12;
const LIGHTS_LISTED = 12;
const EFFECTS_LISTED = 4;
const DEFINES_LISTED = 60;
const KEY_CHARS = 160;

export function describeShaderOwners(source: { engine: object; scene?: object | undefined }, module: unknown): ShaderOwners {
  const stages = new Map<unknown, "vertex" | "fragment">();
  guarded(() => {
    for (const effect of Object.values(bag(bag(source.engine)?._compiledEffects) ?? {})) {
      const held = bag(bag(call(effect, "getPipelineContext"))?.stages);
      const stage = bag(held?.vertexStage)?.module === module ? "vertex" : bag(held?.fragmentStage)?.module === module ? "fragment" : null;
      if (stage) stages.set(effect, stage);
    }
  }, undefined);

  const effects = guarded(() => [...stages].slice(0, EFFECTS_LISTED).map(([effect, stage]) => {
    // For a material made from source strings the key is the whole source, which the report prints anyway.
    const key = words(bag(effect)?.key, KEY_CHARS) ?? "unknown";
    const defines = (words(bag(effect)?.defines, 8_000) ?? "").split("\n").map(line => line.trim()).filter(Boolean).slice(0, DEFINES_LISTED);
    return { stage, key, defines };
  }), [] as ShaderOwners["effects"]);

  const scene = bag(source.scene);
  const seen = new Set<unknown>();
  const groups = new Map<string, ShaderOwners["materials"][number]>();
  const note = (material: unknown, meshes: number) => {
    if (!material) return;
    const first = !seen.has(material);
    seen.add(material);
    const plugins = guarded(() => {
      const list = bag(bag(material)?.pluginManager)?._plugins;
      return Array.isArray(list) ? list.map(plugin => words(bag(plugin)?.name) ?? words(call(plugin, "getClassName")) ?? "plugin").slice(0, 8) : [];
    }, [] as string[]);
    const name = words(bag(material)?.name) ?? "unnamed", kind = words(call(material, "getClassName")) ?? "Material";
    const key = `${kind}\0${name}\0${plugins.join(",")}`;
    const group = groups.get(key);
    if (group) { if (first) group.materials++; group.meshes += meshes; }
    else groups.set(key, { name, kind, plugins, materials: 1, meshes });
  };

  let meshesScanned = 0, scanLimited = false;
  if (stages.size) {
    guarded(() => {
      const meshes = scene?.meshes;
      if (Array.isArray(meshes)) for (const mesh of meshes) {
        if (meshesScanned >= MESH_SCAN_LIMIT) { scanLimited = true; break; }
        meshesScanned++;
        const subMeshes = bag(mesh)?.subMeshes;
        if (!Array.isArray(subMeshes)) continue;
        const sub = subMeshes.find(candidate => stages.has(bag(candidate)?.effect));
        if (sub) note(call(sub, "getMaterial") ?? bag(mesh)?.material, 1);
      }
      const materials = scene?.materials;
      if (Array.isArray(materials)) for (const material of materials) if (stages.has(call(material, "getEffect"))) note(material, 0);
    }, undefined);
  }

  const lights = guarded(() => {
    const list = scene?.lights;
    return Array.isArray(list) ? list.slice(0, LIGHTS_LISTED).map(light => {
      const enabled = call(light, "isEnabled"), intensity = bag(light)?.intensity;
      return { name: words(bag(light)?.name) ?? "unnamed", kind: words(call(light, "getClassName")) ?? "Light",
        enabled: typeof enabled === "boolean" ? enabled : null, intensity: typeof intensity === "number" ? intensity : null };
    }) : [];
  }, [] as ShaderOwners["scene"]["lights"]);
  const count = (read: () => unknown): number | null => guarded(() => { const value = read(); return Array.isArray(value) ? value.length : null; }, null);

  return {
    effects,
    materials: [...groups.values()].sort((a, b) => b.meshes - a.meshes || b.materials - a.materials).slice(0, MATERIALS_LISTED),
    meshesScanned, scanLimited,
    scene: { meshes: count(() => scene?.meshes), materials: count(() => scene?.materials), lightCount: count(() => scene?.lights), lights },
  };
}
