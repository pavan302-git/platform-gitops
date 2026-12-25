// Reads the template. Shared by the tests.
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';

// Only these two short forms are understood. Any other tag is a warning, and here a warning is an error.
const customTags = [
  { tag: '!Ref', resolve: (name) => ({ Ref: name }) },
  { tag: '!Sub', resolve: (text) => ({ 'Fn::Sub': text }) },
];

export function readTemplate() {
  const file = new URL('../aws/foundation.yaml', import.meta.url);
  const onWarning = (warning) => { throw warning; };
  return parse(readFileSync(file, 'utf8'), { customTags, logLevel: 'error', onWarning });
}

// Replaces !Ref and !Sub with the given values, like AWS does when it creates the stack.
// A name without a value is an error, so nothing unexpected can hide in a policy.
export function fillIn(node, values) {
  const valueOf = (name) => {
    if (!Object.hasOwn(values, name)) throw new Error(`no value for ${name}`);
    return values[name];
  };
  if (Array.isArray(node)) return node.map((item) => fillIn(item, values));
  if (node === null || typeof node !== 'object') return node;
  if ('Ref' in node) return valueOf(node.Ref);
  if ('Fn::Sub' in node) return node['Fn::Sub'].replace(/\$\{([^}]+)\}/g, (_, name) => valueOf(name));
  return Object.fromEntries(Object.entries(node).map(([key, value]) => [key, fillIn(value, values)]));
}
