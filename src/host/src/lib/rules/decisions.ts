import { sql } from 'drizzle-orm';
import type { LifecycleTx } from '../session-writer-lock';
import { ruleHash, ruleTextIssue } from './guard.mjs';
import type { RuleChange, RuleChangeResult, RuleEntry, RuleResolution, RuleRevision } from './library-contract';
import { globalScope } from './library-contract';
import { RuleProblem, scopedProject, storedProject, taskLineages, type RuleScope, type ScopedProject } from './library-scope';
import { snapshots } from './library-store';
import { storedLabels } from './resolve-library';
import type { PromptRow } from './task-prompts';
import { promptRows, snapshotFromRows, taskSnapshot } from './task-snapshot';

type Exception = Extract<RuleChange, {action:'approveOverride' | 'revokeOverride'}>;
type Assessment = NonNullable<RuleEntry['assessment']>;
type Binding = [id: string, repository: string, boundBy: string | null];
type Choice = Pick<RuleRevision,'id'|'revision'|'taskId'|'title'|'digest'|'condition'|'paths'>;

function fingerprint(owner: string, id: string, snapshot: string, ancestry: string[], policy: RuleScope['policy'], links: Binding[]) {
  return ruleHash(JSON.stringify(['task-applicability-v1',owner,id,snapshot,ancestry,policy,links.sort()]));
}

// No per-session input participates in the task decision. File filters
// still apply to each individual read, even with an owner exception.
export async function decisionScope(tx: LifecycleTx, scope: RuleScope) {
  if (!scope.taskId) throw new RuleProblem('TASK_NOT_FOUND',404);
  const {snapshot} = await taskSnapshot(tx,scope.owner,scope.taskId,'decision');
  if (!snapshot) throw new RuleProblem('TASK_PROMPT_CHANGED');
  return fingerprint(scope.owner, scope.taskId, snapshot, scope.ancestry, scope.policy,
    scope.projects.filter(p=>p.taskLinked).map(p=>[p.id,p.repository,p.boundBy]));
}

export function decisionKey(scope: string, project: Pick<ScopedProject,'id'|'repository'>, r: Choice) {
  const {title,condition} = storedLabels(r);
  return ruleHash(JSON.stringify([scope, project.id, project.repository, r.id, r.revision,
    r.taskId, title, r.digest, condition, r.paths]));
}

type CurrentChoice = Choice & {
  projectId: string; repository: string; key: string; applies: boolean;
  overrides: Record<string, boolean> | null;
};

