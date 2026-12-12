import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { render } from "ink-testing-library";
import { ConfigScreen } from "../src/tui/config-screen";
import type { ConfigSummary } from "../src/chat/config-summary";
import { updateConfigPermissionsMode } from "../src/core/config";
import type { PermissionMode } from "../src/permissions";
import { getThemeColors } from "../src/tui/theme";

const colors = getThemeColors("dark");

const summary: ConfigSummary = {
  configPath: "/tmp/proj/astro.config.json",
  maxSteps: 12,
  permissionMode: "ask",
  approvalTimeoutMs: "300000 (default)",
  costs: [{ ref: "p/m1", inputPerM: 1, outputPerM: 2 }],
  budget: "day · limit US$ 5.00 · warning at 80% · when exceeded: ask",
  knobs: [{ key: "run.maxRoundsPerTurn", value: "12" }, { key: "permissions.mode", value: "ask" }],
};

async function waitFor(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timeout esperando o frame");
}

test("shows config, canonical rounds, mode, costs, budget and trusted folders (#273)", async () => {
  const saved: PermissionMode[] = [];
  const instance = render(
    <ConfigScreen
      colors={colors}
      summary={summary}
      trustedFolders={["/tmp/proj"]}
      onClose={() => undefined}
      onSaveMode={(mode) => { saved.push(mode); }}
    />,
  );
  try {
    await waitFor(() => instance.lastFrame()?.includes("Configuration") === true);
    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("config: /tmp/proj/astro.config.json");
    expect(frame).toContain("run.maxRoundsPerTurn: 12");
    expect(frame).toContain("permissions.mode: ask");
    expect(frame).toContain("p/m1: in US$ 1.00/M · out US$ 2.00/M");
    expect(frame).toContain("day · limit US$ 5.00");
    expect(frame).toContain("/tmp/proj");
    expect(saved).toEqual([]);
  } finally {
    instance.unmount();
  }
});

test("enter abre o seletor; up+enter salva allow-edits e o modo exibido muda (#273)", async () => {
  const saved: PermissionMode[] = [];
  const instance = render(
    <ConfigScreen
      colors={colors}
      summary={summary}
      trustedFolders={[]}
      onClose={() => undefined}
      onSaveMode={(mode) => { saved.push(mode); }}
    />,
  );
  try {
    await waitFor(() => instance.lastFrame()?.includes("Configuration") === true);
    instance.stdin.write("\r"); // main -> pick (cursor inicia no ativo: ask)
    await waitFor(() => instance.lastFrame()?.includes("↑/↓") === true);
    instance.stdin.write("\u001b[A"); // up: ask -> allow-edits
    await waitFor(() => instance.lastFrame()?.includes("→ allow-edits") === true);
    instance.stdin.write("\r"); // aplica
    await waitFor(() => saved.length === 1);
    expect(saved).toEqual(["allow-edits"]);
    await waitFor(() => instance.lastFrame()?.includes("permissions.mode: allow-edits") === true);
    expect(instance.lastFrame()).toContain("mode saved: allow-edits");
  } finally {
    instance.unmount();
  }
});

test("editor warns immediately after entering Control", async () => {
  const saved: [string, string][] = [], instance = render(<ConfigScreen colors={colors} summary={{ ...summary, knobs: [{ key: "preset", value: "default" }] }} trustedFolders={[]} onClose={() => undefined} onSaveMode={() => undefined} onSaveKnob={(key, value) => { saved.push([key, value]); }} />);
  try { instance.stdin.write("e"); await waitFor(() => instance.lastFrame()?.includes("editable knob") === true);
    instance.stdin.write("\r"); await waitFor(() => instance.lastFrame()?.includes("current: default") === true);
    for (let index = 0; index < 7; index++) { instance.stdin.write("\u007f"); await new Promise((resolve) => setTimeout(resolve, 10)); }
    instance.stdin.write("control "); await waitFor(() => instance.lastFrame()?.includes("control") === true);
    instance.stdin.write("\r"); await waitFor(() => saved.length === 1);
    expect(saved).toEqual([["preset", "control "]]); await waitFor(() => instance.lastFrame()?.includes('preset "control" is active') === true);
  } finally { instance.unmount(); }
});

