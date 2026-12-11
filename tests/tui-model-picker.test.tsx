import { expect, test } from "bun:test";
import { render } from "ink-testing-library";
import { Text } from "ink";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { useEffect } from "react";
import type { ChatSession } from "../src/chat/repl";
import type { ModelInfo, ProviderInfo, SessionSnapshot, TurnResult } from "../src/chat/agent-session";
import { TuiApp } from "../src/tui/app";
import { filterModels, modelDetail, orderModels, recordRecent, toggleFavorite, type ModelOption } from "../src/tui/models";
import { loadTuiConfig } from "../src/tui/theme";
import { useModelRefresh } from "../src/tui/use-model-refresh";

class FakeSession implements ChatSession {
  model = "p/m1";
  setModel(ref: string): string {
    this.model = ref;
    return ref;
  }
  listModels(): string[] {
    return ["p/m1", "p/m2", "p/fast"];
  }
  listModelInfo(): ModelInfo[] {
    return [
      {
        ref: "p/m1", provider: "p", id: "m1", tags: ["writing-code"], context: 8192, status: "active",
        price: { inputPerM: 1, outputPerM: 2, fonte: "test", verificado: true },
      },
      { ref: "p/m2", provider: "p", id: "m2", tags: ["fast"], context: 4096, status: "active" },
      { ref: "p/fast", provider: "p", id: "fast", tags: ["fast"], context: 4096, status: "active" },
      { ref: "p/g:free", provider: "p", id: "g:free", tags: ["fast"], context: 4096, status: "active" },
    ];
  }
  listProviders(): ProviderInfo[] {
    return [];
  }
  setProvider(name: string): string {
    return `${name}/m1`;
  }
  async send(): Promise<TurnResult> {
    throw new Error("não usado");
  }
  compact(): Promise<string> {
    return Promise.resolve("não usado");
  }
  clear(): Promise<void> {
    return Promise.resolve();
  }
  resume(_snapshot: SessionSnapshot): Promise<void> {
    return Promise.resolve();
  }
  snapshot(): SessionSnapshot {
    return {
      id: "s1", startedAt: "2026-10-29T00:00:00.000Z", model: this.model,
      messages: [], turns: 0, tokensIn: 0, tokensOut: 0, costUsd: null,
    };
  }
  close(): Promise<void> { return Promise.resolve(); }
}

async function waitFor(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timeout esperando o frame");
}

async function openPicker(instance: ReturnType<typeof render>): Promise<void> {
  instance.stdin.write("/model");
  instance.stdin.write("\r");
  await waitFor(() => instance.lastFrame()?.includes("Models") === true);
}

test("helpers do seletor: filtro, ordem, recente, favorito e detalhe", () => {
  const option = (id: string, tags: string[] = []): ModelOption => ({
    ref: `p/${id}`, provider: "p", id, tags, context: 8192, status: "active",
  });
  const a = option("a", ["writing-code"]);
  const b = option("b");
  const c = option("c");
  expect(filterModels([a, b], "writing").map((item) => item.id)).toEqual(["a"]);
  expect(filterModels([a, b], "P/B").map((item) => item.id)).toEqual(["b"]);
  expect(orderModels([a, b, c], ["p/c"], ["p/b", "p/ghost"]).map((item) => item.id)).toEqual(["c", "b", "a"]);
  expect(recordRecent("p/a", Array.from({ length: 10 }, (_, index) => `p/m${index}`))).toHaveLength(10);
  expect(toggleFavorite("p/a", ["p/a", "p/b"])).toEqual(["p/b"]);
  expect(modelDetail({ ...a, price: { inputPerM: 1, outputPerM: 2, fonte: "t", verificado: false } }))
    .toContain("in 1/M");
  expect(modelDetail(b)).toContain("n/d");
  // #511: FREE appears as free, never as n/d
  expect(modelDetail({ ...b, id: "b:free", ref: "p/b:free" })).toContain("price: free");
  expect(modelDetail({ ...b, id: "b:free", ref: "p/b:free" })).not.toContain("n/d");
  expect(modelDetail({ ...b, price: { inputPerM: 0, outputPerM: 0, fonte: "t", verificado: true } }))
    .toContain("price: free");
  // #921 slice 2d: the picker detail names where the row came from.
  expect(modelDetail({ ...b, source: "discovered" } as ModelOption)).toContain("discovered");
});

test("/model abre o seletor, filtra e troca o modelo persistindo o recente", async () => {
  const session = new FakeSession();
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-picker-"));
  const instance = render(<TuiApp session={session} cwd={cwd} />);
  try {
    await openPicker(instance);
    expect(instance.lastFrame()).toContain("p/m1");
    expect(instance.lastFrame()).toContain("context 8192");
    expect(instance.lastFrame()).toContain("in 1/M");
    // #511: the list line shows the price state (free for FREE, n/d for unknown)
    expect(instance.lastFrame()).toContain("free");
    expect(instance.lastFrame()).toContain("p/g:free active context 4096 · free");

    instance.stdin.write("m2");
    await waitFor(() => instance.lastFrame()?.includes("p/m2") === true && instance.lastFrame()?.includes("p/m1") === false);
    instance.stdin.write("\r");
    await waitFor(() => instance.lastFrame()?.includes("Models") === false);

    expect(session.model).toBe("p/m2");
    expect(loadTuiConfig(cwd)).toMatchObject({ lastModel: "p/m2", recentModels: ["p/m2"] });
  } finally {
    instance.unmount();
  }
});