// An Apply decision is shared across a task. An owner exception affects
// only its session. Reads and optional follow-up reports are separate facts.
export async function appliedTasks(tx: LifecycleTx, owner: string, projectId: string | null = null) {
  // Start with positive decisions on current publications, then verify the
  // exact brief and bindings in one batch instead of loading each catalog.
  const rows = await tx.execute<{target:string; path:PromptRow[]; projects:Binding[] | null; choices:CurrentChoice[]}>(sql`
    WITH RECURSIVE candidates AS (
      SELECT d.task_id AS target,d.scope_hash AS key,d.applies,n.id,n.task_id AS "taskId",
        coalesce(n.project_id,${globalScope}) AS "projectId",n.repository,v.revision,v.title,v.digest,
        v.applicability AS condition,v.paths,o.overrides
      FROM rule_task_decisions d JOIN rule_nodes n ON n.id=d.node_id AND n.owner_id=d.owner_id
      JOIN rule_revisions v ON v.node_id=n.id AND v.owner_id=n.owner_id AND v.revision=d.revision
      LEFT JOIN LATERAL (
        SELECT jsonb_object_agg(e.session_id,e.applies) AS overrides,bool_or(e.applies) AS positive
        FROM rule_session_overrides e JOIN sessions s ON s.id=e.session_id
          AND s.owner_user_id=e.owner_id AND s.task_id=e.task_id AND NOT s.archived AND s.mode<>'locked' AND s.class<>'group'
        WHERE e.owner_id=d.owner_id AND e.task_id=d.task_id AND e.node_id=d.node_id
          AND e.revision=d.revision AND e.scope_hash=d.scope_hash AND e.revoked_at IS NULL AND e.expires_at>statement_timestamp()
      ) o ON true
      WHERE d.owner_id=${owner} AND n.kind='addition' AND v.state='published' AND (d.applies OR o.positive)
        ${projectId === null ? sql`` : sql`AND n.project_id IS NOT DISTINCT FROM ${storedProject(projectId)}::text`}
        AND NOT EXISTS (SELECT FROM rule_revisions newer WHERE newer.node_id=n.id AND newer.owner_id=n.owner_id
          AND newer.state<>'draft' AND newer.revision>v.revision)
    ), ${taskLineages(owner,sql`AND id IN (SELECT target FROM candidates)`)}, briefs AS (
      SELECT l.target,jsonb_agg(r ORDER BY l.depth DESC) AS path FROM lineage l
      JOIN (${promptRows(owner)}) r ON r.id=l.id GROUP BY l.target
    ), bindings AS (
      SELECT target,jsonb_agg(jsonb_build_array(project_id,canonical_key,id)) AS projects FROM linked GROUP BY target
    ), decisions AS (
      SELECT target,jsonb_agg(c) AS choices FROM candidates c GROUP BY target
    )
    SELECT target,path,projects,choices FROM decisions JOIN briefs USING(target) LEFT JOIN bindings USING(target)`);

  const result = new Map<string, {ancestry:string[]; applies:boolean; exceptions:string[]}>();
  for (const {target,path,projects,choices} of rows) {
    const {prompt, snapshot} = snapshotFromRows(owner,path,'decision');
    if (!snapshot || !prompt?.text) continue;
    const ancestry = prompt.sources.map(source=>source.id);
    const policy = prompt.policy ? {id:ancestry[0], revision:prompt.policy.revision} : null;
    const scope = fingerprint(owner,target,snapshot,ancestry,policy,projects ?? []);
    const current = choices.filter(c =>
      (!c.taskId || ancestry.includes(c.taskId)) &&
      (c.projectId===globalScope || projects?.some(([id,repository])=>c.projectId===id && c.repository===repository)) &&
      decisionKey(scope,{id:c.projectId,repository:c.repository},c)===c.key);
    if (!current.length) continue;
    const applies = current.some(c=>c.applies);
    const sessions = new Set(current.flatMap(c=>Object.keys(c.overrides ?? {})));
    const exceptions = [...sessions].filter(id=>current.some(c=>
      c.overrides && Object.hasOwn(c.overrides,id) ? c.overrides[id] : c.applies) !== applies);
    result.set(target,{ancestry, applies, exceptions});
  }
  return result;
}

export async function assessments(tx: LifecycleTx, scope: RuleScope, project: ScopedProject,
  rules: RuleEntry[], fingerprint: string, sessionId?: string) {
  const byKey = new Map<string,Assessment>();
  for (const row of rules) {
    if (row.active?.kind !== 'addition') continue;
    const key = decisionKey(fingerprint,project,row.active);
    row.assessment = {key,applies:null,overrides:[]};
    byKey.set(key,row.assessment);
  }
  if (!byKey.size) return;
  const rows = await tx.execute<{
    key:string; applies:boolean; inherited:boolean; checked:boolean; id:string|null; sessionId:string; exception:boolean; expiresAt:string; rationale:string;
  }>(sql`SELECT d.scope_hash AS key,d.applies,
      d.decided_by IS DISTINCT FROM ${sessionId ?? null}::text AS inherited,
      EXISTS (SELECT FROM rule_condition_checks c WHERE c.owner_id=d.owner_id AND c.task_id=d.task_id
        AND c.node_id=d.node_id AND c.revision=d.revision AND c.scope_hash=d.scope_hash
        AND c.session_id=${sessionId ?? null}) AS checked,o.id,o.session_id AS "sessionId",
      o.applies AS exception,o.expires_at AS "expiresAt",
      CASE WHEN ${sessionId ?? null}::text IS NULL THEN o.rationale END AS rationale
    FROM rule_task_decisions d LEFT JOIN rule_session_overrides o
      ON o.owner_id=d.owner_id AND o.task_id=d.task_id AND o.node_id=d.node_id
      AND o.revision=d.revision AND o.scope_hash=d.scope_hash
      AND o.revoked_at IS NULL AND o.expires_at>clock_timestamp()
      AND (${sessionId ?? null}::text IS NULL OR o.session_id=${sessionId ?? null})
    WHERE d.owner_id=${scope.owner} AND d.task_id=${scope.taskId}
      AND d.scope_hash IN (SELECT jsonb_array_elements_text(${JSON.stringify([...byKey.keys()])}::jsonb))`);
  for (const row of rows) {
    const item=byKey.get(row.key)!;
    // Owner previews reflect the shared decision. The deciding session may
    // still be an older writer without evidence support. Another session
    // must check this exact revision and task brief before receiving text.
    item.applies=sessionId && row.inherited && row.applies && !row.checked ? null : row.applies;
    if (sessionId && row.checked) item.checked=true;
    if (row.id) item.overrides.push({id:row.id,sessionId:row.sessionId,applies:row.exception,
      expiresAt:new Date(row.expiresAt).toISOString(),rationale:row.rationale});
  }
}

