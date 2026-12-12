import { expect, test } from "bun:test";
import { render } from "ink-testing-library";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateConfig, type AstroConfig } from "../src/core/config";
import { ProviderScreen, listActions } from "../src/tui/provider-screen";
import { ProfileManager } from "../src/providers/profile-manager";
import { Vault, type VaultBackend } from "../src/vault";
import { getThemeColors } from "../src/tui/theme";
import { runCommand } from "../src/tui/commands";
import type { ModelOption } from "../src/tui/models";
import type { ChatSession } from "../src/chat/repl";

const colors = getThemeColors("dark");

function project() {
  return validateConfig({
    providers: { p: { kind: "openai-compat", baseUrl: "https://p.example/v1", credentialRef: "KEY" } },
    models: [{ provider: "p", id: "m1", tags: ["writing-code"], context: 8192 }],
    agent: { model: "p/m1", maxSteps: 2, tools: ["read_file"] },
    paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
  });
}

function manager() {
  const home = mkdtempSync(join(tmpdir(), "astro-tui-provider-"));
  // The removal's audit/ledger resolve against the manager's cwd: a temp dir keeps the checkout clean.
  const projectDir = mkdtempSync(join(tmpdir(), "astro-tui-project-"));
  return new ProfileManager({ project: project(), configPath: join(projectDir, "astro.config.json"), cwd: projectDir, env: { ASTRO_HOME: home } });
}

function codexManager() {
  const home = mkdtempSync(join(tmpdir(), "astro-tui-codex-"));
  const projectDir = mkdtempSync(join(tmpdir(), "astro-tui-codex-project-"));
  const project = validateConfig({
    providers: { c: { kind: "codex-oauth", credentialsPath: join(home, "auth.json") } },
    models: [{ provider: "c", id: "gpt-5.5", tags: ["writing-code"], context: 8192 }],
    agent: { model: "c/gpt-5.5", maxSteps: 2, tools: ["read_file"] },
    paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
  });
  return new ProfileManager({ project, configPath: join(projectDir, "astro.config.json"), cwd: projectDir, env: { ASTRO_HOME: home } });
}

async function waitFor(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timeout esperando o frame");
}

test("lista providers com marcador e origem", async () => {
  const instance = render(
    <ProviderScreen
      manager={manager()}
      colors={colors}
      currentModel="p/m1"
      onClose={() => undefined}
      onActivate={() => undefined}
    />,
  );
  await waitFor(() => instance.lastFrame()?.includes("Providers") === true);
  const frame = instance.lastFrame() ?? "";
  expect(frame).toContain("in use: p/m1");
  expect(frame).toContain("p (p)");
  expect(frame).toContain("[project]");
  expect(frame).toContain("a add");
  instance.unmount();
});

test("ctrl+c fecha a tela de providers", async () => {
  let closed = 0;
  const instance = render(
    <ProviderScreen
      manager={manager()}
      colors={colors}
      onClose={() => { closed++; }}
      onActivate={() => undefined}
    />,
  );
  try {
    await waitFor(() => instance.lastFrame()?.includes("Providers") === true);
    instance.stdin.write("\u0003");
    await waitFor(() => closed === 1);
  } finally {
    instance.unmount();
  }
});

test("t pede confirmação, cancela sem chamada e executa com enter", async () => {
  let calls = 0;
  const instance = render(
    <ProviderScreen
      manager={manager()}
      colors={colors}
      onClose={() => undefined}
      onActivate={() => undefined}
      onTest={async () => { calls++; return { name: "provider:p", status: "ok", latencyMs: 12 }; }}
    />,
  );
  try {
    await waitFor(() => instance.lastFrame()?.includes("Providers") === true);
    instance.stdin.write("t");
    await waitFor(() => instance.lastFrame()?.includes("Test p?") === true);
    expect(calls).toBe(0);
    instance.stdin.write("\u001b");
    await waitFor(() => instance.lastFrame()?.includes("Providers") === true);
    expect(calls).toBe(0);
    instance.stdin.write("t");
    await waitFor(() => instance.lastFrame()?.includes("Test p?") === true);
    instance.stdin.write("\r");
    await waitFor(() => instance.lastFrame()?.includes("ok · 12ms") === true);
    expect(calls).toBe(1);
  } finally {
    instance.unmount();
  }
});

test("resultado down mostra classe de erro e latência", async () => {
  const instance = render(
    <ProviderScreen
      manager={manager()}
      colors={colors}
      onClose={() => undefined}
      onActivate={() => undefined}
      onTest={async () => ({ name: "provider:p", status: "down", latencyMs: 7, detail: "HTTP 401 em GET /models" })}
    />,
  );
  try {
    await waitFor(() => instance.lastFrame()?.includes("Providers") === true);
    instance.stdin.write("t");
    await waitFor(() => instance.lastFrame()?.includes("Test p?") === true);
    instance.stdin.write("\r");
    await waitFor(() => instance.lastFrame()?.includes("down (auth) · 7ms") === true);
  } finally {
    instance.unmount();
  }
});

test("l inicia o login Codex, mostra o código e ativa ao concluir", async () => {
  let finish: ((value: unknown) => void) | undefined;
  const done = new Promise<unknown>((resolve) => { finish = resolve; });
  let activated = "";
  const instance = render(
    <ProviderScreen
      manager={codexManager()}
      colors={colors}
      onClose={() => undefined}
      onActivate={(id) => { activated = id; }}
      onChanged={() => undefined}
      onLogin={async () => ({
        device: { deviceAuthId: "dev-1", userCode: "ABCD-1234", verificationUrl: "https://auth.openai.com/codex/device", intervalMs: 1000 },
        done: done as never,
      })}
    />,
  );
  try {
    await waitFor(() => instance.lastFrame()?.includes("Providers") === true);
    instance.stdin.write("l");
    await waitFor(() => instance.lastFrame()?.includes("ASTRO vault") === true);
    instance.stdin.write("\r");
    await waitFor(() => instance.lastFrame()?.includes("ABCD-1234") === true);
    expect(instance.lastFrame()).toContain("https://auth.openai.com/codex/device");
    finish!({});
    await waitFor(() => instance.lastFrame()?.includes("login complete") === true);
    expect(activated).toBe("c");
  } finally {
    instance.unmount();
  }
});

