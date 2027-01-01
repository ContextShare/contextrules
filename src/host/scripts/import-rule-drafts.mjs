/** Operator-only commands for staging imports and publishing an explicitly reviewed plan. */
import { pathToFileURL } from 'node:url';
import postgres from 'postgres';
import { z } from 'zod';
import { draftId, ruleHash, ruleTextIssue, validFile } from '../src/lib/rules/guard.mjs';
import { identify, projectIdentity, Refusal, repo, requireSafe } from './import-rules.mjs';

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const copilotPaths = new Set(['.github/instructions/copilot.instructions.md', '.github/copilot-instructions.md']);
const bundle = z.object({
  ownerTask: z.string().min(1).max(256),
  drafts: z.array(z.object({
    repository: z.union([repo,z.string().max(300).regex(/^name:[^\x00-\x1f\x7f]+$/)]),
    workspaceId:z.string().min(1).max(256).optional(),
    path: z.string().max(400).refine(p => validFile(p)),
    origin: z.enum(['local', 'checkout', 'copilot', 'workspace']),
    commit: z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/).optional(),
    text: z.string().max(65536),
    condition: z.string().trim().min(1).max(1000),
    digest: hash,
    paths: z.array(z.string().refine(p => validFile(p, true))).max(16),
  }).strict()).min(1).max(512),
}).strict();

function validate(snapshot) {
  const parsed = bundle.safeParse(snapshot);
  requireSafe(parsed.success, 'INVALID_BUNDLE');
  const projects = new Map();
  const seen = new Set();
  for (const d of parsed.data.drafts) {
    const workspace=d.origin==='workspace';
    requireSafe(workspace ? !!d.workspaceId : !d.workspaceId && !!d.commit && d.repository.startsWith('git:'),
      'WORKSPACE_REQUIRED');
    requireSafe(d.origin === 'copilot' ? copilotPaths.has(d.path) :
      /(^|\/)agents?\.md$/i.test(d.path) || (workspace && (/^(claude|codex)\.md$/i.test(d.path) || copilotPaths.has(d.path))),
      'UNSUPPORTED_SOURCE');
    const issue = ruleTextIssue(d.text) ?? ruleTextIssue(d.text.replace(/^\uFEFF+/, ''));
    requireSafe(!issue, issue);
    requireSafe(ruleHash(d.text) === d.digest, 'DIGEST_MISMATCH');
    const title = d.origin + ' · ' + d.path.slice(-80).replace(/^[\uDC00-\uDFFF]/, '');
    const rationale = 'Review imported ' + d.origin + ' file ' + d.path + (d.commit ? ' against base commit ' + d.commit : '') + '.';
    requireSafe(rationale.length<=500,'UNSAFE_SOURCE');
    requireSafe(![d.path, title, rationale, d.condition, ...d.paths].some(s => ruleTextIssue(s)), 'UNSAFE_SOURCE');
    const key = JSON.stringify([d.repository, d.path, d.digest,d.workspaceId]);
    requireSafe(!seen.has(key), 'DUPLICATE_DRAFT');
    seen.add(key);
    if (!projects.has(d.repository)) projects.set(d.repository, []);
    projects.get(d.repository).push({ ...d, title, rationale, paths: [...new Set(d.paths)].sort() });
  }
  return { input: parsed.data, projects };
}

async function maxInherited(tx, owner, project, repository) {
  // Each branch sees its own rules and its ancestors' up to the nearest
  // policy. Sibling branches never consume each other's preview capacity.
  const [row] = await tx`WITH RECURSIVE local_counts AS (
    SELECT task_id,count(*)::int AS amount FROM rule_nodes
    WHERE owner_id=${owner} AND project_id=${project} AND repository=${repository}
      AND task_id IS NOT NULL GROUP BY task_id
  ), branches AS (
    SELECT t.id,t.parent_id,1 AS depth,c.amount FROM local_counts c
      JOIN tasks t ON t.id=c.task_id AND t.owner_user_id=${owner}
    UNION ALL
    SELECT t.id,t.parent_id,b.depth+1,b.amount+coalesce(c.amount,0)
      FROM branches b JOIN tasks t ON t.id=b.parent_id AND t.owner_user_id=${owner}
      LEFT JOIN local_counts c ON c.task_id=t.id
      LEFT JOIN task_context_policies p ON p.task_id=b.id
      WHERE b.depth<32 AND p.task_id IS NULL
  ) SELECT coalesce(max(amount),0) AS total FROM branches`;
  return row.total;
}

