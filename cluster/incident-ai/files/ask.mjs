// Asks a new version of incident-ai for one real summary, before it gets any other request. Argo Rollouts runs it: see templates/summary.yaml.
// One request and never a second one, because each can cost an AI call. The log says what came back, but never the summary itself.
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const INCIDENT = 1; // in every environment, "load" of notes-api or the job "deploy" creates it

// timeout: a summary can take 14 seconds.
export async function askForSummary(url, { timeout = 20_000 } = {}) {
  try {
    const answer = await fetch(`${url}/summaries`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ incidentId: INCIDENT }), signal: AbortSignal.timeout(timeout),
    });
    const text = await answer.text();
    let found = {};
    try { found = JSON.parse(text) ?? {}; } catch { /* an error of something else is no JSON */ }
    const { incidentId, summary, model, error } = found;
    const isGood = answer.status === 200 && incidentId === INCIDENT && typeof summary === 'string' && summary.trim() !== '' && model !== 'pretend';
    // Only a word that looks like an error of the service.
    return { isGood, status: answer.status, ...(typeof error === 'string' && /^[a-z_]{1,40}$/.test(error) && { error }) };
  } catch {
    return { isGood: false, error: 'no_answer' };
  }
}

// In the cluster, this file is a link. import.meta.url is what it leads to, and process.argv[1] the link itself.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await askForSummary(process.env.TARGET);
  console.log(JSON.stringify(result));
  process.exitCode = result.isGood ? 0 : 1;
}