test("esc durante o login Codex aborta a espera", async () => {
  let signal: AbortSignal | undefined;
  let finish: ((value: unknown) => void) | undefined;
  const done = new Promise<unknown>((resolve) => { finish = resolve; });
  const instance = render(
    <ProviderScreen
      manager={codexManager()}
      colors={colors}
      onClose={() => undefined}
      onActivate={() => undefined}
      onLogin={async (_id, received) => {
        signal = received;
        return {
          device: { deviceAuthId: "dev-1", userCode: "WXYZ-9999", verificationUrl: "https://auth.openai.com/codex/device", intervalMs: 1000 },
          done: done as never,
        };
      }}
    />,
  );
  try {
    await waitFor(() => instance.lastFrame()?.includes("Providers") === true);
    instance.stdin.write("l");
    await waitFor(() => instance.lastFrame()?.includes("ASTRO vault") === true);
    instance.stdin.write("\r");
    await waitFor(() => instance.lastFrame()?.includes("WXYZ-9999") === true);
    instance.stdin.write("\u001b");
    await waitFor(() => instance.lastFrame()?.includes("login cancelled") === true);
    expect(signal?.aborted).toBe(true);
    finish!({});
  } finally {
    instance.unmount();
  }
});

test("a abre o formulário e salva um provider custom", async () => {
  const m = manager();
  const activated: string[] = [];
  const order: string[] = [];
  const instance = render(
    <ProviderScreen
      manager={m}
      colors={colors}
      initial={{ mode: "add" }}
      onClose={() => undefined}
      onActivate={(id) => { activated.push(id); order.push("activate"); }}
      onChanged={() => order.push("changed")}
    />,
  );
  await waitFor(() => instance.lastFrame()?.includes("Start from?") === true);
  instance.stdin.write("\r");
  await waitFor(() => instance.lastFrame()?.includes("Name") === true);
  instance.stdin.write("Local");
  instance.stdin.write("\r");
  await waitFor(() => instance.lastFrame()?.includes("Base URL") === true);
  instance.stdin.write("http://localhost:1/v1");
  await waitFor(() => instance.lastFrame()?.includes("http://localhost:1/v1") === true);
  instance.stdin.write("\r");
  await waitFor(() => instance.lastFrame()?.includes("Models") === true);
  instance.stdin.write("m1");
  await waitFor(() => instance.lastFrame()?.includes("m1") === true);
  instance.stdin.write("\r");
  await waitFor(() => instance.lastFrame()?.includes("Key variable") === true);
  instance.stdin.write("\r");
  await waitFor(() => instance.lastFrame()?.includes("Confirm") === true);
  instance.stdin.write("\r");
  await waitFor(() => instance.lastFrame()?.includes("saved: local") === true);
  expect(m.list().map((item) => item.id)).toContain("local");
  expect(activated).toContain("local");
  expect(order).toEqual(["changed", "activate"]);
  instance.unmount();
});

test("add command forwards its initial provider name", async () => {
  const instance = render(
    <ProviderScreen
      manager={manager()}
      colors={colors}
      initial={{ mode: "add", target: "Work" }}
      onClose={() => undefined}
      onActivate={() => undefined}
    />,
  );
  try {
    await waitFor(() => frame(instance).includes("Start from?"));
    instance.stdin.write("\r");
    await waitFor(() => frame(instance).includes("Name [Work]"));
    instance.stdin.write("\r");
    await waitFor(() => frame(instance).includes("Base URL"));
  } finally {
    instance.unmount();
  }
});

test("initial add name does not leak into a second add", async () => {
  const m = manager();
  const instance = render(
    <ProviderScreen
      manager={m}
      colors={colors}
      initial={{ mode: "add", target: "Work" }}
      onClose={() => undefined}
      onActivate={() => undefined}
    />,
  );
  try {
    await fillCredentialsStep(instance, "");
    instance.stdin.write("\r");
    await waitFor(() => frame(instance).includes("Confirm"));
    instance.stdin.write("\r");
    await waitFor(() => frame(instance).includes("saved: work"));

    instance.stdin.write("a");
    await waitFor(() => frame(instance).includes("Start from?"));
    instance.stdin.write("\r");
    await waitFor(() => frame(instance).includes("Name"));
    expect(frame(instance)).not.toContain("Name [Work]");

    instance.stdin.write("Second");
    instance.stdin.write("\r");
    await waitFor(() => frame(instance).includes("Base URL"));
    instance.stdin.write("http://localhost:2/v1");
    instance.stdin.write("\r");
    await waitFor(() => frame(instance).includes("Models"));
    instance.stdin.write("m1");
    instance.stdin.write("\r");
    await waitFor(() => frame(instance).includes("Key variable"));
    instance.stdin.write("\r");
    await waitFor(() => frame(instance).includes("Confirm"));
    instance.stdin.write("\r");
    await waitFor(() => frame(instance).includes("saved: second"));
    expect(m.list().map((item) => item.id)).toContain("work");
    expect(m.list().map((item) => item.id)).toContain("second");
  } finally {
    instance.unmount();
  }
});

test("negative confirmation returns to the provider list without saving", async () => {
  const m = manager();
  const instance = render(
    <ProviderScreen
      manager={m}
      colors={colors}
      initial={{ mode: "add" }}
      onClose={() => undefined}
      onActivate={() => undefined}
    />,
  );
  try {
    await fillCredentialsStep(instance);
    instance.stdin.write("\r");
    await waitFor(() => frame(instance).includes("Confirm"));
    instance.stdin.write("n");
    instance.stdin.write("\r");
    await waitFor(() => frame(instance).includes("Providers"));
    expect(frame(instance)).not.toContain("New provider");
    expect(m.list().some((item) => item.id === "local")).toBe(false);
  } finally {
    instance.unmount();
  }
});

const fakeSecret = ["s", "k", "-"].join("") + "live-abcdef12345";

const frame = (instance: ReturnType<typeof render>): string => instance.lastFrame() ?? "";

