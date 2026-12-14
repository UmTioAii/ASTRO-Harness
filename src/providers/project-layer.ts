/**
 * Tracks the project layer's presence so the removal preflight can tell an
 * absent layer from an unreadable one (#974): a layer that existed and is gone
 * now is unreadable (the removal blocks), while a layer that never existed is
 * absent (the removal may proceed).
 *
 * The presence comes from the layer read the caller already did, never from a
 * later stat: a layer that vanishes between that read and this tracker must not
 * look like a layer that never existed. A live stat may only confirm presence
 * (fail-closed), never infer absence.
 */
import { existsSync } from "node:fs";

export class ProjectLayer {
  readonly #configPath: string;
  /** The layer was read (or written) at least once: a later absence is unreadable, not absent. */
  #present: boolean;

  constructor(configPath: string, opts: { present?: boolean } = {}) {
    this.#configPath = configPath;
    this.#present = opts.present === true;
  }

  /** The layer was created after this object was built (the setup wrote it): it must not vanish unnoticed. */
  markPresent(): void {
    this.#present = true;
  }

  /**
   * Only a layer that never existed may be absent; a vanished one is unreadable and
   * blocks the removal. A layer that exists right now is present: the stat here can
   * only confirm presence, never infer absence.
   */
  allowMissing(): boolean {
    if (existsSync(this.#configPath)) {
      this.#present = true;
      return false;
    }
    return !this.#present;
  }
}
