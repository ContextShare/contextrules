import { previewRules, type RuleNode } from './index.mjs';
import { ruleHash, ruleTextIssue, validFile } from './guard.mjs';
import type { RuleEntry, RuleResolution, RuleRevision, RuleSelection } from './library-contract';
import { validChangeScope } from './library-contract';

export type Snapshot = Pick<RuleEntry, 'latest' | 'active'>;

// Existing publications can carry generated import labels. Present clean
// labels without changing their decision keys, sort order or delivery digest.
// Private labels stay out of serialized revisions and editorial copies.
type Labels = Pick<RuleRevision, 'title' | 'condition'>;
const originals = new WeakMap<Labels, Labels>();
export function presentRevision(revision: RuleRevision, labels: Labels) {
  if (revision.title === labels.title && revision.condition === labels.condition) return revision;
  const shown = {...revision, ...labels};
  originals.set(shown, {title:revision.title, condition:revision.condition});
  return shown;
}
export const storedLabels = (row: Labels) => originals.get(row) ?? row;

const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const layer = (r: RuleRevision) => r.global ? -1 : r.taskId !== null ? 3 : r.paths.length ? 2 : 1;

/** Resolve a saved project prompt draft for its author without publishing it.
 * The ordinary prompt, revision digest and agent path use only active text. */
export function previewLibrary(input: RuleSelection, rows: Snapshot[], ancestry: string[]): RuleResolution {
  const report = resolveLibrary(input, rows, ancestry);
  if (input.taskId !== null) return report;
  const prompt = rows.find(r => r.latest.projectPrompt && r.latest.state === 'draft');
  if (!prompt) return report;
  const candidate: RuleRevision = {...prompt.latest, state:'published'};
  const {text, bytes, issues} = resolveLibrary(input, rows.map(row =>
    row === prompt ? {latest:candidate, active:candidate} : row), ancestry);
  return {...report, draftPreview:{text, bytes, issues}};
}

// The database has already intersected project, task, account and policy.
// The component only selects pinned nodes. Never let its input establish access.
export function resolveLibrary(input: RuleSelection, snapshots: Snapshot[], ancestry: string[], budget = 1048576): RuleResolution {
  const paths = input.paths === null ? null : [...new Set(input.paths)].sort(compare);
  const issues = new Set<string>();
  // Older stores may still contain read-only snapshots. They are never
  // editable rules and must not participate in previews or agent delivery.
  const additions = snapshots.filter(row => row.latest.kind === 'addition');
  const active = additions.filter(row => row.active).map(row => row.active!);
  const ordered = (a: RuleRevision, b: RuleRevision) => layer(a) - layer(b)
    || ancestry.indexOf(a.taskId ?? '') - ancestry.indexOf(b.taskId ?? '')
    || Math.min(...a.paths.map(path => path.split('/').length), 0xffff)
      - Math.min(...b.paths.map(path => path.split('/').length), 0xffff)
    || compare(a.paths[0] ?? '', b.paths[0] ?? '')
    || compare(storedLabels(a).title, storedLabels(b).title) || compare(a.id, b.id);
  const rules: RuleEntry[] = additions.map(s => ({ ...s, match: 'inactive' as const, matchedPath: null }))
    .sort((a, b) => ordered(a.active ?? a.latest, b.active ?? b.latest));
  if (active.length > 256) issues.add('too-many-rules');
  if (paths && (paths.length > 256 || !paths.every(p => validFile(p)))) issues.add('invalid-paths');
  for (const r of active) {
    if (r.kind !== 'addition' || r.state !== 'published' ||
        (r.taskId !== null && !ancestry.includes(r.taskId)) ||
        (r.changeScope !== undefined && (!validChangeScope(r.changeScope) || ruleTextIssue(r.changeScope))) ||
        ruleTextIssue(r.condition) || r.condition.length > 1000 || ruleHash(r.text) !== r.digest || ruleTextIssue(r.text) ||
        r.paths.length > 16 || !r.paths.every(p => validFile(p, true))) issues.add('integrity-failure');
  }
  // Stable opaque keys keep legacy project identifiers out of the engine's
  // identifier grammar. Titles remain plain text metadata.
  const projectId = 'project-' + ruleHash(input.projectId);
  let engine: string | null = null;
  if (active.length && issues.size === 0) {
    const nodes: RuleNode[] = active.map(r => ({
      id: r.id, revision: r.revision, projectId,
      source: storedLabels(r).title, status: 'published', mandatory: true, text: r.text,
      ...(r.paths.length ? { paths: r.paths } : {}),
    }));
    const report = previewRules({
      projectId, nodes, paths, bindings: nodes.map(({ id, revision }) => ({ projectId, id, revision })), maxBytes: budget,
    });
    engine = report.digest;
    for (const issue of [...report.unresolved, ...report.conflicts]) issues.add(issue.reason);
    for (const entry of rules) {
      if (!entry.active) continue;
      const match = report.matched.find(item => item.id === entry.active!.id);
      entry.match = match ? entry.active.taskId ? 'task' : match.reason
        : entry.active.paths.length && paths === null ? 'unresolved' : 'miss';
      entry.matchedPath = match?.path ?? null;
    }
  }
  const included = rules.filter(r => !['miss', 'unresolved', 'inactive'].includes(r.match)).map(r => r.active!);
  // Several independent conditions can require the same action.
  // Keep every match explainable but render identical Markdown only once.
  const text = issues.size ? null : [...new Map(included.map(r => [r.digest, r.text])).values()].join('\n\n');
  const digest = ruleHash(JSON.stringify({
    version: 1, project: input.projectId, task: input.taskId, ancestry, engine, paths,
    order: included.map(r => [r.id, r.revision, r.digest, ruleHash(storedLabels(r).condition)]), issues: [...issues], text: text && ruleHash(text),
  }));
  return { ...input, paths, rules, text, digest, bytes: text ? Buffer.byteLength(text) : 0, issues: [...issues] };
}