test("bypass pede confirmação: x cancela sem salvar, c salva (#273)", async () => {
  const saved: PermissionMode[] = [];
  const instance = render(
    <ConfigScreen
      colors={colors}
      summary={summary}
      trustedFolders={[]}
      onClose={() => undefined}
      onSaveMode={(mode) => { saved.push(mode); }}
    />,
  );
  try {
    await waitFor(() => instance.lastFrame()?.includes("Configuration") === true);
    instance.stdin.write("m"); // main -> pick
    await waitFor(() => instance.lastFrame()?.includes("↑/↓") === true);
    instance.stdin.write("\u001b[A"); // ask -> allow-edits
    await waitFor(() => instance.lastFrame()?.includes("→ allow-edits") === true);
    instance.stdin.write("\u001b[A"); // allow-edits -> bypass
    await waitFor(() => instance.lastFrame()?.includes("→ bypass") === true);
    instance.stdin.write("\r"); // bypass -> tela de confirmação
    await waitFor(() => instance.lastFrame()?.includes("no per-command review") === true);
    expect(saved).toEqual([]);
    instance.stdin.write("x"); // cancela: volta ao main sem salvar
    await waitFor(() => (instance.lastFrame() ?? "").includes("↑/↓") === false);
    expect(saved).toEqual([]);
    expect(instance.lastFrame()).toContain("permissions.mode: ask");
    // de novo, agora confirmando (ao reabrir o seletor o cursor volta ao ativo: ask)
    instance.stdin.write("m");
    await waitFor(() => instance.lastFrame()?.includes("↑/↓") === true);
    instance.stdin.write("\u001b[A");
    await waitFor(() => instance.lastFrame()?.includes("→ allow-edits") === true);
    instance.stdin.write("\u001b[A");
    await waitFor(() => instance.lastFrame()?.includes("→ bypass") === true);
    instance.stdin.write("\r");
    await waitFor(() => instance.lastFrame()?.includes("no per-command review") === true);
    instance.stdin.write("c"); // confirma
    await waitFor(() => saved.length === 1);
    expect(saved).toEqual(["bypass"]);
    await waitFor(() => instance.lastFrame()?.includes("permissions.mode: bypass") === true);
  } finally {
    instance.unmount();
  }
});

test("esc no main fecha; esc no seletor volta; ctrl+c fecha; falha de save mostra erro e não troca o modo (#273)", async () => {
  let closed = 0;
  const instance = render(
    <ConfigScreen
      colors={colors}
      summary={summary}
      trustedFolders={[]}
      onClose={() => { closed++; }}
      onSaveMode={(mode) => { if (mode === "allow-edits") throw new Error("disco cheio"); }}
    />,
  );
  try {
    await waitFor(() => instance.lastFrame()?.includes("Configuration") === true);
    instance.stdin.write("m");
    await waitFor(() => instance.lastFrame()?.includes("↑/↓") === true);
    instance.stdin.write("\u001b"); // esc no pick -> main
    await waitFor(() => (instance.lastFrame() ?? "").includes("↑/↓") === false);
    expect(closed).toBe(0);
    instance.stdin.write("m");
    await waitFor(() => instance.lastFrame()?.includes("↑/↓") === true);
    instance.stdin.write("\u001b[A"); // ask -> allow-edits
    await waitFor(() => instance.lastFrame()?.includes("→ allow-edits") === true);
    instance.stdin.write("\r"); // falha de save
    await waitFor(() => instance.lastFrame()?.includes("error: disco cheio") === true);
    expect(instance.lastFrame()).toContain("permissions.mode: ask"); // não mudou
    instance.stdin.write("\u0003"); // ctrl+c -> fecha
    await waitFor(() => closed === 1);
  } finally {
    instance.unmount();
  }
});

test("falha de save mostra a mensagem específica uma única vez, sem linha genérica (#470)", async () => {
  // A mensagem vem do core (arquivo ausente), não de um stub: o teste só passa se
  // updateConfigPermissionsMode produzir o erro específico e a tela mostrar uma vez.
  const missing = join(mkdtempSync(join(tmpdir(), "astro-tui-470-")), "astro.config.json");
  let shown = "";
  const instance = render(
    <ConfigScreen
      colors={colors}
      summary={summary}
      trustedFolders={[]}
      onClose={() => undefined}
      onSaveMode={(mode) => {
        try {
          updateConfigPermissionsMode(missing, mode);
        } catch (error) {
          shown = error instanceof Error ? error.message : String(error);
          throw error;
        }
      }}
    />,
  );
  try {
    await waitFor(() => instance.lastFrame()?.includes("Configuration") === true);
    instance.stdin.write("m");
    await waitFor(() => instance.lastFrame()?.includes("↑/↓") === true);
    instance.stdin.write("\u001b[A"); // ask -> allow-edits
    await waitFor(() => instance.lastFrame()?.includes("→ allow-edits") === true);
    instance.stdin.write("\r"); // falha de save
    await waitFor(() => instance.lastFrame()?.includes("configuration not found") === true);
    const frame = instance.lastFrame() ?? "";
    expect(shown).toContain("configuration not found");
    expect(shown).toContain("--config"); // próximo passo no erro do core
    // mensagem específica aparece exatamente uma vez, sem a linha genérica antiga
    expect(frame.split("configuration not found").length - 1).toBe(1);
    expect(frame).not.toContain("could not update");
    expect(frame).toContain("--config");
    expect(frame).toContain("permissions.mode: ask"); // modo não mudou
  } finally {
    instance.unmount();
  }
});

