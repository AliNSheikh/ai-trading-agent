import { test } from 'node:test';
import assert from 'node:assert/strict';
import { operatingStatus } from '../lib/operating-status.js';

const base = { stopped: false, book: {}, positions: {}, activeModel: null, engineStatus: { at: new Date().toISOString() } };

test('an unqualified forecast model or AI outage does not mark Demo execution unavailable', () => {
  const now = Date.now();
  const s = operatingStatus({ ...base, aiHealth: { cooldownUntil: now + 60000, lastErrorKind: 'rate-limit' } },
    { protectedDemo: true, engineExecution: true, executionVerified: true, now });
  assert.equal(s.forecastModel, 'Researching');
  assert.equal(s.demoExecution, 'Enabled');
  assert.equal(s.protectedOrders, 'Available (native OPOCO)');
  assert.equal(s.nextAction, 'Awaiting an eligible signal');
  assert.match(s.newsSentiment, /Paused after rate-limit/);
});

test('status names the real blocker: emergency stop, paper-only engine or missing verification', () => {
  const opts = { protectedDemo: true, engineExecution: true, executionVerified: true };
  assert.equal(operatingStatus({ ...base, stopped: true }, opts).demoExecution, 'Emergency stop on');
  assert.equal(operatingStatus(base, { ...opts, engineExecution: false }).demoExecution, 'Paper only (engine execution off)');
  assert.equal(operatingStatus(base, { ...opts, executionVerified: false }).demoExecution, 'Waiting for signed Demo verification');
  assert.equal(operatingStatus({ ...base, book: { a: {} } }, opts).nextAction, 'Monitoring 1 protected position(s); looking for an eligible signal');
});
