// Asks for the summary of an incident that does not exist, once per second, to see whether a release loses requests. The right answer is always
// the 404 of the service itself. It comes before any AI call, so this costs nothing. Only runs during the job "blue-green".
import { realpathSync } from 'node:fs';
import { Agent, request } from 'node:http';
import { fileURLToPath } from 'node:url';

const BODY = '{"incidentId":2147483647}';
const RIGHT = '{"error":"not_found"}';
// Who wrote an answer that is not the right one. Only what is on these two lists is ever counted by name, so no text gets into the log.
// The errors of incident-ai: incident-ai/src/app.js in notes-api.
const ERRORS = ['invalid_url', 'invalid_json', 'invalid_incident_id', 'too_large', 'incident_too_long', 'no_summary', 'incidents_unavailable', 'ai_unavailable', 'ai_limit_reached', 'shutting_down'];
// How the texts of the gateway begin: source/common/router/router.cc and resetReasonToString in source/common/http/utility.cc of Envoy 1.40.2.
// The first one that fits counts.
const RESET = 'upstream connect error or disconnect/reset before headers\\. (?:retried and the latest )?reset reason: ';
const GATEWAY = [
  ['no healthy upstream$', 'no copy available'],
  [`${RESET}connection termination`, 'connection broken off'], // there was one, and it ended before the answer
  [`${RESET}(?:(?:local|remote) connection failure|connection timeout)`, 'no connection to a copy'],
  ['upstream request timeout$', 'no answer in time'],
  [RESET, 'another reason'],
].map(([begin, reason]) => [new RegExp(`^${begin}`), reason]);

// For example "503 incidents_unavailable" or "503 from the gateway, connection broken off". Only the number: nobody knows who wrote it.
export function nameOf(status, text) {
  const [, error] = /^\{"error":"([a-z_]{1,40})"\}$/.exec(text) ?? [];
  if (ERRORS.includes(error)) return `${status} ${error}`;
  const [, reason] = GATEWAY.find(([begin]) => begin.test(text)) ?? [];
  return reason ? `${status} from the gateway, ${reason}` : String(status);
}

// timeout: the service answers within 5 seconds, also if notes-api is silent.
export function startLoad(url, { every = 1000, report = 5000, timeout = 10_000, log = console.log } = {}) {
  const agent = new Agent({ keepAlive: true });
  const started = new Date().toISOString(); // another one means that the program has started again, and has forgotten what it counted
  const answers = {}; // since the start. "right": the 404 of the service. "none": no answer. "lost": a 404 of something else. Others: nameOf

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
        .on('end', () => end(answer.statusCode !== 404 ? nameOf(answer.statusCode, text) : text === RIGHT ? 'right' : 'lost'));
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
