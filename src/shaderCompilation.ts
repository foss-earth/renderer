/**
 * Records why a WebGPU shader module failed to compile.
 *
 * `uncapturederror` only says "Shader 'fragment' parsing error. Concrete error
 * is available via `get_compilation_info`". The reason, the line and the source
 * come from `GPUShaderModule.getCompilationInfo()`, which nothing else calls.
 * This observer asks each module created on the device, keeps what a failing
 * one reports, and keeps the failing source so the failure can be replayed
 * offline. It reads results only: it never changes a module, a descriptor or the
 * order of calls, and a failure inside it is swallowed.
 */

/** One compiler message, as `getCompilationInfo()` reports it (lines and columns count from 1; 0 means no location). */
export interface ShaderMessage {
  type: string;
  lineNum: number;
  linePos: number;
  offset: number;
  length: number;
  message: string;
  shortened: boolean;
}

/** What a host can say about who uses a failed module. Every part is best effort. */
export interface ShaderOwners {
  effects: Array<{ stage: "vertex" | "fragment"; key: string; defines: string[] }>;
  /** Materials grouped by name, kind and plugins: Google tiles alone are hundreds of one name. */
  materials: Array<{ name: string; kind: string; plugins: string[]; materials: number; meshes: number }>;
  meshesScanned: number;
  scanLimited: boolean;
  scene: { meshes: number | null; materials: number | null; lightCount: number | null;
    lights: Array<{ name: string; kind: string; enabled: boolean | null; intensity: number | null }> };
}

export interface ShaderFailure {
  label: string;
  /** FNV-1a of the source, so the same source seen again is counted, not stored again. */
  hash: string;
  sourceChars: number;
  sourceLines: number;
  /** How many modules with this label and source failed. */
  count: number;
  createdMs: number;
  /** When `getCompilationInfo()` answered for the first of them. */
  reportedMs: number;
  engineFrame: number | null;
  phase: string;
  messageCount: number;
  messages: ShaderMessage[];
  /** The first lines: Babylon writes the shader's defines there as comments. */
  header: string[];
  /** Numbered lines around the first errors. */
  excerpt: string[];
  /** Where the module was created, without query strings. */
  stack: string[];
  owners: ShaderOwners | null;
}

export interface ShaderCompilationSnapshot {
  attached: boolean;
  /** Modules created while attached. */
  observed: number;
  compiled: number;
  failed: number;
  /** Compiled, but with warnings. */
  warned: number;
  /** `getCompilationInfo()` missing or rejected, for example on a lost device. */
  unreadable: number;
  pending: number;
  droppedFailures: number;
  failures: ShaderFailure[];
}

export interface ShaderCompilationOptions {
  now(): number;
  engineFrame?(): number | null;
  phase?(): string;
  /** Who uses this module; called once per distinct failure, after the answer arrives. */
  owners?(module: unknown): ShaderOwners | null;
  /** The first four distinct failures, as a short summary for the host's persistent trail. */
  onFailure?(summary: string): void;
}

interface RawMessage { message?: unknown; type?: unknown; lineNum?: unknown; linePos?: unknown; offset?: unknown; length?: unknown }
interface CompilationInfo { messages?: ArrayLike<RawMessage> }
interface ModuleLike { getCompilationInfo?(): Promise<CompilationInfo> }
interface Descriptor { label?: unknown; code?: unknown }
interface DeviceLike { createShaderModule?: (descriptor: Descriptor, ...rest: unknown[]) => unknown }

const MAX_FAILURES = 6;
const MAX_MESSAGES = 10;
const MESSAGE_CHARS = 1_500;
const SOURCES_KEPT = 2;
const SOURCE_CHARS = 65_536;
const HEADER_LINES = 12;
const EXCERPTS = 3;
const EXCERPT_CONTEXT = 3;
const LINE_CHARS = 240;
const STACK_FRAMES = 12;
const STACK_CHARS = 200;
const TRAIL_FAILURES = 4;

