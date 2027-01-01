import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { LifecycleTx } from '../session-writer-lock';
import { saveTaskGrouping } from '../task-grouping';
import { draftId, ruleHash, ruleTextIssue, validFile } from './guard.mjs';
import type { RuleChange, RuleChangeResult, RuleHistory, RuleRevision } from './library-contract';
import { defaultChangeScope, globalScope, validChangeScope } from './library-contract';
import { projectTasks, ruleScope, RuleProblem, scopedProject, storedProject, type RuleScope, type ScopedProject } from './library-scope';
import { presentRevision, type Snapshot } from './resolve-library';

function scopeFilter(scope: RuleScope, project: ScopedProject) {
  const tasks = scope.ancestry;
  return sql`n.kind='addition' AND n.owner_id=${scope.owner} AND n.project_id IS NOT DISTINCT FROM ${storedProject(project.id)}::text AND n.repository=${project.repository}
    AND (n.task_id IS NULL OR n.task_id IN (
      SELECT jsonb_array_elements_text(${JSON.stringify(tasks)}::jsonb)))`;
}

// An owner has one versioned prompt per project. A namespaced UUIDv8
// makes concurrent creation collide on the existing node primary key.
// Titles are editable user input and cannot establish prompt identity.
function promptId(owner: string, project: ScopedProject) {
  const hex = ruleHash(JSON.stringify(['project-prompt-v1', owner, project.id, project.repository]));
  return [hex.slice(0,8), hex.slice(8,12), '8'+hex.slice(13,16), '8'+hex.slice(17,20), hex.slice(20,32)].join('-');
}
// The operator and the former "copy source" button generated titles in
// revision one. Match that original import, never a filename alone. An
// unchanged title can survive publication or an edit to the action.
const firstImport = sql`SELECT 1 FROM rule_revisions original
  WHERE original.owner_id=v.owner_id AND original.node_id=v.node_id
    AND original.revision=1 AND original.state='draft' AND (
      (original.citation IS NOT NULL AND original.rationale='Imported from a reviewed repository source.'
        AND original.title=right(original.citation->>'path',100))
      OR (substr(v.node_id::text,15,1)='8'
        AND original.rationale ~ '^Review imported (checkout|local|copilot|workspace) file .+[.]$'
        AND original.title LIKE split_part(original.rationale,' ',3)||' · %')
    )`;
// Migration 066 either created the first draft or repaired an earlier one
// in revision two. Only first drafts received a numeric suffix on collision.
const folderLabel = sql`'Instructions for '||right(regexp_replace(converted.citation->>'path','/[^/]+$',''),35)`;
const convertedFolder = sql`SELECT 1 FROM rule_revisions converted
  WHERE converted.owner_id=v.owner_id AND converted.node_id=v.node_id AND converted.title=v.title
    AND converted.revision<=v.revision AND converted.state='draft' AND (
      (converted.revision=1 AND converted.rationale='Review the imported Markdown instructions.')
      OR (converted.revision=2 AND converted.rationale='Set an explicit condition for the imported instructions.'))
    AND (converted.title=${folderLabel}
      OR (converted.revision=1 AND regexp_replace(converted.title,' [(]([2-9]|[1-9][0-9]+)[)]$','')=${folderLabel})
      OR (converted.citation IS NULL AND EXISTS (${firstImport})))`;
export const visibleTitle = sql`CASE
  WHEN (v.title ~* '^(checkout|local|copilot|workspace) · |[.]md$'
      AND EXISTS (${firstImport} AND original.title=v.title))
    OR (v.title ~* '^Instructions for (.*/)?[.]git' AND EXISTS (${convertedFolder}))
    THEN CASE WHEN v.title LIKE '%/instructions/copilot.instructions.md' THEN 'Code assistant instructions'
      WHEN v.title LIKE '%/copilot-instructions.md' THEN 'Project assistant instructions'
      WHEN v.paths<>'[]'::jsonb THEN 'Instructions for selected files'
      ELSE 'Project instructions' END || coalesce(substring(v.title FROM ' [(][1-9][0-9]*[)]$'),'')
  ELSE v.title END`;

