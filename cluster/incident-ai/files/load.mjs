// Asks for the summary of an incident that does not exist, once per second, to see whether a release loses requests. The right answer is always
// the 404 of the service itself. It comes before any AI call, so this costs nothing. Only runs during the job "blue-green".
import { realpathSync } from 'node:fs';
import { Agent, request } from 'node:http';
import { fileURLToPath } from 'node:url';

const BODY = '{"incidentId":2147483647}';
const RIGHT = '{"error":"not_found"}';

// timeout: the service answers within 5 seconds, also if notes-api is silent.
export function startLoad(url, { every = 1000, report = 5000, timeout = 10_000, log = console.log } = {}) {
  const agent = new Agent({ keepAlive: true });
  const started = new Date().toISOString(); // another one means that the program has started again, and has forgotten what it counted
  const answers = {}; // since the start. "right": the 404 of the service. "none": no answer. "lost": a 404 of something else. Others by status

  function send() {
    let over = false;
    const end = (what) => {
      if (over) return;
      over = true;
      answers[what] = (answers[what] ?? 0) + 1;
    };
    const outgoing = request(`${url}/summaries`, {
      agent, method: 'POST', timeout, headers: { 'content-type': 'application/json', 'content-length': BODY.length },
    }, (answer) => {
      let text = '';
      answer.setEncoding('utf8').on('data', (part) => { text += part; }).on('error', () => end('none'))
        .on('end', () => end(answer.statusCode !== 404 ? answer.statusCode : text === RIGHT ? 'right' : 'lost'));
    });
    outgoing.on('timeout', () => outgoing.destroy(new Error('no answer'))).on('error', () => end('none')).end(BODY);
  }

  const timers = [setInterval(send, every), setInterval(() => log(JSON.stringify({ started, answers })), report)];
  return () => { timers.forEach(clearInterval); agent.destroy(); };
}

// In the cluster, this file is a link. import.meta.url is what it leads to, and process.argv[1] the link itself.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const stop = startLoad(process.env.TARGET);
  process.on('SIGTERM', () => { stop(); process.exit(0); });
}
