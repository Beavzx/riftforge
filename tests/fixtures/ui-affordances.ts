// UI-GAPS: does every legal action have an on-screen path? Reusable by the PLAYTESTER and the UI tests.
//
//   const gaps = await findUnreachable(page);            // the board's current view
//   const gaps = await findUnreachable(page, view);      // inject a view first (board.onView), e.g. from the engine
//   const r = await checkAffordances(page, view);        // { gaps, reached: [{ action, path }], extra }
//
// Works on any page whose `globalThis.__riftforge.board` is a Board (the real client or the #gallery page). While it runs,
// the session's act() is swapped for a recorder (nothing is applied; restored afterwards), and the view is re-injected
// before every attempt. A path only counts when every element on it is visible, enabled, not dimmed (.no-opt /
// aria-disabled), not covered (hit-tested at a point on it) and clicking it makes the board send exactly that action.
// Documented non-click paths it also tries: Esc (cancel), the game menu (concede), right-click on a rune (recycle).
// The in-page code is tests/fixtures/ui-affordances-page.js (plain JS, sent as source text).
import { readFileSync } from 'node:fs';
import type { Page } from 'playwright';
import type { Action, PlayerView } from '../../src/engine/types.ts';

export interface AffordanceGap { action: Action; reasons: string[] }
export interface AffordanceReport {
  /** legal actions with no on-screen path */
  gaps: AffordanceGap[];
  /** legal actions reached, with the clicks that send them (`sent` = how many actions that path sent: must be 1) */
  reached: { action: Action; path: string[]; sent: number }[];
  /** actions some on-screen path sent that the view does not list as legal */
  extra: { action: Action; path: string[] }[];
  /** set when the view is not a decision of the shown seat (nothing to check) */
  skipped?: string;
  error?: string;
}

const SRC = readFileSync(new URL('./ui-affordances-page.js', import.meta.url), 'utf8');

export async function checkAffordances(page: Page, view?: PlayerView, opts: { skipTypes?: Action['type'][] } = {}): Promise<AffordanceReport> {
  const args = JSON.stringify({ view: view ?? null, skipTypes: opts.skipTypes ?? null });
  const r = await page.evaluate(`(${SRC.replace(/^[\s\S]*?(async function __uiAffordances)/, '$1')})(${args})`) as AffordanceReport;
  if (r.error) throw new Error('checkAffordances: ' + r.error);
  return r;
}

/** Legal actions of the view (default: the board's current view) that no on-screen path reaches. */
export async function findUnreachable(page: Page, view?: PlayerView, opts: { skipTypes?: Action['type'][] } = {}): Promise<AffordanceGap[]> {
  return (await checkAffordances(page, view, opts)).gaps;
}

/** One line per gap, for assertion messages / reports. */
export function describeGaps(gaps: AffordanceGap[]): string {
  return gaps.map(g => `${JSON.stringify(g.action)}\n    ${g.reasons.slice(0, 4).join('\n    ')}`).join('\n');
}