// Before import placeholders were corrected, publishing directly could
// copy one into revision two. Never rewrite an owner's later condition.
export const visibleCondition = sql`CASE WHEN v.revision IN (1,2)
  AND (v.revision=1 OR v.state='published') AND v.applicability IN (
    'When working in the repository scope of this Git mirror.', 'When in the repository.',
    'When working in this repository.')
  AND ((v.revision=1 AND v.state='draft' AND v.citation IS NOT NULL)
    OR EXISTS (${firstImport} AND original.applicability=v.applicability))
  THEN CASE WHEN v.paths<>'[]'::jsonb THEN 'When the task changes files matching the listed paths.'
    ELSE 'When working on this project.' END
  ELSE v.applicability END`;
const fields = sql`n.id, n.kind, n.task_id AS "taskId", v.title, v.revision, v.state,
  v.applicability AS condition, v.change_scope AS "changeScope", v.digest, b.body AS text, n.project_id IS NULL AS global,
  CASE WHEN v.revision=1 AND v.state='draft' AND (
      (v.citation IS NOT NULL AND v.rationale='Imported from a reviewed repository source.')
      OR (substr(n.id::text,15,1)='8' AND v.rationale ~ '^Review imported (checkout|local|copilot|workspace) file .+([.]| against base commit [0-9a-f]{40,64}[.])$')
    ) THEN 'Review the imported Markdown instructions.' ELSE v.rationale END AS rationale,
  v.paths, v.created_at AS "createdAt"`;
const joinBody = sql`JOIN rule_bodies b ON b.owner_id=v.owner_id AND b.digest=v.digest`;
type StoredRevision = RuleRevision & { cited: boolean; shownTitle: string; shownCondition: string };
const readFields = sql`${fields}, v.citation IS NOT NULL AS cited,
  ${visibleTitle} AS "shownTitle", ${visibleCondition} AS "shownCondition"`;

type EarlierFile = {id:string; title:string; rationale:string; digest:string; lines:number};

// Pre-065 imports stored provenance in revision one. Never trust an editable
// title or note alone. The import ID binds the exact path, body and owner.
async function earlierImport(tx: LifecycleTx, owner: string, project: ScopedProject, id: string) {
  if (!project.repository.startsWith('git:') || id[14]!=='8') return null;
  const rows=await tx.execute<EarlierFile>(sql`
    SELECT n.id,v.title,v.rationale,v.digest,
      length(b.body)-length(replace(b.body,chr(10),''))+
        CASE WHEN right(b.body,1)=chr(10) THEN 0 ELSE 1 END AS lines
    FROM rule_nodes n JOIN rule_revisions v ON n.id=v.node_id AND n.owner_id=v.owner_id AND v.revision=1
      ${joinBody}
    WHERE n.owner_id=${owner} AND n.project_id=${project.id} AND n.repository=${project.repository}
      AND n.task_id IS NULL AND n.kind='addition' AND substr(n.id::text,15,1)='8'
      AND v.state='draft' AND v.citation IS NULL AND v.rationale LIKE 'Review imported %'
      AND encode(sha256(convert_to(b.body,'UTF8')),'hex')=v.digest
      AND n.id=${id}::uuid `);
  for (const row of rows) {
    const match=/^Review imported (checkout|local|copilot) file (.+) against base commit ([0-9a-f]{40}(?:[0-9a-f]{24})?)\.$/.exec(row.rationale);
    if (!match) continue;
    const [,origin,path,parentCommit]=match;
    if (!validFile(path) || ruleTextIssue(path) || row.title!==origin+' · '+path.slice(-80).replace(/^[\uDC00-\uDFFF]/,'')) continue;
    if (origin==='copilot' ? !['.github/copilot-instructions.md','.github/instructions/copilot.instructions.md'].includes(path)
      : !/(^|\/)agents?\.md$/i.test(path)) continue;
    const citation={repository:project.repository,path,digest:row.digest,lines:row.lines,workspace:true,
      parentCommit,importOrigin:origin};
    if (draftId(owner,project.id,citation)===row.id) return citation;
  }
  return null;
}

// Keep citations and stored labels private. Older imports have no citation,
// so verify their deterministic ID before previewing or copying a revision.
async function visibleRevision(tx: LifecycleTx, owner: string, project: ScopedProject,
  { cited, shownTitle, shownCondition, ...revision }: StoredRevision): Promise<RuleRevision> {
  if (revision.taskId || revision.global || (shownTitle===revision.title && shownCondition===revision.condition)) return revision;
  if (!cited && !await earlierImport(tx,owner,project,revision.id)) return revision;
  return presentRevision(revision,{title:shownTitle,condition:shownCondition});
}

