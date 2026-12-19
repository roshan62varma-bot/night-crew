const PREFIXES = ['typescript', 'javascript'] as const;

// Rule ids in priority order (lower index runs first).
const TRIAGE_ORDER = [
  'S7773', // prefer Number.parseInt etc.
  'S7767', // Math.trunc
  'S2201', // map -> forEach when result unused
  'S1481', // unused local
  'S1128', // unused import
  'S1854', // dead store
  'S4325', // unnecessary assertion
  'S6582', // optional chain
  'S6606', // ??=
  'S7764', // globalThis
  'S7737', // object literal default param
  'S3863', // duplicate import
  'S9383', // floating promise
  'S8786', // regex simplify
] as const;

const AUTO_MERGE_IDS = [
  'S7773', 'S7767', 'S2201', 'S1481', 'S1128', 'S1854', 'S4325', 'S3863', 'S6606', 'S7764',
] as const;

function withPrefixes(id: string): string[] {
  return PREFIXES.map((p) => `${p}:${id}`);
}

export const TRIAGE_ALLOW: ReadonlyMap<string, number> = new Map(
  TRIAGE_ORDER.flatMap((id, index) => withPrefixes(id).map((rule) => [rule, index] as const)),
);

export const AUTO_MERGE_ALLOW: ReadonlySet<string> = new Set(AUTO_MERGE_IDS.flatMap(withPrefixes));