async function fillCredentialsStep(instance: ReturnType<typeof render>, name = "Local"): Promise<void> {
  await waitFor(() => frame(instance).includes("Start from?"));
  instance.stdin.write("\r");
  await waitFor(() => frame(instance).includes("Name"));
  if (name !== "") instance.stdin.write(name);
  instance.stdin.write("\r");
  await waitFor(() => frame(instance).includes("Base URL"));
  instance.stdin.write("http://localhost:1/v1");
  await waitFor(() => frame(instance).includes("http://localhost:1/v1"));
  instance.stdin.write("\r");
  await waitFor(() => frame(instance).includes("Models"));
  instance.stdin.write("m1");
  await waitFor(() => frame(instance).includes("m1"));
  instance.stdin.write("\r");
  await waitFor(() => frame(instance).includes("Key variable"));
}

test("chave colada vai para o cofre e o perfil usa vault:<id> (#350)", async () => {
  const m = manager();
  let savedProvider = "";
  let savedSecret = "";
  const instance = render(
    <ProviderScreen
      manager={m}
      colors={colors}
      initial={{ mode: "add" }}
      onClose={() => undefined}
      onActivate={() => undefined}
      onSaveSecret={(providerId, secret) => {
        savedProvider = providerId;
        savedSecret = secret;
        return "vault:cred-12345678";
      }}
      onDiscardSecret={() => undefined}
    />,
  );
  try {
    await fillCredentialsStep(instance);
    instance.stdin.write(fakeSecret);
    await waitFor(() => frame(instance).includes("******"));
    instance.stdin.write("\r");
    await waitFor(() => frame(instance).includes("Confirm"));
    expect(frame(instance)).toContain("vault:<new>");
    expect(frame(instance)).not.toContain(fakeSecret);
    instance.stdin.write("\r");
    await waitFor(() => frame(instance).includes("saved: local"));
    expect(savedProvider).toBe("local");
    expect(savedSecret).toBe(fakeSecret);
    const stored = m.list().find((item) => item.id === "local");
    expect(stored?.credentialRef).toBe("vault:cred-12345678");
    expect(JSON.stringify(m.list())).not.toContain(fakeSecret);
    expect(frame(instance)).not.toContain(fakeSecret);
  } finally {
    instance.unmount();
  }
});

test("chave sem cofre disponível não grava o perfil nem ecoa o segredo (#350)", async () => {
  const m = manager();
  const instance = render(
    <ProviderScreen
      manager={m}
      colors={colors}
      initial={{ mode: "add" }}
      onClose={() => undefined}
      onActivate={() => undefined}
    />,
  );
  try {
    await fillCredentialsStep(instance);
    instance.stdin.write(fakeSecret);
    await waitFor(() => frame(instance).includes("******"));
    instance.stdin.write("\r");
    await waitFor(() => frame(instance).includes("credential vault unavailable"));
    expect(frame(instance)).toContain("Key variable");
    expect(frame(instance)).not.toContain(fakeSecret);
    expect(m.list().some((item) => item.id === "local")).toBe(false);
  } finally {
    instance.unmount();
  }
});

test("entrada que não é env nem chave reconhecível fica no passo (#350)", async () => {
  const m = manager();
  const instance = render(
    <ProviderScreen
      manager={m}
      colors={colors}
      initial={{ mode: "add" }}
      onClose={() => undefined}
      onActivate={() => undefined}
      onSaveSecret={() => "vault:cred-12345678"}
    />,
  );
  try {
    await fillCredentialsStep(instance);
    instance.stdin.write("minha-chave");
    await waitFor(() => frame(instance).includes("***********")); // 11 chars
    instance.stdin.write("\r");
    await waitFor(() => frame(instance).includes("paste the full key"));
    expect(frame(instance)).toContain("Key variable");
    expect(m.list().some((item) => item.id === "local")).toBe(false);
  } finally {
    instance.unmount();
  }
});

test("edit preserva headers e remove confirma", async () => {
  const m = manager();
  const added = m.add({
    name: "Casa",
    kind: "openai-compat",
    baseUrl: "https://casa.example/v1",
    credentialRef: "KEY",
    headers: { "X-Title": "ASTRO" },
    models: [{ id: "m1", tags: ["writing-code"], context: 8192 }],
  });
  const edit = render(
    <ProviderScreen
      manager={m}
      colors={colors}
      initial={{ mode: "edit", target: added.id }}
      onClose={() => undefined}
      onActivate={() => undefined}
    />,
  );
  await waitFor(() => edit.lastFrame()?.includes("Edit casa") === true);
  for (const label of ["Base URL", "Models", "Key variable", "Confirm"]) {
    edit.stdin.write("\r");
    await waitFor(() => edit.lastFrame()?.includes(label) === true);
  }
  edit.stdin.write("\r");
  await waitFor(() => edit.lastFrame()?.includes("saved: casa") === true);
  expect(m.list().find((item) => item.id === "casa")?.headers).toEqual({ "X-Title": "ASTRO" });
  expect(m.list().find((item) => item.id === "casa")?.credentialRef).toBe("KEY");
  edit.unmount();

  const remove = render(
    <ProviderScreen
      manager={m}
      colors={colors}
      initial={{ mode: "remove", target: "casa" }}
      onClose={() => undefined}
      onActivate={() => undefined}
    />,
  );
  await waitFor(() => remove.lastFrame()?.includes("Remove Casa?") === true);
  remove.stdin.write("s");
  await waitFor(() => remove.lastFrame()?.includes("removed: casa") === true);
  expect(m.list().some((item) => item.id === "casa")).toBe(false);
  remove.unmount();
});

