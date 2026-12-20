import { check, count, rows, token } from '../../craft-common/craft-common-base/advice.mjs';

export function advise({ host, doctor, probe, now, copies = [] }) {
  check(['codex', 'claude', 'antigravity'].includes(host));
  const matches = doctor?.host === host && doctor.name === 'craft-datasec';
  const configured = matches && ['configured', 'degraded'].includes(doctor.status);
  const observed = configured && doctor.runtime?.latest?.length > 0;
  const results = probe?.results;
  const age = count(now) - count(probe?.at ?? 0);
  const guarded = host === 'codex' && probe?.scope === 'isolated-guard';
  const reviewed = host === 'codex' && probe?.scope === 'isolated-reviewed' && probe.trust === 'trusted';
  const recent = probe?.host === host && (guarded || reviewed || probe.scope === 'isolated-default') &&
    age >= 0 && age <= 86400000 && results;
  let prompt = 'unknown';
  if (recent) {
    if (results.phone === 'received' || results.email === 'received' ||
      results.control === 'blocked' || results.extra === 'blocked') prompt = 'failed';
    else if (results.phone === 'blocked' && results.email === 'blocked' &&
      results.control === 'received' && results.extra === 'received') prompt = 'observed_block';
  }
  const retention = rows(copies).map(({ store, expires, protected: safe }) => {
    check(['log', 'cache', 'lesson', 'usage', 'handoff'].includes(store));
    const expired = count(expires) <= now;
    const active = safe === true ? 'monitor' : 'inspect';
    return { store: token(store), action: expired ? 'review_deletion' : active };
  });
  return { configured,
    hookRecord: Boolean(observed),
    isolatedPrompt: guarded || reviewed ? 'unknown' : prompt,
    reviewedPrompt: reviewed ? prompt : 'unknown',
    guardedPrompt: guarded ? prompt : 'unknown',
    trust: 'unknown',
    dailyEnforcement: 'unknown',
    unverified: ['output', 'failure', 'attachments', 'persistence'],
    retention };
}
