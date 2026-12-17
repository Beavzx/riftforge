// The step of the trained net shipped in assets/ai (riftnet.json), so tests don't hard-code a checkpoint.
import { readFileSync } from 'node:fs';
export const SHIPPED_STEP: number = JSON.parse(readFileSync(new URL('../../assets/ai/riftnet.json', import.meta.url), 'utf8')).step;
/** How many decks the shipped net trained with (riftnet.json `pool`): the site offers exactly these as trained-net decks. */
export const SHIPPED_POOL_SIZE: number = JSON.parse(readFileSync(new URL('../../assets/ai/riftnet.json', import.meta.url), 'utf8')).pool.length;
