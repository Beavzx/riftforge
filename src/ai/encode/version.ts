// ENCODE: schema version of this process (epyc-3 spec §3.1). RIFTFORGE_SCHEMA=2 selects schema v2 (strictly additive
// extension columns appended after the v1 columns of every layout); unset / 1 = v1, byte-identical to the encoder before
// v2 existed. Read once at module load: every layout, the frame header version and schemaHash() follow it. The
// launcher sets it for every child process from the run config's `encoder.schema`.
const raw = typeof process !== 'undefined' ? process.env.RIFTFORGE_SCHEMA : undefined;
if (raw !== undefined && raw !== '' && raw !== '1' && raw !== '2') throw new Error(`RIFTFORGE_SCHEMA=${raw}: expected 1 or 2`);

export const SCHEMA_VERSION: 1 | 2 = raw === '2' ? 2 : 1;
export const V2 = SCHEMA_VERSION === 2;
