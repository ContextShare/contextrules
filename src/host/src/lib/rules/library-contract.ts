import type { TaskGrouping } from '../task-grouping';

/** This reserved UI selector never names a project or grants project access. */
export const globalScope = 'pcp:global';

// Describes the expected changes. Only the stored bindings and file patterns
// determine which tasks and paths can receive this rule.
export function defaultChangeScope(global:boolean, taskId:string|null, paths:readonly string[]) {
  const scope = global ? 'All eligible tasks' : taskId ? 'This task and its subtasks' : 'This project';
  return scope + (paths.length ? ' · Matching files' : '');
}

export function validChangeScope(value:unknown): value is string {
  return typeof value==='string' && value.length<=300 && !!value.trim() && !/[\x00-\x1f\x7f-\x9f\u2028\u2029]/u.test(value);
}
/** The project catalog exposes only account-scoped labels, counts and bindings. */
export type RuleProject = {
  id: string;
  name: string;
  maintenance?: boolean;
  published: number;
  drafts: number;
  // Nearest binding within the selected task's authorized ancestry.
  boundBy: string | null;
  taskLinked?: boolean;
  // Unlink is available only for a direct Rules association on this task.
  removable: boolean;
};

// Names are presentation only. Keep the original project identity for every
// read and write, including when two registrations share a generated name.
export function labeledProjects<T extends Pick<RuleProject,'id'|'name'>>(projects: readonly T[]): T[] {
  const unique = new Map<string, T>();
  const names = new Set<string>(), duplicates = new Set<string>();
  const key = (name: string) => name.normalize('NFKC').replace(/\s+/g,' ').trim().toLowerCase();
  for (const project of projects) {
    if (unique.has(project.id)) continue;
    const name = project.name.trim() || project.id;
    unique.set(project.id, {...project, name});
    const normalized = key(name);
    if (names.has(normalized)) duplicates.add(normalized);
    names.add(normalized);
  }
  // Reserve authored names first. An owner can already have a project
  // called "Checkout · a" before another Checkout needs the ID suffix.
  return Array.from(unique.values(), project => {
    if (!duplicates.has(key(project.name))) return project;
    const label = project.name+' · '+project.id;
    let name = label;
    for (let i = 2; names.has(key(name)); i++) name = label+' ('+i+')';
    names.add(key(name));
    return {...project, name};
  });
}

export type RuleCatalog = {
  taskId: string | null;
  global?: RuleProject;
  projects: RuleProject[];
  // Optional suggestion, never an authorization decision.
  selected: string | null;
  delivery: boolean;
};
export type RuleRevision = {
  id: string;
  revision: number;
  title: string;
  condition: string;
  changeScope?: string;
  taskId: string | null;
  kind: 'shared' | 'git' | 'addition';
  projectPrompt?: boolean;
  state: 'mirror' | 'draft' | 'published' | 'retired';
  text: string;
  paths: string[];
  digest: string;
  global?: boolean;
  rationale: string;
  createdAt: string;
};
export type RuleEntry = {
  // A draft leaves the previous published revision in effect.
  latest: RuleRevision;
  active: RuleRevision | null;
  match: 'shared' | 'project' | 'path' | 'task' | 'unresolved' | 'miss' | 'inactive';
  matchedPath: string | null;
  assessment?: {
    key: string; applies: boolean | null; checked?: boolean;
    overrides: { id: string; sessionId: string; applies: boolean; expiresAt: string; rationale: string }[];
  };
};
export type RuleSelection = { projectId: string; taskId: string | null; paths: string[] | null };
export type RuleResolution = RuleSelection & {
  rules: RuleEntry[];
  sessions?: { id: string; title: string }[];
  // Rules section only. Append the existing task text when displaying/copying a task.
  text: string | null;
  digest: string;
  bytes: number;
  issues: string[];
  // A private editor preview. Never populated by agent delivery.
  draftPreview?: { text: string | null; bytes: number; issues: string[] };
};
export type RuleChange = { projectId: string; taskId: string | null } & (
  { action: 'bind' | 'unbind' } |
  { action: 'copy'; destinationProjectId: string; rules: { id: string; revision: number }[]; acknowledgeTaskScope: boolean } |
  ({ action: 'setGrouping' } & Pick<TaskGrouping,'version'|'rule'|'groups'>) |
  { action: 'save'; id: string | null; revision: number; title: string; condition: string; changeScope?: string; text: string; paths: string[]; rationale: string; projectPrompt?: true } |
  { action: 'approveOverride'; id: string; revision: number; key: string; sessionId: string; applies: boolean; minutes: number; rationale: string } |
  { action: 'revokeOverride'; id: string; revision: number; key: string; sessionId: string; overrideId: string } |
  { action: 'publish' | 'retire'; id: string; revision: number; rationale: string }
);
export type RuleHistory = {
  revisions: RuleRevision[];
  // The latest revision in the same snapshot, even on an older page.
  latest: number;
  next: string | null;
};
export type RuleCounts = Pick<RuleProject, 'published' | 'drafts'>;
export type RuleChangeResult = {
  ok: true; id: string | null; revision: number | null;
  copied?: number; skipped?: number; publishedOnly?: boolean;
  destinationCounts?: RuleCounts;
};

