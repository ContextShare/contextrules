/** This reserved UI selector never names a project or grants project access. */
export const globalScope = 'pcp:global';
export type SourceScan = {
  status: 'checked' | 'workspace' | 'unavailable';
  head: string | null;
  checkedAt: string;
  files: number;
  outdated: number;
  missing: number;
};
export type Citation = {
  repository: string; path: string; commit?: string; parentCommit?: string; githubId?: string;
  blob?: string; sourcePath?: string; digest?: string; lines?: number; workspace?: boolean; workspaceId?: string;
  importOrigin?: 'local' | 'checkout' | 'copilot';
};
/** Private, owner-scoped UI contract. Git mirrors never become agent additions. */
export type RuleProject = {
  id: string;
  name: string;
  repository: string;
  sourceRepository?: string | null;
  mirrors: number;
  published: number;
  drafts: number;
  scan?: SourceScan | null;
  // Nearest binding within the selected task's authorized ancestry.
  boundBy: string | null;
  taskLinked?: boolean;
  // Unlink is available only for a direct Rules association on this task.
  removable: boolean;
};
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
  taskId: string | null;
  kind: 'shared' | 'git' | 'addition';
  projectPrompt?: boolean;
  state: 'mirror' | 'draft' | 'published' | 'retired';
  text: string;
  paths: string[];
  digest: string;
  source: (Citation & { commit: string; parentCommit: string }) | null;
  citation?: Citation | null;
  global?: boolean;
  copied?: boolean;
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
  { action: 'copySource'; id: string; revision: number } |
  { action: 'save'; id: string | null; revision: number; title: string; condition: string; text: string; paths: string[]; rationale: string; projectPrompt?: true } |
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
export type RuleChangeResult = { ok: true; id: string | null; revision: number | null };

export type RuleUsage = {
  id:string; revision:number; title:string; summary:string; condition:string; paths:string[];
  taskId:string|null; taskTitle:string|null;
  decision?:'apply'|'skip'|'pending'; exceptions?:number;
  applies:number; skipped:number; checked:number; reported:number; notApplied:number; tasks:number; reads:number; useful:number; unhelpful:number;
  bytes:number; repeatedBytes:number; lastAt:string|null; lastAction:RuleAccess['action']|null;
};
export type RuleSource = {
  id:string; revision:number; kind:'git'|'shared'|'workspace';
  citation:Citation; path:string; paths:string[]; state:'draft'|'published'|'mirror';
};
export type RuleActivity = {
  projectId:string; taskId:string|null; rules:RuleUsage[]; next:number|null; sources?:RuleSource[];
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
  id:string; revision:number; title:string; condition:string; paths:string[]; citation:Citation|null;
  scope:'global'|'project'|'task'; projectId:string; projectName:string; ruleTaskId:string|null;
  evidence:string|null; exception:boolean; feedback:RuleAccess['feedback'];
};
export type RuleCheckState = Pick<SessionRuleEvent,'id'|'revision'|'title'|'condition'|'scope'|'projectId'|'projectName'|'paths'|'citation'> & {
  checkEvidence:string|null; checkedAt:string|null; reportEvidence:string|null; reportedAt:string|null;
  selected:boolean|null; inherited:boolean; checked:boolean; offered:boolean; lastMatch:string|null;
  lastStatus:string|null; reads:number; applied:boolean|null; override:boolean;
};
export type SessionPage = {
  current:RuleCheckState[]; projects:Pick<RuleProject,'id'|'name'|'mirrors'|'drafts'>[];
  sessionId:string; sessionTitle:string; taskId:string; taskTitle:string; items:SessionRuleEvent[]; next:string|null;
};
export type RuleSessions = {
  items:{sessionId:string; sessionTitle:string; taskId:string; taskTitle:string; lastAt:string|null}[];
  next:number|null;
};
