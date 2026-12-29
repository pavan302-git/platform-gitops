// Which versions of notes-api and of incident-ai run, and whether their images exist. "up" asks before it creates anything, and scripts/deploy.js
// again. It needs no packages, because "up" installs none.
import { readFileSync } from 'node:fs';

// name: "version", which up releases, or "before", which it installs first. app: the folder in cluster/, and the name of the registry.
export function readVersion(text, name = 'version', app = 'notes-api') {
  const file = `cluster/${app}/version.yaml`;
  const lines = text ?? readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  const [version, ...others] = [...lines.matchAll(name === 'before' ? /^before: "([0-9a-f]{40})"\r?$/gm : /^version: "([0-9a-f]{40})"\r?$/gm)].map(([, found]) => found);
  if (!version || others.length > 0) throw new Error(`the ${name === 'before' ? 'version before' : 'version'} in ${file} is not a full commit id of 40 characters, in quotes`);
  if (/^0+$/.test(version)) {
    throw new Error(`nobody has chosen a version of ${app} yet: ${file} has only zeros. See "Choose the version" in README.md`);
  }
  return version;
}

export const readBefore = (text) => readVersion(text, 'before');
export const readIncidentAi = (text) => ({ version: readVersion(text, 'version', 'incident-ai'), before: readVersion(text, 'before', 'incident-ai') });

// Any answer but the image is an error: "could not check" is never a pass.
export function checkImage(aws, version, app = 'notes-api') {
  let found;
  try {
    found = aws('ecr', 'describe-images', '--repository-name', app, '--image-ids', `imageTag=${version}`).imageDetails;
  } catch (error) {
    if (error.code !== 'ImageNotFoundException') throw error;
    throw new Error(`the registry has no image with the tag ${version} of ${app}. It keeps only the 10 newest. See "Choose the version" in README.md`);
  }
  if (found?.length !== 1) throw new Error('could not check: AWS gave no image');
}

// Both versions of both services. Returns those of incident-ai.
export function checkImages(aws, { version, before, incidentAi }) {
  const ai = incidentAi();
  for (const each of new Set([version(), before()])) checkImage(aws, each);
  for (const each of new Set([ai.version, ai.before])) checkImage(aws, each, 'incident-ai');
  return ai;
}
