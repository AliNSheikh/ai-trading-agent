// Separates the independent parts of the platform so one optional component (for example an
// unqualified forecast model or an AI outage) is never reported as the whole platform being down.
export function operatingStatus(state, { protectedDemo, engineExecution, executionVerified, now = Date.now() }) {
  const forecast = state.activeModel ? 'Qualified' : 'Researching';
  const engine = state.engineStatus;
  const shadow = engine && now - Date.parse(engine.at) < 3 * 3600000 ? 'Tracking paper trades' : 'No recent engine cycle';
  const demoExecution = state.stopped ? 'Emergency stop on' : !protectedDemo ? 'Disabled by deployment' :
    !engineExecution ? 'Paper only (engine execution off)' : !executionVerified ? 'Waiting for signed Demo verification' : 'Enabled';
  const open = Object.keys(state.book ?? {}).length + Object.keys(state.positions ?? {}).length;
  const health = state.aiHealth ?? {};
  const aiCooling = (health.cooldownUntil ?? 0) > now;
  const ai = aiCooling ? 'Paused after ' + (health.lastErrorKind ?? 'error') + ' until ' + new Date(health.cooldownUntil).toISOString() :
    health.lastErrorKind && !health.lastSuccessAt ? 'Last request failed: ' + health.lastErrorKind : 'Available';
  const next = state.stopped ? 'Administrator must resume execution' : state.pending ? 'Reconciling an order' :
    demoExecution !== 'Enabled' ? 'Paper tracking signals' : open ? 'Monitoring ' + open + ' protected position(s); looking for an eligible signal' :
      'Awaiting an eligible signal';
  return {
    forecastModel: forecast, shadowTrading: shadow, demoExecution,
    protectedOrders: protectedDemo ? 'Available (native OPOCO)' : 'Unavailable',
    exchange: state.latestQA?.services?.demoAccount?.status ?? state.latestQA?.status ?? 'Unknown',
    openPositions: open, newsSentiment: ai, nextAction: next,
    aiHealth: { cooldownUntil: health.cooldownUntil ?? 0, lastErrorKind: health.lastErrorKind ?? null, lastErrorAt: health.lastErrorAt ?? null,
      lastSuccessAt: health.lastSuccessAt ?? null, latencyMs: health.latencyMs ?? null, errors: health.errors ?? {} }
  };
}