async function planProject(tx, actor, repository, drafts) {
  const owner = actor.id;
  const project = await projectIdentity(tx, actor, repository);
  requireSafe(project, 'PROJECT_NOT_REGISTERED');
  const locations=[];
  for (const id of new Set(drafts.map(d=>d.workspaceId).filter(Boolean))) {
    const [location]=await tx`SELECT w.id,w.directory,w.device_id FROM project_workspaces w
      JOIN projects p ON p.id=w.project_id AND p.maintenance_device_id IS NULL
      WHERE w.project_id=${project} AND w.id=${id} FOR SHARE OF p,w`;
    requireSafe(location,'WORKSPACE_CONFLICT');
    // Guard moves between plan and apply without retaining a local path.
    locations.push(ruleHash(JSON.stringify(location)));
  }
  const heads = await tx`SELECT n.id,n.kind,n.task_id,n.source_key,
      v.revision,v.digest,v.state,v.paths,v.title,v.applicability,v.rationale,v.source
    FROM rule_nodes n LEFT JOIN LATERAL (
      SELECT revision,digest,state,paths,title,applicability,rationale,source FROM rule_revisions
      WHERE node_id=n.id AND owner_id=n.owner_id ORDER BY revision DESC LIMIT 1
    ) v ON true WHERE n.owner_id=${owner} AND n.project_id=${project} AND n.repository=${repository}
    ORDER BY n.id FOR SHARE OF n`;
  requireSafe(drafts.every(d=>d.workspaceId) || heads.some(n => (n.kind === 'git' || n.kind === 'shared') &&
    n.task_id === null && n.state === 'mirror' && n.source?.path === n.source_key), 'MIRROR_REQUIRED');
  requireSafe(heads.every(n => n.revision), 'MISSING_REVISION');
  const items = [];
  for (const d of drafts) {
    const id = draftId(owner, project, d);
    const [existing] = await tx`SELECT n.owner_id,n.project_id,n.repository,n.kind,n.task_id,n.source_key,
        r.state,r.digest,r.paths,r.title,r.rationale,r.applicability,r.source,r.citation,b.body
      FROM rule_nodes n LEFT JOIN rule_revisions r
        ON r.node_id=n.id AND r.owner_id=n.owner_id AND r.revision=1 AND n.owner_id=${owner}
      LEFT JOIN rule_bodies b ON b.owner_id=r.owner_id AND b.digest=r.digest
      WHERE n.id=${id}::uuid FOR SHARE OF n`;
    if (existing) {
      requireSafe(existing.owner_id === owner && existing.project_id === project && existing.repository === repository &&
        existing.kind === 'addition' && existing.task_id === null && existing.source_key === null &&
        (!d.workspaceId || (existing.citation?.workspaceId===d.workspaceId && existing.citation?.path===d.path &&
          existing.citation?.digest===d.digest && existing.citation?.repository===d.repository)) &&
        existing.state === 'draft' && existing.source === null && existing.digest === d.digest && existing.body === d.text &&
        existing.title === d.title && existing.applicability === d.condition && existing.rationale === d.rationale &&
        JSON.stringify(existing.paths) === JSON.stringify(d.paths), 'DRAFT_IDENTITY_CONFLICT');
    }
    items.push({ id, same: !!existing });
  }
  const inherited = heads.some(n => n.task_id !== null) ? await maxInherited(tx, owner, project, repository) : 0;
  const additions = items.filter(item => !item.same).length;
  requireSafe(heads.filter(n => n.kind === 'addition' && n.task_id === null).length + inherited + additions <= 256, 'TOO_MANY_RULES');
  return { project, repository, heads, inherited, items, locations };
}

