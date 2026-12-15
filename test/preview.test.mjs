import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { previewRules } from '../src/index.mjs';

const projectId = 'demo';
const pin = (id, revision = 1) => ({ id, revision });
const bind = (id, revision) => ({ projectId, ...pin(id, revision) });
const rule = (id, extra = {}) => ({
  ...pin(id), projectId, status: 'published', mandatory: true,
  source: 'fixture/' + id + '.md', text: id, ...extra,
});
const single = node => ({ projectId, nodes: [node], bindings: [bind(node.id, node.revision)] });
const ids = report => report.matched.map(row => row.id);

function example(paths) {
  return {
    projectId, paths,
    bindings: [bind('git'), bind('integrity')],
    nodes: [
      rule('integrity', { children: [pin('docs'), pin('db')] }),
      rule('docs', { paths: ['docs/**'] }),
      rule('git', { projectId: null }),
      rule('db', { projectId: null, paths: ['drizzle/**'] }),
    ],
  };
}

test('project subscriptions, project rules and conditional matches have a stable order', () => {
  const docs = previewRules(example(['docs/start.md']));
  assert.equal(docs.ready, true);
  assert.equal(docs.text, 'git\n\nintegrity\n\ndocs');
  assert.deepEqual(docs.matched.map(row => row.reason), ['shared', 'project', 'path']);
  assert.equal(docs.matched[2].path, 'docs/start.md');
  assert.equal(docs.matched[2].source, 'fixture/docs.md');
  assert.deepEqual(docs.skipped, [{ ...pin('db'), reason: 'path-miss' }]);
  assert.deepEqual(ids(previewRules(example(['drizzle/001.sql']))), ['git', 'integrity', 'db']);
  assert.deepEqual(ids(previewRules(example(['docs/start.md', 'drizzle/001.sql']))),
    ['git', 'integrity', 'db', 'docs']);
  assert.deepEqual(ids(previewRules(example(['docs-old/file', 'Docs/file', 'docs']))), ['git', 'integrity']);
});

test('unknown paths require review, whereas a known empty change set can be resolved', () => {
  for (const paths of [undefined, null]) {
    const report = previewRules(example(paths));
    assert.equal(report.ready, false);
    assert.equal(report.text, null);
    assert.deepEqual(report.unresolved.map(row => row.id).sort(), ['db', 'docs']);
    assert.ok(report.unresolved.every(row => row.reason === 'unknown-paths'));
  }
  assert.equal(previewRules(example([])).text, 'git\n\nintegrity');
});

test('nested conditions intersect on one path and multiple parents combine without duplication', () => {
  const input = {
    projectId,
    bindings: [bind('guide'), bind('readme')],
    paths: ['docs/a.md', 'README.md'],
    nodes: [
      rule('guide', { paths: ['docs/**'], children: [pin('nested'), pin('shared')] }),
      rule('readme', { paths: ['README.md'], children: [pin('shared')] }),
      rule('nested', { paths: ['README.md'] }),
      rule('shared', { paths: ['README.md', 'docs/a.md'] }),
    ],
  };
  const result = previewRules(input);
  assert.equal(result.text, 'guide\n\nreadme\n\nshared');
  assert.equal(result.matched.at(-1).path, 'README.md');
  assert.deepEqual(result.skipped, [{ ...pin('nested'), reason: 'path-miss' }]);
});

test('storage round trip reproduces the result from normalized scope and pinned published nodes', () => {
  const input = example(['docs/z', 'docs/a', 'docs/a']);
  const before = structuredClone(input);
  const report = previewRules(input);
  assert.deepEqual(input, before);
  const snapshot = JSON.parse(JSON.stringify({ manifest: report.manifest, digest: report.digest }));
  assert.deepEqual(snapshot.manifest.input.paths, ['docs/a', 'docs/z']);
  assert.deepEqual(snapshot.manifest.order, [pin('git'), pin('integrity'), pin('docs')]);
  assert.equal(snapshot.digest, createHash('sha256').update(JSON.stringify(snapshot.manifest)).digest('hex'));
  const nodes = snapshot.manifest.revisions.map(({ id, revision }) =>
    input.nodes.find(node => node.id === id && node.revision === revision));
  assert.deepEqual(previewRules({ ...snapshot.manifest.input, nodes }), report);
  const duplicate = structuredClone(input);
  duplicate.bindings.reverse().push(bind('git'));
  duplicate.nodes[0].children.reverse().push(pin('docs'));
  duplicate.nodes.reverse().push(rule('docs', { paths: ['docs/**', 'docs/**'] }));
  duplicate.paths.reverse();
  assert.deepEqual(previewRules(duplicate), report);
  const modified = structuredClone(nodes);
  modified[0].text = 'Changed content behind the same revision';
  assert.notEqual(previewRules({ ...snapshot.manifest.input, nodes: modified }).digest, report.digest);
  assert.notEqual(previewRules({ ...input, maxBytes: 7000 }).digest, report.digest);
});

