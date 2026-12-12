/**
 * Tracks the project layer's presence so the removal preflight can tell an
 * absent layer from an unreadable one (#974): a layer that existed and is gone
 * now is unreadable (the removal blocks), while a layer that never existed is
 * absent (the removal may proceed).
 */
import { existsSync } from "node:fs";

export class ProjectLayer {
  readonly #configPath: string;
  /** The layer existed at least once: a later absence is unreadable, not absent. */
  #existed: boolean;

  constructor(configPath: string) {
    this.#configPath = configPath;
    this.#existed = existsSync(configPath);
  }

  /** The layer was created after this object was built (the setup wrote it): it must not vanish unnoticed. */
  markPresent(): void {
    this.#existed = true;
  }

  /** Only a layer that never existed may be absent; a vanished one is unreadable and blocks the removal. */
  allowMissing(): boolean {
    if (existsSync(this.#configPath)) this.#existed = true;
    return !this.#existed;
  }
}
