/** Private, owner-scoped UI contract. Git mirrors never become agent additions. */
export type RuleProject = {
  id: string;
  name: string;
  repository: string;
  sourceRepository?: string | null;
  mirrors: number;
  published: number;
  drafts: number;
  // Nearest binding within the selected task's authorized ancestry.
  boundBy: string | null;
  taskLinked?: boolean;
  // Unlink is available only for a direct Rules association on this task.
  removable: boolean;
};
export type RuleCatalog = {
  taskId: string | null;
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
  source: { repository: string; commit: string; path: string; parentCommit: string; githubId?: string } | null;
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
    key: string; applies: boolean | null;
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
  applies:number; skipped:number; tasks:number; reads:number; useful:number; unhelpful:number;
  bytes:number; repeatedBytes:number; lastAt:string|null; lastAction:'apply'|'skip'|'hook'|'read'|null;
};
export type RuleActivity = {
  projectId:string; taskId:string|null; rules:RuleUsage[]; next:number|null;
};
export type RuleAccess = {
  at:string; action:'apply'|'skip'|'hook'|'read'; revision:number; condition:string; paths:string[];
  taskId:string; taskTitle:string; sessionId:string|null; sessionTitle:string|null;
  exception:boolean; feedback:'useful'|'not_useful'|null; bytes:number;
};
export type RuleAccessPage = {
  projectId:string; taskId:string|null; id:string; items:RuleAccess[]; next:string|null;
};
