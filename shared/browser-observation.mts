interface BrowserObservation {
  route: string;
  reason: string;
  login: string;
  action: string;
  readback: string;
}

// Project only enumerated facts, including when reading an untrusted local trace.
const routes = new Map([
  ['ego-cli', ['default']],
  ['ego-mcp', ['launch', 'connection', 'sandbox', 'script-input', 'cli-missing']],
  ['specified', ['user', 'project']],
  ['project-e2e', ['project']],
]);

export function browserObservation(data: unknown): BrowserObservation | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const {route, reason, login, action, readback} = data as Record<string,unknown>;
  if (typeof route!=='string' || typeof reason!=='string' || typeof login!=='string'
    || typeof action!=='string' || typeof readback!=='string') return null;
  if (!routes.get(route)?.includes(reason) ||
      !['open', 'reload', 'interact', 'write'].includes(action) ||
      !['unknown', 'required', 'reused', 'verified', 'not-needed'].includes(login)) return null;
  if (readback === 'tool-blocked') {
    if (login !== 'unknown') return null;
  } else if (login === 'required') {
    if (readback !== 'login-required') return null;
  } else if (readback === 'matched' || readback === 'mismatch') {
    if (login === 'unknown') return null;
  } else if (readback !== 'page-unavailable' && readback !== 'unconfirmed') return null;
  return {route, reason, login, action, readback};
}

export function parseBrowserObservation(text: string) {
  try {
    const data = JSON.parse(text);
    const report = browserObservation(data);
    // All accepted keys and values are flat, colon-free enums. Count the separators
    // before accepting the object so duplicate keys cannot overwrite a failure.
    if (report && Object.keys(data).length === 5 && text.split(':').length === 6) return report;
  } catch { /* A JSON parser error may include raw input. */ }
  return null;
}

export function browserOutcome(report: BrowserObservation) {
  return report.readback === 'matched' ? 'ok' : report.readback === 'mismatch' ? 'fail' : 'skipped';
}
