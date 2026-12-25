import { sql } from 'drizzle-orm';
import type { LifecycleTx } from '../session-writer-lock';
import { assessments, decisionScope } from './decisions';
import type { RuleAccess, RuleAccessPage, RuleActivity, RuleEntry, RuleUsage } from './library-contract';
import { projectTasks, RuleProblem, scopedProject, type RuleScope } from './library-scope';
import { snapshots } from './library-store';

// Prefer an owner-written action title. For generic titles (including the
// project prompt), use the first prose sentence. Never interpret Markdown.
export function ruleSummary(title:string, text:string) {
  const cleaned = text.replace(/^\s*```[^\n]*\n[\s\S]*?^\s*```\s*$/gm,'')
    .split(/\r?\n/).map(line=>line.trim()).filter(line=>line && !/^#{1,6}\s|^[-=]{3,}$|^<!--/.test(line))
    .map(line=>line.replace(/^([-*+] |\d+[.)] |> )/,'')).join(' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g,'$1').replace(/<\/?(?:strong|em|br|span|code|i|b)\b[^>]*>/gi,' ')
    .replace(/\*\*|__|`/g,'').replace(/\s+/g,' ').replace(/ +([.,!?])/g,'$1').trim();
  const name = title.trim();
  const prose = name.length>=28 && name!=='Project prompt' && !/\.(md|txt)\b/i.test(name)
    ? name : cleaned || name;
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
} & ({activity:'summary';offset?:number;defaults?:'1';sort?:'reads'|'useful'|'recent'|'applies'|'cost'} | {activity:'history';rule_id:string;before?:string});
const pageSize = 50;
const historySize = 20;

// Reuse the current owner, nearest project and policy boundaries. Historical
// IDs cannot resurrect a detached task or disclose a moved session's title.
export async function ruleActivity(tx:LifecycleTx, scope:RuleScope, query:Request): Promise<RuleActivity | RuleAccessPage> {
  const {owner,taskId} = scope;
  const project = scopedProject(scope,query.project_id);
  const projectId = project.id;
  if (taskId && !project.taskLinked) throw new RuleProblem('RULE_PROJECT_NOT_FOUND',404);
  const tasks = taskId ? [taskId] :
    (await projectTasks(tx,owner,projectId)).map(t=>t.id);
  const nodes = taskId ? scope.ancestry : query.activity==='summary' && query.defaults ? [] : tasks;
  const eligible = sql`WITH permitted AS (
      SELECT t.id,t.title FROM tasks t WHERE t.owner_user_id=${owner}
        AND t.id IN (SELECT jsonb_array_elements_text(${JSON.stringify(tasks)}::jsonb))
    ), nodes AS (
      SELECT n.id,n.task_id,t.title AS task_title FROM rule_nodes n
        LEFT JOIN tasks t ON t.id=n.task_id AND t.owner_user_id=n.owner_id
      WHERE n.owner_id=${owner} AND n.project_id=${projectId} AND n.repository=${project.repository}
        AND n.kind='addition'
        AND (n.task_id IS NULL OR (t.id IS NOT NULL AND n.task_id IN
          (SELECT jsonb_array_elements_text(${JSON.stringify(nodes)}::jsonb))))
        ${query.activity==='history' ? sql`AND n.id=${query.rule_id}::uuid` : sql``}
    )`;
  // Never count manifest refreshes as accesses. An apply/skip is an agent
  // decision, separate from a later, acknowledged text read. Only the
  // original revision supplies trigger, byte cost and configured paths.
  const evidence = sql`${eligible}, reports AS (
      SELECT d.node_id,d.revision,d.task_id,d.decided_by AS session_id,d.decided_at AS at,
        CASE WHEN d.applies THEN 'apply' ELSE 'skip' END AS action,
        false AS exception,NULL::text AS feedback,encode(sha256(convert_to('history:'||d.scope_hash,'UTF8')),'hex') AS tie
      FROM rule_task_decisions d JOIN nodes n ON n.id=d.node_id
      WHERE d.owner_id=${owner}
      UNION ALL
      SELECT n.id,v.revision,d.task_id,d.session_id,r.received_at,r.method,
        entry->>4 IS NOT NULL,f.feedback,r.event_id
      FROM rule_deliveries d JOIN context_retrievals r ON r.owner_id=d.owner_id AND r.session_id=d.session_id
        AND r.task_id=d.task_id AND r.rule_digest=d.digest AND r.rules_included
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(d.manifest->'revisions')='array'
        THEN d.manifest->'revisions' ELSE '[]'::jsonb END) entry
      JOIN nodes n ON n.id::text=entry->>0
      JOIN rule_revisions v ON v.owner_id=d.owner_id AND v.node_id=n.id AND v.revision::text=entry->>1
      LEFT JOIN context_rule_feedback f ON f.event_id=r.event_id AND f.rule_key=entry->>5
      WHERE d.owner_id=${owner} AND d.project_id=${projectId} AND d.manifest->>'status'='ready'
        AND r.received_at IS NOT NULL AND entry->>3='apply' AND entry->>2 IN ('project','task','path')
    ), activity AS (
      SELECT a.*,p.title AS task_title,s.title AS session_title,v.applicability,v.paths,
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
      SELECT at,action,revision,applicability AS condition,paths,task_id AS "taskId",task_title AS "taskTitle",
        session_id AS "sessionId",session_title AS "sessionTitle",exception,feedback,bytes,
        to_char(at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')||'|'||tie AS cursor
      FROM activity ${query.before ? sql`WHERE (at,tie)<(${at}::timestamptz,${tie})` : sql``}
      ORDER BY at DESC,tie DESC LIMIT ${historySize+1}`);
    return {projectId,taskId,id:query.rule_id,items:rows.slice(0,historySize).map(({cursor:_,...r})=>r),
      next:rows.length>historySize ? rows[historySize-1].cursor : null};
  }
  const offset = query.offset ?? 0;
  const order = {reads:sql`reads DESC,applies DESC`,useful:sql`useful DESC,unhelpful ASC`,recent:sql`a.last_at DESC NULLS LAST`,
    applies:sql`applies DESC,reads DESC`,cost:sql`"repeatedBytes" DESC,bytes DESC`};
  const rows = await tx.execute<Omit<RuleUsage,'summary'> & {excerpt:string}>(sql`${evidence},
    totals AS (
      SELECT node_id,count(*) FILTER (WHERE action='apply')::int AS applies,
        count(*) FILTER (WHERE action='skip')::int AS skipped,
        count(DISTINCT task_id) FILTER (WHERE action='apply')::int AS tasks,
        count(*) FILTER (WHERE action IN ('hook','read'))::int AS reads,
        count(*) FILTER (WHERE feedback='useful')::int AS useful,
        count(*) FILTER (WHERE feedback='not_useful')::int AS unhelpful,
        sum(bytes)::float8 AS bytes,sum(bytes) FILTER (WHERE occurrence>1)::float8 AS repeated,
        max(at) AS last_at,(array_agg(action ORDER BY at DESC,tie DESC))[1] AS last_action
      FROM activity GROUP BY node_id
    )
    SELECT n.id,v.revision,v.title,left(b.body,2048) AS excerpt,v.applicability AS condition,v.paths,
      n.task_id AS "taskId",n.task_title AS "taskTitle",
      coalesce(a.applies,0) AS applies,coalesce(a.skipped,0) AS skipped,coalesce(a.tasks,0) AS tasks,
      coalesce(a.reads,0) AS reads,coalesce(a.useful,0) AS useful,coalesce(a.unhelpful,0) AS unhelpful,
      coalesce(a.bytes,0) AS bytes,coalesce(a.repeated,0) AS "repeatedBytes",a.last_at AS "lastAt",
      a.last_action AS "lastAction"
    FROM nodes n
    JOIN LATERAL (SELECT * FROM rule_revisions WHERE node_id=n.id AND owner_id=${owner}
      AND state<>'draft' ORDER BY revision DESC LIMIT 1) v ON v.state='published'
    JOIN rule_bodies b ON b.owner_id=v.owner_id AND b.digest=v.digest
    LEFT JOIN totals a ON a.node_id=n.id
    ORDER BY ${order[query.sort ?? 'reads']},a.last_at DESC NULLS LAST,v.title,n.id
    LIMIT ${pageSize+1} OFFSET ${offset}`);
  const decisions = new Map<string,RuleEntry['assessment']>();
  if (taskId && project.taskLinked && rows.length) {
    const entries:RuleEntry[] = (await snapshots(tx,scope,projectId,true))
      .map(item=>({...item,match:'inactive',matchedPath:null}));
    await assessments(tx,scope,project,entries,await decisionScope(tx,scope));
    for (const entry of entries) decisions.set(entry.latest.id,entry.assessment);
  }
  const rules = rows.slice(0,pageSize).map(({excerpt,...r}):RuleUsage=>{
    const decision=decisions.get(r.id);
    return {...r,summary:ruleSummary(r.title,excerpt),...(decision && {
      decision:decision.applies===null?'pending':decision.applies?'apply':'skip',exceptions:decision.overrides.length,
    })};
  });
  return {projectId,taskId,rules,next:rows.length>pageSize ? offset+pageSize : null};
}
