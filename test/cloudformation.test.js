// The helper must refuse what it does not understand. Otherwise a test passes for a template that it misread.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fillIn, parseTemplate } from './cloudformation.js';

const read = (text) => fillIn(parseTemplate(text), { Name: 'value' });

test('Ref and Sub are filled in, in the short and the long form', () => {
  assert.deepEqual(read('{ a: !Ref Name, b: !Sub "x-${Name}", c: { Ref: Name }, d: { "Fn::Sub": "${Name}-x" } }'),
    { a: 'value', b: 'x-value', c: 'value', d: 'value-x' });
});

test('anything else that AWS would replace is an error', () => {
  for (const [text, expected] of [
    ['a: !ImportValue IMMUTABLE', /Unresolved tag: !ImportValue/],
    ['a: !If [Never, IMMUTABLE, MUTABLE]', /Unresolved tag: !If/],
    ['a: !FindInMap { b: c }', /Unresolved tag: !FindInMap/],
    ['a: { "Fn::ImportValue": IMMUTABLE }', /Fn::ImportValue/],
    ['a: [{ "Fn::If": [Never, IMMUTABLE, MUTABLE] }]', /Fn::If/],
    ['a: { "Fn::Sub": ["${Name}", { Name: other }] }', /Fn::Sub/],
    ['a: { Ref: Name, "Fn::ImportValue": x }', /not alone/],
    ['a: !Ref Unknown', /no value for Unknown/],
    ['a: 1\na: 2', /unique/],
  ]) {
    assert.throws(() => read(text), expected, text);
  }
});
