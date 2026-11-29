// UI-GAPS: real engine states covering every kind of legal action (play from hand / trash / banishment / champion
// zone / facedown / an opponent's trash, hide, activate on runes / units / gear / legends / battlefields, moves, pass,
// end turn, concede, cancel, choose in prompts, assignDamage), as PlayerViews for the UI affordance test.
// Not a test file itself (tests/ui/legal-affordances.test.ts uses it).
import { game, db, newGame, setBf, setLegend, put, runes, handCard, act, resolveAll, setController, getLegalActions } from '../cards/B8/b8-util.ts';
import { getView } from '../../src/engine/game.ts';
import type { Action, GameState, PlayerId, PlayerView } from '../../src/engine/types.ts';

export interface AffState { name: string; view: PlayerView; /** action kinds the state must offer (sanity check of the setup) */ expect: ((a: Action, g: GameState) => boolean)[] }

const json = (v: PlayerView): PlayerView => JSON.parse(JSON.stringify(v));
const zoneIs = (zone: string) => (a: Action, g: GameState) => 'obj' in a && g.objects[a.obj]?.zone === zone;
const playFrom = (zone: string) => (a: Action, g: GameState) => a.type === 'playCard' && zoneIs(zone)(a, g);
const activateIn = (zone: string) => (a: Action, g: GameState) => a.type === 'activate' && zoneIs(zone)(a, g);
const is = (t: Action['type']) => (a: Action) => a.type === t;
const mk = (name: string, g: GameState, p: PlayerId, ...expect: AffState['expect']): AffState & { g: GameState } => ({ name, view: json(getView(g, p)), expect, g });

/** Pass priority until p has a main-phase decision on their own turn. */
function toMain(g: GameState, p: PlayerId): GameState {
  for (let i = 0; i < 60; i++) {
    const d = g.pending; if (!d) break;
    if (d.kind === 'mainAction' && d.player === p) return g;
    const l = getLegalActions(g, d.player);
    g = act(g, l.find(a => a.type === 'endTurn') ?? l.find(a => a.type === 'pass') ?? l[0]);
  }
  return g;
}

