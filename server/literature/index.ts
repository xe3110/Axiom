// Scientific literature layer. Every record here was returned by a public scholarly registry;
// nothing is generated. Providers: OpenAlex, Crossref, Europe PMC, PubMed, arXiv, Semantic Scholar.
import type { Source } from '../../shared/types.ts';
import { config } from '../env.ts';

export type LitProvider = 'openalex' | 'crossref' | 'europepmc' | 'pubmed' | 'arxiv' | 'semanticscholar';
export const LIT_PROVIDERS: LitProvider[] = ['openalex', 'europepmc', 'pubmed', 'arxiv', 'crossref', 'semanticscholar'];

export type LitRecord = Omit<Source, 'id' | 'projectId' | 'retrievedAt'>;

// Optional identification for the registries' "polite" pools and higher rate limits.
// All of it comes from .env (see .env.example); nothing personal is hardcoded.
const UA = `AXIOM-research-lab/0.1 (local research client${config.contactEmail ? `; mailto:${config.contactEmail}` : ''})`;
const openAlexMailto = () => (config.contactEmail ? `&mailto=${encodeURIComponent(config.contactEmail)}` : '');
const ncbiParams = () => `&tool=axiom${config.contactEmail ? `&email=${encodeURIComponent(config.contactEmail)}` : ''}${config.ncbiApiKey ? `&api_key=${encodeURIComponent(config.ncbiApiKey)}` : ''}`;
const extraHeaders = (url: string): Record<string, string> =>
  config.semanticScholarApiKey && url.startsWith('https://api.semanticscholar.org/') ? { 'x-api-key': config.semanticScholarApiKey } : {};

