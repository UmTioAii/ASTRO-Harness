/**
 * The chat runtime wiring (#974): one project-layer read, one presence tracker,
 * and the manager and the session that share it.
 *
 * The manager owns the profile list and the session owns the chat; both read the
 * project layer, and a layer that vanishes between their reads used to look like
 * a layer that never existed — the guarded removal then allowed the deletion of
 * a global provider the vanished layer might have referenced. Sharing one
 * tracker makes the presence independent of the read order: a layer either of
 * them read is unreadable when it is gone, and a layer neither of them read may
 * still be omitted.
 */
import { AgentSession, type AgentSessionOptions } from "./agent-session";
import { ProfileManager } from "../providers/profile-manager";
import type { ProjectLayerSnapshot } from "../providers/profiles";

export interface ChatRuntime {
  readonly manager: ProfileManager;
  /** A chat session that shares the manager's project-layer presence (#974). */
  createSession(opts: Omit<AgentSessionOptions, "configPath" | "cwd" | "env" | "provider" | "projectLayer">): AgentSession;
}

export function createChatRuntime(opts: {
  /** The project layer read (the caller reads it once and passes the snapshot). */
  layer: ProjectLayerSnapshot;
  configPath: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  provider?: string;
}): ChatRuntime {
  const manager = new ProfileManager({
    project: opts.layer.config,
    projectRefs: opts.layer.refs,
    configPath: opts.configPath,
    cwd: opts.cwd,
    env: opts.env,
    ...(opts.provider === undefined ? {} : { provider: opts.provider }),
  });
  return {
    manager,
    createSession: (session) => new AgentSession({
      ...session,
      configPath: opts.configPath,
      cwd: opts.cwd,
      env: opts.env,
      ...(opts.provider === undefined ? {} : { provider: opts.provider }),
      // One tracker for the layer: the manager and the session know the same layer (#974).
      projectLayer: manager.projectLayer,
    }),
  };
}
