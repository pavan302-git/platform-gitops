// What scripts/releases.js and scripts/blue-green.js have in common: questions to the cluster with a limit, and a change of an application in
// Argo CD. All limits are counted from the moment at which createChanges was called.
import { stateOf } from './deploy.js';
import { plain } from './report.js';

export const EVERY = 10_000;

// name: of the application in Argo CD.
export function createChanges({ kubectl, name, clock, sleep }) {
  const started = clock();
  const passed = () => clock() - started;

  // Less than the limit, and never more than half a minute for one question.
  const ask = (limit, args, options) => kubectl(args, { ...options, timeout: Math.max(1000, Math.min(30_000, limit - passed())) });
  const get = (limit, ...args) => JSON.parse(ask(limit, ['get', ...args, '--output', 'json']));
  const getApplication = (limit) => get(limit, 'applications.argoproj.io', name, '--namespace', 'argocd');

  // Repeats a question that got no answer. At the limit, it is an error.
  async function insist(limit, what, look) {
    for (;;) {
      let reason;
      try {
        const result = look();
        if (result.done) return result;
        reason = result.text;
        if (result.broken) throw Object.assign(new Error(`${what}: ${reason}`), { isFinal: true });
      } catch (error) {
        if (error.isFinal) throw error;
        reason = plain(error.message);
      }
      if (passed() + EVERY >= limit) throw new Error(`${what} took too long: ${reason}`);
      await sleep(EVERY);
    }
  }

  // Returns a question: what does Argo CD say about this change? An operation that began before it can have failed for another reason.
  async function install(limit, application) {
    const startOf = ({ status }) => status?.operationState?.startedAt;
    let before;
    await insist(limit, 'changing the application in Argo CD', () => {
      before ??= { start: startOf(getApplication(limit)) };
      ask(limit, ['apply', '--server-side', '--force-conflicts', '--filename', '-'], { input: application });
      return { done: true };
    });
    return () => {
      const found = getApplication(limit);
      const state = stateOf(found);
      return { ...state, broken: state.broken && startOf(found) !== before.start };
    };
  }

  return { started, passed, ask, get, insist, install };
}