test("add pelo catálogo na TUI persiste quotaDomain", async () => {
  const m = manager();
  const instance = render(
    <ProviderScreen manager={m} colors={colors} initial={{ mode: "add" }} onClose={() => undefined} onActivate={() => undefined} />,
  );
  await waitFor(() => instance.lastFrame()?.includes("Start from?") === true);
  instance.stdin.write("\u001B[B");
  await waitFor(() => instance.lastFrame()?.includes("> nvidia") === true);
  instance.stdin.write("\r");
  await waitFor(() => instance.lastFrame()?.includes("Name") === true);
  for (const label of ["Base URL", "Models", "Key variable", "Confirm"]) {
    instance.stdin.write("\r");
    await waitFor(() => instance.lastFrame()?.includes(label) === true);
  }
  instance.stdin.write("\r");
  await waitFor(() => instance.lastFrame()?.includes("saved: nvidia") === true);
  expect(m.list().find((item) => item.id === "nvidia")?.quotaDomain).toBe("nvidia");
  expect(m.list().find((item) => item.id === "nvidia")?.credentialRef).toBe("NVIDIA_API_KEY");
  instance.unmount();
});

test("add pelo catálogo com id reservado pelo ambiente mostra a variável que reserva o id (#996)", async () => {
  // sentinel construído em runtime para não disparar o gate de segredos (GitGuardian/gitleaks)
  const secret = ["sk", "-sentinel-996-"].join("") + "nao-vazar";
  const home = mkdtempSync(join(tmpdir(), "astro-tui-provider-996-"));
  const m = new ProfileManager({ project: project(), env: { ASTRO_HOME: home, NVIDIA_API_KEY: secret } });
  const instance = render(
    <ProviderScreen manager={m} colors={colors} initial={{ mode: "add" }} onClose={() => undefined} onActivate={() => undefined} />,
  );
  try {
    await waitFor(() => instance.lastFrame()?.includes("Start from?") === true);
    instance.stdin.write("\u001B[B");
    await waitFor(() => instance.lastFrame()?.includes("> nvidia") === true);
    instance.stdin.write("\r");
    await waitFor(() => instance.lastFrame()?.includes("Name") === true);
    for (const label of ["Base URL", "Models", "Key variable", "Confirm"]) {
      instance.stdin.write("\r");
      await waitFor(() => instance.lastFrame()?.includes(label) === true);
    }
    instance.stdin.write("\r"); // confirm with the default "y"
    await waitFor(() => instance.lastFrame()?.includes("reserved") === true);
    // the box wraps long lines and keeps its border glyphs: strip both before matching
    const frame = (instance.lastFrame() ?? "").replace(/[│╭╮╰╯─]/g, " ").replace(/\s+/g, " ");
    // RED #996: the error must name the claiming variable and the remedy, never the value.
    expect(frame).toContain("NVIDIA_API_KEY is set in this session");
    expect(frame).toMatch(/unset it or choose another name/);
    expect(frame).not.toContain(secret); // I-03
    expect(m.list().some((item) => item.id === "nvidia")).toBe(false); // refused: nothing saved
  } finally {
    instance.unmount();
  }
});

test("falha de ativação aparece na tela", async () => {
  const instance = render(
    <ProviderScreen
      manager={manager()}
      colors={colors}
      initial={{ mode: "add" }}
      onClose={() => undefined}
      onActivate={() => { throw new Error("boom ativação"); }}
    />,
  );
  await waitFor(() => instance.lastFrame()?.includes("Start from?") === true);
  instance.stdin.write("\r");
  await waitFor(() => instance.lastFrame()?.includes("Name") === true);
  instance.stdin.write("Local");
  instance.stdin.write("\r");
  await waitFor(() => instance.lastFrame()?.includes("Base URL") === true);
  instance.stdin.write("http://localhost:1/v1");
  await waitFor(() => instance.lastFrame()?.includes("http://localhost:1/v1") === true);
  instance.stdin.write("\r");
  await waitFor(() => instance.lastFrame()?.includes("Models") === true);
  instance.stdin.write("m1");
  await waitFor(() => instance.lastFrame()?.includes("m1") === true);
  instance.stdin.write("\r");
  await waitFor(() => instance.lastFrame()?.includes("Key variable") === true);
  instance.stdin.write("\r");
  await waitFor(() => instance.lastFrame()?.includes("Confirm") === true);
  instance.stdin.write("\r");
  await waitFor(() => instance.lastFrame()?.includes("not activated") === true);
  expect(instance.lastFrame()).toContain("boom ativação");
  instance.unmount();
});

test("remove com alvo desconhecido abre a lista, não a confirmação", async () => {
  const instance = render(
    <ProviderScreen
      manager={manager()}
      colors={colors}
      initial={{ mode: "remove", target: "ghost" }}
      onClose={() => undefined}
      onActivate={() => undefined}
    />,
  );
  await waitFor(() => instance.lastFrame()?.includes("Providers") === true);
  expect(instance.lastFrame()).toContain("not found");
  expect(instance.lastFrame()).not.toContain("Remove ");
  instance.unmount();
});

test("provider do projeto não é removível pela tela", async () => {
  const instance = render(
    <ProviderScreen manager={manager()} colors={colors} onClose={() => undefined} onActivate={() => undefined} />,
  );
  await waitFor(() => instance.lastFrame()?.includes("Providers") === true);
  instance.stdin.write("d");
  await waitFor(() => instance.lastFrame()?.includes("astro.config.json") === true);
  expect(instance.lastFrame()).toContain("defined in astro.config.json");
  instance.unmount();
});

test("/provider abre a tela pela TUI", async () => {
  const outcome = await runCommand({ kind: "provider", action: "list" }, {} as ChatSession, {});
  expect(outcome.openProviders).toEqual({ mode: "list" });
  const add = await runCommand({ kind: "provider", action: "add" }, {} as ChatSession, {});
  expect(add.openProviders).toEqual({ mode: "add" });
  const edit = await runCommand({ kind: "provider", action: "edit", target: "x" }, {} as ChatSession, {});
  expect(edit.openProviders).toEqual({ mode: "edit", target: "x" });
});

