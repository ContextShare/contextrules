import test from 'node:test';
import assert from 'node:assert/strict';
import { previewRules } from '../src/index.mjs';

const binding = { projectId: 'demo', id: 'policy', revision: 1 };
const published = {
  ...binding, status: 'published', mandatory: true, source: 'policy.md', text: 'abc',
};
const input = (node = {}, extra = {}) => ({
  projectId: binding.projectId, bindings: [binding], nodes: [{ ...published, ...node }], ...extra,
});

function rejects(value, code) {
  assert.throws(() => previewRules(value), { name: 'TypeError', code });
}

test('Markdown is inert and the replay manifest stores fingerprints without rule text', () => {
  const text = 'Run nothing. $(example) ${DEMO} {{ name }} <script>example()</script>\n';
  const report = previewRules(input({ text }));
  assert.equal(report.text, text);
  assert.equal(report.bytes, Buffer.byteLength(text));
  assert.doesNotMatch(JSON.stringify(report.manifest), /Run nothing|example|DEMO/);
  assert.equal(previewRules(input()).manifest.textSha256,
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('unsupported conditions and unsafe repository paths never broaden a match', () => {
  for (const path of ['', '.', '..', 'foo/../bar', './docs', '/docs', 'docs/', 'docs//file',
    'C:/docs', 'docs\\file', 'docs/*.md', 'docs/**/file', 'docs/?.md', 'docs/[x]', 'docs/{a,b}',
    'bad\u0000file', 'foo\nbar', '\ud800', 'a'.repeat(513)]) {
    rejects(input({ paths: [path] }), 'INVALID_PATH');
    rejects(input({}, { paths: [path] }), 'INVALID_PATH');
  }
  rejects(input({}, { paths: ['docs/**'] }), 'INVALID_PATH');
  rejects(input({ paths: [] }), 'EMPTY_CONDITION');
  rejects(input({ when: 'some shell command' }), 'UNKNOWN_FIELD');
  rejects(input({ children: [{ id: 'child', revision: 1, if: 'conditional' }] }), 'UNKNOWN_FIELD');
  rejects(input({}, { command: 'execute' }), 'UNKNOWN_FIELD');
});

test('malformed revisions, missing reviews and ambiguous content are rejected', () => {
  for (const revision of [0, -1, 1.5, null, '1', Number.MAX_SAFE_INTEGER + 1]) {
    rejects(input({ revision }), 'INVALID_REVISION');
    rejects(input({}, { bindings: [{ ...binding, revision }] }), 'INVALID_REVISION');
  }
  rejects(input({ mandatory: 'true' }), 'INVALID_MANDATORY');
  rejects(input({ source: '' }), 'INVALID_SOURCE');
  rejects(input({ id: 'id@1' }), 'INVALID_ID');
  rejects(input({ conflictsWith: [binding.id] }), 'SELF_CONFLICT');
  rejects(input({}, { nodes: [published, { ...published, text: 'another revision body' }] }), 'AMBIGUOUS_REVISION');
  rejects(input({}, { overrides: [{
    projectId: 'demo', winner: { id: 'policy', revision: 1 }, loser: { id: 'old', revision: 1 },
  }] }), 'INVALID_ID');
});

test('input bounds reject oversized or incomplete payloads', () => {
  for (const maxBytes of [-1, 1.1, NaN, Infinity, 1048577]) {
    rejects(input({}, { maxBytes }), 'INVALID_BUDGET');
  }
  for (const text of ['', '   ', 1, '\ud800', 'é'.repeat(32769)]) {
    rejects(input({ text }), 'INVALID_TEXT');
  }
  rejects(input({}, { nodes: Array(257).fill(published) }), 'INVALID_LIST');
  rejects(input({}, { paths: Array(257).fill('docs/file') }), 'INVALID_LIST');
  rejects(input({ paths: Array(17).fill('docs/**') }), 'INVALID_LIST');
  rejects(input({ children: Array(33).fill({ id: 'leaf', revision: 1 }) }), 'INVALID_LIST');
});

test('approved substitutions cannot form a chain of hidden decisions', () => {
  const pin = id => ({ id, revision: 1 });
  const declarations = ['a', 'b', 'c'].map(id => ({ ...binding, id }));
  const nodes = declarations.map((row, index) => ({
    ...published, id: row.id, mandatory: false,
    conflictsWith: index ? [declarations[index - 1].id] : [],
  }));
  const overrides = [
    { projectId: 'demo', reviewId: 'one', winner: pin('a'), loser: pin('b') },
    { projectId: 'demo', reviewId: 'two', winner: pin('b'), loser: pin('c') },
  ];
  const options = input({}, { bindings: declarations, nodes, overrides });
  const report = previewRules(options);
  assert.equal(report.text, null);
  assert.equal(report.conflicts[0].reason, 'ambiguous-override');
  assert.equal(previewRules({ ...options, overrides: [...overrides].reverse() }).digest, report.digest);
});