const fnv1a = (text: string): string => {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) { hash ^= text.charCodeAt(index); hash = Math.imul(hash, 0x01000193); }
  return (hash >>> 0).toString(16).padStart(8, "0");
};
const clip = (text: string, limit: number): string => text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
const whole = (value: unknown): number => typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
const indent = (text: string, spaces: number): string[] => text.split("\n").map(line => `${" ".repeat(spaces)}${line}`);

/** A stack frame without the query string or fragment of its URL, which can carry a token. */
export const sanitizeStackFrame = (line: string): string => clip(line.replace(/[?#][^\s)]*?(?=:\d+:\d+)/g, ""), STACK_CHARS);

/** The caller's frames, without the two of this file. */
function callStack(): string[] {
  const lines = (new Error().stack ?? "").split("\n").map(line => line.trim()).filter(line => line && line !== "Error");
  return lines.slice(2, 2 + STACK_FRAMES).map(sanitizeStackFrame);
}

/** Lines `wanted` of `lines`, numbered, with "..." where the numbering skips. */
function numbered(lines: readonly string[], wanted: Iterable<number>): string[] {
  const keep = [...wanted].filter(line => line >= 1 && line <= lines.length).sort((a, b) => a - b);
  const width = String(keep.at(-1) ?? 0).length;
  const out: string[] = [];
  keep.forEach((line, index) => {
    if (index > 0 && line !== keep[index - 1]! + 1) out.push("...");
    out.push(`${String(line).padStart(width)} | ${clip(lines[line - 1] ?? "", LINE_CHARS)}`);
  });
  return out;
}

/** A few lines for the persistent activity trail: the label, the first error and what used it. */
export function summarizeShaderFailure(failure: ShaderFailure): string {
  const first = failure.messages.find(message => message.type === "error") ?? failure.messages[0];
  const where = first && first.lineNum > 0 ? ` at line ${first.lineNum}:${first.linePos}` : "";
  const users = failure.owners?.materials.slice(0, 4).map(material => material.name).join(", ");
  return `Shader '${failure.label}' failed to compile (${failure.sourceChars} characters, hash ${failure.hash}, engine frame ${failure.engineFrame ?? "unknown"})${where}: `
    + `${clip((first?.message ?? "no message").replace(/\s+/g, " "), 700)}${users ? `; used by ${users}` : ""}`;
}

export function createShaderCompilationObserver(options: ShaderCompilationOptions) {
  let disposed = false;
  let observed = 0, compiled = 0, failed = 0, warned = 0, unreadable = 0, pending = 0, droppedFailures = 0, trailFailures = 0;
  let restore: (() => void) | null = null;
  const failures: ShaderFailure[] = [];
  /** The full source of the first failures only; it can be large and is not part of a snapshot. */
  const sources = new Map<ShaderFailure, { text: string; shortened: boolean }>();
  let sourcesKept = 0;

  const settle = (module: unknown, label: string, code: string, createdMs: number, frame: number | null, phase: string,
    stack: string[], raw: ArrayLike<RawMessage> | undefined) => {
    const all = Array.from(raw ?? []);
    const errors = all.filter(message => message.type === "error");
    if (!errors.length) { compiled++; if (all.some(message => message.type === "warning")) warned++; return; }
    failed++;
    const hash = fnv1a(code);
    const seen = failures.find(failure => failure.label === label && failure.hash === hash);
    if (seen) { seen.count++; return; }
    const lines = code.split("\n");
    const messages = [...errors, ...all.filter(message => message.type !== "error")].slice(0, MAX_MESSAGES).map(message => {
      const text = String(message.message ?? "").replace(/\r\n/g, "\n");
      return { type: String(message.type ?? "error"), lineNum: whole(message.lineNum), linePos: whole(message.linePos),
        offset: whole(message.offset), length: whole(message.length), message: clip(text, MESSAGE_CHARS), shortened: text.length > MESSAGE_CHARS };
    });
    const around = new Set<number>();
    for (const message of messages.filter(entry => entry.type === "error" && entry.lineNum > 0).slice(0, EXCERPTS)) {
      for (let line = message.lineNum - EXCERPT_CONTEXT; line <= message.lineNum + EXCERPT_CONTEXT; line++) around.add(line);
    }
    let owners: ShaderOwners | null = null;
    try { owners = options.owners?.(module) ?? null; } catch { /* Attribution is optional. */ }
    const failure: ShaderFailure = { label, hash, sourceChars: code.length, sourceLines: lines.length, count: 1, createdMs,
      reportedMs: options.now(), engineFrame: frame, phase, messageCount: all.length, messages,
      header: lines.slice(0, HEADER_LINES).map(line => clip(line, LINE_CHARS)), excerpt: numbered(lines, around), stack, owners };
    if (sourcesKept < SOURCES_KEPT) {
      sourcesKept++;
      sources.set(failure, { text: code.slice(0, SOURCE_CHARS), shortened: code.length > SOURCE_CHARS });
    }
    // Retain the first cause and the latest distinct failures.
    if (failures.length === MAX_FAILURES) { sources.delete(failures[1]!); failures.splice(1, 1); droppedFailures++; }
    failures.push(failure);
    try { if (trailFailures++ < TRAIL_FAILURES) options.onFailure?.(summarizeShaderFailure(failure)); }
    catch { /* Diagnostics must never interrupt compilation. */ }
  };

  const inspect = (module: unknown, descriptor: Descriptor | undefined, stack: string[]) => {
    observed++;
    const code = typeof descriptor?.code === "string" ? descriptor.code : "";
    const label = typeof descriptor?.label === "string" ? descriptor.label : "";
    const createdMs = options.now(), frame = options.engineFrame?.() ?? null, phase = options.phase?.() ?? "unknown";
    const read = (module as ModuleLike | null)?.getCompilationInfo;
    if (typeof read !== "function") { unreadable++; return; }
    let answer: Promise<CompilationInfo>;
    try { answer = Promise.resolve(Reflect.apply(read, module, [])); } catch { unreadable++; return; }
    pending++;
    answer.then(info => {
      pending--;
      if (disposed) return;
      try { settle(module, label, code, createdMs, frame, phase, stack, info?.messages); }
      catch { unreadable++; }
    }, () => { pending--; unreadable++; });
  };

  const detach = () => { restore?.(); restore = null; };
  return {
    /** Wraps the device's `createShaderModule` until `detach()`, passing every call and result through unchanged. */
    attach(device: object | null | undefined) {
      detach();
      if (disposed || !device) return;
      const target = device as DeviceLike;
      const original = target.createShaderModule;
      if (typeof original !== "function") return;
      const own = Object.prototype.hasOwnProperty.call(target, "createShaderModule");
      let live = true;
      const wrapper = function (this: unknown, ...args: unknown[]) {
        const module = Reflect.apply(original, this ?? target, args);
        if (live) { try { inspect(module, args[0] as Descriptor | undefined, callStack()); } catch { /* Never interrupt rendering. */ } }
        return module;
      };
      try { target.createShaderModule = wrapper; } catch { return; }
      restore = () => {
        live = false;
        // If something wrapped ours since, it keeps calling through this now inert wrapper.
        if (target.createShaderModule !== wrapper) return;
        if (own) target.createShaderModule = original; else delete target.createShaderModule;
      };
    },
    detach,
    dispose() { if (disposed) return; detach(); disposed = true; },
    snapshot(): ShaderCompilationSnapshot {
      return { attached: restore !== null, observed, compiled, failed, warned, unreadable, pending, droppedFailures,
        failures: failures.map(failure => structuredClone(failure)) };
    },
    /** Multi-line text for a report file: counts, then each failure with its messages and, for the first two, the full source. Every line after the first is indented. */
    report(): string {
      const verdict = failed ? `${failed} of ${observed} shader modules failed to compile` : `${observed} shader modules checked, none failed`;
      const out = [`Shader compilation: ${verdict}; ${compiled} compiled, ${warned} with warnings, ${unreadable} unreadable, ${pending} not answered yet${restore ? "" : "; not watching a device now"}.`];
      failures.forEach((failure, index) => out.push(...formatShaderFailure(failure, index + 1, failures.length, sources.get(failure))));
      if (droppedFailures) out.push(`  ${droppedFailures} further distinct failures were dropped to bound this report; the first and the latest ${MAX_FAILURES - 1} are kept.`);
      return out.join("\n");
    },
  };
}

export type ShaderCompilationObserver = ReturnType<typeof createShaderCompilationObserver>;

function formatShaderFailure(failure: ShaderFailure, ordinal: number, total: number, source: { text: string; shortened: boolean } | undefined): string[] {
  const out: string[] = [];
  out.push(`  Failure ${ordinal} of ${total}: label '${failure.label}', ${failure.sourceChars} characters, ${failure.sourceLines} lines, hash ${failure.hash}, seen ${failure.count} time${failure.count === 1 ? "" : "s"}.`);
  out.push(`    Created at ${failure.createdMs.toFixed(0)} ms, engine frame ${failure.engineFrame ?? "unknown"}, phase ${failure.phase}; the compiler answered at ${failure.reportedMs.toFixed(0)} ms.`);
  out.push(`    Compiler messages (${failure.messages.length} of ${failure.messageCount}):`);
  for (const message of failure.messages) {
    const where = message.lineNum > 0 ? ` at line ${message.lineNum}, column ${message.linePos}` : "";
    out.push(`      ${message.type}${where}${message.shortened ? " (shortened)" : ""}:`);
    out.push(...indent(message.message, 8));
  }
  const owners = failure.owners;
  if (owners) {
    out.push("    Used by (best effort, read from Babylon's internals):");
    if (!owners.effects.length) out.push("      No Babylon effect holds this module.");
    for (const effect of owners.effects) {
      out.push(`      ${effect.stage} stage of effect ${JSON.stringify(effect.key)}`);
      if (effect.defines.length) out.push(`        defines: ${effect.defines.join(" ")}`);
    }
    for (const material of owners.materials) {
      out.push(`      material ${JSON.stringify(material.name)} (${material.kind}${material.plugins.length ? `, plugins ${material.plugins.join(", ")}` : ""}): `
        + `${material.materials} material${material.materials === 1 ? "" : "s"} on ${material.meshes} mesh${material.meshes === 1 ? "" : "es"}`);
    }
    if (owners.scanLimited) out.push(`      The scan stopped after ${owners.meshesScanned} meshes.`);
    const scene = owners.scene;
    out.push(`      Scene: ${scene.meshes ?? "?"} meshes, ${scene.materials ?? "?"} materials, ${scene.lightCount ?? "?"} lights.`);
    for (const light of scene.lights) out.push(`        light ${JSON.stringify(light.name)} (${light.kind}), enabled ${light.enabled ?? "?"}, intensity ${light.intensity ?? "?"}`);
  }
  if (failure.stack.length) { out.push("    Created from:"); for (const frame of failure.stack) out.push(`      ${frame}`); }
  out.push("    First lines of the source (Babylon writes the shader's defines here as comments):");
  out.push(...indent(failure.header.join("\n"), 6));
  if (failure.excerpt.length) { out.push("    Around the first errors:"); out.push(...indent(failure.excerpt.join("\n"), 6)); }
  if (source) {
    out.push(`    Full source${source.shortened ? ` (the first ${SOURCE_CHARS} of ${failure.sourceChars} characters)` : ""}:`);
    const lines = source.text.split("\n");
    out.push(...indent(numbered(lines, lines.map((_, index) => index + 1)).join("\n"), 6));
  }
  return out;
}
