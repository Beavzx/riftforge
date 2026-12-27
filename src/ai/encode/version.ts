// ENCODE: schema version of this process (epyc-3 spec §3.1). RIFTFORGE_SCHEMA=2 selects schema v2 (strictly additive
// extension columns appended after the v1 columns of every layout); unset / 1 = v1, byte-identical to the encoder before
// v2 existed. RIFTFORGE_SCHEMA=3 selects schema v3 (docs/ai/schema-v3-spec.md: a prototype, no run uses it): the v2
// layouts with further columns appended to the global and entity layouts; a v3 frame cut to the v2 columns is the v2
// frame byte for byte (tests/ai/encode/schema-v3.test.ts). Read once at module load: every layout, the frame header version and schemaHash() follow it. The
// launcher sets it for every child process from the run config's `encoder.schema`.
const raw = typeof process !== 'undefined' ? process.env.RIFTFORGE_SCHEMA : undefined;
if (raw !== undefined && raw !== '' && raw !== '1' && raw !== '2' && raw !== '3') throw new Error(`RIFTFORGE_SCHEMA=${raw}: expected 1, 2 or 3`);

export const SCHEMA_VERSION: 1 | 2 | 3 = raw === '3' ? 3 : raw === '2' ? 2 : 1;
/** the v2 extension columns are present (schema v2 and later) */
export const V2 = SCHEMA_VERSION >= 2;
/** the v3 extension columns are present */
export const V3 = SCHEMA_VERSION >= 3;

// Seen-card memory (src/engine/known.ts): schema v2 reads it (the kn:* columns), so games played by a v2 process record
// it by default; RIFTFORGE_KNOWN=1 / 0 forces it on / off (e.g. a v1 process that wants the record for the coach).
// Games that never start it are exactly as before: the engine does nothing without the record.
const rawKnown = typeof process !== 'undefined' ? process.env.RIFTFORGE_KNOWN : undefined;
if (rawKnown !== undefined && rawKnown !== '' && rawKnown !== '0' && rawKnown !== '1') throw new Error(`RIFTFORGE_KNOWN=${rawKnown}: expected 0 or 1`);
export const KNOWN_TRACKING: boolean = rawKnown === '1' || (V2 && rawKnown !== '0');