export function affordanceStates(): (AffState & { g: GameState })[] {
  const out: (AffState & { g: GameState })[] = [];

  // 1. hand plays (unit with several destinations, spell), champion zone, hide, runes, standard moves, end turn, concede
  {
    const g = game(); runes(g, 0, 4);
    setController(g, 0, 0);
    put(g, 0, 't-u1', 'base'); put(g, 0, 't-u2', 'base'); put(g, 0, 't-u3', 0);
    handCard(g, 0, 'rad-100-167');                     // The Waters' Wage: [Hidden] spell (hide at a battlefield you control)
    out.push(mk('hand, champion, hide, runes, moves', g, 0, playFrom('hand'), playFrom('championZone'), is('hide'), is('move'), activateIn('runePool'), is('endTurn')));
  }
  // 2. Flow spells in the trash (Dredge Up, Up from the Deep, Lightning Rush) + a card that can't be played from there
  {
    const g = game(); runes(g, 0, 4, 'rad-r03');
    put(g, 0, 'ven-049-166', 'trash'); put(g, 0, 'ven-100-166', 'trash'); put(g, 0, 'ven-156-166', 'trash'); put(g, 0, 't-u1', 'trash');
    out.push(mk('trash: Flow spells', g, 0, playFrom('trash')));
  }
  // 3. Black Market (battlefield ability any player may use on their turn)
  {
    const g = game(); runes(g, 0, 2);
    setBf(g, 1, 'rad-158-167');
    out.push(mk('battlefield ability: Black Market', g, 0, activateIn('battlefield')));
  }
  // 4. legend with two abilities (Boy Who Shattered Time: Empower + Disempower ability), gear with three abilities
  //    (Whirling Twirligig), an Equip gear (Nazuman Ntofo) and units to equip / kill
  {
    let g = game(); runes(g, 0, 4);
    const leg = setLegend(g, 0, 'rad-139-167');
    put(g, 0, 'rad-022-167', 'base'); put(g, 0, 'rad-071-167', 'base'); put(g, 0, 't-u2', 'base');
    g = toMain(g, 0);
    out.push(mk('legend + gear abilities', g, 0, activateIn('legendZone'), activateIn('base')));
    void leg;
  }
  // 5. legend with one ability (Hexplosives Expert): click = use
  {
    const g = game(); runes(g, 0, 3);
    setLegend(g, 0, 'rad-141-167');
    out.push(mk('legend ability: Hexplosives Expert', g, 0, activateIn('legendZone')));
  }
  // 6. a facedown (hidden) card played from face down a turn later
  {
    let g = game(); runes(g, 0, 4);
    setController(g, 0, 0); put(g, 0, 't-u2', 0);
    const hid = handCard(g, 0, 'rad-100-167');
    g = act(g, { type: 'hide', player: 0, obj: hid, battlefieldIndex: 0 });
    g = resolveAll(g);
    g = act(g, { type: 'endTurn', player: 0 }); g = toMain(g, 1);
    g = act(g, { type: 'endTurn', player: 1 }); g = toMain(g, 0);
    for (const r of g.players[0].runesInPlay) g.objects[r].exhausted = false;
    out.push(mk('facedown: play from face down', g, 0, playFrom('facedown')));
  }
  // 7. banishment: Runeblade Anvil banishes the top card of the deck, which may be played until the next Ending Phase
  {
    let g = game(); runes(g, 0, 5);
    put(g, 0, 't-u1', 'deckTop');
    const anvil = handCard(g, 0, 'rad-012-167');
    g = act(g, { type: 'playCard', player: 0, obj: anvil, destination: 'base' });
    g = resolveAll(g);
    for (const r of g.players[0].runesInPlay) g.objects[r].exhausted = false;
    out.push(mk('banishment: Runeblade Anvil', g, 0, playFrom('banishment')));
  }
  // 8. a unit in the OPPONENT's trash that an effect lets you play (play permission on their card)
  {
    const g = game(); runes(g, 0, 4);
    const u = put(g, 1, 't-u2', 'trash');
    g.ex.playPermissions.push({ obj: u, epoch: g.objects[u].epoch ?? 0, player: 0, until: 'endOfTurn', turn: g.turn });
    out.push(mk('opponent trash: play permission', g, 0, playFrom('trash')));
  }
  // 9. in-step: up-to-2 targets (Bilgewater Tracker "deal 1 to each of up to 2 units") + Cancel
  {
    let g = game(); runes(g, 0, 4);
    put(g, 1, 't-u2', 'base'); put(g, 1, 't-u3', 'base'); put(g, 0, 't-u1', 'base');
    const t = handCard(g, 0, 'rad-003-167');
    g = act(g, { type: 'playCard', player: 0, obj: t, destination: 'base' });
    out.push(mk('in-step: choose up to 2 targets', g, 0, is('choose')));
  }
  // 10. in-step: choose a mode (Lost to the Sands), then a target at a battlefield
  {
    let g = game(); runes(g, 0, 4);
    put(g, 1, 't-u2', 1); put(g, 1, 'rad-002-167', 'base');
    const s = handCard(g, 0, 'rad-013-167');
    g = act(g, { type: 'playCard', player: 0, obj: s });
    const mode = mk('in-step: choose mode', g, 0, is('choose'));
    out.push(mode);
  }
  // 11. chain response: the opponent responds to a spell with a Reaction from hand, or passes
  {
    let g = game(); runes(g, 0, 4); runes(g, 1, 4);
    put(g, 1, 't-u2', 1);
    const s = handCard(g, 0, 'ogn-009-298');        // Hextech Ray (Action): deal 3 to a unit at a battlefield
    handCard(g, 1, 'rad-025-167');                    // Consult the Heavens (Reaction)
    g = act(g, { type: 'playCard', player: 0, obj: s });
    for (let i = 0; i < 6 && g.pending?.inStep; i++) g = act(g, getLegalActions(g, g.pending.player)[0]);
    if (g.pending?.player === 0 && g.pending.kind === 'chainResponse') g = act(g, { type: 'pass', player: 0 });
    out.push(mk('chain response (opponent)', g, 1, is('pass'), playFrom('hand')));
  }
  // 13. mulligan (recycle up to 2 — pairs of cards + keep)
  {
    const g = newGame({ db, mulligan: true });
    out.push(mk('mulligan', g, g.pending!.player, is('choose')));
  }
  // 14. "you may play a spell from your trash" (a unit's play trigger choosing a card in the trash, listed in the prompt)
  {
    let g = game(); runes(g, 0, 5, 'rad-r05');
    put(g, 0, 'ven-049-166', 'trash'); put(g, 0, 'rad-025-167', 'trash');
    const u = handCard(g, 0, 'sfd-140-221');
    g = act(g, { type: 'playCard', player: 0, obj: u, destination: 'base' });
    for (let i = 0; i < 6 && g.pending && !(g.pending.inStep && g.pending.player === 0 && g.pending.options?.some(o => o.objIds?.some(id => g.objects[id]?.zone === 'trash'))); i++) {
      const l = getLegalActions(g, g.pending.player); g = act(g, l.find(a => a.type === 'pass') ?? l[0]);
    }
    out.push(mk('in-step: choose a card in the trash', g, 0, is('choose')));
  }
  // 15. optional ("You may have me enter ready", Entrenched Boar)
  {
    let g = game(); runes(g, 0, 3);
    const u = handCard(g, 0, 'rad-026-167');
    g = act(g, { type: 'playCard', player: 0, obj: u, destination: 'base' });
    out.push(mk('in-step: optional', g, 0, is('choose')));
  }
  // 16. manual payment (auto-pay suggested)
  {
    let g = game(); runes(g, 0, 4);
    g.ex.manualPay = [true, false];
    const s = handCard(g, 0, 't-u2');
    g = act(g, { type: 'playCard', player: 0, obj: s, destination: 'base' });
    out.push(mk('in-step: payment', g, 0, is('choose')));
  }
  // 12. showdown focus (pass focus), then combat damage assignment among two defenders
  {
    let g = game();
    const u = put(g, 0, 't-u5', 'base'), u2 = put(g, 0, 't-u4', 'base');
    put(g, 1, 't-u2', 1); put(g, 1, 't-u3', 1);
    g = act(g, { type: 'move', player: 0, units: [u, u2], to: 1 });
    out.push(mk('showdown focus', g, 0, is('pass')));
    for (let i = 0; i < 10 && g.pending?.kind !== 'assignDamage'; i++) { const l = getLegalActions(g, g.pending!.player); g = act(g, l.find(a => a.type === 'pass') ?? l[0]); }
    out.push(mk('combat: assign damage', g, 0, is('assignDamage')));
  }
  return out;
}