async function stage(tx, owner, plan, drafts) {
  for (const [i, item] of plan.items.entries()) {
    if (item.same) continue;
    const d = drafts[i];
    await tx`INSERT INTO rule_nodes(id,owner_id,project_id,repository,kind)
      VALUES(${item.id}::uuid,${owner},${plan.project},${plan.repository},'addition')`;
    await tx`INSERT INTO rule_bodies(owner_id,digest,body)
      VALUES(${owner},${d.digest},${d.text}) ON CONFLICT DO NOTHING`;
    const citation={repository:d.repository,path:d.path,workspace:true,digest:d.digest,
      lines:d.text.replace(/\n$/,'').split('\n').length,...(d.commit && {parentCommit:d.commit}),
      ...(d.workspaceId && {workspaceId:d.workspaceId})};
    const [written] = await tx`INSERT INTO rule_revisions(owner_id,node_id,revision,title,state,digest,paths,rationale,applicability,citation)
      SELECT ${owner},${item.id}::uuid,1,${d.title},'draft',${d.digest},${tx.json(d.paths)},${d.rationale},${d.condition},${tx.json(citation)}
      FROM rule_bodies WHERE owner_id=${owner} AND digest=${d.digest} AND body=${d.text} RETURNING 1`;
    requireSafe(written, 'INTEGRITY_FAILURE');
  }
}

export async function importDrafts(db, snapshot, expected = null) {
  if (expected !== null) requireSafe(hash.safeParse(expected).success, 'INVALID_PLAN');
  const { input, projects } = validate(snapshot);
  requireSafe(process.env.PCP_RULES_DELIVERY === 'false', 'DELIVERY_MUST_BE_DISABLED');
  return db.begin('isolation level serializable', async tx => {
    const actor = await identify(tx, input.ownerTask);
    const plan = [];
    for (const [repository, drafts] of projects) plan.push(await planProject(tx, actor, repository, drafts));
    const fingerprint = ruleHash(JSON.stringify(['pcp-draft-v1', actor.id, input, plan]));
    if (expected !== null) {
      requireSafe(fingerprint === expected, 'STALE_PLAN');
      for (const p of plan) await stage(tx, actor.id, p, projects.get(p.repository));
    }
    const unchanged = plan.flatMap(p => p.items).filter(item => item.same).length;
    return { applied: expected !== null, fingerprint, repositories: plan.length, drafts: input.drafts.length,
      revisionsToAdd: input.drafts.length - unchanged, unchanged };
  });
}

const key = z.string().min(1).max(256).regex(/^[^\x00-\x1f\x7f]+$/);
const reviewed = z.object({
  ownerTask:key,
  items:z.array(z.object({
    id:z.string().uuid().transform(value=>value.toLowerCase()), projectId:key, taskId:key.nullable(),
    revision:z.number().int().min(1).max(2147483645), digest:hash,
    rules:z.array(z.object({
      title:z.string().trim().min(1).max(100).regex(/^[^\x00-\x1f\x7f]+$/),
      condition:z.string().trim().min(1).max(1000),
      changeScope:z.string().max(300).regex(/^[^\x00-\x1f\x7f-\x9f\u2028\u2029]+$/u).trim().min(1),
      text:z.string().min(1).max(65536),
    }).strict()).max(256),
  }).strict()).min(1).max(512),
}).strict();
const sourceTerm = /\b(?:git(?:hub|lab)?|repos?|repositor(?:y|ies)|submodules?|checkout|pull[\s-]+requests?|agents?\.md)\b/iu;

