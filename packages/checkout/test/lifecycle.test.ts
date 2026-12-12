import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type CheckoutState, decideCheckout } from '@commerce-primitives/checkout';

test('checkout accepts every defined edge and fences all terminal states', () => {
  const graph: Record<CheckoutState, readonly CheckoutState[]> = {
    draft: ['quoted', 'cancelled', 'expired'],
    quoted: ['quoted', 'processing', 'cancelled', 'expired'],
    processing: ['completed', 'awaiting_action', 'compensating'],
    awaiting_action: ['processing', 'compensating'],
    compensating: ['expired', 'cancelled', 'failed'],
    completed: [],
    failed: [],
    expired: [],
    cancelled: [],
  };
  const states = Object.keys(graph) as CheckoutState[];
  for (const from of states)
    for (const to of states) {
      if (graph[from].includes(to)) decideCheckout(from, to);
      else assert.throws(() => decideCheckout(from, to), { code: 'invalid' });
    }
});
