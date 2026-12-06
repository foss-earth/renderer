import { describe, expect, it, vi } from "vitest";
import { createShaderCompilationObserver, sanitizeStackFrame, summarizeShaderFailure, type ShaderOwners } from "../src/shaderCompilation.js";

type Answer = { messages: Array<{ type: string; message: string; lineNum?: number; linePos?: number; offset?: number; length?: number }> } | "reject" | "missing" | "throw";

/** A device like the browser's: the method lives on the prototype, and each module answers `getCompilationInfo()` later. */
class FakeDevice {
  created: Array<{ label?: string; code: string }> = [];
  constructor(private readonly answer: (code: string) => Answer) {}
  createShaderModule(descriptor: { label?: string; code: string }) {
    this.created.push(descriptor);
    const answer = this.answer(descriptor.code);
    const module: Record<string, unknown> = { descriptor, receivedBy: this };
    if (answer !== "missing") module.getCompilationInfo = () => answer === "reject" ? Promise.reject(new Error("device lost"))
      : answer === "throw" ? (() => { throw new Error("no"); })() : Promise.resolve(answer);
    return module;
  }
}

const settled = () => new Promise<void>(resolve => setTimeout(resolve, 0));
const source = (lines: number, bad = 0) => Array.from({ length: lines }, (_, index) => index + 1 === bad ? `let broken = ;` : `// line ${index + 1}`).join("\n");
const error = (lineNum: number, message = "expected expression") => ({ type: "error", message, lineNum, linePos: 15 });
function observe(device: object | null, extra: Partial<Parameters<typeof createShaderCompilationObserver>[0]> = {}) {
  let now = 1000;
  const onFailure = vi.fn();
  const observer = createShaderCompilationObserver({ now: () => now, engineFrame: () => 58, phase: () => "frame ended", onFailure, ...extra });
  observer.attach(device);
  return { observer, onFailure, advance: (ms: number) => { now += ms; } };
}