function reviewedProjects(snapshot) {
  const parsed=reviewed.safeParse(snapshot);
  requireSafe(parsed.success,'INVALID_REVIEW');
  const projects=new Map(), seen=new Set();
  for (const item of parsed.data.items) {
    requireSafe(item.projectId!=='pcp:global','INVALID_BINDING');
    requireSafe(!seen.has(item.id),'DUPLICATE_ITEM');
    seen.add(item.id);
    for (const rule of item.rules) for (const value of Object.values(rule)) {
      const issue=ruleTextIssue(value) ?? ruleTextIssue(value.replace(/^\uFEFF+/,''));
      requireSafe(!issue,issue);
      requireSafe(!sourceTerm.test(value.normalize('NFKC')),'SOURCE_TERMS');
    }
    if (!projects.has(item.projectId)) projects.set(item.projectId,[]);
    projects.get(item.projectId).push(item);
  }
  return projects;
}

// Recheck the current login policy as well as the component and operator
// environment checks in identify(). An administrator cannot bypass a group.
async function reviewedOwner(tx,ownerTask) {
  // A serializable transaction keeps its first snapshot. Never wait on
  // another writer and then approve a view from before that writer finished.
  const [lock]=await tx`SELECT owner_user_id,pg_try_advisory_xact_lock(51,hashtext(owner_user_id)) AS acquired
    FROM tasks WHERE id=${ownerTask} AND owner_user_id IS NOT NULL`;
  requireSafe(lock,'OWNER_OR_COMPONENT_UNAVAILABLE');
  requireSafe(lock.acquired,'OWNER_BUSY');
  const actor=await identify(tx,ownerTask);
  requireSafe(actor.id===lock.owner_user_id,'OWNER_OR_COMPONENT_UNAVAILABLE');
  const [policy]=await tx`SELECT required_group FROM oidc_provider_settings WHERE id=1 FOR SHARE`;
  requireSafe(policy,'GROUP_REQUIRED');
  const group=(process.env.PCP_OIDC_USE_ENV==='1' ? null : policy.required_group) ??
    (process.env.PCP_OIDC_REQUIRED_GROUP?.trim() || '');
  requireSafe(!group || (Array.isArray(actor.groups) && actor.groups.includes(group)),'GROUP_REQUIRED');
  return actor;
}

// Match the nearest authorized link. A private link does not require a
// second task_projects entry and never creates or changes a shared link.
async function reviewedBinding(tx,owner,project,task) {
  const chain=await tx`WITH RECURSIVE lineage AS (
      SELECT id,parent_id,1 AS depth FROM tasks WHERE id=${task} AND owner_user_id=${owner}
      UNION ALL
      SELECT t.id,t.parent_id,l.depth+1 FROM lineage l JOIN tasks t ON t.id=l.parent_id
      WHERE t.owner_user_id=${owner} AND l.depth<33
    ), links AS (
      SELECT l.id,t.project_id,false AS private FROM lineage l JOIN task_projects t ON t.task_id=l.id
        JOIN projects p ON p.id=t.project_id WHERE p.maintenance_device_id IS NULL OR l.id=${task}
      UNION ALL
      SELECT l.id,r.project_id,true FROM lineage l JOIN rule_task_projects r ON r.task_id=l.id
        JOIN projects p ON p.id=r.project_id AND p.canonical_key=r.repository
        WHERE r.owner_id=${owner} AND p.maintenance_device_id IS NULL
    ) SELECT l.id,l.parent_id,policy.revision,policy.launch_key,
      CASE WHEN policy.owner_user_id=${owner} AND policy.enabled AND jsonb_typeof(policy.instance_ids)='array'
        THEN jsonb_array_length(policy.instance_ids)>0 ELSE false END AS enabled,
      (SELECT jsonb_agg(jsonb_build_array(project_id,private) ORDER BY project_id,private)
        FROM links WHERE links.id=l.id) AS bindings
    FROM lineage l JOIN tasks t ON t.id=l.id LEFT JOIN task_context_policies policy ON policy.task_id=l.id
    ORDER BY l.depth FOR SHARE OF t`;
  requireSafe(chain.length && chain.length<=32,'INVALID_BINDING');
  const boundary=chain.findIndex(row=>row.revision!==null);
  const permitted=boundary===-1 ? chain : chain.slice(0,boundary+1);
  const nearest=permitted.find(row=>row.bindings);
  requireSafe(nearest?.bindings.some(([id])=>id===project),'INVALID_BINDING');
  if (boundary!==-1) {
    const policy=chain[boundary];
    requireSafe(policy.enabled,'INVALID_BINDING');
    if (policy.launch_key!==null) {
      const [eligible]=await tx`SELECT 1 FROM projects p WHERE p.id=${project} AND (
        (p.canonical_key LIKE 'name:%' AND p.canonical_key=${policy.launch_key})
        OR EXISTS (SELECT FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(p.git_remotes_json)='array'
          THEN p.git_remotes_json ELSE '[]'::jsonb END) remote WHERE 'git:'||lower(remote)=${policy.launch_key})
        OR (p.sync_clock_json#>>'{git_remotes,device}' IS DISTINCT FROM 'web' AND ${policy.launch_key}::text LIKE 'git:%'
          AND (p.canonical_key=${policy.launch_key} OR EXISTS (SELECT FROM project_aliases a
            WHERE a.project_id=p.id AND a.alias_key=${policy.launch_key}))))`;
      requireSafe(eligible,'INVALID_BINDING');
    }
  }
  return permitted;
}

