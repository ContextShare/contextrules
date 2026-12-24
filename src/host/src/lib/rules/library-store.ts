import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { LifecycleTx } from '../session-writer-lock';
import { ruleHash, ruleTextIssue } from './guard.mjs';
import type { RuleChange, RuleChangeResult, RuleHistory, RuleProject, RuleRevision } from './library-contract';
import { RuleProblem, scopedProject, type RuleScope } from './library-scope';
import type { Snapshot } from './resolve-library';

function scopeFilter(scope: RuleScope, project: RuleProject) {
  const tasks = scope.ancestry;
  return sql`n.owner_id=${scope.owner} AND n.project_id=${project.id} AND n.repository=${project.repository}
    AND (n.task_id IS NULL OR n.task_id IN (
      SELECT jsonb_array_elements_text(${JSON.stringify(tasks)}::jsonb)))`;
}

// An owner has one versioned prompt per project. A namespaced UUIDv8
// makes concurrent creation collide on the existing node primary key.
// Titles are editable user input and cannot establish prompt identity.
function promptId(owner: string, project: RuleProject) {
  const hex = ruleHash(JSON.stringify(['project-prompt-v1', owner, project.id, project.repository]));
  return [hex.slice(0,8), hex.slice(8,12), '8'+hex.slice(13,16), '8'+hex.slice(17,20), hex.slice(20,32)].join('-');
}
const fields = sql`n.id, n.kind, n.task_id AS "taskId", v.title, v.revision, v.state,
  v.applicability AS condition, v.digest, b.body AS text, v.source, v.rationale, v.paths, v.created_at AS "createdAt"`;
const joinBody = sql`JOIN rule_bodies b ON b.owner_id=v.owner_id AND b.digest=v.digest`;

export async function ruleHistory(tx: LifecycleTx, scope: RuleScope, projectId: string, id: string,
  before?: number, limit = 64): Promise<RuleHistory> {
  const project = scopedProject(scope, projectId);
  // A revision cursor stays stable when another writer adds a draft. Read
  // the latest number under the same scope to detect stale later pages.
  const rows = await tx.execute<RuleRevision & { latest: number }>(sql`
    SELECT ${fields}, h.latest FROM rule_nodes n
      CROSS JOIN LATERAL (SELECT revision AS latest FROM rule_revisions
        WHERE node_id=n.id AND owner_id=n.owner_id ORDER BY revision DESC LIMIT 1) h
      JOIN rule_revisions v ON v.node_id=n.id AND v.owner_id=n.owner_id ${joinBody}
    WHERE ${scopeFilter(scope, project)} AND n.id=${id}::uuid
      ${before === undefined ? sql`` : sql`AND v.revision < ${before}`}
    ORDER BY v.revision DESC LIMIT ${limit + 1}`);
  if (!rows.length) throw new RuleProblem('RULE_NOT_FOUND', 404);
  const prompt = promptId(scope.owner, project);
  const revisions = rows.slice(0, limit).map(({ latest, ...revision }) =>
    revision.id === prompt ? {...revision, projectPrompt:true} : revision);
  return { revisions, latest: rows[0].latest, next: rows.length > limit ? String(rows[limit - 1].revision) : null };
}

export async function snapshots(tx: LifecycleTx, scope: RuleScope, projectId: string, delivery = false): Promise<Snapshot[]> {
  const project = scopedProject(scope, projectId);
  const rows = await tx.execute<RuleRevision>(sql`
    SELECT ${fields} FROM rule_nodes n
      JOIN LATERAL (
        SELECT r.*, row_number() OVER (ORDER BY revision DESC) AS latest,
          count(*) FILTER (WHERE state<>'draft') OVER (ORDER BY revision DESC) AS decisions
        FROM rule_revisions r WHERE r.node_id=n.id AND r.owner_id=n.owner_id
      ) v ON (v.latest=1 OR (v.state<>'draft' AND v.decisions=1))
      ${joinBody}
    WHERE ${scopeFilter(scope, project)}
      ${delivery ? sql`AND n.kind='addition' AND v.state='published'` : sql``}
    ORDER BY n.id,v.revision DESC LIMIT 513`);
  const result = new Map<string, Snapshot>();
  const prompt = promptId(scope.owner, project);
  for (const row of rows) {
    if (row.id === prompt) row.projectPrompt = true;
    const node = result.get(row.id) ?? { latest: row, active: null };
    if (row.state === 'mirror' || row.state === 'published') node.active = row;
    result.set(row.id, node);
  }
  // A bounded response must never appear to be the entire prompt if a
  // corrupt or oversized library has more active nodes than the engine accepts.
  if (result.size > 256) throw new RuleProblem('TOO_MANY_RULES');
  return [...result.values()];
}

