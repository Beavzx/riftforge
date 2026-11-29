// PLAYTESTER finding (2026-11-28): the pick decision's confirm button read "Deal 2 tos" for "Deal 1 to up to three units at
// the same location" (and "Deal 2 damages" for "Deal 3 damage to up to two units"): pickConfirmLabel took the word after
// the number as the picked noun. It now only uses words that name what is picked, else "Confirm (n)".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickConfirmLabel } from '../../src/ui/legal.ts';

test('pick confirm label names the picked objects, or falls back to Confirm (n)', () => {
  assert.equal(pickConfirmLabel('Deal 1 to up to three units at the same location', 2), 'Confirm (2)');
  assert.equal(pickConfirmLabel('Deal 3 damage to up to two units', 2), 'Confirm (2)');
  assert.equal(pickConfirmLabel('Ready up to 2 runes', 1), 'Ready 1 rune');
  assert.equal(pickConfirmLabel("Ready up to 2 runes (any player's)", 2), 'Ready 2 runes');
  assert.equal(pickConfirmLabel('Stun up to two enemy units', 2), 'Stun 2 units');
  assert.equal(pickConfirmLabel('Kill a gear', 1), 'Kill 1 gear');
  assert.equal(pickConfirmLabel('Discard 2', 2), 'Discard 2');
  assert.equal(pickConfirmLabel('Choose a unit', 1), 'Confirm (1)');
});
