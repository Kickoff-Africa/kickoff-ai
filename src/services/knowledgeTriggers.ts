// src/services/knowledgeTriggers.ts
// Keyword triggers that point a question at specific knowledge documents.
// The rules live in knowledge/triggers.json (see its _readme). Triggered
// documents are searched in addition to the normal similarity search.
import fs from "node:fs";
import path from "node:path";
import { logger } from "../config/logger";
import { query } from "../config/database";

type TriggerEntry = { slugs: string[]; match: string[]; needs?: "flight"; unless?: string[] };
type TriggerFile = { flightWords: string[]; documents: TriggerEntry[] };
type CompiledEntry = { slugs: string[]; match: RegExp; needsFlight: boolean; unless: RegExp | null };

const TRIGGERS_PATH = path.join(__dirname, "../../knowledge/triggers.json");
const ID_CACHE_MS = 5 * 60 * 1000;

// Whole-word, case-insensitive. "penalt*" matches penalty and penalties.
function compileWords(words: string[]): RegExp | null {
  if (words.length === 0) return null;
  const parts = words.map((word) => {
    const wildcard = word.endsWith("*");
    const escaped = word
      .replace(/\*$/, "")
      .trim()
      .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
      .replace(/\s+/g, "[\\s-]+");
    return wildcard ? `${escaped}\\w*` : escaped;
  });
  return new RegExp(`(?<![\\p{L}\\p{N}])(?:${parts.join("|")})(?![\\p{L}\\p{N}])`, "iu");
}

let compiled: { flight: RegExp | null; entries: CompiledEntry[] } | null = null;

function load(): { flight: RegExp | null; entries: CompiledEntry[] } {
  if (compiled) return compiled;
  try {
    const file = JSON.parse(fs.readFileSync(TRIGGERS_PATH, "utf8")) as TriggerFile;
    compiled = {
      flight: compileWords(file.flightWords ?? []),
      entries: (file.documents ?? []).flatMap((entry) => {
        const match = compileWords(entry.match ?? []);
        if (!match) return [];
        return [{ slugs: entry.slugs, match, needsFlight: entry.needs === "flight", unless: compileWords(entry.unless ?? []) }];
      }),
    };
  } catch (err) {
    logger.error({ err: (err as Error).message }, "Could not load knowledge/triggers.json; triggers disabled");
    compiled = { flight: null, entries: [] };
  }
  return compiled;
}

// Slugs of the documents a question points at (empty when nothing matches).
export function matchKnowledgeTriggers(message: string): string[] {
  const { flight, entries } = load();
  const slugs = new Set<string>();
  for (const entry of entries) {
    if (!entry.match.test(message)) continue;
    if (entry.unless?.test(message)) continue;
    if (entry.needsFlight && !flight?.test(message)) continue;
    entry.slugs.forEach((slug) => slugs.add(slug));
  }
  return [...slugs];
}

let idCache: { at: number; ids: Map<string, string> } | null = null;

// Document ids are random per database, so slugs are resolved through knowledge_base_documents.
export async function documentIdsForSlugs(slugs: string[]): Promise<string[]> {
  if (slugs.length === 0) return [];
  if (!idCache || Date.now() - idCache.at > ID_CACHE_MS) {
    const result = await query("SELECT id, slug FROM knowledge_base_documents WHERE slug IS NOT NULL");
    idCache = { at: Date.now(), ids: new Map(result.rows.map((row) => [row.slug as string, row.id as string])) };
  }
  return slugs.map((slug) => idCache!.ids.get(slug)).filter((id): id is string => Boolean(id));
}
