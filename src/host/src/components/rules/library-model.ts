import { globalScope, type RuleCatalog, type RuleEntry, type RuleResolution, type RuleRevision } from '@/lib/rules/library-contract';
import type { TaskPrompt } from '@/lib/rules/task-prompts';

export type TaskContext = Extract<TaskPrompt, {text: string}>;
export type RuleScope = { projectId: string; taskId: string | null };
export type PreviewMode = 'defaults' | 'files' | 'unknown';

export function projectLibraryPath(id: string, drafts = false) {
  return '/rules?project_id=' + encodeURIComponent(id) + (drafts ? '&drafts=1' : '');
}

export type DraftsCopied = (projectId: string, copied: number) => void;

export function withCopiedDrafts(catalog: RuleCatalog, projectId: string, copied: number): RuleCatalog {
  if (!copied) return catalog;
  return {...catalog, projects: catalog.projects.map(project => project.id === projectId
    ? {...project, drafts: project.drafts + copied} : project)};
}

// The receipt points to project-wide drafts. A task, rule or other view
// cannot redirect that view into a different scope.
export function projectLibraryRoute(params: Pick<URLSearchParams, 'get' | 'getAll' | 'has'>) {
  const project = params.get('project_id');
  const validProject = project !== null && params.getAll('project_id').length === 1 &&
    project.length > 0 && project.length <= 256 && !/[\x00-\x1f\x7f]/.test(project);
  const drafts = validProject && project !== globalScope && params.getAll('drafts').length === 1 &&
    params.get('drafts') === '1' && !['task_id', 'session_id', 'rule_id', 'view'].some(key => params.has(key));
  return {project, validProject, drafts};
}

/** An inaccessible URL must never open another project's editor. */
export function selectedProject(catalog: RuleCatalog, choice?: string) {
  const projects = catalog.projects;
  if (choice !== undefined && catalog.global?.id===choice) return catalog.global;
  if (choice !== undefined) return projects.find(p => p.id === choice);
  const linked = projects.filter(p => p.boundBy);
  if (catalog.taskId && linked.length > 1) return;
  if (catalog.taskId && !linked.length && catalog.global?.published) return catalog.global;
  return projects.find(p => p.id === catalog.selected && (!catalog.taskId || p.boundBy))
    ?? linked[0] ?? projects[0];
}

export function relativeFiles(input: string, patterns: boolean) {
  const lines = input.split(/\r?\n/).filter(line => line.trim().length > 0);
  const limit = patterns ? 16 : 256;
  if (lines.length > limit) return null;
  for (const line of lines) {
    if (line.trim() !== line || line.length > 512) return null;
    const path = patterns && line.endsWith('/**') ? line.slice(0, -3) : line;
    if (/[\\:*?\[\]{}]/.test(path) || Array.from(path).some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127) ||
      path.split('/').some(part => !part || part === '.' || part === '..')) return null;
  }
  return [...new Set(lines)];
}

export function editable(revision: RuleRevision, taskId: string | null) {
  return revision.kind === 'addition' && revision.taskId === taskId;
}

export function sourceKind(revision: RuleRevision) {
  if (revision.global) return 'PCP global rule';
  if (revision.projectPrompt) return 'Project prompt';
  return revision.taskId ? 'Task rule' : 'Project rule';
}

// File checks apply even when the task already has a positive decision.
export function ruleStatus({active, latest, match, assessment}: RuleEntry, task: boolean) {
  if (!active) return latest.state === 'retired' ? 'Retired' : 'Draft';
  if (match === 'inactive') return 'Unavailable';
  if (match === 'miss') return 'No matching files';
  if (match === 'unresolved') return 'Needs files';
  if (active.kind !== 'addition') return 'Unavailable';
  if (!task) return 'Requires decision';
  if (!assessment) return 'Preview only';
  if (assessment.applies === null) return 'Pending decision';
  return assessment.applies ? 'Applies to task' : 'Skipped for task';
}

export function ruleGroups(rows: RuleEntry[]) {
  const published: RuleEntry[] = [], files: RuleEntry[] = [], inactive: RuleEntry[] = [];
  for (const row of rows) {
    if (row.latest.kind !== 'addition') continue;
    if (!row.active || row.match === 'inactive') inactive.push(row);
    else if (row.match === 'miss' || row.match === 'unresolved') files.push(row);
    else published.push(row);
  }
  return {published, files, inactive};
}

export function decision(entry: RuleEntry) {
  const {match, active, matchedPath} = entry;
  switch (match) {
    case 'shared': return 'Shared instructions for this project.';
    case 'project': return active?.global ? 'Available for all your tasks.' : 'Applies across this project.';
    case 'task': return matchedPath ? matchedPath + ' matches this task rule.' : 'Applies to this task and its subtasks.';
    case 'path': return (matchedPath || 'A selected file') + ' matches ' + (active?.paths.join(' or ') || 'the path condition') + '.';
    case 'miss': return 'The selected files do not match ' + (active?.paths.join(' or ') || 'the path condition') + '.';
    case 'unresolved': return 'Provide the changed files to check this condition.';
    case 'inactive': return 'No published revision is active.';
  }
}

export function blockedReason(issue: string) {
  switch (issue) {
    case 'unknown-paths': return 'Choose specific files or use rules without path conditions.';
    case 'mandatory-overflow': return 'The required instructions exceed the prompt budget.';
    case 'too-many-rules': return 'This selection has too many rules to resolve safely.';
    case 'integrity-failure': return 'A rule could not be verified. Refresh the library and check the condition and action.';
    default: return 'This selection could not be resolved.';
  }
}

export function fullPrompt(result: RuleResolution, task?: TaskContext) {
  if (result.text === null || result.issues.length || result.taskId !== (task?.taskId ?? null)) return null;
  return [result.text, task?.text].filter(Boolean).join('\n\n');
}

export const byteLength = (text: string) => new TextEncoder().encode(text).length;
