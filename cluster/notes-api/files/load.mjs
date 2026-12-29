// Sends steady requests through the gateway, so that a new version can be measured. Runs in the cluster with the image of the app.
// It is one client: 279 requests in 60 seconds, and the rate limit there is 300.
import { realpathSync } from 'node:fs';
import { Agent, request } from 'node:http';
import { fileURLToPath } from 'node:url';

export const EVERY = 215; // milliseconds
const TOGETHER = 40; // no more than these at the same time, if nothing answers any more
const KINDS = 20; // of these, 1 creates an incident, 10 read the list and 9 read one incident

export function startLoad(url, { every = EVERY, report = 5000, timeout = 5000, log = console.log } = {}) {
  const agent = new Agent({ keepAlive: true });
  const answers = {}; // by status, since the start. "none": no answer
  let sent = 0;
  let open = 0;
  const count = (status) => { answers[status] = (answers[status] ?? 0) + 1; };

  function send() {
    const kind = sent % KINDS;
    sent += 1;
    if (open >= TOGETHER) return count('none');
    open += 1;
    let over = false;
    const end = (status) => {
      if (over) return;
      over = true;
      open -= 1;
      count(status);
    };
    const body = kind === 0 ? '{"title":"From the load program","severity":"low"}' : undefined;
    const outgoing = request(`${url}/incidents${kind > 10 ? '/1' : ''}`, {
      agent, method: body ? 'POST' : 'GET', timeout, headers: body ? { 'content-type': 'application/json', 'content-length': body.length } : {},
    }, (answer) => {
      answer.on('error', () => end('none')).on('end', () => end(answer.statusCode)).resume();
    });
    return outgoing.on('timeout', () => outgoing.destroy(new Error('no answer'))).on('error', () => end('none')).end(body);
  }

  const timers = [setInterval(send, every), setInterval(() => log(JSON.stringify({ time: new Date().toISOString(), answers })), report)];
  return () => { timers.forEach(clearInterval); agent.destroy(); };
}

// In the cluster, this file is a link. import.meta.url is what it leads to, and process.argv[1] the link itself.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const stop = startLoad(process.env.TARGET);
  process.on('SIGTERM', () => { stop(); process.exit(0); });
}
