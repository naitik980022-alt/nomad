// Research report generation: structured output with sources, evidence,
// academic hits, methodology and limitations.

export function generateReport(data) {
  const search = data && data.search ? data.search : null;
  return {
    query: data && data.query ? data.query : null,
    sources: search && Array.isArray(search.results) ? search.results.map((r) => r.url) : [],
    evidence: (data && Array.isArray(data.evidence)) ? data.evidence : [],
    academic: (data && data.academic && Array.isArray(data.academic.results)) ? data.academic.results : [],
    methodology: (data && data.methodology) ? data.methodology : { steps: [], limits: {} },
    limitations: (data && Array.isArray(data.limitations)) ? data.limitations : [],
  };
}