export async function annotatePreview(tx: LifecycleTx, scope: RuleScope, report: RuleResolution) {
  const project=scopedProject(scope,report.projectId);
  if (!scope.taskId || !report.rules.some(r=>r.active?.kind==='addition')) return report;
  const fingerprint=await decisionScope(tx,scope);
  if (project.taskLinked) await assessments(tx,scope,project,report.rules.filter(r=>!r.latest.global),fingerprint);
  if (scope.global) await assessments(tx,scope,scope.global,report.rules.filter(r=>r.latest.global),fingerprint);
  if (!report.rules.some(r=>r.assessment)) return report;
  report.sessions=Array.from(await tx.execute<{id:string;title:string}>(sql`
    SELECT id,title FROM sessions WHERE owner_user_id=${scope.owner} AND task_id=${scope.taskId}
      AND NOT archived AND mode<>'locked' AND class<>'group' ORDER BY title,id`));
  return report;
}

// Called only by the CSRF-checked, signed-in library owner. Bind approval
// to the exact current rule, task brief and session. No agent write path.
export async function changeOverride(tx: LifecycleTx, scope: RuleScope, change: Exception): Promise<RuleChangeResult> {
  const {owner,taskId}=scope;
  const {id,revision,key,projectId,sessionId}=change;
  const project=scopedProject(scope,projectId);
  if (!taskId || change.taskId!==taskId || !project.taskLinked) throw new RuleProblem('RULE_SCOPE_CHANGED');
  const node=(await snapshots(tx,scope,projectId,true)).find(r=>r.active?.id===id)?.active;
  if (!node || node.revision!==revision || decisionKey(await decisionScope(tx,scope),project,node)!==key)
    throw new RuleProblem('RULE_CHANGED');
  const [decision]=await tx.execute<{applies:boolean}>(sql`
    SELECT d.applies FROM rule_task_decisions d JOIN sessions s
      ON s.id=${sessionId} AND s.task_id=d.task_id AND s.owner_user_id=d.owner_id
      AND NOT s.archived AND s.mode<>'locked' AND s.class<>'group'
    WHERE d.owner_id=${owner} AND d.task_id=${taskId} AND d.node_id=${id}
      AND d.revision=${revision} AND d.scope_hash=${key} FOR SHARE OF s,d`);
  if (!decision) throw new RuleProblem('RULE_SCOPE_CHANGED');
  if (change.action==='revokeOverride') {
    const [updated]=await tx.execute(sql`UPDATE rule_session_overrides SET revoked_at=clock_timestamp()
      WHERE owner_id=${owner} AND task_id=${taskId} AND node_id=${id} AND revision=${revision}
        AND session_id=${sessionId} AND scope_hash=${key} AND id=${change.overrideId}
        AND revoked_at IS NULL AND expires_at>clock_timestamp() RETURNING id`);
    if (!updated) throw new RuleProblem('RULE_CHANGED');
  } else {
    const issue=ruleTextIssue(change.rationale);
    if (issue || decision.applies===change.applies) throw new RuleProblem(issue ?? 'INVALID_OVERRIDE',422);
    await tx.execute(sql`UPDATE rule_session_overrides SET revoked_at=clock_timestamp()
      WHERE owner_id=${owner} AND task_id=${taskId} AND node_id=${id} AND session_id=${sessionId}
        AND revoked_at IS NULL AND (scope_hash<>${key} OR expires_at<=clock_timestamp())`);
    const [created]=await tx.execute(sql`INSERT INTO rule_session_overrides(
        owner_id,task_id,node_id,revision,scope_hash,session_id,applies,rationale,approved_by,expires_at)
      VALUES(${owner},${taskId},${id},${revision},${key},${sessionId},${change.applies},${change.rationale},
        ${owner},statement_timestamp()+${change.minutes}::int*interval '1 minute') ON CONFLICT DO NOTHING RETURNING id`);
    if (!created) throw new RuleProblem('RULE_CHANGED');
  }
  return {ok:true,id,revision};
}
