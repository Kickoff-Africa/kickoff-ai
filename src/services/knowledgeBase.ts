// src/services/knowledgeBase.ts
// Admin-managed knowledge base: document text is chunked, embedded, and
// stored in a dedicated Chroma collection, then retrieved by similarity to
// the user's message and injected into the chat prompt (see messages.ts).
// Postgres (knowledge_base_documents) only tracks metadata for admin
// listing/management — the actual chunks and vectors live in Chroma, keyed
// as "<documentId>:<chunkIndex>".
import { config } from "../config/env";
import { logger } from "../config/logger";
import { getRawChromaCollection } from "./chroma";
import { embed } from "./ollama";
import { matchKnowledgeTriggers, documentIdsForSlugs } from "./knowledgeTriggers";

// Keep chunks conservative for embedding servers whose physical batch limit
// is measured in tokens rather than characters. A 1200-character chunk can
// exceed a 512-token batch even when the character limit appears reasonable.
const CHUNK_SIZE = 800;
const CHUNK_OVERLAP = 100;

// nomic-embed-text (the default embed model) is trained on task-prefixed
// inputs and retrieves poorly without them — a genuinely relevant
// question/passage pair scores ~0.4 cosine similarity with no prefix at all,
// indistinguishable from noise. Documents and queries need different
// prefixes since retrieval here is asymmetric (a question vs. a passage),
// which is why this collection embeds explicitly instead of letting Chroma
// auto-embed via a single shared embedding function (see getRawChromaCollection).
const DOCUMENT_PREFIX = "search_document: ";
const QUERY_PREFIX = "search_query: ";

export function chunkText(text: string): string[] {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  if (normalized.length === 0) return [];
  if (normalized.length <= CHUNK_SIZE) return [normalized];

  const chunks: string[] = [];
  let start = 0;
  while (start < normalized.length) {
    const end = Math.min(start + CHUNK_SIZE, normalized.length);
    const chunk = normalized.slice(start, end).trim();
    if (chunk) chunks.push(chunk);
    if (end === normalized.length) break;
    start = end - CHUNK_OVERLAP;
  }
  return chunks;
}

function getCollection() {
  return getRawChromaCollection(config.chromaKnowledgeBaseCollectionName);
}

type ChunkMetadata = { documentId: string; title: string; source: string };

// Upserts by id, so calling this again for the same documentId (e.g. the
// daily digest job re-running) replaces the old chunks for that document
// as long as the new chunk count is >= the old one — callers that might
// shrink the chunk count should delete first.
export async function upsertDocumentChunks(
  documentId: string,
  title: string,
  source: string,
  text: string,
): Promise<number> {
  const chunks = chunkText(text);
  if (chunks.length === 0) return 0;

  const collection = await getCollection();
  const embeddings = await Promise.all(chunks.map((c) => embed(DOCUMENT_PREFIX + c)));
  const metadatas: ChunkMetadata[] = chunks.map(() => ({ documentId, title, source }));

  await collection.upsert({
    ids: chunks.map((_, i) => `${documentId}:${i}`),
    documents: chunks,
    embeddings,
    metadatas,
  });

  return chunks.length;
}

export async function deleteDocumentChunks(documentId: string, chunkCount: number): Promise<void> {
  if (chunkCount <= 0) return;
  const collection = await getCollection();
  await collection.delete({
    ids: Array.from({ length: chunkCount }, (_, i) => `${documentId}:${i}`),
  });
}

// A short follow-up like "Mmia" or "Yes, Abuja" means nothing alone, so borrow the user's previous
// message. Longer messages stand on their own.
export function buildRetrievalQuery(messages: Array<{ role: string; content: string }>, current: string): string {
  const words = current.trim().split(/\s+/).filter(Boolean).length;
  if (words > 4) return current;
  const previous = [...messages]
    .reverse()
    .filter((m) => m.role === "user" && m.content.trim() !== current.trim())
    .slice(0, 2)
    .map((m) => m.content.trim())
    .reverse();
  return [...previous, current].join(". ");
}

export type KnowledgeBaseMatch = { text: string; title: string; source: string };

// Chunks pulled from documents a question points at (see knowledgeTriggers.ts).
const TRIGGERED_CHUNKS = 4;
const MAX_MATCHES = 6;

type ChromaResult = {
  documents: (string | null)[][];
  distances: (number | null)[][];
  metadatas: (Record<string, unknown> | null)[][];
};

function toMatches(result: ChromaResult, minSimilarity: number): KnowledgeBaseMatch[] {
  const docs = result.documents[0] ?? [];
  const distances = result.distances[0] ?? [];
  const metadatas = result.metadatas[0] ?? [];

  const matches: KnowledgeBaseMatch[] = [];
  for (let i = 0; i < docs.length; i++) {
    const doc = docs[i];
    const distance = distances[i];
    if (doc == null || distance == null) continue;
    if (1 - distance < minSimilarity) continue;

    const meta = metadatas[i] as unknown as ChunkMetadata | null;
    matches.push({ text: doc, title: meta?.title ?? "Untitled", source: meta?.source ?? "upload" });
  }
  return matches;
}

export async function queryKnowledgeBase(userMessage: string): Promise<KnowledgeBaseMatch[]> {
  try {
    const collection = await getCollection();
    const queryEmbedding = await embed(QUERY_PREFIX + userMessage);

    const general = toMatches(
      (await collection.query({
        queryEmbeddings: [queryEmbedding],
        nResults: config.knowledgeBaseTopK,
        include: ["distances", "documents", "metadatas"],
      })) as unknown as ChromaResult,
      config.knowledgeBaseSimilarityThreshold,
    );

    // Documents the question points at are searched too, without the similarity cutoff:
    // tables and schedules score low against a plain-English question but are the right source.
    let triggered: KnowledgeBaseMatch[] = [];
    try {
      const ids = await documentIdsForSlugs(matchKnowledgeTriggers(userMessage));
      if (ids.length > 0) {
        triggered = toMatches(
          (await collection.query({
            queryEmbeddings: [queryEmbedding],
            nResults: TRIGGERED_CHUNKS,
            where: { documentId: { $in: ids } },
            include: ["distances", "documents", "metadatas"],
          })) as unknown as ChromaResult,
          -Infinity,
        );
      }
    } catch (err) {
      logger.warn({ err: (err as Error).message }, "Triggered knowledge base lookup failed; using general results");
    }

    const seen = new Set<string>();
    return [...triggered, ...general]
      .filter((match) => !seen.has(match.text) && seen.add(match.text))
      .slice(0, MAX_MATCHES);
  } catch (err) {
    logger.error({ err: (err as Error).message }, "Knowledge base query failed");
    return [];
  }
}

export function formatKnowledgeBaseMatches(matches: KnowledgeBaseMatch[]): string {
  return matches.map((m, i) => `${i + 1}. [${m.title}] ${m.text}`).join("\n\n");
}
