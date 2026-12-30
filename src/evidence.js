// Evidence engine: attach source URLs and exact supporting passages to
// extracted claims/pages. A "page" is an object with at least a url and
// the extracted text.

const PASSAGE_LIMIT = 280;

/** Build evidence rows: one per page, with its source URL and a text passage. */
export function buildEvidence(pages) {
  const out = [];
  for (const p of pages || []) {
    const text = String((p && p.text) || '').trim();
    out.push({
      source: p && p.url ? p.url : null,
      passage: text.length > PASSAGE_LIMIT ? text.slice(0, PASSAGE_LIMIT) + '…' : text,
    });
  }
  return out;
}