export async function ruleHistory(tx: LifecycleTx, scope: RuleScope, projectId: string, id: string,
  before?: number, limit = 64): Promise<RuleHistory> {
  const project = scopedProject(scope, projectId);
  // A revision cursor stays stable when another writer adds a draft. Read
  // the latest number under the same scope to detect stale later pages.
  const rows = await tx.execute<StoredRevision & { latest: number }>(sql`
    SELECT ${readFields}, h.latest FROM rule_nodes n
      CROSS JOIN LATERAL (SELECT revision AS latest FROM rule_revisions
        WHERE node_id=n.id AND owner_id=n.owner_id ORDER BY revision DESC LIMIT 1) h
      JOIN rule_revisions v ON v.node_id=n.id AND v.owner_id=n.owner_id ${joinBody}
    WHERE ${scopeFilter(scope, project)} AND n.id=${id}::uuid
      ${before === undefined ? sql`` : sql`AND v.revision < ${before}`}
    ORDER BY v.revision DESC LIMIT ${limit + 1}`);
  if (!rows.length) throw new RuleProblem('RULE_NOT_FOUND', 404);
  const prompt = promptId(scope.owner, project);
  const revisions = await Promise.all(rows.slice(0, limit).map(({ latest, ...revision }) =>
    visibleRevision(tx,scope.owner,project,revision.id === prompt ? {...revision, projectPrompt:true} : revision)));
  return { revisions, latest: rows[0].latest, next: rows.length > limit ? String(rows[limit - 1].revision) : null };
}

const ruleLimit = 256;

export async function snapshots(tx: LifecycleTx, scope: RuleScope, projectId: string, delivery = false): Promise<Snapshot[]> {
  const project = scopedProject(scope, projectId);
  // Migration 066 could add a full batch of inactive drafts alongside an
  // existing project library. Only the owner editor needs the extra space.
  const capacity = delivery || projectId === globalScope ? ruleLimit : 2 * ruleLimit;
  // Read the heads plus any publications behind newer drafts. Retirements
  // stop earlier publications without pulling old bodies into the editor.
  const rowLimit = delivery ? ruleLimit : capacity + ruleLimit;
  const rows = await tx.execute<StoredRevision>(sql`
    SELECT ${readFields} FROM rule_nodes n
      JOIN LATERAL (
        SELECT r.*, row_number() OVER (ORDER BY revision DESC) AS latest,
          count(*) FILTER (WHERE state<>'draft') OVER (ORDER BY revision DESC) AS decisions
        FROM rule_revisions r WHERE r.node_id=n.id AND r.owner_id=n.owner_id
      ) v ON (v.latest=1 OR (v.state='published' AND v.decisions=1))
      ${joinBody}
    WHERE ${scopeFilter(scope, project)}
      ${delivery ? sql`AND v.state='published'` : sql``}
    ORDER BY n.id,v.revision DESC LIMIT ${rowLimit + 1}`);
  if (rows.length > rowLimit || rows.filter(r=>r.state==='published').length > ruleLimit) {
    throw new RuleProblem('TOO_MANY_RULES');
  }
  const result = new Map<string, Snapshot>();
  const prompt = promptId(scope.owner, project);
  for (const stored of rows) {
    const row = await visibleRevision(tx,scope.owner,project,stored);
    if (row.id === prompt) row.projectPrompt = true;
    const node = result.get(row.id) ?? { latest: row, active: null };
    if (row.state === 'published') node.active = row;
    result.set(row.id, node);
  }
  if (result.size > capacity) throw new RuleProblem('TOO_MANY_RULES');
  return [...result.values()];
}

