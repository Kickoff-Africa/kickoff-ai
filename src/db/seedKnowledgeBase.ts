import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pool } from '../config/database';
import { upsertDocumentChunks, deleteDocumentChunks } from '../services/knowledgeBase';

// Seeds every repo-tracked text document (knowledge/*.txt) into the knowledge base.
// Idempotent: each document has a stable slug derived from its filename, and
// re-running replaces its previous chunks. Requires the same env as the server
// (DATABASE_URL, CHROMA_URL, and embedding backend settings).
const TITLE_OVERRIDES: Record<string, string> = {
  'faan-passenger-faq.txt': 'FAAN Passenger FAQ (Customer Service Department)',
};

function slugify(filename: string): string {
  return filename
    .replace(/\.txt$/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function titleFor(filename: string): string {
  if (TITLE_OVERRIDES[filename]) return TITLE_OVERRIDES[filename];
  return filename
    .replace(/\.txt$/i, '')
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

async function seedKnowledgeBase(): Promise<void> {
  try {
    const knowledgeDir = path.join(__dirname, '../../knowledge');
    const documents = fs
      .readdirSync(knowledgeDir)
      .filter((filename) => filename.toLowerCase().endsWith('.txt'))
      .sort()
      .map((filename) => ({
        slug: slugify(filename),
        title: titleFor(filename),
        file: filename,
      }));

    if (documents.length === 0) {
      throw new Error(`No knowledge text files found in ${knowledgeDir}`);
    }

    // Remove documents this seeder created earlier whose file has since been renamed or deleted.
    // Admin uploads have no slug, so they are never touched.
    const stale = await pool.query(
      `SELECT id, slug, title, chunk_count FROM knowledge_base_documents
       WHERE slug IS NOT NULL AND source = 'upload' AND NOT (slug = ANY($1::text[]))`,
      [documents.map((doc) => doc.slug)],
    );
    for (const row of stale.rows) {
      await deleteDocumentChunks(row.id, row.chunk_count);
      await pool.query(`DELETE FROM knowledge_base_documents WHERE id = $1`, [row.id]);
      console.log(`Removed stale "${row.title}" (${row.slug})`);
    }

    for (const doc of documents) {
      const text = fs.readFileSync(path.join(knowledgeDir, doc.file), 'utf8');

      const existing = await pool.query(
        `SELECT id, chunk_count FROM knowledge_base_documents WHERE slug = $1`,
        [doc.slug],
      );
      const documentId: string = existing.rows[0]?.id ?? randomUUID();
      if (existing.rows[0]) {
        await deleteDocumentChunks(documentId, existing.rows[0].chunk_count);
      }

      const chunkCount = await upsertDocumentChunks(documentId, doc.title, 'upload', text);

      await pool.query(
        `INSERT INTO knowledge_base_documents (id, title, filename, source, slug, chunk_count)
         VALUES ($1, $2, $3, 'upload', $4, $5)
         ON CONFLICT (slug) DO UPDATE
           SET title = EXCLUDED.title, filename = EXCLUDED.filename,
               chunk_count = EXCLUDED.chunk_count, updated_at = NOW()`,
        [documentId, doc.title, doc.file, doc.slug, chunkCount],
      );
      console.log(`Seeded "${doc.title}" (${chunkCount} chunks, id ${documentId})`);
    }
  } finally {
    await pool.end();
  }
}

seedKnowledgeBase().catch((err) => {
  console.error('Knowledge base seed failed:', err);
  process.exit(1);
});