test("esc fecha o seletor sem trocar o modelo e ctrl+f persiste o favorito", async () => {
  const session = new FakeSession();
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-picker-esc-"));
  const instance = render(<TuiApp session={session} cwd={cwd} />);
  try {
    await openPicker(instance);
    instance.stdin.write("\u0006");
    await waitFor(() => loadTuiConfig(cwd).favoriteModels?.includes("p/m1") === true);
    instance.stdin.write("\u001b");
    await waitFor(() => instance.lastFrame()?.includes("Models") === false);
    expect(session.model).toBe("p/m1");
    expect(loadTuiConfig(cwd).favoriteModels).toEqual(["p/m1"]);
  } finally {
    instance.unmount();
  }
});

test("busca aceita f no termo", async () => {
  const session = new FakeSession();
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-picker-search-"));
  const instance = render(<TuiApp session={session} cwd={cwd} />);
  try {
    await openPicker(instance);
    instance.stdin.write("fast");
    await waitFor(() => instance.lastFrame()?.includes("p/fast") === true && instance.lastFrame()?.includes("p/m1") === false);
    expect(instance.lastFrame()).toContain("search: fast");
    expect(loadTuiConfig(cwd).favoriteModels).toBeUndefined();
  } finally {
    instance.unmount();
  }
});

test("tab move e favoritar não troca a seleção", async () => {
  const session = new FakeSession();
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-picker-keys-"));
  const instance = render(<TuiApp session={session} cwd={cwd} />);
  try {
    await openPicker(instance);
    instance.stdin.write("\t");
    await waitFor(() => instance.lastFrame()?.includes(">   p/m2") === true);
    instance.stdin.write("\u0006");
    await waitFor(() => loadTuiConfig(cwd).favoriteModels?.includes("p/m2") === true);
    instance.stdin.write("\r");
    await waitFor(() => instance.lastFrame()?.includes("Models") === false);
    expect(session.model).toBe("p/m2");
  } finally {
    instance.unmount();
  }
});

test("model without metadata shows context n/d instead of zero", async () => {
  const session = new FakeSession();
  Object.defineProperty(session, "listModelInfo", { value: undefined });
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-picker-bare-"));
  const instance = render(<TuiApp session={session} cwd={cwd} />);
  try {
    await openPicker(instance);
    expect(instance.lastFrame()).toContain("context n/d");
    expect(instance.lastFrame()).toContain("unknown");
  } finally {
    instance.unmount();
  }
});

test("seletor agrupa por provider com cabeçalho `provider · n`", async () => {
  const session = new FakeSession();
  session.listModelInfo = () => [
    { ref: "nvidia/m1", provider: "nvidia", id: "m1", tags: ["writing-code"], context: 131072, status: "active" },
    { ref: "codex/gpt", provider: "codex", id: "gpt", tags: ["reasoning"], context: 400000, status: "active" },
  ];
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-picker-group-"));
  const instance = render(<TuiApp session={session} cwd={cwd} />);
  try {
    await openPicker(instance);
    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("codex · 1");
    expect(frame).toContain("nvidia · 1");
    expect(frame.indexOf("codex · 1")).toBeLessThan(frame.indexOf("nvidia · 1"));
  } finally {
    instance.unmount();
  }
});

test("/model refreshes provider discovery and lists a discovered id with its source", async () => {
  const session = new FakeSession();
  let release: (() => void) | undefined;
  let discovered = false;
  const staticInfo = session.listModelInfo.bind(session);
  session.listModelInfo = () => discovered
    ? [...staticInfo(), {
        ref: "p/api-model", provider: "p", id: "api-model", tags: [], context: 2048, status: "active",
        source: "discovered" as const,
      }]
    : staticInfo();
  (session as unknown as { refreshModels: () => Promise<{ added: number; errors: never[] }> }).refreshModels = () =>
    new Promise((resolve) => {
      release = () => {
        discovered = true;
        resolve({ added: 1, errors: [] });
      };
    });
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-picker-refresh-"));
  const instance = render(<TuiApp session={session} cwd={cwd} />);
  try {
    await waitFor(() => instance.lastFrame()?.includes("enter sends") === true);
    instance.stdin.write("/model");
    instance.stdin.write("\r");
    await waitFor(() => instance.lastFrame()?.includes("refreshing models") === true);
    expect(instance.lastFrame()).not.toContain("api-model");
    release?.();
    await waitFor(() => instance.lastFrame()?.includes("api-model") === true);
    expect(instance.lastFrame()).not.toContain("refreshing models");
  } finally {
    instance.unmount();
  }
});

test("renders a hostile discovered id inert (#934)", async () => {
  const hostile = "evil\u001b]0;spoof\u0007";
  const session = new FakeSession();
  session.listModelInfo = () => [
    { ref: `p/${hostile}`, provider: "p", id: hostile, tags: [], context: 1024, status: "active", source: "discovered" as const },
  ];
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-picker-escape-"));
  const instance = render(<TuiApp session={session} cwd={cwd} />);
  try {
    await openPicker(instance);
    const frame = instance.lastFrame() ?? "";
    expect(frame).not.toContain("\u001b]0;spoof");
    expect(frame).not.toContain("\u0007");
    expect(modelDetail({ ref: `p/${hostile}`, provider: "p", id: hostile, tags: [], status: "active" }))
      .not.toContain("\u001b");
  } finally {
    instance.unmount();
  }
});

test("a rejected refresh reports an error line (#936 review)", async () => {
  const pushed: Array<{ kind: string; text: string }> = [];
  const session = { refreshModels: () => Promise.reject(new Error("boom")) } as unknown as ChatSession;
  function Harness() {
    const { refresh } = useModelRefresh({ session, push: (added) => { pushed.push(...added); } });
    useEffect(() => { refresh(); }, []);
    return <Text>idle</Text>;
  }
  const instance = render(<Harness />);
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(pushed.at(-1)?.kind).toBe("error");
  expect(pushed.at(-1)?.text).toContain("boom");
  instance.unmount();
});


