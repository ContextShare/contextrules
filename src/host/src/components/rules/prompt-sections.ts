import type { RuleEntry, RuleProject, RuleResolution, RuleRevision } from '@/lib/rules/library-contract';
import { defaultChangeScope } from '@/lib/rules/library-contract';
import { sourceLabel } from '@/lib/rules/task-prompts';
import { sourceKind, type TaskContext } from './library-model';

export type PromptSection = {
  kind: 'project' | 'path' | 'addition' | 'context' | 'brief';
  label: string;
  text: string;
  sources: string[][];
  index?: number;
  // Undefined means this section cannot be compared with a path-free preview.
  addedByPath?: boolean;
};

function lineage(task: TaskContext, index: number) {
  return task.sources.slice(0, index + 1).map(s => s.title || s.id).join(' → ');
}

// Split from the end by the server's exact JS string lengths. Headings and
// blank lines in a user's Markdown are content and never act as delimiters.
export function taskSections(task: TaskContext): PromptSection[] {
  const whole: PromptSection = {kind: 'context', label: 'Task context', text: task.text,
    sources: [['Complete authorized task text. Individual source boundaries are unavailable.']]};
  const pieces: PromptSection[] = [];
  let end = task.text.length;
  for (let i = task.sources.length - 1; i >= 0; i--) {
    const source = task.sources[i];
    const size = source.length;
    if (!size || !Number.isSafeInteger(size) || size < 1 || end - size < 2) return [whole];
    const start = end - size;
    const text = task.text.slice(start, end);
    const heading = (i + 1) + '. ' + source.title + ' [' + source.id + ']\n' + sourceLabel(source);
    if (task.text.slice(start - 2, start) !== '\n\n' ||
      (text !== heading && !text.startsWith(heading + '\n'))) return [whole];
    pieces.push({
      kind: 'brief', index: i, label: (i + 1) + ' · ' + sourceLabel(source), text,
      sources: [[source.id === task.taskId ? 'Selected task' : 'Inherited task', lineage(task, i),
        'Task ID · ' + source.id, sourceLabel(source)]],
    });
    end = start - 2;
  }
  if (!pieces.length || end < 1) return [whole];
  pieces.push({kind: 'context', label: 'ContextShare guidance', text: task.text.slice(0, end),
    sources: [['ContextShare task context', task.policy ? 'Sharing policy · rev ' + task.policy.revision : 'Default account sharing']]});
  return pieces.reverse();
}

function describe(rule: RuleRevision, path: string | null, project: RuleProject, task?: TaskContext) {
  const lines = [sourceKind(rule) + ' · rev ' + rule.revision, 'Summary · ' + rule.title,
    rule.global ? 'Account · All your tasks' : 'Project · ' + project.name,
    'Condition · ' + rule.condition,
    'Scope of change · ' + (rule.changeScope ?? defaultChangeScope(!!rule.global,rule.taskId,rule.paths))];
  if (path) lines.push('Matched file · ' + path);
  if (rule.paths.length) lines.push('Path conditions · ' + rule.paths.join(' or '));
  if (rule.taskId && task) {
    const origin = task.sources.findIndex(source => source.id === rule.taskId);
    if (origin >= 0) lines.push('From task · ' + lineage(task, origin), 'Task ID · ' + rule.taskId);
  }
  return lines;
}

function category(rule: RuleRevision, match: RuleEntry['match']): PromptSection['kind'] {
  if (rule.taskId) return 'addition';
  if (match === 'path') return 'path';
  return 'project';
}

// Follow the server's returned order and deduplication, preserving all matching
// source references without rendering an inactive draft or an unmatched body.
export function ruleSections(report: RuleResolution, project: RuleProject, task?: TaskContext): PromptSection[] {
  if (!report.text || report.issues.length || report.projectId !== project.id ||
    report.taskId !== (task?.taskId ?? null)) return [];
  const byDigest = new Map<string, PromptSection>();
  for (const {active, match, matchedPath} of report.rules) {
    if (active?.kind !== 'addition' || active.state !== 'published' || !['project', 'path', 'task'].includes(match)) continue;
    const detail = describe(active, matchedPath, project, task);
    const found = byDigest.get(active.digest);
    if (found) {
      found.sources.push(detail);
      // A path match can duplicate another instruction that always applies.
      if (!active.paths.length) found.addedByPath = false;
      continue;
    }
    const kind = category(active, match);
    const type = kind === 'path' ? 'Matched path' : sourceKind(active);
    byDigest.set(active.digest, {kind, label: active.projectPrompt ? type : type + ' · ' + active.title,
      text: active.text, sources: [detail], addedByPath: active.paths.length > 0});
  }
  const parts = [...byDigest.values()];
  if (parts.map(p => p.text).join('\n\n') !== report.text) {
    // Never infer a source from a matching substring in arbitrary Markdown.
    return [{kind: 'project', label: 'Resolved rules', text: report.text,
      sources: [[project.name, 'Individual source boundaries are unavailable.']]}];
  }
  return parts;
}
