// Reads the template. Shared by the tests.
import { readFileSync } from 'node:fs';
import { parseDocument } from 'yaml';

// Only these two short forms are understood. Any other tag is an error, see parseTemplate.
const customTags = [
  { tag: '!Ref', resolve: (name) => ({ Ref: name }) },
  { tag: '!Sub', resolve: (text) => ({ 'Fn::Sub': text }) },
];

// For the package yaml, an unknown tag is only a warning, and it reads the value as if the tag were not there.
// The tests would then see something else than AWS, so here a warning is an error.
export function parseTemplate(text) {
  const document = parseDocument(text, { customTags });
  const [problem] = [...document.errors, ...document.warnings];
  if (problem) throw problem;
  return document.toJS();
}

export function readTemplate() {
  return parseTemplate(readFileSync(new URL('../aws/foundation.yaml', import.meta.url), 'utf8'));
}

// Replaces Ref and Fn::Sub with the given values, like AWS does when it creates the stack.
// A name without a value and any other function are errors, so nothing unexpected can hide in a policy.
export function fillIn(node, values) {
  const valueOf = (name) => {
    if (!Object.hasOwn(values, name)) throw new Error(`no value for ${name}`);
    return values[name];
  };
  if (Array.isArray(node)) return node.map((item) => fillIn(item, values));
  if (node === null || typeof node !== 'object') return node;
  const keys = Object.keys(node);
  const called = keys.find((key) => key === 'Ref' || key.startsWith('Fn::'));
  if (called) {
    if (keys.length > 1) throw new Error(`${called} is not alone: ${keys}`);
    if (called === 'Ref') return valueOf(node.Ref);
    if (called === 'Fn::Sub' && typeof node[called] === 'string') {
      return node[called].replace(/\$\{([^}]+)\}/g, (_, name) => valueOf(name));
    }
    throw new Error(`the tests do not understand this use of ${called}`);
  }
  return Object.fromEntries(keys.map((key) => [key, fillIn(node[key], values)]));
}