async function fetchText(url: string, timeoutMs = 20000, retried = false): Promise<string> {
  const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json, application/xml;q=0.9, */*;q=0.5', ...extraHeaders(url) }, signal: AbortSignal.timeout(timeoutMs) });
  if (res.status === 429) {
    if (!retried) { // one polite backoff, honouring Retry-After when short
      const wait = Math.min(8000, Math.max(1500, Number(res.headers.get('retry-after') ?? 0) * 1000));
      await new Promise(r => setTimeout(r, wait));
      return fetchText(url, timeoutMs, true);
    }
    throw new Error(`rate limited by ${new URL(url).host}`);
  }
  if (!res.ok) throw new Error(`${new URL(url).host} HTTP ${res.status}`);
  return res.text();
}
const fetchJson = async (url: string, timeoutMs?: number) => JSON.parse(await fetchText(url, timeoutMs));

const clean = (s: unknown) => (typeof s === 'string' ? s.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim() : '');
const normDoi = (d?: string | null) => (d ? d.toLowerCase().replace(/^https?:\/\/(dx\.)?doi\.org\//, '').trim() : null);

function decodeXml(s: string) {
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, '&');
}

export interface SearchOptions { limit?: number; yearFrom?: number; yearTo?: number }

// ---------- OpenAlex ----------
function invertedToText(inv?: Record<string, number[]> | null) {
  if (!inv) return null;
  const words: string[] = [];
  for (const [w, pos] of Object.entries(inv)) for (const p of pos) words[p] = w;
  return words.join(' ');
}
function openAlexRecord(w: any): LitRecord {
  return {
    kind: w.type === 'preprint' ? 'preprint' : w.type === 'dataset' ? 'dataset' : 'paper',
    title: clean(w.display_name ?? w.title) || '(untitled)',
    authors: (w.authorships ?? []).map((a: any) => a.author?.display_name).filter(Boolean),
    year: w.publication_year ?? null,
    doi: normDoi(w.doi),
    url: w.doi ?? w.primary_location?.landing_page_url ?? w.id,
    venue: w.primary_location?.source?.display_name ?? null,
    abstract: invertedToText(w.abstract_inverted_index),
    provider: 'openalex', externalId: w.id ?? null,
    verified: true, verificationNote: 'Retrieved from the OpenAlex registry',
  };
}
async function openalex(q: string, o: SearchOptions): Promise<LitRecord[]> {
  const filters = [o.yearFrom && `from_publication_date:${o.yearFrom}-01-01`, o.yearTo && `to_publication_date:${o.yearTo}-12-31`].filter(Boolean).join(',');
  const url = `https://api.openalex.org/works?search=${encodeURIComponent(q)}&per-page=${o.limit ?? 5}${filters ? `&filter=${filters}` : ''}${openAlexMailto()}`;
  const data = await fetchJson(url);
  return (data.results ?? []).map(openAlexRecord);
}

// ---------- Crossref ----------
function crossrefRecord(m: any): LitRecord {
  const year = m.issued?.['date-parts']?.[0]?.[0] ?? m.published?.['date-parts']?.[0]?.[0] ?? null;
  return {
    kind: m.type === 'posted-content' ? 'preprint' : m.type === 'dataset' ? 'dataset' : 'paper',
    title: clean(m.title?.[0]) || '(untitled)',
    authors: (m.author ?? []).map((a: any) => [a.given, a.family].filter(Boolean).join(' ') || a.name).filter(Boolean),
    year, doi: normDoi(m.DOI), url: m.URL ?? (m.DOI ? `https://doi.org/${m.DOI}` : null),
    venue: m['container-title']?.[0] ?? m.publisher ?? null, abstract: clean(m.abstract) || null,
    provider: 'crossref', externalId: m.DOI ?? null,
    verified: true, verificationNote: 'DOI registered with Crossref',
  };
}
async function crossref(q: string, o: SearchOptions): Promise<LitRecord[]> {
  const filters = [o.yearFrom && `from-pub-date:${o.yearFrom}`, o.yearTo && `until-pub-date:${o.yearTo}`].filter(Boolean).join(',');
  const data = await fetchJson(`https://api.crossref.org/works?query=${encodeURIComponent(q)}&rows=${o.limit ?? 5}${filters ? `&filter=${filters}` : ''}`);
  return (data.message?.items ?? []).map(crossrefRecord);
}

// ---------- Europe PMC ----------
async function europepmc(q: string, o: SearchOptions): Promise<LitRecord[]> {
  let query = q;
  if (o.yearFrom || o.yearTo) query += ` AND PUB_YEAR:[${o.yearFrom ?? 1800} TO ${o.yearTo ?? 3000}]`;
  const data = await fetchJson(`https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=${encodeURIComponent(query)}&format=json&resultType=core&pageSize=${o.limit ?? 5}`, 30000);
  return (data.resultList?.result ?? []).map((r: any): LitRecord => ({
    kind: r.source === 'PPR' ? 'preprint' : 'paper',
    title: clean(r.title) || '(untitled)',
    authors: (r.authorList?.author ?? []).map((a: any) => a.fullName).filter(Boolean),
    year: r.pubYear ? Number(r.pubYear) : null, doi: normDoi(r.doi),
    url: r.doi ? `https://doi.org/${r.doi}` : `https://europepmc.org/article/${r.source}/${r.id}`,
    venue: r.journalInfo?.journal?.title ?? r.bookOrReportDetails?.publisher ?? null,
    abstract: clean(r.abstractText) || null, provider: 'europepmc', externalId: `${r.source}:${r.id}`,
    verified: true, verificationNote: `Retrieved from Europe PMC (${r.source} ${r.id})`,
  }));
}

// ---------- PubMed (NCBI E-utilities) ----------
async function pubmed(q: string, o: SearchOptions): Promise<LitRecord[]> {
  let term = q;
  if (o.yearFrom || o.yearTo) term += ` AND ${o.yearFrom ?? 1800}:${o.yearTo ?? 3000}[dp]`;
  const search = await fetchJson(`https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=pubmed&retmode=json&retmax=${o.limit ?? 5}&term=${encodeURIComponent(term)}${ncbiParams()}`);
  const ids: string[] = search.esearchresult?.idlist ?? [];
  if (!ids.length) return [];
  const xml = await fetchText(`https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi?db=pubmed&retmode=xml&id=${ids.join(',')}${ncbiParams()}`);
  return [...xml.matchAll(/<PubmedArticle>([\s\S]*?)<\/PubmedArticle>/g)].map(([, a]): LitRecord => {
    const tag = (t: string) => decodeXml(clean(a.match(new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`))?.[1] ?? ''));
    const pmid = tag('PMID');
    const doi = a.match(/<ArticleId IdType="doi">([^<]+)<\/ArticleId>/)?.[1] ?? null;
    const abstract = [...a.matchAll(/<AbstractText[^>]*>([\s\S]*?)<\/AbstractText>/g)].map(m => decodeXml(clean(m[1]))).join(' ');
    const authors = [...a.matchAll(/<Author[^>]*>([\s\S]*?)<\/Author>/g)].map(m => {
      const last = m[1].match(/<LastName>([^<]+)/)?.[1], fore = m[1].match(/<ForeName>([^<]+)/)?.[1];
      return [fore, last].filter(Boolean).join(' ');
    }).filter(Boolean);
    const year = Number(a.match(/<PubDate>[\s\S]*?<Year>(\d{4})<\/Year>/)?.[1] ?? a.match(/<MedlineDate>(\d{4})/)?.[1]) || null;
    return {
      kind: 'paper', title: tag('ArticleTitle') || '(untitled)', authors, year, doi: normDoi(doi),
      url: `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`, venue: tag('Title') || null, abstract: abstract || null,
      provider: 'pubmed', externalId: `PMID:${pmid}`, verified: true, verificationNote: `Retrieved from PubMed (PMID ${pmid})`,
    };
  });
}

// ---------- arXiv ----------
async function arxiv(q: string, o: SearchOptions): Promise<LitRecord[]> {
  const query = q.split(/\s+/).filter(Boolean).map(w => `all:${w}`).join('+AND+');
  const xml = await fetchText(`https://export.arxiv.org/api/query?search_query=${encodeURIComponent(query).replace(/%2B/g, '+')}&max_results=${o.limit ?? 5}`);
  return [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map(([, e]): LitRecord => {
    const tag = (t: string) => decodeXml(clean(e.match(new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`))?.[1] ?? ''));
    const id = tag('id');
    return {
      kind: 'preprint', title: tag('title') || '(untitled)',
      authors: [...e.matchAll(/<name>([^<]+)<\/name>/g)].map(m => decodeXml(m[1].trim())),
      year: Number(tag('published').slice(0, 4)) || null, doi: normDoi(e.match(/<arxiv:doi[^>]*>([^<]+)/)?.[1] ?? null),
      url: id, venue: 'arXiv', abstract: tag('summary') || null, provider: 'arxiv', externalId: id.replace(/^https?:\/\/arxiv\.org\/abs\//, ''),
      verified: true, verificationNote: 'Retrieved from arXiv (preprint, not peer reviewed)',
    };
  }).filter(r => !o.yearFrom || (r.year ?? 0) >= o.yearFrom);
}

// ---------- Semantic Scholar ----------
async function semanticscholar(q: string, o: SearchOptions): Promise<LitRecord[]> {
  const year = o.yearFrom || o.yearTo ? `&year=${o.yearFrom ?? ''}-${o.yearTo ?? ''}` : '';
  const data = await fetchJson(`https://api.semanticscholar.org/graph/v1/paper/search?query=${encodeURIComponent(q)}&limit=${o.limit ?? 5}${year}&fields=title,authors,year,externalIds,abstract,venue,url`);
  return (data.data ?? []).map((p: any): LitRecord => ({
    kind: 'paper', title: clean(p.title) || '(untitled)', authors: (p.authors ?? []).map((a: any) => a.name), year: p.year ?? null,
    doi: normDoi(p.externalIds?.DOI), url: p.url, venue: p.venue || null, abstract: p.abstract ?? null,
    provider: 'semanticscholar', externalId: p.paperId, verified: true, verificationNote: 'Retrieved from Semantic Scholar',
  }));
}

const IMPL: Record<LitProvider, (q: string, o: SearchOptions) => Promise<LitRecord[]>> = { openalex, crossref, europepmc, pubmed, arxiv, semanticscholar };

export interface LitSearchResult { records: LitRecord[]; errors: { provider: string; error: string }[] }

/** Queries several registries in parallel and merges results, de-duplicating by DOI / title. */
export async function searchLiterature(query: string, providers: LitProvider[] = ['openalex', 'europepmc', 'arxiv'], o: SearchOptions = {}): Promise<LitSearchResult> {
  const settled = await Promise.allSettled(providers.map(p => IMPL[p](query, o)));
  // If a registry is rate limited, fall back to one that is not already in the request.
  const fallbacks: LitProvider[] = ['crossref', 'europepmc', 'semanticscholar'];
  for (const r of settled) {
    if (r.status !== 'rejected' || !/rate limited/.test(String(r.reason?.message))) continue;
    const alt = fallbacks.find(f => !providers.includes(f));
    if (!alt) continue;
    providers = [...providers, alt];
    settled.push(...(await Promise.allSettled([IMPL[alt](query, o)])));
  }
  const records: LitRecord[] = [], errors: LitSearchResult['errors'] = [];
  const seen = new Set<string>();
  settled.forEach((r, i) => {
    if (r.status === 'rejected') { errors.push({ provider: providers[i], error: String(r.reason?.message ?? r.reason) }); return; }
    for (const rec of r.value) {
      const key = rec.doi ?? rec.title.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 80);
      if (seen.has(key)) {
        const prior = records.find(x => (x.doi ?? x.title.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 80)) === key);
        if (prior && !prior.abstract && rec.abstract) prior.abstract = rec.abstract;
        continue;
      }
      seen.add(key);
      records.push(rec);
    }
  });
  return { records, errors };
}