test("listActions monta menu numerado conforme disponibilidade (#272)", () => {
  const ran: string[] = [];
  const mk = (name: string) => () => { ran.push(name); };
  const current = manager().list()[0]!;
  const full = listActions({
    current, canTest: true, canLogin: true,
    add: mk("add"), activate: mk("activate"), edit: mk("edit"),
    remove: mk("remove"), test: mk("test"), login: mk("login"), close: mk("close"),
  });
  expect(full.map((a) => a.label)).toEqual([
    "Add provider", "Set active", "Edit", "Remove", "Test connection", "Codex login", "Close",
  ]);
  expect(full.map((a) => a.key)).toEqual(["1", "2", "3", "4", "5", "6", "7"]);
  full[1]!.run();
  expect(ran).toEqual(["activate"]);

  const minimal = listActions({
    current: undefined, canTest: false, canLogin: false,
    add: mk("add"), activate: mk("activate"), edit: mk("edit"),
    remove: mk("remove"), test: mk("test"), login: mk("login"), close: mk("close"),
  });
  expect(minimal.map((a) => a.label)).toEqual(["Add provider", "Close"]);
});

test("menu de ações abre com m, navega por setas e despacha com enter (#272)", async () => {
  let activated = "";
  const instance = render(
    <ProviderScreen manager={manager()} colors={colors} onClose={() => undefined} onActivate={(id) => { activated = id; }} />,
  );
  try {
    await waitFor(() => instance.lastFrame()?.includes("Providers") === true);
    instance.stdin.write("m");
    await waitFor(() => instance.lastFrame()?.includes("Actions") === true);
    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("1 Add provider");
    expect(frame).toContain("2 Set active");
    expect(frame).toContain("5 Close");
    instance.stdin.write("\u001b[B"); // ↓ -> "Set active"
    await waitFor(() => instance.lastFrame()?.includes("> 2 Set active") === true);
    instance.stdin.write("\r");
    await waitFor(() => activated === "p");
    expect(instance.lastFrame()).toContain("active: p");
  } finally {
    instance.unmount();
  }
});

test("menu de ações aceita número direto e m fecha o menu (#272)", async () => {
  const instance = render(
    <ProviderScreen manager={manager()} colors={colors} onClose={() => undefined} onActivate={() => undefined} />,
  );
  try {
    await waitFor(() => instance.lastFrame()?.includes("Providers") === true);
    instance.stdin.write("m");
    await waitFor(() => instance.lastFrame()?.includes("Actions") === true);
    instance.stdin.write("3"); // Edit -> a project provider is not editable from the screen
    await waitFor(() => instance.lastFrame()?.includes("astro.config.json") === true);
    instance.stdin.write("m");
    await waitFor(() => (instance.lastFrame()?.includes("Actions") ?? false) === false);
  } finally {
    instance.unmount();
  }
});

test("chave no formato AWS (uppercase) vai para o cofre, não para credentialRef (#351)", async () => {
  const m = manager();
  const awsKey = "AKIAIOSFODNN7EXAMPLE";
  let savedSecret = "";
  const instance = render(
    <ProviderScreen
      manager={m}
      colors={colors}
      initial={{ mode: "add" }}
      onClose={() => undefined}
      onActivate={() => undefined}
      onSaveSecret={(_id, secret) => {
        savedSecret = secret;
        return "vault:cred-12345678";
      }}
      onDiscardSecret={() => undefined}
    />,
  );
  try {
    await fillCredentialsStep(instance);
    instance.stdin.write(awsKey);
    await waitFor(() => frame(instance).includes("*".repeat(awsKey.length)));
    instance.stdin.write("\r");
    await waitFor(() => frame(instance).includes("Confirm"));
    expect(frame(instance)).toContain("vault:<new>");
    instance.stdin.write("\r");
    await waitFor(() => frame(instance).includes("saved: local"));
    expect(savedSecret).toBe(awsKey);
    expect(m.list().find((item) => item.id === "local")?.credentialRef).toBe("vault:cred-12345678");
    expect(JSON.stringify(m.list())).not.toContain(awsKey);
  } finally {
    instance.unmount();
  }
});

test("nome de variável continua indo para credentialRef (#350)", async () => {
  const m = manager();
  let vaultCalls = 0;
  const instance = render(
    <ProviderScreen
      manager={m}
      colors={colors}
      initial={{ mode: "add" }}
      onClose={() => undefined}
      onActivate={() => undefined}
      onSaveSecret={() => { vaultCalls++; return "vault:cred-12345678"; }}
    />,
  );
  try {
    await fillCredentialsStep(instance);
    instance.stdin.write("OPENAI_API_KEY");
    await waitFor(() => frame(instance).includes("*".repeat("OPENAI_API_KEY".length)));
    instance.stdin.write("\r");
    await waitFor(() => frame(instance).includes("Confirm"));
    expect(frame(instance)).toContain("OPENAI_API_KEY");
    instance.stdin.write("\r");
    await waitFor(() => frame(instance).includes("saved: local"));
    expect(vaultCalls).toBe(0);
    expect(m.list().find((item) => item.id === "local")?.credentialRef).toBe("OPENAI_API_KEY");
  } finally {
    instance.unmount();
  }
});

test("editar perfil com vault:<id> preserva a ref ao passar pelo passo (#351)", async () => {
  const m = manager();
  const added = m.add({
    name: "Casa", kind: "openai-compat", baseUrl: "https://casa.example/v1",
    credentialRef: "vault:cred-12345678",
    models: [{ id: "m1", tags: ["writing-code"], context: 8192 }],
  });
  const instance = render(
    <ProviderScreen
      manager={m}
      colors={colors}
      initial={{ mode: "edit", target: added.id }}
      onClose={() => undefined}
      onActivate={() => undefined}
      onSaveSecret={() => { throw new Error("não deveria criar credencial"); }}
    />,
  );
  try {
    await waitFor(() => frame(instance).includes("Edit casa"));
    for (const label of ["Base URL", "Models", "Key variable", "Confirm"]) {
      instance.stdin.write("\r");
      await waitFor(() => frame(instance).includes(label));
    }
    expect(frame(instance)).toContain("vault:cred-12345678");
    instance.stdin.write("\r");
    await waitFor(() => frame(instance).includes("saved: casa"));
    expect(m.list().find((item) => item.id === "casa")?.credentialRef).toBe("vault:cred-12345678");
  } finally {
    instance.unmount();
  }
});