export type RuleUsage = {
  id:string; revision:number; title:string; summary:string; condition:string; paths:string[];
  changeScope?:string; action?:string;
  taskId:string|null; taskTitle:string|null;
  decision?:'apply'|'skip'|'pending'; exceptions?:number;
  applies:number; skipped:number; checked:number; reported:number; appliedPairs:number; notApplied:number;
  tasks:number; reads:number; useful:number; unhelpful:number;
  bytes:number; repeatedBytes:number; lastAt:string|null; lastAction:RuleAccess['action']|null;
};
export type RuleActivity = {
  projectId:string; taskId:string|null; rules:RuleUsage[]; total:number; pageSize:number; next:number|null;
};
export type RuleAccess = {
  at:string; action:'apply'|'skip'|'hook'|'read'|'checked_apply'|'checked_skip'|'applied'|'not_applied'; evidence?:string|null; revision:number; condition:string; paths:string[];
  taskId:string; taskTitle:string; sessionId:string|null; sessionTitle:string|null;
  exception:boolean; feedback:'useful'|'not_useful'|null; bytes:number;
};
export type RuleAccessPage = {
  projectId:string; taskId:string|null; id:string; items:RuleAccess[]; next:string|null;
};
export type SessionRuleEvent = {
  at:string; action:RuleAccess['action']|'offered'|'excluded'|'paths_required'|'blocked'|'inherited_apply'|'inherited_skip'|'override_apply'|'override_skip';
  id:string; revision:number; title:string; condition:string; paths:string[];
  scope:'global'|'project'|'task'; projectId:string; projectName:string; ruleTaskId:string|null;
  evidence:string|null; exception:boolean; feedback:RuleAccess['feedback'];
};
export type RuleCheckState = Pick<SessionRuleEvent,'id'|'revision'|'title'|'condition'|'scope'|'projectId'|'projectName'|'paths'> & {
  checkEvidence:string|null; checkedAt:string|null; reportEvidence:string|null; reportedAt:string|null;
  selected:boolean|null; inherited:boolean; checked:boolean; offered:boolean; lastMatch:string|null;
  lastStatus:string|null; reads:number; applied:boolean|null; override:boolean;
};
export type SessionPage = {
  current:RuleCheckState[]; projects:Pick<RuleProject,'id'|'name'|'drafts'>[];
  sessionId:string; sessionTitle:string; taskId:string; taskTitle:string; items:SessionRuleEvent[]; next:string|null;
};
export type RuleSessions = {
  items:{sessionId:string; sessionTitle:string; taskId:string; taskTitle:string; lastAt:string|null}[];
  next:number|null;
};