/** Resolves a DOI against Crossref (falling back to OpenAlex). Returns null when the DOI does not exist. */
export async function resolveDoi(doi: string): Promise<LitRecord | null> {
  const d = normDoi(doi)!;
  try {
    const data = await fetchJson(`https://api.crossref.org/works/${encodeURIComponent(d)}`);
    return crossrefRecord(data.message);
  } catch {
    try { return openAlexRecord(await fetchJson(`https://api.openalex.org/works/doi:${encodeURIComponent(d)}?${openAlexMailto().slice(1)}`)); } catch { return null; }
  }
}

const tokens = (s: string) => new Set(s.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []);
export function titleSimilarity(a: string, b: string) {
  const ta = tokens(a), tb = tokens(b);
  if (!ta.size || !tb.size) return 0;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  return inter / Math.max(ta.size, tb.size);
}

/**
 * Attempts to verify a reference recalled by a model (not retrieved by AXIOM).
 * Verified only if a registry returns a record whose title matches.
 */
export async function verifyReference(ref: { title: string; doi?: string | null; year?: number | null }): Promise<{ record: LitRecord | null; verified: boolean; note: string }> {
  if (ref.doi) {
    const rec = await resolveDoi(ref.doi);
    if (!rec) return { record: null, verified: false, note: `DOI ${ref.doi} could not be resolved in Crossref or OpenAlex` };
    const sim = titleSimilarity(rec.title, ref.title);
    if (sim >= 0.5) return { record: rec, verified: true, note: `DOI resolved; registry title matches (similarity ${sim.toFixed(2)})` };
    return { record: rec, verified: false, note: `DOI exists but registry title "${rec.title}" does not match the cited title (similarity ${sim.toFixed(2)})` };
  }
  const { records } = await searchLiterature(ref.title, ['crossref', 'openalex'], { limit: 5 });
  let best: LitRecord | null = null, bestSim = 0;
  for (const r of records) { const s = titleSimilarity(r.title, ref.title); if (s > bestSim) { best = r; bestSim = s; } }
  if (best && bestSim >= 0.75 && (!ref.year || !best.year || Math.abs(best.year - ref.year) <= 1)) {
    return { record: best, verified: true, note: `Matched registry record by title (similarity ${bestSim.toFixed(2)})` };
  }
  return { record: null, verified: false, note: best ? `Closest registry title "${best.title}" (similarity ${bestSim.toFixed(2)}) is not a confident match` : 'No matching record found in Crossref or OpenAlex' };
}

/** True if the excerpt (normalised) appears in the source text, or ≥85% of its words appear in order-insensitive form. */
export function excerptAppearsIn(excerpt: string, text: string | null | undefined) {
  if (!excerpt || !text) return false;
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
  const e = norm(excerpt), t = norm(text);
  if (e.length < 12) return false;
  if (t.includes(e)) return true;
  const words = e.split(' ').filter(w => w.length > 3);
  if (words.length < 4) return false;
  const tset = new Set(t.split(' '));
  return words.filter(w => tset.has(w)).length / words.length >= 0.85;
}