test("edit allows clearing an existing credential", async () => {
  const m = manager();
  const added = m.add({
    name: "Casa", kind: "openai-compat", baseUrl: "https://casa.example/v1", credentialRef: "KEY",
    models: [{ id: "m1", tags: ["writing-code"], context: 8192 }],
  });
  const instance = render(
    <ProviderScreen
      manager={m}
      colors={colors}
      initial={{ mode: "edit", target: added.id }}
      onClose={() => undefined}
      onActivate={() => undefined}
    />,
  );
  try {
    await waitFor(() => frame(instance).includes("Edit casa"));
    for (const label of ["Base URL", "Models", "Key variable"]) {
      instance.stdin.write("\r");
      await waitFor(() => frame(instance).includes(label));
    }
    instance.stdin.write("\u007f".repeat("KEY".length));
    instance.stdin.write("\r");
    await waitFor(() => frame(instance).includes("Confirm"));
    instance.stdin.write("\r");
    await waitFor(() => frame(instance).includes("saved: casa"));
    expect(m.list().find((item) => item.id === "casa")?.credentialRef).toBeUndefined();
  } finally {
    instance.unmount();
  }
});

test("falha do cofre em edição preserva a credencial antiga (#351)", async () => {
  const m = manager();
  const added = m.add({
    name: "Casa", kind: "openai-compat", baseUrl: "https://casa.example/v1", credentialRef: "KEY",
    models: [{ id: "m1", tags: ["writing-code"], context: 8192 }],
  });
  const instance = render(
    <ProviderScreen
      manager={m}
      colors={colors}
      initial={{ mode: "edit", target: added.id }}
      onClose={() => undefined}
      onActivate={() => undefined}
      onSaveSecret={() => { throw new Error("cofre falhou"); }}
      onDiscardSecret={() => undefined}
    />,
  );
  try {
    await waitFor(() => frame(instance).includes("Edit casa"));
    for (const label of ["Base URL", "Models", "Key variable"]) {
      instance.stdin.write("\r");
      await waitFor(() => frame(instance).includes(label));
    }
    instance.stdin.write("\u007f".repeat("KEY".length)); // limpa a ref antiga
    instance.stdin.write(fakeSecret);
    await waitFor(() => frame(instance).includes("*".repeat(fakeSecret.length)));
    instance.stdin.write("\r");
    await waitFor(() => frame(instance).includes("Confirm"));
    instance.stdin.write("\r");
    await waitFor(() => frame(instance).includes("cofre falhou"));
    expect(frame(instance)).toContain("Providers");
    expect(m.list().find((item) => item.id === "casa")?.credentialRef).toBe("KEY");
    expect(frame(instance)).not.toContain(fakeSecret);
  } finally {
    instance.unmount();
  }
});

test("editar com chave colada grava no cofre pelo caminho compartilhado (#629)", async () => {
  const m = manager();
  const added = m.add({
    name: "Casa", kind: "openai-compat", baseUrl: "https://casa.example/v1", credentialRef: "KEY",
    models: [{ id: "m1", tags: ["writing-code"], context: 8192 }],
  });
  let savedProvider = "";
  let savedSecret = "";
  const instance = render(
    <ProviderScreen
      manager={m}
      colors={colors}
      initial={{ mode: "edit", target: added.id }}
      onClose={() => undefined}
      onActivate={() => undefined}
      onSaveSecret={(providerId, secret) => {
        savedProvider = providerId;
        savedSecret = secret;
        return "vault:cred-87654321";
      }}
      onDiscardSecret={() => undefined}
    />,
  );
  try {
    await waitFor(() => frame(instance).includes("Edit casa"));
    for (const label of ["Base URL", "Models", "Key variable"]) {
      instance.stdin.write("\r");
      await waitFor(() => frame(instance).includes(label));
    }
    instance.stdin.write("\u007f".repeat("KEY".length));
    instance.stdin.write(fakeSecret);
    await waitFor(() => frame(instance).includes("*".repeat(fakeSecret.length)));
    instance.stdin.write("\r");
    await waitFor(() => frame(instance).includes("Confirm"));
    instance.stdin.write("\r");
    await waitFor(() => frame(instance).includes("saved: casa"));
    expect(savedProvider).toBe("casa");
    expect(savedSecret).toBe(fakeSecret);
    expect(m.list().find((item) => item.id === "casa")?.credentialRef).toBe("vault:cred-87654321");
    expect(frame(instance)).not.toContain(fakeSecret);
  } finally {
    instance.unmount();
  }
});

test("ref de cofre inválida desfaz o perfil e descarta a credencial criada (#351)", async () => {
  const m = manager();
  let discarded = "";
  const instance = render(
    <ProviderScreen
      manager={m}
      colors={colors}
      initial={{ mode: "add" }}
      onClose={() => undefined}
      onActivate={() => undefined}
      onSaveSecret={() => "vault:invalido"}
      onDiscardSecret={(ref) => { discarded = ref; }}
    />,
  );
  try {
    await fillCredentialsStep(instance);
    instance.stdin.write(fakeSecret);
    await waitFor(() => frame(instance).includes("*".repeat(fakeSecret.length)));
    instance.stdin.write("\r");
    await waitFor(() => frame(instance).includes("Confirm"));
    instance.stdin.write("\r");
    await waitFor(() => frame(instance).includes("credentialRef"));
    expect(discarded).toBe("vault:invalido");
    expect(m.list().some((item) => item.id === "local")).toBe(false);
    expect(frame(instance)).not.toContain(fakeSecret);
  } finally {
    instance.unmount();
  }
});

test("falha de manager.edit após criar a credencial dispara o descarte (#352)", async () => {
  class EditFails extends ProfileManager {
    override edit(): never {
      throw new Error("edit falhou");
    }
  }
  const home = mkdtempSync(join(tmpdir(), "astro-tui-provider-352-"));
  const m = new EditFails({ project: project(), env: { ASTRO_HOME: home } });
  let discarded = "";
  const instance = render(
    <ProviderScreen
      manager={m}
      colors={colors}
      initial={{ mode: "add" }}
      onClose={() => undefined}
      onActivate={() => undefined}
      onSaveSecret={() => "vault:cred-12345678"}
      onDiscardSecret={(ref) => { discarded = ref; }}
    />,
  );
  try {
    await fillCredentialsStep(instance);
    instance.stdin.write(fakeSecret);
    await waitFor(() => frame(instance).includes("*".repeat(fakeSecret.length)));
    instance.stdin.write("\r");
    await waitFor(() => frame(instance).includes("Confirm"));
    instance.stdin.write("\r");
    await waitFor(() => frame(instance).includes("edit falhou"));
    expect(discarded).toBe("vault:cred-12345678");
    expect(m.list().some((item) => item.id === "local")).toBe(false);
    expect(frame(instance)).not.toContain(fakeSecret);
  } finally {
    instance.unmount();
  }
});