test("r revoga a pasta selecionada com confirmação, persiste e atualiza a lista (#267)", async () => {
  const revoked: string[] = [];
  const instance = render(
    <ConfigScreen
      colors={colors}
      summary={summary}
      trustedFolders={["/tmp/a", "/tmp/b"]}
      onClose={() => undefined}
      onSaveMode={() => undefined}
      onRevokeTrust={(dir) => {
        revoked.push(dir);
        return true;
      }}
    />,
  );
  try {
    await waitFor(() => instance.lastFrame()?.includes("Configuration") === true);
    instance.stdin.write("r");
    await waitFor(() => instance.lastFrame()?.includes("trusted folder to revoke") === true);
    expect(instance.lastFrame()).toContain("/tmp/a");
    expect(revoked).toEqual([]); // abrir a lista não revoga nada
    instance.stdin.write("\u001b[B"); // a -> b
    await waitFor(() => instance.lastFrame()?.includes("→ /tmp/b") === true);
    instance.stdin.write("\r");
    await waitFor(() => instance.lastFrame()?.includes('revoke trust for "/tmp/b"') === true);
    expect(revoked).toEqual([]); // confirmação explícita antes de gravar
    instance.stdin.write("c");
    await waitFor(() => revoked.length === 1);
    expect(revoked).toEqual(["/tmp/b"]);
    await waitFor(() => instance.lastFrame()?.includes("trust revoked: /tmp/b") === true);
    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("  /tmp/a");
    expect(frame).not.toContain("  /tmp/b"); // gone from the trusted folders list
  } finally {
    instance.unmount();
  }
});

test("x cancela a revogação e r sem pastas só avisa (#267)", async () => {
  const revoked: string[] = [];
  const first = render(
    <ConfigScreen
      colors={colors}
      summary={summary}
      trustedFolders={["/tmp/a"]}
      onClose={() => undefined}
      onSaveMode={() => undefined}
      onRevokeTrust={(dir) => {
        revoked.push(dir);
        return true;
      }}
    />,
  );
  try {
    await waitFor(() => first.lastFrame()?.includes("Configuration") === true);
    first.stdin.write("r");
    await waitFor(() => first.lastFrame()?.includes("trusted folder to revoke") === true);
    first.stdin.write("\r"); // pede confirmação
    await waitFor(() => first.lastFrame()?.includes('revoke trust for "/tmp/a"') === true);
    first.stdin.write("x"); // cancela
    await waitFor(() => first.lastFrame()?.includes("trusted folders:") === true);
    expect(revoked).toEqual([]);
  } finally {
    first.unmount();
  }
  const empty = render(
    <ConfigScreen
      colors={colors}
      summary={summary}
      trustedFolders={[]}
      onClose={() => undefined}
      onSaveMode={() => undefined}
      onRevokeTrust={() => true}
    />,
  );
  try {
    await waitFor(() => empty.lastFrame()?.includes("Configuration") === true);
    empty.stdin.write("r");
    await waitFor(() => empty.lastFrame()?.includes("no trusted folder to revoke") === true);
    expect(empty.lastFrame()).toContain("trusted folders: none");
  } finally {
    empty.unmount();
  }
});

test("main view is a section list with a cursor; the header shows the active section; m jumps to Permissions (#918)", async () => {
  const saved: PermissionMode[] = [];
  const instance = render(
    <ConfigScreen
      colors={colors}
      summary={summary}
      trustedFolders={["/tmp/proj"]}
      onClose={() => undefined}
      onSaveMode={(mode) => { saved.push(mode); }}
    />,
  );
  try {
    await waitFor(() => instance.lastFrame()?.includes("Configuration") === true);
    const frame = instance.lastFrame() ?? "";
    for (const section of ["Summary", "Permissions", "Trust", "Knobs"]) expect(frame).toContain(section);
    expect(frame).toContain("Configuration · Permissions"); // header shows the active section
    expect(frame).toMatch(/→ Permissions/); // cursor starts on Permissions
    instance.stdin.write("\u001b[B"); // down: Permissions -> Trust
    await waitFor(() => (instance.lastFrame() ?? "").includes("Configuration · Trust") === true);
    instance.stdin.write("\u001b[A"); // up: back to Permissions
    await waitFor(() => (instance.lastFrame() ?? "").includes("Configuration · Permissions") === true);
    instance.stdin.write("m"); // direct shortcut into Permissions
    await waitFor(() => instance.lastFrame()?.includes("↑/↓: choose") === true);
    expect(saved).toEqual([]);
  } finally {
    instance.unmount();
  }
});

test("enter opens the section under the cursor (#918)", async () => {
  const instance = render(
    <ConfigScreen
      colors={colors}
      summary={summary}
      trustedFolders={[]}
      onClose={() => undefined}
      onSaveMode={() => undefined}
      onSaveKnob={() => undefined}
    />,
  );
  try {
    await waitFor(() => instance.lastFrame()?.includes("Configuration") === true);
    instance.stdin.write("\u001b[B"); // Permissions -> Trust
    instance.stdin.write("\u001b[B"); // Trust -> Knobs
    await waitFor(() => (instance.lastFrame() ?? "").includes("Configuration · Knobs") === true);
    instance.stdin.write("\r"); // enter opens Knobs -> edit view
    await waitFor(() => instance.lastFrame()?.includes("editable knob") === true);
  } finally {
    instance.unmount();
  }
});
