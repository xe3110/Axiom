// Attachment ingestion: files are stored under data/uploads; text is extracted (PDF, text, markdown,
// JSON, CSV) and indexed in chunks so the context manager can select relevant passages per task.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, extname, basename } from 'node:path';
import { DATA_DIR, indexMemory, newId, now, run } from './db.ts';
import * as store from './store.ts';

const MAX_BYTES = 40 * 1024 * 1024;
const TEXT_EXT = new Set(['.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.tex', '.bib', '.html', '.xml']);

async function extractText(buf: Buffer, mime: string, filename: string): Promise<string | null> {
  const ext = extname(filename).toLowerCase();
  if (mime === 'application/pdf' || ext === '.pdf') {
    const { extractText: pdfText, getDocumentProxy } = await import('unpdf');
    const pdf = await getDocumentProxy(new Uint8Array(buf));
    const { text } = await pdfText(pdf, { mergePages: true });
    return (Array.isArray(text) ? text.join('\n') : text).replace(/\s+\n/g, '\n').trim() || null;
  }
  if (mime.startsWith('text/') || TEXT_EXT.has(ext) || mime === 'application/json') return buf.toString('utf8');
  return null; // images and other binaries are stored but not text-indexed
}

export function chunk(text: string, size = 1500, overlap = 200) {
  const out: string[] = [];
  for (let i = 0; i < text.length; i += size - overlap) out.push(text.slice(i, i + size));
  return out.slice(0, 400);
}

export async function saveAttachment(projectId: string, investigationId: string | null, filename: string, mime: string, buf: Buffer) {
  if (buf.length > MAX_BYTES) throw new Error(`File exceeds ${MAX_BYTES / 1024 / 1024} MB`);
  const safe = basename(filename).replace(/[^\w.\- ]+/g, '_').slice(0, 120) || 'file';
  const id = newId('A');
  const dir = join(DATA_DIR, 'uploads', projectId);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${id}-${safe}`);
  writeFileSync(path, buf);
  let text: string | null = null;
  try { text = await extractText(buf, mime, safe); } catch (e: any) { text = null; console.warn(`[axiom] text extraction failed for ${safe}: ${e.message}`); }
  run('INSERT INTO attachments (id, project_id, investigation_id, filename, mime, size, path, text, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
    id, projectId, investigationId, safe, mime, buf.length, path, text, now());
  if (text) chunk(text).forEach((c, n) => indexMemory('attachment', `${id}#${n}`, projectId, investigationId, `${safe} (part ${n + 1})`, c));
  return store.listAttachments(projectId).find(a => a.id === id)!;
}
