import { sql } from 'drizzle-orm';
import type { LifecycleTx } from '../session-writer-lock';
import { appliedTasks, assessments, decisionKey, decisionScope } from './decisions';
import { exportMarkdown, type ExportRow } from './export';
import type { RuleAccess, RuleAccessPage, RuleActivity, RuleEntry, RuleUsage } from './library-contract';
import { globalScope, type RuleSessions, type SessionRuleEvent, type SessionPage, type RuleCheckState } from './library-contract';
import { permittedTaskLineages, projectTasks, RuleProblem, scopedProject, storedProject, type RuleScope } from './library-scope';
import { snapshots, visibleCondition, visibleTitle } from './library-store';

// Show only the first prose sentence of the action in the table. Keep
// subsequent instructions in Properties and the full Markdown export.
function actionPreview(text:string) {
  const excerpt = Array.from(text.slice(0,4096)).slice(0,2048).join('');
  const prose = excerpt.replace(/^\s*```[^\n]*\n[\s\S]*?^\s*```\s*$/gm,'')
    .split(/\r?\n/).map(line=>line.trim()).filter(line=>line && !/^#{1,6}\s|^[-=]{3,}$|^<!--/.test(line))
    .map(line=>line.replace(/^([-*+] |\d+[.)] |> )/,'')).join(' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g,'$1').replace(/<\/?(?:strong|em|br|span|code|i|b)\b[^>]*>/gi,' ')
    .replace(/\*\*|__|`/g,'').replace(/\s+/g,' ').replace(/ +([.,!?])/g,'$1').trim();
  if (!prose) return '';
  return firstSentence(prose);
}

// Preserve authored summaries. Legacy generated labels have no summary.
export function ruleSummary(title:string, text:string, preview?:string) {
  const name = title.trim();
  const imported = /^(shared|checkout|local|copilot|workspace) · .+\.md$/i.test(name);
  const generic = /^(?:project prompt|prompt|guide|project instructions|instructions for selected files|(?:code|project) assistant instructions)(?: \(\d+\))?$/i;
  if (name && !imported && !generic.test(name)) return name;
  return (preview ?? actionPreview(text)) || (!imported && name) || 'Project instructions';
}

function firstSentence(prose:string) {
  // Keep domain names, version numbers and abbreviations in the sentence.
  const first = prose.match(/^.*?(?:(?<!\be\.g|\bi\.e|\bvs)[.!?](?=\s|$)|[。！？])/iu)?.[0] ?? prose;
  if (Array.from(first).length>180) {
    const start=Array.from(first).slice(0,177).join('');
    const boundary=start.lastIndexOf(' ');
    return (boundary>90 ? start.slice(0,boundary) : start)+'…';
  }
  return /[.!?。！？]$/u.test(first) ? first : first+'.';
}

type Request = {
  project_id:string; task_id?:string;
} & ({activity:'summary';offset?:number;limit?:number;defaults?:'1';sort?:'reads'|'useful'|'recent'|'applies'|'cost'}
  | {activity:'history';rule_id:string;before?:string}
  | {activity:'export';rule_id?:string;revision?:number;defaults?:'1'});
const historySize = 20;
const sessionPageSize = 50;

// Reuse the current owner, nearest project and policy boundaries. Historical
// IDs cannot resurrect a detached task or disclose a moved session's title.
export async function ruleActivity(tx:LifecycleTx, scope:RuleScope, query:Request):
  Promise<RuleActivity | RuleAccessPage | ReturnType<typeof exportMarkdown>> {
  const {owner,taskId} = scope;
  const project = scopedProject(scope,query.project_id);
  const projectId = project.id;
  if (taskId && !project.taskLinked) throw new RuleProblem('RULE_PROJECT_NOT_FOUND',404);
  const tasks = taskId ? [taskId] :
    (await projectTasks(tx,owner,projectId)).map(t=>t.id);
  const nodes = taskId ? scope.ancestry : query.activity!=='history' && query.defaults ? [] : tasks;
  const eligible = sql`WITH permitted AS (
      SELECT t.id,t.title FROM tasks t WHERE t.owner_user_id=${owner}
        AND t.id IN (SELECT jsonb_array_elements_text(${JSON.stringify(tasks)}::jsonb))
    ), nodes AS (
      SELECT n.id,n.task_id,t.title AS task_title FROM rule_nodes n
        LEFT JOIN tasks t ON t.id=n.task_id AND t.owner_user_id=n.owner_id
      WHERE n.owner_id=${owner} AND n.project_id IS NOT DISTINCT FROM ${storedProject(projectId)}::text AND n.repository=${project.repository}
        AND n.kind='addition'
        AND (n.task_id IS NULL OR (t.id IS NOT NULL AND n.task_id IN
          (SELECT jsonb_array_elements_text(${JSON.stringify(nodes)}::jsonb))))
        ${'rule_id' in query && query.rule_id ? sql`AND n.id=${query.rule_id}::uuid` : sql``}
    )`;
  // Never count manifest refreshes as accesses. An apply/skip is an agent
  // decision, separate from a later, acknowledged text read. Only the
  // original revision supplies trigger, byte cost and configured paths.
  const evidence = sql`${eligible}, reports AS (
      SELECT d.node_id,d.revision,d.task_id,d.decided_by AS session_id,d.decided_at AS at,
        CASE WHEN d.applies THEN 'apply' ELSE 'skip' END AS action,
        false AS exception,NULL::text AS feedback,NULL::text AS evidence,encode(sha256(convert_to('history:'||d.scope_hash,'UTF8')),'hex') AS tie
      FROM rule_task_decisions d JOIN nodes n ON n.id=d.node_id
      WHERE d.owner_id=${owner}
      UNION ALL
      SELECT n.id,v.revision,d.task_id,d.session_id,r.received_at,r.method,
        entry->>4 IS NOT NULL,f.feedback,null,r.event_id
      FROM rule_deliveries d JOIN context_retrievals r ON r.owner_id=d.owner_id AND r.session_id=d.session_id
        AND r.task_id=d.task_id AND r.rule_digest=d.digest AND r.rules_included
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(d.manifest->'revisions')='array'
        THEN d.manifest->'revisions' ELSE '[]'::jsonb END) entry
      JOIN nodes n ON n.id::text=entry->>0
      JOIN rule_revisions v ON v.owner_id=d.owner_id AND v.node_id=n.id AND v.revision::text=entry->>1
      LEFT JOIN context_rule_feedback f ON f.event_id=r.event_id AND f.rule_key=entry->>5
      WHERE d.owner_id=${owner} AND d.project_id IS NOT DISTINCT FROM ${storedProject(projectId)}::text AND d.manifest->>'status'='ready'
        AND r.received_at IS NOT NULL AND entry->>3='apply' AND entry->>2 IN ('project','task','path')
      UNION ALL
      SELECT c.node_id,c.revision,c.task_id,c.session_id,c.checked_at,
        CASE WHEN d.applies THEN 'checked_apply' ELSE 'checked_skip' END,
        false,null,c.evidence,encode(sha256(convert_to('check:'||c.scope_hash||':'||c.session_id,'UTF8')),'hex')
      FROM rule_condition_checks c JOIN rule_task_decisions d USING(owner_id,task_id,node_id,revision,scope_hash)
      JOIN nodes n ON n.id=c.node_id WHERE c.owner_id=${owner}
      UNION ALL
      SELECT n.id,d.revision,r.task_id,r.session_id,a.reported_at,
        CASE WHEN a.applied THEN 'applied' ELSE 'not_applied' END,
        false,null,a.evidence,encode(sha256(convert_to('report:'||a.event_id||':'||a.rule_key,'UTF8')),'hex')
      FROM context_retrievals r JOIN rule_application_reports a ON a.event_id=r.event_id
      JOIN rule_task_decisions d ON d.owner_id=r.owner_id AND d.task_id=r.task_id AND d.scope_hash=a.rule_key
      JOIN nodes n ON n.id=d.node_id WHERE r.owner_id=${owner} AND r.rules_included AND r.received_at IS NOT NULL
    ), activity AS (
      SELECT a.*,p.title AS task_title,s.title AS session_title,${visibleCondition} AS applicability,v.paths,
        CASE WHEN a.action IN ('hook','read') THEN octet_length(b.body) ELSE 0 END AS bytes,
        row_number() OVER (PARTITION BY a.node_id,a.task_id,a.session_id,v.digest,
          (a.action IN ('hook','read')) ORDER BY a.at,a.tie) AS occurrence
      FROM reports a JOIN permitted p ON p.id=a.task_id
      JOIN rule_revisions v ON v.node_id=a.node_id AND v.revision=a.revision AND v.owner_id=${owner}
        AND v.state='published'
      JOIN rule_bodies b ON b.owner_id=v.owner_id AND b.digest=v.digest
      LEFT JOIN sessions s ON s.id=a.session_id AND s.owner_user_id=${owner} AND s.task_id=a.task_id
        AND NOT s.archived AND s.class<>'group' AND s.mode<>'locked'
      WHERE a.session_id IS NULL OR s.id IS NOT NULL
    )`;
  if (query.activity==='history') {
    const [at,tie] = query.before?.split('|') ?? [];
    const rows = await tx.execute<RuleAccess & {cursor:string}>(sql`${evidence}
      SELECT at,action,evidence,revision,applicability AS condition,paths,task_id AS "taskId",task_title AS "taskTitle",
        session_id AS "sessionId",session_title AS "sessionTitle",exception,feedback,bytes,
        to_char(at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')||'|'||tie AS cursor
      FROM activity ${query.before ? sql`WHERE (at,tie)<(${at}::timestamptz,${tie})` : sql``}
      ORDER BY at DESC,tie DESC LIMIT ${historySize+1}`);
    return {projectId,taskId,id:query.rule_id,items:rows.slice(0,historySize).map(({cursor:_,...r})=>r),
      next:rows.length>historySize ? rows[historySize-1].cursor : null};
  }
  const published = sql`FROM nodes n
    JOIN LATERAL (SELECT * FROM rule_revisions WHERE node_id=n.id AND owner_id=${owner}
      AND state<>'draft' ORDER BY revision DESC LIMIT 1) v ON v.state='published'
    JOIN rule_bodies b ON b.owner_id=v.owner_id AND b.digest=v.digest`;
  // Do not paginate the export or expose session names in summary pages.
  // Independent reports for one task/session pair count only once.
  const pairs = sql`action='applied' AND session_id IS NOT NULL`;
  if (query.activity==='export') {
    const rows = await tx.execute<ExportRow>(sql`${evidence}, triggered AS (
        SELECT node_id,count(*)::int AS applies FROM activity WHERE action='apply' GROUP BY node_id
      ), applications AS (
        SELECT node_id,jsonb_agg(jsonb_build_object('taskId',task_id,'taskTitle',task_title,
          'sessionId',session_id,'sessionTitle',session_title) ORDER BY task_id,session_id) AS pairs
        FROM (SELECT DISTINCT node_id,task_id,session_id,task_title,session_title FROM activity WHERE ${pairs}) a
        GROUP BY node_id
      )
      SELECT n.id,v.revision,${visibleTitle} AS title,b.body AS text,${visibleCondition} AS condition,v.change_scope AS "changeScope",v.paths,
        n.task_id AS "taskId",n.task_title AS "taskTitle",coalesce(t.applies,0) AS applies,
        coalesce(a.pairs,'[]'::jsonb) AS pairs
      ${published}
      LEFT JOIN triggered t ON t.node_id=n.id LEFT JOIN applications a ON a.node_id=n.id
      ORDER BY n.task_id NULLS FIRST,title,n.id`);
    if (query.rule_id && !rows.length) throw new RuleProblem('RULE_NOT_FOUND',404);
    if (query.revision && rows[0]?.revision!==query.revision) throw new RuleProblem('RULE_CHANGED');
    return exportMarkdown({projectId,name:project.name,taskId,defaults:!!query.defaults,ruleId:query.rule_id},
      rows.map(row=>({...row,summary:ruleSummary(row.title,row.text)})));
  }
  const offset = query.offset ?? 0, pageSize = query.limit ?? 50;
  const order = {reads:sql`reads DESC,applies DESC`,useful:sql`useful DESC,unhelpful ASC`,recent:sql`a.last_at DESC NULLS LAST`,
    applies:sql`applies DESC,reads DESC`,cost:sql`"repeatedBytes" DESC,bytes DESC`};
  const rows = await tx.execute<Omit<RuleUsage,'summary'> & {excerpt:string; total:number}>(sql`${evidence},
    totals AS (
      SELECT node_id,count(*) FILTER (WHERE action='apply')::int AS applies,
        count(*) FILTER (WHERE action='skip')::int AS skipped,
        count(*) FILTER (WHERE action IN ('checked_apply','checked_skip'))::int AS checked,
        count(*) FILTER (WHERE action='applied')::int AS reported,
        count(DISTINCT (task_id,session_id)) FILTER (WHERE ${pairs})::int AS applied_pairs,
        count(*) FILTER (WHERE action='not_applied')::int AS withheld,
        count(DISTINCT task_id) FILTER (WHERE action='apply')::int AS tasks,
        count(*) FILTER (WHERE action IN ('hook','read'))::int AS reads,
        count(*) FILTER (WHERE feedback='useful')::int AS useful,
        count(*) FILTER (WHERE feedback='not_useful')::int AS unhelpful,
        sum(bytes)::float8 AS bytes,sum(bytes) FILTER (WHERE occurrence>1)::float8 AS repeated,
        max(at) AS last_at,(array_agg(action ORDER BY at DESC,tie DESC))[1] AS last_action
      FROM activity GROUP BY node_id
    )
    SELECT count(*) OVER()::int AS total,n.id,v.revision,${visibleTitle} AS title,left(b.body,2048) AS excerpt,
      ${visibleCondition} AS condition,v.change_scope AS "changeScope",v.paths,
      n.task_id AS "taskId",n.task_title AS "taskTitle",
      coalesce(a.applies,0) AS applies,coalesce(a.skipped,0) AS skipped,coalesce(a.tasks,0) AS tasks,
      coalesce(a.checked,0) AS checked,coalesce(a.reported,0) AS reported,coalesce(a.withheld,0) AS "notApplied",
      coalesce(a.applied_pairs,0) AS "appliedPairs",
      coalesce(a.reads,0) AS reads,coalesce(a.useful,0) AS useful,coalesce(a.unhelpful,0) AS unhelpful,
      coalesce(a.bytes,0) AS bytes,coalesce(a.repeated,0) AS "repeatedBytes",a.last_at AS "lastAt",
      a.last_action AS "lastAction"
    ${published}
    LEFT JOIN totals a ON a.node_id=n.id
    ORDER BY ${order[query.sort ?? 'reads']},a.last_at DESC NULLS LAST,title,n.id
    LIMIT ${pageSize} OFFSET ${offset}`);
  // A retirement can leave the selected page empty. Keep its real total
  // so the browser can return to the nearest available page.
  const total = rows[0]?.total ?? (offset ? (await tx.execute<{total:number}>(sql`
    ${eligible} SELECT count(*)::int AS total ${published}`))[0].total : 0);
  const decisions = new Map<string,RuleEntry['assessment']>();
  if (taskId && project.taskLinked && rows.length) {
    const entries:RuleEntry[] = (await snapshots(tx,scope,projectId,true))
      .map(item=>({...item,match:'inactive',matchedPath:null}));
    await assessments(tx,scope,project,entries,await decisionScope(tx,scope));
    for (const entry of entries) decisions.set(entry.latest.id,entry.assessment);
  }
  const rules = rows.map(({excerpt,total:_,...r}):RuleUsage=>{
    const decision=decisions.get(r.id);
    const action=actionPreview(excerpt);
    return {...r,summary:ruleSummary(r.title,excerpt,action),action:action || Array.from(excerpt).slice(0,180).join(''),...(decision && {
      decision:decision.applies===null?'pending':decision.applies?'apply':'skip',exceptions:decision.overrides.length,
    })};
  });
  return {projectId,taskId,rules,total,pageSize,next:offset+pageSize<total ? offset+pageSize : null};
}
type SessionRequest = {
  session_id:string; task_id:string; before?:string;
  scope?:'global'|'project'|'task'; project_id?:string; filter?:'checks'|'reads'|'reports'|'offers';
};

// Only list the owner's available sessions, never linked principals or a
// global administrator's other accounts. Resolve task policy again on open.
export async function ruleSessions(tx:LifecycleTx, owner:string, offset=0, search='', all=false):Promise<RuleSessions> {
  const applied = all ? null : Array.from(await appliedTasks(tx,owner), ([id,{applies,exceptions}])=>({id,applies,exceptions}));
  if (applied?.length===0) return {items:[],next:null};
  // Filter before pagination. Exceptions are precisely the sessions for
  // which the effective result differs from the shared task decision.
  const visibility = applied ? sql`JOIN jsonb_to_recordset(${JSON.stringify(applied)}::jsonb)
    a(id text,applies boolean,exceptions jsonb) ON a.id=t.id AND a.applies<>(a.exceptions ? s.id)` : sql``;
  const rows=await tx.execute<RuleSessions['items'][number]>(sql`
    WITH RECURSIVE candidates AS (
      SELECT s.id AS "sessionId",s.title AS "sessionTitle",t.id AS "taskId",t.title AS "taskTitle",
        greatest(s.last_message_at,t.updated_at) AS "lastAt"
      FROM sessions s JOIN tasks t ON t.id=s.task_id AND t.owner_user_id=s.owner_user_id
      ${visibility}
      WHERE s.owner_user_id=${owner} AND NOT s.archived AND s.mode<>'locked' AND s.class<>'group'
        AND strpos(lower(concat_ws(' ',s.title,t.title,s.id,t.id)),lower(${search}))>0
    ), ${permittedTaskLineages(owner,sql`AND id IN (SELECT "taskId" FROM candidates)`)}
    SELECT * FROM candidates WHERE "taskId" IN (SELECT target FROM lineage WHERE id=target)
    ORDER BY "lastAt" DESC NULLS LAST,"sessionId" LIMIT 31 OFFSET ${offset}`);
  return {items:rows.slice(0,30),next:rows.length>30?offset+30:null};
}

// A delivery is an offer. Only an acknowledged receipt proves inclusion,
// and only an explicit note by this writer counts as a check or a report.
export async function sessionActivity(tx:LifecycleTx, scope:RuleScope, query:SessionRequest):Promise<SessionPage> {
  const {owner, taskId}=scope;
  const session=query.session_id;
  const [binding]=await tx.execute<{sessionTitle:string; taskTitle:string}>(sql`
    SELECT s.title AS "sessionTitle",t.title AS "taskTitle" FROM sessions s
    JOIN tasks t ON t.id=s.task_id AND t.owner_user_id=s.owner_user_id
    WHERE s.id=${session} AND s.owner_user_id=${owner} AND s.task_id=${taskId}
      AND NOT s.archived AND s.mode<>'locked' AND s.class<>'group' FOR SHARE OF s,t`);
  if (!binding || !taskId || taskId!==query.task_id) throw new RuleProblem('SESSION_NOT_FOUND',404);
  const scopes=scope.projects.filter(p=>p.taskLinked);
  if (scope.global) scopes.push(scope.global);
  const projects=scopes.filter(p=>!query.project_id || query.project_id===p.id)
    .map(p=>({project:storedProject(p.id),repository:p.repository,name:p.name}));
  const [at,tie]=query.before?.split('|') ?? [];
  const filter={
    checks:sql`AND e.action IN ('checked_apply','checked_skip','apply','skip')`,
    reads:sql`AND e.action IN ('hook','read')`,
    reports:sql`AND e.action IN ('applied','not_applied')`,
    offers:sql`AND e.action NOT IN ('checked_apply','checked_skip','apply','skip','read','hook','applied','not_applied')`,
  };
  const base=sql`
    WITH nodes AS (
      SELECT n.id,n.project_id,n.task_id,p.name,
        CASE WHEN n.project_id IS NULL THEN 'global' WHEN n.task_id IS NULL THEN 'project' ELSE 'task' END AS scope
      FROM rule_nodes n JOIN jsonb_to_recordset(${JSON.stringify(projects)}::jsonb)
        p(project text,repository text,name text) ON p.project IS NOT DISTINCT FROM n.project_id AND p.repository=n.repository
      WHERE n.owner_id=${owner} AND n.kind='addition' AND (n.task_id IS NULL OR n.task_id IN
        (SELECT jsonb_array_elements_text(${JSON.stringify(scope.ancestry)}::jsonb)))
    ), manifests AS (
      SELECT n.id,v.revision,d.first_seen AS at,d.last_seen,d.digest,item->>5 AS key,item->>3 AS decision,
        item->>2 AS kind,item->>4 AS exception,d.manifest->>'status' AS status
      FROM rule_deliveries d CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(d.manifest->'revisions')='array' THEN d.manifest->'revisions' ELSE '[]' END) item
      JOIN nodes n ON n.id::text=item->>0 AND d.project_id IS NOT DISTINCT FROM n.project_id
      JOIN rule_revisions v ON v.node_id=n.id AND v.owner_id=d.owner_id AND v.revision::text=item->>1
      WHERE d.owner_id=${owner} AND d.task_id=${taskId} AND d.session_id=${session}
        AND item->>5 ~ '^[0-9a-f]{64}$'
    ), choices AS (
      SELECT d.*,c.evidence,c.checked_at FROM rule_task_decisions d JOIN nodes n ON n.id=d.node_id
      LEFT JOIN rule_condition_checks c ON c.owner_id=d.owner_id AND c.task_id=d.task_id
        AND c.node_id=d.node_id AND c.revision=d.revision AND c.scope_hash=d.scope_hash AND c.session_id=${session}
      WHERE d.owner_id=${owner} AND d.task_id=${taskId}
    ), offers AS (
      SELECT m.*,CASE WHEN status='blocked' THEN 'blocked'
        WHEN kind='miss' THEN 'excluded' WHEN kind='unresolved' THEN 'paths_required'
        WHEN decision='pending' THEN 'offered'
        WHEN exception IS NOT NULL THEN 'override_'||decision
        WHEN d.decided_by IS DISTINCT FROM ${session} THEN 'inherited_'||decision END AS action
      FROM manifests m LEFT JOIN choices d ON d.node_id=m.id AND d.revision=m.revision AND d.scope_hash=m.key
    ), reads AS (
      SELECT m.id,m.revision,m.key,m.exception IS NOT NULL AS exception,r.received_at AS at,r.event_id,r.method,
        f.feedback,a.applied,a.reported_at,a.evidence
      FROM manifests m JOIN context_retrievals r ON r.owner_id=${owner} AND r.session_id=${session}
        AND r.task_id=${taskId} AND r.rule_digest=m.digest AND r.rules_included AND r.received_at IS NOT NULL
      LEFT JOIN context_rule_feedback f ON f.event_id=r.event_id AND f.rule_key=m.key
      LEFT JOIN rule_application_reports a ON a.event_id=r.event_id AND a.rule_key=m.key
      WHERE m.status='ready' AND m.kind IN ('project','task','path') AND m.decision='apply'
    )`;
  const rows=await tx.execute<SessionRuleEvent & {cursor:string}>(sql`${base}, events AS (
      SELECT id,revision,min(at) AS at,key||coalesce(exception,'') AS ref,action,exception IS NOT NULL AS exception,
        NULL::text AS evidence,NULL::text AS feedback
      FROM offers WHERE action IS NOT NULL GROUP BY id,revision,key,action,exception
      UNION ALL
      SELECT node_id,revision,decided_at,scope_hash,CASE WHEN applies THEN 'apply' ELSE 'skip' END,false,null,null
        FROM choices WHERE decided_by=${session} AND checked_at IS NULL
      UNION ALL
      SELECT node_id,revision,checked_at,scope_hash,CASE WHEN applies THEN 'checked_apply' ELSE 'checked_skip' END,
        false,evidence,null FROM choices WHERE checked_at IS NOT NULL
      UNION ALL
      SELECT id,revision,at,event_id,method,exception,null,feedback FROM reads
      UNION ALL
      SELECT id,revision,reported_at,event_id,CASE WHEN applied THEN 'applied' ELSE 'not_applied' END,
        exception,evidence,null FROM reads WHERE reported_at IS NOT NULL
    ), history AS (
      SELECT e.*,encode(sha256(convert_to(concat_ws('|',e.id,e.revision,e.action,e.ref),'UTF8')),'hex') AS tie,
        ${visibleTitle} AS title,${visibleCondition} AS condition,v.paths,n.scope,n.name AS "projectName",
        coalesce(n.project_id,${globalScope}) AS "projectId",n.task_id AS "ruleTaskId"
      FROM events e JOIN nodes n ON n.id=e.id JOIN rule_revisions v ON v.node_id=n.id
        AND v.owner_id=${owner} AND v.revision=e.revision AND v.state='published'
      WHERE true ${query.scope?sql`AND n.scope=${query.scope}`:sql``} ${query.filter?filter[query.filter]:sql``}
    )
    SELECT id,revision,at,action,exception,evidence,feedback,title,condition,paths,scope,"projectName","projectId","ruleTaskId",
      to_char(at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')||'|'||tie AS cursor
    FROM history ${query.before ? sql`WHERE (at,tie)<(${at}::timestamptz,${tie})`:sql``}
    ORDER BY at DESC,tie DESC LIMIT ${sessionPageSize+1}`);
  // Never transfer historical proof to a changed task brief or revision.
  // Only values needed to compute the current task keys leave PostgreSQL.
  const live=await tx.execute<Parameters<typeof decisionKey>[2] & {projectId:string}>(sql`${base}
    SELECT n.id,n.task_id AS "taskId",coalesce(n.project_id,${globalScope}) AS "projectId",
      v.title,v.revision,v.digest,v.applicability AS condition,v.paths
    FROM nodes n JOIN LATERAL (SELECT * FROM rule_revisions r WHERE r.node_id=n.id AND r.owner_id=${owner}
      AND r.state<>'draft' ORDER BY r.revision DESC LIMIT 1) v ON v.state='published'
    WHERE true ${query.scope?sql`AND n.scope=${query.scope}`:sql``}`);
  const fingerprint=live.length ? await decisionScope(tx,scope) : '';
  const keys=live.map(r=>({id:r.id,key:decisionKey(fingerprint,scopedProject(scope,r.projectId),r),revision:r.revision}));
  const current=keys.length?Array.from(await tx.execute<RuleCheckState>(sql`${base}
    SELECT n.id,v.revision,${visibleTitle} AS title,${visibleCondition} AS condition,v.paths,n.scope,n.name AS "projectName",
      coalesce(n.project_id,${globalScope}) AS "projectId",coalesce(o.applies,d.applies) AS selected,
      d.node_id IS NOT NULL AND d.decided_by IS DISTINCT FROM ${session} AS inherited,
      o.id IS NOT NULL AS override,d.checked_at IS NOT NULL AS checked,m.kind AS "lastMatch",m.status AS "lastStatus",
      coalesce(m.offered,false) AS offered,receipts.reads,receipts.applied,
      d.evidence AS "checkEvidence",d.checked_at AS "checkedAt",
      receipts.note AS "reportEvidence",receipts.at AS "reportedAt"
    FROM jsonb_to_recordset(${JSON.stringify(keys)}::jsonb) k(id uuid,key text,revision int)
    JOIN nodes n ON n.id=k.id JOIN rule_revisions v ON v.node_id=n.id AND v.owner_id=${owner} AND v.revision=k.revision
    LEFT JOIN choices d ON d.node_id=k.id AND d.revision=k.revision AND d.scope_hash=k.key
    LEFT JOIN rule_session_overrides o ON o.owner_id=d.owner_id AND o.task_id=d.task_id AND o.session_id=${session}
      AND o.node_id=d.node_id AND o.revision=d.revision AND o.scope_hash=d.scope_hash
      AND o.revoked_at IS NULL AND o.expires_at>clock_timestamp()
    LEFT JOIN LATERAL (
      SELECT kind,status,bool_or(kind<>'miss' AND status<>'blocked') OVER () AS offered FROM manifests
      WHERE key=k.key AND id=k.id ORDER BY last_seen DESC,digest LIMIT 1
    ) m ON true
    CROSS JOIN LATERAL (
      SELECT count(*)::int AS reads,max(reported_at) AS at,
        (array_agg(applied ORDER BY reported_at DESC,event_id DESC) FILTER (WHERE applied IS NOT NULL))[1] AS applied,
        (array_agg(evidence ORDER BY reported_at DESC,event_id DESC) FILTER (WHERE applied IS NOT NULL))[1] AS note
      FROM reads WHERE key=k.key AND id=k.id
    ) receipts
    ORDER BY n.scope,n.name,title,n.id`)):[];
  return {...binding,sessionId:session,taskId,current,projects:scopes.filter(p=>p.id!==globalScope).map(({id,name,drafts})=>({id,name,drafts})),
    items:rows.slice(0,sessionPageSize).map(({cursor:_,...r})=>r),
    next:rows.length>sessionPageSize?rows[sessionPageSize-1].cursor:null};
}
