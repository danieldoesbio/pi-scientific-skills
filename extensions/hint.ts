/**
 * Per-request skill hints: before the model answers a request, name the
 * installed skills that match it, so it can read one before it writes code.
 *
 * Why. In the BixBench Phase 2 run the skills arm opened no skill in 40 runs,
 * and in the pilot the model searched 0 of 10 times without a prompt, though
 * naming the top three skills in the prompt got 5 of 10 opened. This module
 * does that naming automatically and only when the request matches a skill.
 *
 * How. The same BM25F search and no-match rule that `sci_find` uses (search.ts
 * with ranker "bm25f"), so a request on which `sci_find` would return nothing
 * gets no hint. Requests of more than LONG_REQUEST_WORDS words must also clear
 * HINT_GATE, because a full task description passes sci_find's rule too often.
 * The hint is appended to the system prompt for that turn only: it is not
 * stored in the session and it does not repeat once the run is over.
 *
 * Off with PI_SCI_HINT=off, for a hint-free baseline.
 */

import { catalog } from "./catalog";
import { search, type SearchHit } from "./search";

/** Hits named per request. The pilot's "offered" arm named the top three. */
export const HINT_LIMIT = 3;

/** Set to "off" to disable hints without removing the extension. */
export const HINT_ENV = "PI_SCI_HINT";

/** Characters of each skill's description shown in the hint. */
export const HINT_DESCRIPTION_CHARS = 160;

export const hintsEnabled = (): boolean => process.env[HINT_ENV] !== "off";

/** One line of a description, cut to a length a hint can afford. */
const briefly = (text: string): string => {
  const line = text.replace(/\s+/g, " ").trim();
  if (line.length <= HINT_DESCRIPTION_CHARS) return line;
  return `${line.slice(0, HINT_DESCRIPTION_CHARS - 1).trimEnd()}…`;
};

/**
 * A stricter gate than sci_find's no-match rule, for whole requests. That
 * rule was tuned on short queries; a full task description (a BixBench
 * question is about 30 words) passes its absolute floor almost every time.
 * On the 205 BixBench rows in bixbench-skill-labels.json the sci_find rule
 * alone hinted 194 rows and 19 of 22 "negative" rows. Requiring a top score of
 * 4 and a lead of 0.5 over the second skill kept 64 of the 78 positives whose
 * wanted skill was in the top three, and silenced 14 of 22 negatives. The
 * thresholds were chosen on those same rows, so treat them as provisional
 * until a held-out set is scored.
 */
export const HINT_GATE = { minTop: 4, minMargin: 0.5 } as const;

/**
 * Requests longer than this many words get HINT_GATE. Shorter ones keep only
 * sci_find's rule: its short queries ("fit a survival model") score well under
 * 4 even when right, which is what the gate was tuned against.
 */
export const LONG_REQUEST_WORDS = 12;

/**
 * The hits a request earns, best first, or none. `search` applies the
 * no-match rule first; for a long request HINT_GATE then decides whether the
 * lead is clear enough to name anything. A request that is exactly a skill's
 * name always earns that skill.
 */
export const gateHits = (query: string, hits: readonly SearchHit[]): SearchHit[] => {
  if (hits.length === 0) return [];
  if (hits[0].entry.name === query.toLowerCase()) return [...hits];
  if (query.split(/\s+/).length <= LONG_REQUEST_WORDS) return [...hits];
  const top = hits[0].score;
  const second = hits[1]?.score ?? 0;
  if (top < HINT_GATE.minTop || top - second < HINT_GATE.minMargin) return [];
  return [...hits];
};

export const hintHits = (prompt: string): SearchHit[] => {
  const query = prompt.trim();
  if (query === "" || query.startsWith("/")) return [];
  return gateHits(query, search(catalog(), query, HINT_LIMIT, "bm25f"));
};

/**
 * The text appended to the system prompt, or undefined when no skill matches.
 * Written as an instruction to read the file, because a name alone was not
 * enough to get a skill opened in the pilot.
 */
export const formatHint = (hits: readonly SearchHit[]): string | undefined => {
  if (hits.length === 0) return undefined;
  const lines = hits.map(
    ({ entry }) => `- ${entry.name}: ${briefly(entry.description)} SKILL.md: ${entry.path}`,
  );
  return [
    "",
    "## Installed skills that match this request",
    "These skills in this environment match the user's request. Before you write code, install a package or set up a tool for the task, read the SKILL.md of the one that fits with the read tool. It may already give the method and tested commands.",
    ...lines,
  ].join("\n");
};

/**
 * The block to append for one request, or undefined. Never throws: a hint is
 * an aid, so a failure here must leave the turn as pi would have run it.
 */
export const hintBlock = (prompt: string): string | undefined => {
  try {
    return formatHint(hintHits(prompt));
  } catch {
    return undefined;
  }
};

/** Inert default export; see extensions/index.ts's header comment. */
export default function noopExtension(): void {}