function instructionKey(task,paths,rule) {
  return JSON.stringify([task,[...new Set(paths)].sort(),rule.condition.trim(),rule.digest ?? ruleHash(rule.text),rule.changeScope.trim()]);
}

// Count only the grants that can coexist along one task lineage. Migration
// drafts can occupy extra editor slots, without raising the delivery limit.
async function checkCapacity(tx,owner,heads,requested) {
  const counts=new Map();
  for (const row of heads) {
    const next=requested.get(row.id);
    const added=next ? Math.max(0,next.rules.length-1) : 0;
    const count=counts.get(row.task_id) ?? {nodes:0,active:0,added:0};
    count.nodes+=1+added;
    count.added+=added;
    count.active+=next ? next.rules.length : Number(!!row.active);
    counts.set(row.task_id,count);
  }
  const subject=counts.get(null) ?? {nodes:0,active:0,added:0};
  const within=({nodes,active,added})=>active<=256 && nodes<=(added ? 256 : 512);
  requireSafe(within(subject),'TOO_MANY_RULES');
  counts.delete(null);
  if (!counts.size) return;
  const local=Array.from(counts,([id,count])=>({id,...count}));
  const rows=await tx`WITH RECURSIVE local_counts AS (
      SELECT * FROM jsonb_to_recordset(${tx.json(local)}::jsonb) AS c(id text,nodes int,active int,added int)
    ), branches AS (
      SELECT t.id,t.parent_id,1 AS depth,c.nodes,c.active,c.added
      FROM local_counts c JOIN tasks t ON t.id=c.id AND t.owner_user_id=${owner}
      UNION ALL
      SELECT t.id,t.parent_id,b.depth+1,b.nodes+coalesce(c.nodes,0),
        b.active+coalesce(c.active,0),b.added+coalesce(c.added,0)
      FROM branches b JOIN tasks t ON t.id=b.parent_id AND t.owner_user_id=${owner}
      LEFT JOIN local_counts c ON c.id=t.id LEFT JOIN task_context_policies p ON p.task_id=b.id
      WHERE b.depth<32 AND p.task_id IS NULL
    ) SELECT nodes,active,added FROM branches`;
  requireSafe(rows.every(row=>within({nodes:subject.nodes+row.nodes,active:subject.active+row.active,
    added:subject.added+row.added})),'TOO_MANY_RULES');
}

