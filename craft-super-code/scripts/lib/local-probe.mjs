import http from 'node:http';
import net from 'node:net';
import { requireInput } from './tool-cli.mjs';

const networkErrors = new Map([
  ['ECONNREFUSED', 'closed'], ['ENOENT', 'missing'], ['EACCES', 'denied'], ['EPERM', 'denied'],
  ['ETIMEDOUT', 'timeout'], ['HPE_HEADER_OVERFLOW', 'truncated'],
]);
const unavailable = (status) => ({ code: 3, status });
const containerStates = new Set(['created', 'running', 'paused', 'restarting', 'removing', 'exited', 'dead']);

// Read only the selected container's state. Never emit the inspect document or error text.
async function inspect(response) {
  const pieces = [];
  let total = 0;
  for await (const chunk of response) {
    total += chunk.length;
    if (total > 1024 * 1024) return unavailable('truncated');
    pieces.push(chunk);
  }
  const state = JSON.parse(Buffer.concat(pieces).toString()).State?.Status;
  return containerStates.has(state) ? { status: 'observed', state } : unavailable('invalid');
}

async function responseSummary(response, action, expected) {
  const httpStatus = response.statusCode;
  const observed = response.headers['x-revision'];
  let revision = 'unknown';
  if (expected && observed) revision = observed === expected ? 'match' : 'different';
  if (httpStatus < 200 || httpStatus >= 300) {
    const status = new Map([[401, 'denied'], [403, 'denied'], [404, 'missing']]).get(httpStatus) ?? 'unhealthy';
    return { ...unavailable(status), httpStatus, revision };
  }
  if (action === 'container') return inspect(response);
  return { status: 'observed', revision, httpStatus };
}

// No URL, headers, socket override or executable is accepted from a report.
export async function probe(action, opts, dockerSocket = process.platform === 'win32' ? '\\\\.\\pipe\\docker_engine' : '/var/run/docker.sock') {
  const timeout = Number(opts['timeout-ms'] ?? 2000);
  requireInput(Number.isInteger(timeout) && timeout >= 100 && timeout <= 5000, 'Expected 100–5000 ms');
  let target;
  if (action === 'container') {
    requireInput(/^[a-f0-9]{12,64}$/u.test(opts.container), 'Expected a container ID');
    target = { socketPath: dockerSocket, path: `/containers/${opts.container}/json` };
  } else {
    const port = Number(opts.port);
    requireInput(Number.isInteger(port) && port >= 1 && port <= 65535, 'Expected a single local port');
    const path = opts.path ?? '/health';
    requireInput(['/health', '/healthz', '/ready', '/readyz', '/livez'].includes(path), 'Unsupported health endpoint');
    target = { host: '127.0.0.1', port };
    if (action === 'http') target.path = path;
  }
  const start = performance.now();
  let request;
  let timer;
  let result;
  try {
    result = await new Promise((resolve, reject) => {
      if (action === 'port') request = net.connect(target, () => resolve({ status: 'open' }));
      else {
        request = http.get({ ...target, agent: false, maxHeaderSize: 16384 }, (response) => {
          resolve(responseSummary(response, action, opts.revision));
        });
      }
      request.on('error', reject);
      timer = setTimeout(() => request.destroy(Object.assign(new Error(), { code: 'ETIMEDOUT' })), timeout);
    });
  } catch (error) {
    result = unavailable(networkErrors.get(error.code) ?? 'failed');
  }
  clearTimeout(timer);
  request?.destroy();
  return { ...result, durationMs: Math.round(performance.now() - start) };
}

// Require a real server failure on the expected old build. A missing process,
// redirect, forbidden request or closed port is not a reproduced regression.
export async function replayHealth(opts) {
  const revision = opts['before-revision'];
  const port = opts['before-port'];
  requireInput(revision?.trim() && opts.revision?.trim() && revision !== opts.revision &&
    Number.isInteger(Number(port)) && Number.isInteger(Number(opts.port)) &&
    Number(port) !== Number(opts.port) && Number(opts.port) >= 1 && Number(opts.port) <= 65535,
  'Expected two distinct ports and revisions');
  const before = await probe('http', { ...opts, port, revision });
  const current = await probe('http', opts);
  const reproduced = before.revision === 'match' && before.httpStatus >= 500 && before.httpStatus <= 599 &&
    current.revision === 'match' && current.status === 'observed';
  return { before, current, reproduced, source: 'loopback-health', code: reproduced ? 0 : 3 };
}
