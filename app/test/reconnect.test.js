import { test } from 'node:test';
import assert from 'node:assert/strict';

import { reconnectDelay, RECONNECT_MAX_MS } from '../src/reconnect.js';

test('délai de reconnexion : 5 s, doublé à chaque échec, plafonné à 10 min', () => {
  assert.equal(reconnectDelay(1), 5_000);
  assert.equal(reconnectDelay(2), 10_000);
  assert.equal(reconnectDelay(3), 20_000);
  assert.equal(reconnectDelay(7), 320_000);
  assert.equal(reconnectDelay(8), RECONNECT_MAX_MS);
  assert.equal(reconnectDelay(1_000_000), RECONNECT_MAX_MS);
  assert.equal(reconnectDelay(0), 5_000);
});

test('une boucle de 4,5 jours ne ferait plus que quelques centaines de tentatives', () => {
  let elapsed = 0;
  let attempts = 0;
  while (elapsed < 4.5 * 24 * 3600 * 1000) {
    attempts += 1;
    elapsed += reconnectDelay(attempts);
  }
  assert.ok(attempts < 700, `${attempts} tentatives`);
});