async function reviewProject(tx,actor,id,items) {
  const owner=actor.id;
  const [project]=await tx`SELECT p.id,p.canonical_key,p.owner_user_id FROM projects p
    WHERE p.id=${id} AND NOT p.archived AND p.maintenance_device_id IS NULL
      AND (p.owner_user_id=${owner} OR (p.owner_user_id IS NULL AND ${actor.is_admin}))
      AND char_length(p.canonical_key)<=300
      AND (p.canonical_key ~ '^git:[a-z0-9.-]+(/[a-z0-9_+.-]+)+$' OR p.canonical_key ~ '^name:[^[:cntrl:]]+$')
    FOR SHARE OF p`;
  requireSafe(project && await projectIdentity(tx,actor,project.canonical_key)===id,'INVALID_BINDING');
  const bindings=[];
  for (const task of new Set(items.map(item=>item.taskId).filter(Boolean))) {
    bindings.push(await reviewedBinding(tx,owner,id,task));
  }
  const requested=new Map(items.map(item=>[item.id,item]));
  // Include both the head and any still-active earlier publication in the
  // plan. Neither the body nor private metadata leaves the transaction.
  const heads=await tx`SELECT n.id,n.task_id,h.revision,h.state,h.title,h.applicability AS condition,
      h.change_scope AS "changeScope",h.paths,h.digest,h.citation,h.rationale,h.created_at::text AS created,
      CASE WHEN n.id IN ${tx([...requested.keys()])} THEN
        encode(sha256(convert_to(b.body,'UTF8')),'hex')=h.digest END AS verified,
      CASE WHEN a.state='published' THEN jsonb_build_object('revision',a.revision,'digest',a.digest,'paths',a.paths,
        'condition',a.applicability,'changeScope',a.change_scope) END AS active
    FROM rule_nodes n LEFT JOIN LATERAL (
      SELECT * FROM rule_revisions v WHERE v.node_id=n.id AND v.owner_id=n.owner_id ORDER BY revision DESC LIMIT 1
    ) h ON true LEFT JOIN rule_bodies b ON b.owner_id=n.owner_id AND b.digest=h.digest
    LEFT JOIN LATERAL (
      SELECT * FROM rule_revisions v WHERE v.node_id=n.id AND v.owner_id=n.owner_id AND v.state<>'draft'
      ORDER BY revision DESC LIMIT 1
    ) a ON true WHERE n.owner_id=${owner} AND n.project_id=${id} AND n.repository=${project.canonical_key}
      AND n.kind='addition' AND n.source_key IS NULL ORDER BY n.id FOR UPDATE OF n`;
  const byId=new Map(heads.map(row=>[row.id,row]));
  const seen=new Set();
  for (const row of heads) {
    requireSafe(row.revision,'MISSING_REVISION');
    if (requested.has(row.id)) continue;
    if (row.state==='draft') seen.add(instructionKey(row.task_id,row.paths,row));
    if (row.active) seen.add(instructionKey(row.task_id,row.active.paths,row.active));
  }
  for (const item of items) {
    const row=byId.get(item.id);
    requireSafe(row && row.task_id===item.taskId,'INVALID_BINDING');
    requireSafe(row.revision===item.revision && row.digest===item.digest &&
      ['draft','published'].includes(row.state),'STALE_PLAN');
    requireSafe(row.verified,'INTEGRITY_FAILURE');
    requireSafe(row.paths.length<=16 && row.paths.every(path=>validFile(path,true) && !ruleTextIssue(path)),'INVALID_PATHS');
    requireSafe(item.rules.length || (row.state==='draft' && !row.active),'ACTIVE_PUBLICATION');
    for (const rule of item.rules) {
      const key=instructionKey(item.taskId,row.paths,rule);
      requireSafe(!seen.has(key),'DUPLICATE_RULE');
      seen.add(key);
    }
  }
  await checkCapacity(tx,owner,heads,requested);
  return {project,heads,bindings};
}

