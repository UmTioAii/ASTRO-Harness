import { SkillError, type Skill } from "./types";

function keyOf(skill: Skill): string {
  return `${skill.manifest.source}/${skill.manifest.name}`;
}

/**
 * In-memory registry by `source/name` (C1). The source separates `project/commit`
 * from `user/commit`; a bare name only resolves when it is unique.
 */
export class SkillRegistry {
  readonly #skills = new Map<string, Skill>();

  register(skill: Skill): void {
    const key = keyOf(skill);
    const existing = this.#skills.get(key);
    if (existing !== undefined) {
      if (existing.manifest.version === skill.manifest.version && existing.manifest.sha256 === skill.manifest.sha256) return;
      throw new SkillError(
        `skill "${key}": conflicts with the already registered version ${existing.manifest.version}`,
      );
    }
    this.#skills.set(key, skill);
  }

  /** Accepts `source/name`; a bare name must exist in only one source. */
  get(name: string): Skill | undefined {
    const exact = this.#skills.get(name);
    if (exact !== undefined) return exact;
    const matches = this.list().filter((skill) => skill.manifest.name === name);
    if (matches.length > 1) throw new SkillError(`skill "${name}": ambiguous name; use a source (project/${name} or user/${name})`);
    return matches[0];
  }

  require(name: string): Skill {
    const skill = this.get(name);
    if (skill === undefined) throw new SkillError(`skill "${name}" not found`);
    return skill;
  }

  list(): Skill[] {
    return [...this.#skills.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, skill]) => skill);
  }

  get size(): number {
    return this.#skills.size;
  }
}
