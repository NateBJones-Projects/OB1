/**
 * Correction ordering over a search result list, with the vendored library
 * (`./correction-ordering.ts`, from recipes/correction-ordering). A newer thought that corrects an
 * older one moves ahead of it, and the older one is labelled `corrected_by`. Nothing stored changes.
 *
 * Whose text a row is follows the quote fence exactly: a row counts as the owner's only when the
 * fence would return it bare (its source_type, and any source copy in its metadata, are on the
 * owner list plus QUOTE_FENCE_OWNER_SOURCES). Everything else is outside text, and outside text
 * can never correct the owner's own thought.
 */

import {
  candidateFromRow,
  type SupersedeCandidate,
  supersede,
  supersedePage,
} from "./correction-ordering.ts";
import { ownerSources } from "./fence.ts";
import { quoteDecision } from "./quote-fence.ts";

export interface OrderSource {
  readonly sourceType: unknown;
  readonly metadata: unknown;
}

/** True when the row's text is the owner's own, by the quote fence's rule (fail closed). */
export function isOwnerRow(id: unknown, source: OrderSource): boolean {
  return quoteDecision(
    { id, sourceType: source.sourceType, metadata: source.metadata },
    { extraOwnerSources: ownerSources() },
  ).kind === "plain";
}

/**
 * The first `limit` rows after correction ordering over every row given (all candidates first,
 * then one page), each corrected row carrying `corrected_by`. `entityIds` is passed only when
 * entity extraction is installed; without it the library asks for one more shared query term.
 */
export function orderByCorrections<T extends Record<string, unknown>>(
  rows: T[],
  query: string,
  limit: number,
  sourceOf: (row: T) => OrderSource,
  entityIds?: ReadonlyMap<string, readonly string[]>,
): { rows: Array<T & { corrected_by?: string }>; corrected: number } {
  const byId = new Map<string, T>();
  const candidates: SupersedeCandidate[] = [];
  for (const row of rows) {
    const id = String(row.id);
    byId.set(id, row);
    const candidate = candidateFromRow(
      {
        id,
        content: typeof row.content === "string" ? row.content : "",
        created_at: typeof row.created_at === "string" ? row.created_at : "",
        entity_ids: entityIds?.get(id),
      },
      [],
    );
    candidates.push({
      ...candidate,
      origin: isOwnerRow(row.id, sourceOf(row)) ? "owner" : "outside",
    });
  }
  const page = supersedePage(supersede(candidates, query), 0, limit);
  const out: Array<T & { corrected_by?: string }> = [];
  for (const id of page.ids) {
    const row = byId.get(id);
    if (!row) continue;
    const corrector = page.correctedBy.get(id);
    out.push(corrector ? { ...row, corrected_by: corrector } : row);
  }
  return { rows: out, corrected: page.correctedBy.size };
}