test('only authorized, published, reachable revisions affect the report and digest', () => {
  const input = single(rule('local'));
  const baseline = previewRules(input);
  for (const extra of [
    rule('other', { projectId: 'elsewhere' }),
    rule('other', { status: 'draft' }), rule('other', { status: 'revoked' }), rule('other'),
  ]) {
    const report = previewRules({ ...input, nodes: [...input.nodes, extra],
      bindings: [...input.bindings, { ...bind('other'), projectId: 'elsewhere' }] });
    assert.deepEqual(report, baseline);
  }
  const unbound = previewRules({ ...input, projectId: 'elsewhere' });
  assert.equal(unbound.text, null);
  assert.deepEqual(unbound.unresolved, [{ reason: 'unbound-project' }]);
});

test('missing, foreign, draft and stale revisions fail closed with the same omission', () => {
  const input = single(rule('root', { children: [pin('private')] }));
  for (const other of [[], [{ projectId: 'elsewhere' }], [{ status: 'draft' }],
    [{ status: 'revoked' }], [{ revision: 2 }]]) {
    const nodes = [...input.nodes, ...other.map(patch => rule('private', { ...patch, text: 'unavailable body' }))];
    const report = previewRules({ ...input, nodes });
    assert.equal(report.text, null);
    assert.deepEqual(report.unresolved, [{ ...pin('private'), reason: 'unavailable-revision' }]);
    assert.doesNotMatch(JSON.stringify(report), /unavailable body/);
  }
});

test('reachable cycles and simultaneously selected revisions block rendering', () => {
  const cyclic = previewRules({ projectId, bindings: [bind('a')], paths: [],
    nodes: [rule('a', { children: [pin('b')] }), rule('b', { children: [pin('a')], paths: ['docs/**'] })] });
  assert.equal(cyclic.text, null);
  assert.equal(cyclic.conflicts[0].reason, 'cycle');
  const versions = previewRules({ projectId, bindings: [bind('a'), bind('a', 2)],
    nodes: [rule('a'), rule('a', { revision: 2 })] });
  assert.equal(versions.text, null);
  assert.equal(versions.conflicts[0].reason, 'revision-conflict');
});

function collision() {
  return {
    projectId, bindings: [bind('original'), bind('replacement')],
    nodes: [
      rule('original', { projectId: null, mandatory: false }),
      rule('replacement', { mandatory: false, conflictsWith: ['original'] }),
    ],
  };
}
const review = { projectId, winner: pin('replacement'), loser: pin('original'), reviewId: 'review-17' };

test('a conflict needs an explicit review scoped to the project and exact revision pair', () => {
  const input = collision();
  for (const overrides of [[], [{ ...review, projectId: 'different' }]]) {
    const report = previewRules({ ...input, overrides });
    assert.equal(report.conflicts[0].reason, 'review-required');
    assert.equal(report.text, null);
  }
  const stale = previewRules({ ...input, overrides: [{ ...review, winner: pin('replacement', 2) }] });
  assert.equal(stale.unresolved[0].reason, 'stale-override');
  assert.equal(stale.ready, false);
  const approved = previewRules({ ...input, overrides: [review] });
  assert.equal(approved.text, 'replacement');
  assert.equal(approved.matched[0].reserved, true);
  assert.deepEqual(approved.skipped, [{ ...pin('original'), reason: 'overridden',
    by: pin('replacement'), reviewId: 'review-17' }]);
  const blocked = previewRules({ ...input, overrides: [review], maxBytes: 5 });
  assert.equal(blocked.text, null);
  assert.equal(blocked.unresolved[0].reason, 'mandatory-overflow');
});

test('a mandatory rule cannot be displaced, and contradictory reviews are never applied', () => {
  const input = collision();
  const reverse = { ...review, winner: review.loser, loser: review.winner, reviewId: 'review-18' };
  const ambiguous = previewRules({ ...input, overrides: [review, reverse] });
  assert.equal(ambiguous.text, null);
  assert.equal(ambiguous.conflicts[0].reason, 'ambiguous-override');
  input.nodes[0].mandatory = true;
  const blocked = previewRules({ ...input, overrides: [review] });
  assert.equal(blocked.text, null);
  assert.equal(blocked.conflicts[0].reason, 'mandatory-override');
});

test('mandatory bytes are reserved first, including UTF-8 and separators, without cutting text', () => {
  const input = { projectId, bindings: [bind('a'), bind('b'), bind('c')],
    nodes: [rule('a', { text: 'zz', mandatory: false }), rule('b', { text: 'é' }), rule('c', { text: 'λ' })] };
  const fits = previewRules({ ...input, maxBytes: 6 });
  assert.equal(fits.text, 'é\n\nλ');
  assert.equal(fits.bytes, 6);
  assert.equal(fits.requiredBytes, 6);
  assert.deepEqual(fits.skipped, [{ ...pin('a'), reason: 'budget' }]);
  const short = previewRules({ ...input, maxBytes: 5 });
  assert.equal(short.text, null);
  assert.equal(short.bytes, 0);
  assert.deepEqual(short.unresolved, [{ reason: 'mandatory-overflow', requiredBytes: 6, maxBytes: 5 }]);
  assert.equal(previewRules({ ...input, maxBytes: 10 }).text, 'zz\n\né\n\nλ');
  const none = previewRules({ ...single(rule('optional', { mandatory: false })), maxBytes: 0 });
  assert.equal(none.text, '');
  assert.equal(none.bytes, 0);
});