async function changeBinding(tx: LifecycleTx, scope: RuleScope, project: RuleProject, bind: boolean) {
  const { owner, taskId } = scope;
  if (!taskId) throw new RuleProblem('INVALID_RULES_QUERY', 400);
  if (project.repository.startsWith('maintenance:')) throw new RuleProblem('RULE_SCOPE_CHANGED');
  if (bind) {
    const changed = await tx.execute(sql`
      INSERT INTO rule_task_projects(owner_id,task_id,project_id,repository)
      VALUES(${owner},${taskId},${project.id},${project.repository})
      ON CONFLICT DO NOTHING RETURNING 1`);
    if (!changed.length) throw new RuleProblem('RULE_SCOPE_CHANGED');
  } else {
    if (!project.removable) throw new RuleProblem('RULE_SCOPE_CHANGED');
    const changed = await tx.execute(sql`DELETE FROM rule_task_projects WHERE owner_id=${owner}
      AND task_id=${taskId} AND project_id=${project.id} AND repository=${project.repository} RETURNING 1`);
    if (!changed.length) throw new RuleProblem('RULE_SCOPE_CHANGED');
  }
}

export async function changeRules(tx: LifecycleTx, scope: RuleScope, change: RuleChange): Promise<RuleChangeResult> {
  const { owner, taskId } = scope;
  if (scope.taskId !== change.taskId) throw new RuleProblem('RULE_SCOPE_CHANGED');
  if (change.action === 'bind' || change.action === 'unbind') {
    await changeBinding(tx, scope, scopedProject(scope, change.projectId, true), change.action === 'bind');
    return { ok: true, id: null, revision: null };
  }
  if (change.action === 'approveOverride' || change.action === 'revokeOverride') throw new RuleProblem('INVALID_RULES_QUERY', 400);
  if (!('revision' in change)) throw new RuleProblem('INVALID_RULES_QUERY', 400);
  const project = scopedProject(scope, change.projectId);
  const prompt = promptId(owner, project);
  const isPrompt = change.action === 'save' && change.projectPrompt === true;
  const id = change.id ?? (isPrompt ? prompt : randomUUID());
  if (change.action === 'save' && ((id === prompt) !== isPrompt ||
      (isPrompt && (taskId !== null || change.paths.length || change.title !== 'Project prompt')))) {
    throw new RuleProblem('INVALID_RULES_QUERY', 400);
  }
  if (change.id === null) {
    if (change.revision !== 0 || change.action !== 'save') throw new RuleProblem('RULE_CHANGED');
    const [count] = await tx.execute<{ total: number }>(sql`
      SELECT count(*)::int AS total FROM rule_nodes n WHERE ${scopeFilter(scope, project)}`);
    if (count.total >= 256) throw new RuleProblem('TOO_MANY_RULES');
    const [created] = await tx.execute(sql`INSERT INTO rule_nodes(id,owner_id,project_id,repository,kind,task_id)
      VALUES(${id},${owner},${project.id},${project.repository},'addition',${taskId})
      ON CONFLICT DO NOTHING RETURNING 1`);
    if (!created) throw new RuleProblem('RULE_CHANGED');
  }
  const [previous] = await tx.execute<RuleRevision>(sql`
    SELECT ${fields} FROM rule_nodes n JOIN rule_revisions v ON v.node_id=n.id AND v.owner_id=n.owner_id
      ${joinBody}
    WHERE ${scopeFilter(scope, project)} AND n.id=${id}::uuid AND n.kind='addition'
      AND n.task_id IS NOT DISTINCT FROM ${taskId}::text
    ORDER BY v.revision DESC LIMIT 1 FOR UPDATE OF n`);
  if (change.id && !previous) throw new RuleProblem('RULE_NOT_FOUND', 404);
  if ((previous?.revision ?? 0) !== change.revision) throw new RuleProblem('RULE_CHANGED');
  if (change.action === 'publish' && previous?.state !== 'draft') throw new RuleProblem('RULE_CHANGED');
  if (change.action === 'retire' && previous?.state === 'retired') throw new RuleProblem('RULE_CHANGED');

  const { title, paths, text, condition } = change.action === 'save' ? change : previous;
  if (!condition?.trim() || condition.length > 1000) throw new RuleProblem('INVALID_RULE_CONDITION', 422);
  for (const value of [title, condition, text, change.rationale, ...paths]) {
    const issue = ruleTextIssue(value);
    if (issue) throw new RuleProblem(issue, 422);
  }
  const digest = ruleHash(text);
  const state = change.action === 'save' ? 'draft' : change.action === 'publish' ? 'published' : 'retired';
  const revision = change.revision + 1;
  await tx.execute(sql`INSERT INTO rule_bodies(owner_id,digest,body)
    VALUES(${owner},${digest},${text}) ON CONFLICT DO NOTHING`);
  const [written] = await tx.execute(sql`INSERT INTO rule_revisions(
      owner_id,node_id,revision,title,state,digest,paths,rationale,applicability)
    SELECT ${owner},${id}::uuid,${revision},${title},${state},${digest},
      ${JSON.stringify([...new Set(paths)].sort())}::jsonb,${change.rationale},${condition.trim()}
    FROM rule_bodies WHERE owner_id=${owner} AND digest=${digest} AND body=${text}
    ON CONFLICT DO NOTHING RETURNING 1`);
  if (!written) throw new RuleProblem('RULE_CHANGED');
  return { ok: true, id, revision };
}
