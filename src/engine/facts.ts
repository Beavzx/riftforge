// Declared card facts (docs/ai/schema-v3-spec.md §4.3): state a card script keeps under a key of its own (a per-turn
// count in g.ex.turnFacts / g.ex.counts / g.ex.usage, or lasting per-object memory in g.ex.memo), DECLARED by that card
// so that something other than the script can read it without knowing the card. The schema-v3 observation writes a
// declared fact's value on the rows of the declaring card (`cf:*`); nothing in the rules reads this registry, so a
// declaration changes no game.
//
//   declareFact('sfd-199-221', { store: 'turnFacts', key: 'B8:explorer:{controller}', kind: 'count', cap: 4, vis: 'public' });
//
// `key` is the stored key with the subject left open: {controller} = the declaring object's controller (a player
// number), {self} = "<object id>#<epoch>" of the declaring object, {id} = its object id. A fact about a player or an
// object other than those two is not declarable (and so not shown to the net) on purpose: the value goes on the
// declaring card's own row, where the card's identity fixes what the number means.
import type { CardId, GameObject, GameState, PlayerId } from './types.ts';

export interface FactDecl {
  /** which bookkeeping record holds it. turnFacts / counts / usage are cleared every turn (engine/turn.ts); memo lasts. */
  store: 'turnFacts' | 'counts' | 'usage' | 'memo';
  key: string;
  /** count: a number (a list counts its length); flag: present and truthy; tag: a string naming a tag (The List) */
  kind: 'count' | 'flag' | 'tag';
  /** counts are shown as min(value, cap) / cap */
  cap?: number;
  /** public: both players know it. controller: only the declaring object's controller does (it is then never shown to the other player) */
  vis: 'public' | 'controller';
}
export interface DeclaredFact extends FactDecl { card: CardId; lasting: boolean; slot: number }

/** slots per card and lifetime (per-turn / lasting): the schema has this many `cf:turn*` / `cf:memo*` columns */
export const FACT_SLOTS = 2;
const BY_CARD = new Map<CardId, DeclaredFact[]>();

export function declareFact(card: CardId, d: FactDecl): void {
  if (!/\{(controller|self|id)\}/.test(d.key)) throw new Error(`declareFact(${card}): the key "${d.key}" names no subject ({controller}, {self} or {id})`);
  const lasting = d.store === 'memo';
  const list = BY_CARD.get(card) ?? [];
  if (list.some(x => x.store === d.store && x.key === d.key)) return;   // a script module evaluated twice
  const slot = list.filter(x => x.lasting === lasting).length;
  if (slot >= FACT_SLOTS) throw new Error(`declareFact(${card}): more than ${FACT_SLOTS} ${lasting ? 'lasting' : 'per-turn'} facts (a schema change)`);
  list.push({ ...d, card, lasting, slot }); BY_CARD.set(card, list);
}
export function declaredFacts(card: CardId): readonly DeclaredFact[] | undefined { return BY_CARD.get(card); }
export function allDeclaredFacts(): DeclaredFact[] { return [...BY_CARD.values()].flat(); }
/** The registry as sorted lines, one per declared fact (card, store, key, kind, cap, visibility, slot): what the `cf:*`
 *  and `tag:hit*` columns MEAN. The schema-v3 hash covers these lines (src/ai/encode/wire.ts) and schema.json lists
 *  them, so a process with other declarations (or none) is refused like any other schema mismatch. */
export function factsSignature(): string[] {
  return allDeclaredFacts().map(d => `${d.card}|${d.store}|${d.key}|${d.kind}|cap ${d.cap ?? '-'}|${d.vis}|${d.lasting ? 'memo' : 'turn'}${d.slot}`).sort();
}

/** The stored value of a declared fact for the object `o` (undefined when nothing is stored). */
export function factValue(g: GameState, d: DeclaredFact, o: GameObject, controller: PlayerId = o.controller): unknown {
  const key = d.key.replace('{controller}', String(controller)).replace('{self}', `${o.id}#${o.epoch ?? 0}`).replace('{id}', o.id);
  return (g.ex[d.store] as Record<string, unknown>)[key];
}