describe("shader compilation observer", () => {
  it("passes every call and result through unchanged and counts modules that compile", async () => {
    const device = new FakeDevice(() => ({ messages: [] }));
    const { observer, onFailure } = observe(device);
    const descriptor = { label: "vertex", code: source(4) };
    const module = device.createShaderModule(descriptor) as { descriptor: unknown; receivedBy: unknown };
    expect(module.descriptor).toBe(descriptor);
    expect(module.receivedBy).toBe(device);
    await settled();
    expect(observer.snapshot()).toMatchObject({ attached: true, observed: 1, compiled: 1, failed: 0, pending: 0, failures: [] });
    expect(observer.report()).toMatch(/^Shader compilation: 1 shader modules checked, none failed; 1 compiled/);
    expect(onFailure).not.toHaveBeenCalled();
  });

  it("keeps the compiler's message, the lines around it, the defines header and the full source of a failed module", async () => {
    const code = ["//#define LIGHT1", "//#define EXHAUST", ...source(30, 20).split("\n")].join("\n");
    const device = new FakeDevice(() => ({ messages: [error(22, "expected expression, found ';'\n  let broken = ;\n                 ^")] }));
    const owners: ShaderOwners = { effects: [{ stage: "fragment", key: "engine-exhaust", defines: ["LIGHT1"] }],
      materials: [{ name: "engine-exhaust", kind: "ShaderMaterial", plugins: [], materials: 1, meshes: 2 }], meshesScanned: 40, scanLimited: false,
      scene: { meshes: 40, materials: 6, lightCount: 1, lights: [{ name: "engine-exhaust-scene-light", kind: "PointLight", enabled: true, intensity: 1.5 }] } };
    const { observer, onFailure } = observe(device, { owners: () => owners });
    device.createShaderModule({ label: "fragment", code });
    await settled();
    const [failure] = observer.snapshot().failures;
    expect(failure).toMatchObject({ label: "fragment", sourceChars: code.length, sourceLines: 32, count: 1, engineFrame: 58, phase: "frame ended",
      createdMs: 1000, owners, messages: [{ type: "error", lineNum: 22, linePos: 15, shortened: false }] });
    expect(failure!.hash).toMatch(/^[0-9a-f]{8}$/);
    expect(failure!.header.slice(0, 2)).toEqual(["//#define LIGHT1", "//#define EXHAUST"]);
    expect(failure!.excerpt).toEqual(["19 | // line 17", "20 | // line 18", "21 | // line 19", "22 | let broken = ;", "23 | // line 21", "24 | // line 22", "25 | // line 23"]);
    expect(onFailure).toHaveBeenCalledOnce();
    expect(onFailure.mock.calls[0]![0]).toBe(summarizeShaderFailure(failure!));
    expect(onFailure.mock.calls[0]![0]).toMatch(/Shader 'fragment' failed to compile \(.*engine frame 58\) at line 22:15: expected expression.*used by engine-exhaust/);

    const lines = observer.report().split("\n");
    expect(lines[0]).toMatch(/^Shader compilation: 1 of 1 shader modules failed to compile; 0 compiled/);
    // The report splitter starts a new file at any unindented "Heading:" line, so nothing after the first may be one.
    expect(lines.slice(1).every(line => line.startsWith(" "))).toBe(true);
    expect(lines).toContain("      error at line 22, column 15:");
    expect(lines).toContain("        expected expression, found ';'");
    expect(lines).toContain('        light "engine-exhaust-scene-light" (PointLight), enabled true, intensity 1.5');
    expect(lines).toContain('      material "engine-exhaust" (ShaderMaterial): 1 material on 2 meshes');
    expect(lines.some(line => /^ {6}22 \| let broken = ;$/.test(line))).toBe(true);
    expect(lines.some(line => line.trim() === "Full source:")).toBe(true);
    expect(lines.some(line => /^ {6}32 \| \/\/ line 30$/.test(line))).toBe(true);
  });

  it("counts a repeated source once, keeps the first cause and the latest failures, and holds source only for the first two", async () => {
    const device = new FakeDevice(code => ({ messages: [error(Number(/line (\d+)/.exec(code)?.[1] ?? 1))] }));
    const { observer, onFailure } = observe(device);
    const same = "// line 1\nlet a = ;";
    for (let i = 0; i < 3; i++) device.createShaderModule({ label: "fragment", code: same });
    for (let i = 0; i < 8; i++) device.createShaderModule({ label: "fragment", code: `// line ${i + 2}\nlet v${i} = ;` });
    await settled();
    const snapshot = observer.snapshot();
    expect(snapshot).toMatchObject({ observed: 11, failed: 11, droppedFailures: 3 });
    expect(snapshot.failures).toHaveLength(6);
    expect(snapshot.failures[0]).toMatchObject({ count: 3, sourceChars: same.length });
    expect(snapshot.failures.at(-1)!.sourceChars).toBeGreaterThan(0);
    expect(onFailure).toHaveBeenCalledTimes(4);
    const report = observer.report();
    // Only the first two distinct failures ever kept source, and the second was evicted, so one is shown.
    expect(report.split("\n").filter(line => line.trim() === "Full source:")).toHaveLength(1);
    expect(report).toContain("3 further distinct failures were dropped");
    const edited = observer.snapshot(); edited.failures[0]!.label = "edited";
    expect(observer.snapshot().failures[0]!.label).toBe("fragment");
  });

  it("counts modules it cannot read instead of throwing, including a rejected answer from a lost device", async () => {
    const answers: Answer[] = ["reject", "missing", "throw"];
    const device = new FakeDevice(() => answers.shift()!);
    const { observer } = observe(device);
    for (let i = 0; i < 3; i++) device.createShaderModule({ label: "fragment", code: source(3) });
    await settled();
    expect(observer.snapshot()).toMatchObject({ observed: 3, unreadable: 3, compiled: 0, failed: 0, pending: 0 });
  });

  it("counts warnings, and swallows a throwing owner lookup or trail callback", async () => {
    const device = new FakeDevice(code => code.includes("warn") ? { messages: [{ type: "warning", message: "unused", lineNum: 1 }] } : { messages: [error(1)] });
    const { observer } = observe(device, { owners: () => { throw new Error("internals changed"); }, onFailure: () => { throw new Error("trail full"); } });
    device.createShaderModule({ label: "fragment", code: "// warn" });
    device.createShaderModule({ label: "fragment", code: "let x = ;" });
    await settled();
    expect(observer.snapshot()).toMatchObject({ compiled: 1, warned: 1, failed: 1, failures: [{ owners: null }] });
  });

  it("restores the prototype method on detach, a replaced own method, and leaves a later wrapper intact", async () => {
    const device = new FakeDevice(() => ({ messages: [] }));
    const { observer } = observe(device);
    expect(Object.prototype.hasOwnProperty.call(device, "createShaderModule")).toBe(true);
    observer.detach();
    expect(Object.prototype.hasOwnProperty.call(device, "createShaderModule")).toBe(false);
    device.createShaderModule({ code: "x" });
    await settled();
    expect(observer.snapshot()).toMatchObject({ attached: false, observed: 0 });

    const own = { calls: 0, createShaderModule(this: { calls: number }) { this.calls++; return {}; } };
    const original = own.createShaderModule;
    observe(own).observer.detach();
    expect(own.createShaderModule).toBe(original);

    // Something that wrapped ours afterwards stays in place, and ours stops observing.
    const second = observe(own);
    const ours = own.createShaderModule;
    const later = function (this: typeof own, ...args: unknown[]) { return Reflect.apply(ours, this, args); };
    own.createShaderModule = later as unknown as typeof own.createShaderModule;
    second.observer.detach();
    expect(own.createShaderModule).toBe(later);
    own.createShaderModule();
    expect(own.calls).toBe(1);
    expect(second.observer.snapshot().observed).toBe(0);
  });

  it("ignores answers that arrive after disposal, and a device without the method", async () => {
    const device = new FakeDevice(() => ({ messages: [error(1)] }));
    const { observer, onFailure } = observe(device);
    device.createShaderModule({ label: "fragment", code: "let x = ;" });
    observer.dispose();
    await settled();
    expect(observer.snapshot()).toMatchObject({ failed: 0, failures: [] });
    expect(onFailure).not.toHaveBeenCalled();
    observer.attach(new FakeDevice(() => ({ messages: [] })));
    expect(observer.snapshot().attached).toBe(false);
    const bare = observe({});
    expect(bare.observer.snapshot().attached).toBe(false);
    expect(observe(null).observer.report()).toContain("not watching a device now");
  });

  it("bounds a long compiler message and says so", async () => {
    const device = new FakeDevice(() => ({ messages: [error(1, "x".repeat(5_000))] }));
    const { observer } = observe(device);
    device.createShaderModule({ label: "fragment", code: "let x = ;" });
    await settled();
    const message = observer.snapshot().failures[0]!.messages[0]!;
    expect(message).toMatchObject({ shortened: true });
    expect(message.message).toHaveLength(1_500);
  });

  it("keeps stack frames without their query strings or fragments, in the Firefox and Chrome formats", () => {
    expect(sanitizeStackFrame("fn@https://h.test/assets/index-Dr6jpA-Q.js?v=1&t=abc:12:34")).toBe("fn@https://h.test/assets/index-Dr6jpA-Q.js:12:34");
    expect(sanitizeStackFrame("at f (https://h.test/a.js?x=1#y:5:6)")).toBe("at f (https://h.test/a.js:5:6)");
    expect(sanitizeStackFrame("at plain (https://h.test/a.js:5:6)")).toBe("at plain (https://h.test/a.js:5:6)");
    expect(sanitizeStackFrame(`at long (${"a".repeat(400)}.js:1:2)`)).toHaveLength(200);
  });
});