async function changeBinding(tx: LifecycleTx, scope: RuleScope, project: ScopedProject, bind: boolean) {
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

// Compare the effective instruction, including restrictions. Renaming the
// same action or rearranging filters must not create a second draft.
function instructionKey(rule: RuleRevision) {
  return JSON.stringify([rule.condition.trim(), rule.digest, rule.changeScope, [...new Set(rule.paths)].sort()]);
}

async function copyRules(tx: LifecycleTx, scope: RuleScope, change: Extract<RuleChange,{action:'copy'}>): Promise<RuleChangeResult> {
  const {projectId, destinationProjectId, rules} = change;
  if (destinationProjectId === projectId || destinationProjectId === globalScope) {
    throw new RuleProblem('INVALID_RULES_QUERY', 400);
  }
  const source = scopedProject(scope, projectId);
  if (scope.taskId && !source.taskLinked) throw new RuleProblem('RULE_PROJECT_NOT_FOUND', 404);
  // Resolve the destination from the account library, never the source
  // task's launch policy. This operation cannot create a task binding.
  const library = scope.taskId ? await ruleScope(tx,scope.owner,null,false) : scope;
  const destination = scopedProject(library, destinationProjectId);
  if ([source,destination].some(p=>p.repository.startsWith('maintenance:'))) {
    throw new RuleProblem('RULE_PROJECT_NOT_FOUND',404);
  }
  // Use the same task boundaries as the project-wide activity table.
  const allowed = scope.taskId || projectId === globalScope ? scope : {
    ...scope, ancestry:(await projectTasks(tx,scope.owner,projectId)).map(t=>t.id),
  };
  const rows = await tx.execute<StoredRevision>(sql`
    SELECT ${readFields} FROM rule_nodes n
      JOIN LATERAL (SELECT * FROM rule_revisions WHERE owner_id=n.owner_id AND node_id=n.id
        AND state<>'draft' ORDER BY revision DESC LIMIT 1) v ON v.state='published'
      ${joinBody}
    WHERE ${scopeFilter(allowed,source)} AND n.id IN
      (SELECT jsonb_array_elements_text(${JSON.stringify(rules.map(r=>r.id))}::jsonb)::uuid)`);
  if (rows.length !== rules.length) throw new RuleProblem('RULE_NOT_FOUND',404);
  // SQL membership has no order. The first reviewed equivalent rule supplies the summary.
  const byId = new Map(rows.map(row=>[row.id,row]));
  const selected = rules.map(({id,revision})=>{
    const row = byId.get(id);
    if (!row || row.revision!==revision) throw new RuleProblem('RULE_CHANGED');
    return row;
  });
  if (!change.acknowledgeTaskScope && selected.some(row=>row.taskId)) {
    throw new RuleProblem('TASK_SCOPE_REQUIRED',400);
  }
  const drafts = new Set<string>(), published = new Set<string>();
  for (const {latest,active} of await snapshots(tx,library,destinationProjectId)) {
    if (latest.state === 'draft') drafts.add(instructionKey(latest));
    if (active) published.add(instructionKey(active));
  }
  let copied = 0, matchedDraft = false;
  for (const stored of selected) {
    const row = await visibleRevision(tx,scope.owner,source,stored);
    if (ruleHash(row.text)!==row.digest || row.paths.length>16 || !row.paths.every(p=>validFile(p,true))) {
      throw new RuleProblem('INVALID_RULES_QUERY',422);
    }
    const key = instructionKey(row);
    if (drafts.has(key)) {
      matchedDraft = true;
      continue;
    }
    if (published.has(key)) continue;
    // A copy has its own identity and history. Use the normal save path
    // so the whole batch rolls back on content, capacity or write errors.
    await changeRules(tx,library,{action:'save',projectId:destinationProjectId,taskId:null,
      id:null,revision:0,title:row.title,condition:row.condition,text:row.text,
      paths:row.paths,changeScope:row.changeScope,rationale:'Copied a published rule for review.'});
    drafts.add(key);
    copied++;
  }
  // The sidebar includes eligible task publications and only project-wide
  // drafts. Re-read its counts in this transaction even for an all-skip retry.
  const counts = scopedProject(await ruleScope(tx,scope.owner,null),destinationProjectId);
  return {ok:true,id:null,revision:null,copied,skipped:rules.length-copied,
    destinationCounts:{published:counts.published,drafts:counts.drafts},
    ...(!copied && !matchedDraft ? {publishedOnly:true} : {})};
}

export async function changeRules(tx: LifecycleTx, scope: RuleScope, change: RuleChange): Promise<RuleChangeResult> {
  const { owner, taskId } = scope;
  if (scope.taskId !== change.taskId) throw new RuleProblem('RULE_SCOPE_CHANGED');
  if (change.projectId === globalScope && (taskId !== null ||
      (change.action === 'save' && change.projectPrompt))) throw new RuleProblem('INVALID_RULES_QUERY',400);
  if (change.action === 'copy') return copyRules(tx,scope,change);
  if (change.action === 'setGrouping') {
    if (change.projectId !== globalScope || taskId !== null) throw new RuleProblem('INVALID_RULES_QUERY',400);
    if (!await saveTaskGrouping(tx,owner,change)) throw new RuleProblem('RULE_CHANGED');
    return {ok:true,id:null,revision:null};
  }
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
      (isPrompt && (taskId !== null || change.paths.length)))) {
    throw new RuleProblem('INVALID_RULES_QUERY', 400);
  }
  if (change.id === null) {
    if (change.revision !== 0 || change.action !== 'save') throw new RuleProblem('RULE_CHANGED');
    const [count] = await tx.execute<{ total: number }>(sql`
      SELECT count(*)::int AS total FROM rule_nodes n WHERE ${scopeFilter(scope, project)}`);
    if (count.total >= ruleLimit) throw new RuleProblem('TOO_MANY_RULES');
    const [created] = await tx.execute(sql`INSERT INTO rule_nodes(id,owner_id,project_id,repository,kind,task_id)
      VALUES(${id},${owner},${storedProject(project.id)},${project.repository},'addition',${taskId})
      ON CONFLICT DO NOTHING RETURNING 1`);
    if (!created) throw new RuleProblem('RULE_CHANGED');
  }
  const [previous] = await tx.execute<StoredRevision & {citation: Record<string, unknown> | null}>(sql`
    SELECT ${readFields}, v.citation FROM rule_nodes n JOIN rule_revisions v ON v.node_id=n.id AND v.owner_id=n.owner_id
      ${joinBody}
    WHERE ${scopeFilter(scope, project)} AND n.id=${id}::uuid
      AND n.task_id IS NOT DISTINCT FROM ${taskId}::text
    ORDER BY v.revision DESC LIMIT 1 FOR UPDATE OF n`);
  if (change.id && !previous) throw new RuleProblem('RULE_NOT_FOUND', 404);
  if ((previous?.revision ?? 0) !== change.revision) throw new RuleProblem('RULE_CHANGED');
  if (change.action === 'publish' && previous?.state !== 'draft') throw new RuleProblem('RULE_CHANGED');
  if (change.action === 'retire' && previous?.state === 'retired') throw new RuleProblem('RULE_CHANGED');
  if (change.action === 'publish') {
    // Replacing this node's publication does not consume a second slot.
    const [full] = await tx.execute(sql`SELECT 1 FROM rule_nodes n
      WHERE ${scopeFilter(scope, project)} AND n.id<>${id}::uuid
        AND (SELECT state FROM rule_revisions v WHERE v.node_id=n.id AND v.owner_id=n.owner_id
          AND state<>'draft' ORDER BY revision DESC LIMIT 1)='published'
      LIMIT 1 OFFSET ${ruleLimit - 1}`);
    if (full) throw new RuleProblem('TOO_MANY_RULES');
  }

  const citation = previous?.citation ?? (previous && !taskId ? await earlierImport(tx,owner,project,id) : null);
  const { title, paths, text, condition } = change.action === 'save' ? change :
    await visibleRevision(tx,owner,project,{...previous,cited:!!citation});
  const description = change.action === 'save' && change.changeScope !== undefined ? change.changeScope :
    previous?.changeScope ?? defaultChangeScope(project.id === globalScope, taskId, paths);
  if (!validChangeScope(description)) throw new RuleProblem('INVALID_RULES_QUERY', 400);
  const changeScope = description.trim();
  if (!condition?.trim() || condition.length > 1000) throw new RuleProblem('INVALID_RULE_CONDITION', 422);
  for (const value of [title, condition, changeScope, text, change.rationale, ...paths]) {
    const issue = ruleTextIssue(value);
    if (issue) throw new RuleProblem(issue, 422);
  }
  const digest = ruleHash(text);
  const state = change.action === 'save' ? 'draft' : change.action === 'publish' ? 'published' : 'retired';
  const revision = change.revision + 1;
  await tx.execute(sql`INSERT INTO rule_bodies(owner_id,digest,body)
    VALUES(${owner},${digest},${text}) ON CONFLICT DO NOTHING`);
  const [written] = await tx.execute(sql`INSERT INTO rule_revisions(
      owner_id,node_id,revision,title,state,digest,paths,rationale,applicability,change_scope,citation)
    SELECT ${owner},${id}::uuid,${revision},${title},${state},${digest},
      ${JSON.stringify([...new Set(paths)].sort())}::jsonb,${change.rationale},${condition.trim()},${changeScope},
      ${citation ? JSON.stringify(citation) : null}::jsonb
    FROM rule_bodies WHERE owner_id=${owner} AND digest=${digest} AND body=${text}
    ON CONFLICT DO NOTHING RETURNING 1`);
  if (!written) throw new RuleProblem('RULE_CHANGED');
  return { ok: true, id, revision };
}
