// Which versions of notes-api run, and whether their images exist. "up" asks before it creates anything, and scripts/deploy.js again.
// It needs no packages, because "up" installs none.
import { readFileSync } from 'node:fs';

// name: "version", which up releases, or "before", which it installs first.
export function readVersion(text = readFileSync(new URL('../cluster/notes-api/version.yaml', import.meta.url), 'utf8'), name = 'version') {
  const [version, ...others] = [...text.matchAll(name === 'before' ? /^before: "([0-9a-f]{40})"\r?$/gm : /^version: "([0-9a-f]{40})"\r?$/gm)].map(([, found]) => found);
  if (!version || others.length > 0) throw new Error(`the ${name === 'before' ? 'version before' : 'version'} in cluster/notes-api/version.yaml is not a full commit id of 40 characters, in quotes`);
  if (/^0+$/.test(version)) {
    throw new Error('nobody has chosen a version of notes-api yet: cluster/notes-api/version.yaml has only zeros. See "Choose the version" in README.md');
  }
  return version;
}

export const readBefore = (text) => readVersion(text, 'before');

// Any answer but the image is an error: "could not check" is never a pass.
export function checkImage(aws, version) {
  let found;
  try {
    found = aws('ecr', 'describe-images', '--repository-name', 'notes-api', '--image-ids', `imageTag=${version}`).imageDetails;
  } catch (error) {
    if (error.code !== 'ImageNotFoundException') throw error;
    throw new Error(`the registry has no image with the tag ${version}. It keeps only the 10 newest. See "Choose the version" in README.md`);
  }
  if (found?.length !== 1) throw new Error('could not check: AWS gave no image');
}