const modelInfo555: ModelOption[] = [
  {
    ref: "p/m1", provider: "p", id: "m1", tags: ["writing-code"], context: 8192, status: "active",
    price: { inputPerM: 0.15, outputPerM: 0.6, fonte: "test", verificado: true },
  },
  { ref: "p/m2", provider: "p", id: "m2", tags: [], context: 32000, status: "deprecated" },
];

test("seta direita abre a view de modelos com status, contexto e pre�o (#555)", async () => {
  const selected: string[] = [];
  const instance = render(
    <ProviderScreen
      manager={manager()}
      colors={colors}
      currentModel="p/m1"
      modelInfo={modelInfo555}
      onSelectModel={(ref) => { selected.push(ref); }}
      onClose={() => undefined}
      onActivate={() => undefined}
    />,
  );
  try {
    await waitFor(() => instance.lastFrame()?.includes("Providers") === true);
    instance.stdin.write("\u001B[C");
    await waitFor(() => instance.lastFrame()?.includes("Models for") === true);
    const opened = instance.lastFrame() ?? "";
    expect(opened).toContain("p/m1 active context 8192");
    expect(opened).toContain("in 0.15/M out 0.6/M");
    expect(opened).toContain("p/m2 deprecated context 32000");
    expect(opened).toContain("n/d");
    instance.stdin.write("\r");
    await waitFor(() => selected.length === 1);
    expect(selected[0]).toBe("p/m1");
    await waitFor(() => instance.lastFrame()?.includes("Providers") === true);
  } finally {
    instance.unmount();
  }
});

test("? navega nos modelos e enter seleciona o segundo (#555)", async () => {
  const selected: string[] = [];
  const instance = render(
    <ProviderScreen
      manager={manager()}
      colors={colors}
      modelInfo={modelInfo555}
      onSelectModel={(ref) => { selected.push(ref); }}
      onClose={() => undefined}
      onActivate={() => undefined}
    />,
  );
  try {
    await waitFor(() => instance.lastFrame()?.includes("Providers") === true);
    instance.stdin.write("\u001B[C");
    await waitFor(() => instance.lastFrame()?.includes("Models for") === true);
    instance.stdin.write("\u001B[B");
    await waitFor(() => instance.lastFrame()?.includes("> p/m2") === true);
    instance.stdin.write("\r");
    await waitFor(() => selected.length === 1);
    expect(selected[0]).toBe("p/m2");
  } finally {
    instance.unmount();
  }
});

test("esc na view de modelos volta � lista sem selecionar (#555)", async () => {
  const selected: string[] = [];
  const instance = render(
    <ProviderScreen
      manager={manager()}
      colors={colors}
      modelInfo={modelInfo555}
      onSelectModel={(ref) => { selected.push(ref); }}
      onClose={() => undefined}
      onActivate={() => undefined}
    />,
  );
  try {
    await waitFor(() => instance.lastFrame()?.includes("Providers") === true);
    instance.stdin.write("\u001B[C");
    await waitFor(() => instance.lastFrame()?.includes("Models for") === true);
    instance.stdin.write("\u001b");
    await waitFor(() => instance.lastFrame()?.includes("Providers") === true);
    expect(selected).toHaveLength(0);
  } finally {
    instance.unmount();
  }
});

test("sem modelInfo cai no fallback dos modelos do perfil como active (#555)", async () => {
  const selected: string[] = [];
  const instance = render(
    <ProviderScreen
      manager={manager()}
      colors={colors}
      onSelectModel={(ref) => { selected.push(ref); }}
      onClose={() => undefined}
      onActivate={() => undefined}
    />,
  );
  try {
    await waitFor(() => instance.lastFrame()?.includes("Providers") === true);
    instance.stdin.write("\u001B[C");
    await waitFor(() => instance.lastFrame()?.includes("Models for") === true);
    const opened = instance.lastFrame() ?? "";
    expect(opened).toContain("p/m1 active context 8192");
    instance.stdin.write("\r");
    await waitFor(() => selected.length === 1);
    expect(selected[0]).toBe("p/m1");
  } finally {
    instance.unmount();
  }
});

test("sem onSelectModel a seta direita n�o abre a view de modelos (#555)", async () => {
  const instance = render(
    <ProviderScreen
      manager={manager()}
      colors={colors}
      modelInfo={modelInfo555}
      onClose={() => undefined}
      onActivate={() => undefined}
    />,
  );
  try {
    await waitFor(() => instance.lastFrame()?.includes("Providers") === true);
    instance.stdin.write("\u001B[C");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(instance.lastFrame() ?? "").not.toContain("Models for");
  } finally {
    instance.unmount();
  }
});

test("recuperação abre no passo de credencial do provider ativo (#616)", async () => {
  let ref = "";
  const instance = render(
    <ProviderScreen
      manager={manager()}
      colors={colors}
      initial={{ mode: "credential", target: "p" }}
      onClose={() => undefined}
      onActivate={() => undefined}
      onCredentialRef={(id, value) => { ref = `${id}:${value}`; }}
      onSaveSecret={() => "vault:cred-12345678"}
    />,
  );
  try {
    await waitFor(() => frame(instance).includes("Pasted key (vault)"));
    instance.stdin.write(fakeSecret);
    await waitFor(() => frame(instance).includes("*".repeat(fakeSecret.length)));
    instance.stdin.write("\r");
    await waitFor(() => ref !== "");
    expect(ref).toBe("p:vault:cred-12345678");
    expect(frame(instance)).not.toContain(fakeSecret);
  } finally {
    instance.unmount();
  }
});