async function publishReview(tx,owner,{project,heads},items) {
  const byId=new Map(heads.map(row=>[row.id,row]));
  for (const item of items) {
    const row=byId.get(item.id);
    if (!item.rules.length) {
      const [retired]=await tx`INSERT INTO rule_revisions(owner_id,node_id,revision,title,state,digest,paths,rationale,applicability,change_scope,citation)
        SELECT owner_id,node_id,revision+1,title,'retired',digest,paths,'Superseded draft.',applicability,change_scope,citation
        FROM rule_revisions WHERE node_id=${row.id}::uuid AND owner_id=${owner} AND revision=${row.revision}
          AND state='draft' RETURNING revision`;
      requireSafe(retired,'INTEGRITY_FAILURE');
      continue;
    }
    for (const [index,rule] of item.rules.entries()) {
      let id=row.id;
      if (index) {
        const [node]=await tx`INSERT INTO rule_nodes(id,owner_id,project_id,repository,kind,task_id)
          VALUES(gen_random_uuid(),${owner},${project.id},${project.canonical_key},'addition',${row.task_id}) RETURNING id`;
        id=node.id;
      }
      const start=index ? 0 : row.revision;
      const digest=ruleHash(rule.text);
      await tx`INSERT INTO rule_bodies(owner_id,digest,body)
        VALUES(${owner},${digest},${rule.text}) ON CONFLICT DO NOTHING`;
      const written=await tx`INSERT INTO rule_revisions(owner_id,node_id,revision,title,state,digest,paths,rationale,
          applicability,change_scope,citation)
        SELECT b.owner_id,${id}::uuid,${start}::int+s.step,${rule.title},s.state,b.digest,h.paths,s.reason,
          ${rule.condition},${rule.changeScope},h.citation
        FROM rule_bodies b JOIN rule_revisions h ON h.owner_id=b.owner_id AND h.node_id=${row.id}::uuid
          AND h.revision=${row.revision}
        CROSS JOIN (VALUES (1,'draft','Reviewed instructions.'),(2,'published','Publish reviewed instructions.')) s(step,state,reason)
        WHERE b.owner_id=${owner} AND b.digest=${digest} AND b.body=${rule.text}
        ORDER BY s.step RETURNING revision`;
      requireSafe(written.length===2,'INTEGRITY_FAILURE');
    }
  }
}

export async function publishReviewed(db,snapshot,expected=null) {
  if (expected!==null) requireSafe(hash.safeParse(expected).success,'INVALID_PLAN');
  const projects=reviewedProjects(snapshot);
  return db.begin('isolation level serializable',async tx=>{
    const actor=await reviewedOwner(tx,snapshot.ownerTask);
    const plan=[];
    for (const [id,items] of projects) plan.push(await reviewProject(tx,actor,id,items));
    const fingerprint=ruleHash(JSON.stringify(['pcp-reviewed-v1',actor.id,snapshot,plan]));
    if (expected!==null) {
      requireSafe(expected===fingerprint,'STALE_PLAN');
      for (const project of plan) await publishReview(tx,actor.id,project,projects.get(project.project.id));
    }
    const items=snapshot.items.length;
    const publications=snapshot.items.reduce((sum,item)=>sum+item.rules.length,0);
    const retirements=snapshot.items.filter(item=>!item.rules.length).length;
    return {applied:expected!==null,fingerprint,projects:projects.size,items,publications,retirements,
      additions:publications-items+retirements,revisionsToAdd:publications*2+retirements};
  });
}

async function main() {
  const [flag, fingerprint, ...rest] = process.argv.slice(2);
  const review=flag==='--review-plan' || flag==='--publish-reviewed';
  requireSafe((['--plan','--review-plan'].includes(flag) && fingerprint===undefined) ||
    (['--apply','--publish-reviewed'].includes(flag) && fingerprint && !rest.length), 'EXPECTED_PLAN_OR_APPLY');
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    requireSafe(size <= 16 * 1024 * 1024, 'BUNDLE_TOO_LARGE');
    chunks.push(chunk);
  }
  const input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  requireSafe(process.env.DATABASE_URL, 'DATABASE_UNAVAILABLE');
  const db = postgres(process.env.DATABASE_URL, { max: 1, connect_timeout: 10, onnotice() {} });
  try {
    const operation=review ? publishReviewed : importDrafts;
    console.log(JSON.stringify(await operation(db, input, fingerprint ?? null)));
  } finally {
    await db.end({ timeout: 5 });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error('Conditional Rules draft import stopped. ' + (error instanceof Refusal ? error.message : 'Check input and database state.'));
    process.exitCode = 1;
  });
}
