/** Helpers puros do seletor de modelos (#227): filtro, ordem, favoritos e detalhe. */
import { priceLabel } from "../pricing";
import type { ModelSource } from "../models/source";
import { sanitizeOneLine } from "../sanitize-external";
import { listWindow } from "./viewport";

export interface ModelOption {
  ref: string;
  provider: string;
  id: string;
  tags: string[];
  context?: number;
  status: string;
  price?: { inputPerM: number; outputPerM: number; fonte: string; verificado: boolean };
  /** Where the row came from (#921): `config`, `catalog` or `discovered`. */
  source?: ModelSource;
}

const MAX_RECENT = 10;

export function filterModels(models: readonly ModelOption[], query: string): ModelOption[] {
  const needle = query.trim().toLowerCase();
  if (needle === "") return [...models];
  return models.filter((model) =>
    model.ref.toLowerCase().includes(needle) ||
    model.id.toLowerCase().includes(needle) ||
    model.provider.toLowerCase().includes(needle) ||
    model.tags.some((tag) => tag.toLowerCase().includes(needle)));
}

/** Favoritos, depois recentes, depois o resto; refs fora da lista atual somem. */
export function orderModels(
  models: readonly ModelOption[],
  favorites: readonly string[],
  recents: readonly string[],
): ModelOption[] {
  const byRef = new Map(models.map((model) => [model.ref, model]));
  const seen = new Set<string>();
  const ordered: ModelOption[] = [];
  for (const ref of [...favorites, ...recents, ...models.map((model) => model.ref)]) {
    if (seen.has(ref)) continue;
    const model = byRef.get(ref);
    if (model === undefined) continue;
    seen.add(ref);
    ordered.push(model);
  }
  return ordered;
}

export function recordRecent(ref: string, recents: readonly string[]): string[] {
  return [ref, ...recents.filter((item) => item !== ref)].slice(0, MAX_RECENT);
}

export function toggleFavorite(ref: string, favorites: readonly string[]): string[] {
  return favorites.includes(ref) ? favorites.filter((item) => item !== ref) : [...favorites, ref];
}

export function modelDetail(model: ModelOption): string {
  // #511: a FREE model shows the free-price label; `n/d` only when the price is unknown
  const price = `price: ${priceLabel(model.ref, model.price)}`;
  const tags = model.tags.length === 0 ? "tags: -" : `tags: ${model.tags.join(", ")}`;
  const source = model.source === undefined ? "" : ` · ${model.source}`;
  return `${sanitizeOneLine(model.ref)}${source} · ${model.status} · context ${model.context ?? "n/d"} · ${tags} · ${price}`;
}

export interface ModelGroup {
  provider: string;
  models: ModelOption[];
}

/** Agrupa por `provider` com cabeçalhos ordenados; preserva a ordem interna de cada grupo. */
export function groupModels(models: readonly ModelOption[]): ModelGroup[] {
  const byProvider = new Map<string, ModelOption[]>();
  for (const model of models) {
    const list = byProvider.get(model.provider);
    if (list === undefined) byProvider.set(model.provider, [model]);
    else list.push(model);
  }
  return [...byProvider.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([provider, list]) => ({ provider, models: list }));
}

/** Flat picker lines: a provider header and its models, so one window caps both (#928). */
export type ModelLine =
  | { kind: "provider"; provider: string; count: number }
  | { kind: "model"; model: ModelOption };

export function modelLines(groups: readonly ModelGroup[]): ModelLine[] {
  return groups.flatMap((group) => [
    { kind: "provider" as const, provider: group.provider, count: group.models.length },
    ...group.models.map((model) => ({ kind: "model" as const, model })),
  ]);
}

/** Window that keeps the selected model visible; provider headers count against `max`. */
export function modelLinesWindow(
  lines: readonly ModelLine[],
  selectedRef: string | undefined,
  max: number,
): { lines: ModelLine[]; start: number; end: number } {
  const index = lines.findIndex((line) => line.kind === "model" && line.model.ref === selectedRef);
  const { start, end } = listWindow(lines.length, Math.max(0, index), max);
  return { lines: lines.slice(start, end), start, end };
}
