// Fact verification: compare a claim against collected evidence.
// A claim is "supported" when the exact claim text (case-insensitive,
// whitespace-normalized) appears in one of the evidence passages.

function normalize(s) {
  return String(s ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
}

/** verifyClaim(claim, evidence) -> { supported, checked } */
export function verifyClaim(claim, evidence) {
  const c = normalize(claim);
  if (!c) return { supported: false, checked: [] };
  const checked = [];
  for (const e of evidence || []) {
    const p = normalize(e && e.passage);
    if (p.includes(c)) {
      checked.push(e && e.source ? e.source : null);
      return { supported: true, checked };
    }
  }
  return { supported: false, checked };
}