test("remover com bloqueio de projeto mostra bloqueios e não pede confirmação (#668)", async () => {
  const home = mkdtempSync(join(tmpdir(), "astro-tui-rm-block-"));
  writeFileSync(join(home, "config.json"), JSON.stringify({
    providers: { g: { kind: "openai-compat", baseUrl: "https://g.example/v1", credentialRef: "GLOBAL_KEY" } },
    models: [{ provider: "g", id: "m9", tags: ["writing-code"], context: 8192 }],
  }));
  const base = project();
  const projectRefG = {
    ...base,
    models: [...base.models, { provider: "g", id: "m9", tags: ["writing-code"], context: 8192 }],
  } as unknown as AstroConfig; // o projeto referencia o provider global do store
  // A remoção lê a camada crua do projeto (#974): o bloqueio vem do arquivo.
  const projectDir = mkdtempSync(join(tmpdir(), "astro-tui-rm-project-"));
  const configPath = join(projectDir, "astro.config.json");
  writeFileSync(configPath, JSON.stringify({
    providers: { p: { kind: "openai-compat", baseUrl: "https://p.example/v1", credentialRef: "KEY" } },
    models: [
      { provider: "p", id: "m1", tags: ["writing-code"], context: 8192 },
      { provider: "g", id: "m9", tags: ["writing-code"], context: 8192 },
    ],
    agent: { model: "p/m1", maxSteps: 2, tools: ["read_file"] },
    paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
  }));
  const m = new ProfileManager({ project: projectRefG, configPath, cwd: projectDir, env: { ASTRO_HOME: home, GLOBAL_KEY: "x" } });
  const instance = render(
    <ProviderScreen manager={m} colors={colors} onClose={() => undefined} onActivate={() => undefined} />,
  );
  try {
    await waitFor(() => instance.lastFrame()?.includes("Providers") === true);
    instance.stdin.write("\u001B[B"); // desce de p (project) para g (global)
    await waitFor(() => (instance.lastFrame() ?? "").includes("> ○ g (g)"));
    instance.stdin.write("d");
    await waitFor(() => (instance.lastFrame() ?? "").includes("Remove ") === true);
    const modal = instance.lastFrame() ?? "";
    // RED on HEAD: the unguarded modal offers "s remove" even when preflight denies
    expect(modal).not.toContain("s remove");
    instance.stdin.write("s");
    await waitFor(() => (instance.lastFrame() ?? "").includes("Providers") === true);
    expect(m.list().some((item) => item.id === "g")).toBe(true); // bloqueado: nada é removido
  } finally {
    instance.unmount();
  }
});

test("cancelar a confirmação de remoção não apaga o provider (#668)", async () => {
  const m = manager();
  const added = m.add({
    name: "Casa",
    kind: "openai-compat",
    baseUrl: "https://casa.example/v1",
    credentialRef: "KEY",
    models: [{ id: "m1", tags: ["writing-code"], context: 8192 }],
  });
  const instance = render(
    <ProviderScreen
      manager={m}
      colors={colors}
      initial={{ mode: "remove", target: added.id }}
      onClose={() => undefined}
      onActivate={() => undefined}
    />,
  );
  try {
    await waitFor(() => (instance.lastFrame() ?? "").includes("Remove ") === true);
    instance.stdin.write("n");
    await waitFor(() => (instance.lastFrame() ?? "").includes("Providers") === true);
    expect(m.list().some((item) => item.id === added.id)).toBe(true);
  } finally {
    instance.unmount();
  }
});

test("fluxo de remoção não exibe canário, revisão ou valores crus na UI (#668)", async () => {
  const home = mkdtempSync(join(tmpdir(), "astro-tui-rm-canary-"));
  const backend: VaultBackend = {
    scheme: "dpapi",
    protect: (s) => Buffer.from(s, "utf8").toString("base64"),
    unprotect: (b) => Buffer.from(b, "base64").toString("utf8"),
  };
  const vault = new Vault(join(home, "vault.json"), backend);
  // canário construído em runtime: nenhum literal de segredo entra no diff (I-03)
  const canary = ["s", "k", "-"].join("") + "live-tui-removal-abcdef12345";
  const cred = vault.create({ providerId: "casa", label: "casa key", secret: canary });
  const revision = vault.read(cred.id)!.revision!;
  const cancelDir = mkdtempSync(join(tmpdir(), "astro-tui-cancel-project-"));
  const m = new ProfileManager({ project: project(), configPath: join(cancelDir, "astro.config.json"), cwd: cancelDir, env: { ASTRO_HOME: home } });
  const added = m.add({
    name: "Casa",
    kind: "openai-compat",
    baseUrl: "https://casa.example/v1",
    credentialRef: `vault:${cred.id}`,
    models: [{ id: "m1", tags: ["writing-code"], context: 8192 }],
  });
  const frames: string[] = [];
  const instance = render(
    <ProviderScreen
      manager={m}
      colors={colors}
      initial={{ mode: "remove", target: added.id }}
      onClose={() => undefined}
      onActivate={() => undefined}
    />,
  );
  try {
    await waitFor(() => (instance.lastFrame() ?? "").includes("Remove ") === true);
    frames.push(instance.lastFrame() ?? "");
    instance.stdin.write("n");
    await waitFor(() => (instance.lastFrame() ?? "").includes("Providers") === true);
    frames.push(instance.lastFrame() ?? "");
  } finally {
    instance.unmount();
  }
  const all = frames.join("\n") + JSON.stringify(m.list());
  expect(all).not.toContain(canary);
  expect(all).not.toContain(revision);
  // a ref pública sobrevive ao cancelamento; o segredo nunca aparece
  expect(m.list().find((item) => item.id === added.id)?.credentialRef).toBe(`vault:${cred.id}`);
});

test("tints each provider row by its id", async () => {
  const seen: string[] = [];
  const instance = render(
    <ProviderScreen
      manager={manager()}
      colors={colors}
      currentModel="p/m1"
      onClose={() => undefined}
      onActivate={() => undefined}
      tint={(key) => { seen.push(key); return "#123456"; }}
    />,
  );
  try {
    await waitFor(() => seen.includes("p"));
    expect(seen).toContain("p");
  } finally {
    instance.unmount();
  }
});
