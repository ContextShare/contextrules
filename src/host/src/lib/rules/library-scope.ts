import { sql, type SQL } from 'drizzle-orm';
import type { LifecycleTx } from '../session-writer-lock';
import { MAX_CONTEXT_DEPTH, ownedTaskPath } from '../task-ancestry';
import { sharingEnabled } from './task-snapshot';
import type { RuleCatalog, RuleProject } from './library-contract';
import { globalScope, labeledProjects } from './library-contract';
import { ruleDeliveryEnabled } from '../task-grouping';
export { ruleDeliveryEnabled };

export class RuleProblem extends Error {
  constructor(readonly code: string, readonly status = 409) {
    super('Unable to resolve instructions in Conditional Rules. ' + code);
  }
}
// The canonical key is private scope data used for authentication and decisions.
export type ScopedProject = RuleProject & { repository: string };
export type RuleScope = {
  owner: string;
  taskId: string | null;
  // Ordered from the policy boundary to the selected leaf.
  ancestry: string[];
  launchKey: string | null;
  policy: { id: string; revision: number } | null;
  projects: ScopedProject[];
  global?: ScopedProject;
};

// The project ID and canonical key pin revisions. Match the host's
// activeProjectRemotes semantics for normalized registrations. An explicit
// web edit disables all inferred Git keys, even after clearing the last
// remote. Both library and search use this scope.
export function eligibleRuleProjects(owner: SQL, launch: SQL) {
  // Older project discovery used the full canonical identifier as its
  // default name. It can now be an alias after a move. Respect explicit
  // name edits and only shorten an exact generated fallback.
  return sql`SELECT p.id,p.canonical_key,
      CASE WHEN p.display_name LIKE '%/%' AND p.sync_clock_json#>>'{display_name,device}' IS DISTINCT FROM 'web'
        THEN coalesce((
          SELECT regexp_replace(identity_key,'^.*/','') FROM (
            SELECT p.canonical_key AS identity_key UNION ALL
            SELECT a.alias_key FROM project_aliases a WHERE a.project_id=p.id
          ) identities WHERE identity_key LIKE 'git:%/%'
            AND lower(p.display_name) IN (left(identity_key,200),left(substr(identity_key,5),200))
          ORDER BY identity_key LIMIT 1
        ),p.display_name) ELSE p.display_name END AS display_name
    FROM projects p JOIN users u ON u.id=${owner}
    WHERE NOT p.archived AND (p.owner_user_id=u.id OR (u.is_admin AND p.owner_user_id IS NULL))
      AND char_length(p.canonical_key)<=300
      AND (p.canonical_key ~ '^git:[a-z0-9.-]+(/[a-z0-9_+.-]+)+$' OR
           p.canonical_key ~ '^name:[^[:cntrl:]]+$' OR p.maintenance_device_id IS NOT NULL)
      AND (${launch}::text IS NULL OR (p.canonical_key LIKE 'name:%' AND p.canonical_key=${launch})
        OR EXISTS (
          SELECT FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(p.git_remotes_json)='array'
            THEN p.git_remotes_json ELSE '[]'::jsonb END) AS git(remote)
          WHERE 'git:'||lower(git.remote)=${launch})
        OR (p.sync_clock_json#>>'{git_remotes,device}' IS DISTINCT FROM 'web'
          AND ${launch}::text LIKE 'git:%' AND (p.canonical_key=${launch} OR EXISTS (
            SELECT FROM project_aliases a WHERE a.project_id=p.id AND a.alias_key=${launch}))))`;
}

// Both lookups use the same links. A higher depth is closer to the target.
// Choose the nearest level across *all* projects before filtering by project.
function nearestLinks(owner: string) {
  return sql`links AS (
    SELECT l.target,t.project_id,l.id,l.depth,t.is_primary,false AS private_link
      FROM lineage l JOIN task_projects t ON t.task_id=l.id
      JOIN projects d ON d.id=t.project_id
      WHERE d.maintenance_device_id IS NULL OR l.id=l.target
    UNION ALL
    SELECT l.target,r.project_id,l.id,l.depth,false,true FROM lineage l
      JOIN rule_task_projects r ON r.task_id=l.id AND r.owner_id=${owner}
      JOIN projects p ON p.id=r.project_id AND p.canonical_key=r.repository AND p.maintenance_device_id IS NULL
  ), nearest AS (
    SELECT target,project_id,id,bool_or(is_primary) AS main,bool_or(private_link) AS removable
    FROM (SELECT *,max(depth) OVER (PARTITION BY target) AS closest FROM links) ranked
    WHERE depth=closest GROUP BY target,project_id,id
  )`;
}

// Reject the whole chain on overflow (including cycles), even if a policy
// would hide the excess. Single-task and batched reads use the same cutoff.
function permittedLineage(owner: string) {
  return sql`boundary AS (
      SELECT DISTINCT ON (c.target) c.target,c.distance,policy.launch_key,policy.revision,${sharingEnabled(owner)} AS enabled
      FROM chain c JOIN task_context_policies policy ON policy.task_id=c.id ORDER BY c.target,c.distance
    ), lineage AS (
      SELECT c.target,c.id,-c.distance AS depth FROM chain c LEFT JOIN boundary b ON b.target=c.target
      WHERE (b.target IS NULL OR (b.enabled AND c.distance<=b.distance))
        AND NOT EXISTS (SELECT FROM chain bad WHERE bad.target=c.target AND bad.distance>${MAX_CONTEXT_DEPTH})
    )`;
}

// Restrict the starting tasks only. Every owned ancestor still participates
// in the nearest-policy and overflow checks.
export function permittedTaskLineages(owner: string, restrict: SQL) {
  return sql`chain AS (
      SELECT id AS target,id,parent_id,1 AS distance FROM tasks WHERE owner_user_id=${owner} ${restrict}
      UNION ALL SELECT c.target,t.id,t.parent_id,c.distance+1 FROM chain c JOIN tasks t ON t.id=c.parent_id
      WHERE c.distance<=${MAX_CONTEXT_DEPTH} AND t.owner_user_id=${owner}
    ), ${permittedLineage(owner)}`;
}

// Resolve all target tasks together, before filtering by project.
export function taskLineages(owner: string, restrict = sql``) {
  return sql`${permittedTaskLineages(owner, restrict)}, ${nearestLinks(owner)}, linked AS (
      SELECT n.target,n.project_id,n.id,p.canonical_key FROM nearest n
      LEFT JOIN boundary b ON b.target=n.target
      JOIN LATERAL (${eligibleRuleProjects(sql`${owner}`, sql`b.launch_key`)}) p ON p.id=n.project_id
    )`;
}

// Library and search both supply one permitted lineage, ordered from the
// policy boundary to the task. An empty or denied lineage cannot use a hint.
export function singleTaskProjects(owner: string, taskId: SQL, launchKey: SQL) {
  return sql`${nearestLinks(owner)}, eligible AS (
      ${eligibleRuleProjects(sql`${owner}`, launchKey)}
    ), implicit AS (
      SELECT id FROM lineage WHERE ${launchKey}::text IS NOT NULL
        AND NOT EXISTS (SELECT FROM nearest) AND (SELECT count(*) FROM eligible)=1
      ORDER BY depth LIMIT 1
    ), scoped AS (
      SELECT p.*, l.main, coalesce(l.id, (SELECT id FROM implicit)) AS "boundBy",
        l.id IS NOT NULL AS "taskLinked", coalesce(l.id=${taskId} AND l.removable,false) AS removable
      FROM eligible p LEFT JOIN nearest l ON l.project_id=p.id
      -- Only a direct, device-fenced task link can confer maintenance access.
      WHERE p.canonical_key NOT LIKE 'maintenance:%' OR ${taskId}::text IS NULL OR l.id=${taskId}
    )`;
}

// Include every eligible task for authoring and historical activity, even
// when the current task decision is pending or skipped.
export async function projectTasks(tx: LifecycleTx, owner: string, projectId: string, visible?: ReadonlySet<string> | null) {
  const restrict = visible ? sql`AND id IN (SELECT jsonb_array_elements_text(${JSON.stringify([...visible])}::jsonb))` : sql``;
  const targets = projectId === globalScope ? sql`SELECT target FROM lineage` :
    sql`SELECT target FROM linked WHERE project_id=${projectId}`;
  return tx.execute<{id: string; title: string; completed: boolean}>(sql`
    WITH RECURSIVE ${taskLineages(owner,restrict)}
    SELECT id,title,completed FROM tasks WHERE owner_user_id=${owner} AND id IN (${targets})
    ORDER BY completed,updated_at DESC,id`);
}

export async function ruleScope(tx: LifecycleTx, owner: string, taskId: string | null, includeTaskPublications = taskId === null): Promise<RuleScope> {
  let ancestry: string[] = [];
  let launchKey: string | null = null;
  let policy: RuleScope['policy'] = null;
  if (taskId !== null) {
    const rows = await tx.execute<{id:string; revision:number|null; launch_key:string|null}>(sql`
      ${ownedTaskPath(taskId, owner, {includeOverflow:true})},
      chain AS (SELECT ${taskId}::text AS target,id,depth AS distance FROM path), ${permittedLineage(owner)}
      SELECT l.id,b.revision,b.launch_key FROM lineage l LEFT JOIN boundary b USING(target) ORDER BY l.depth`);
    const first = rows[0];
    if (!first) throw new RuleProblem('TASK_NOT_FOUND', 404);
    ancestry = rows.map(row => row.id);
    launchKey = first.launch_key;
    if (first.revision !== null) policy = {id:first.id, revision:first.revision};
  }

  // All project rules includes publications defined on eligible tasks. Use
  // the same links as projectTasks, and only traverse tasks with authored
  // nodes. The Drafts shortcut still opens project-wide defaults.
  const overview = taskId === null && includeTaskPublications;
  const authored = overview ? sql`authored AS MATERIALIZED (
      WITH RECURSIVE ${taskLineages(owner, sql`AND id IN (
        SELECT task_id FROM rule_nodes WHERE owner_id=${owner} AND kind='addition' AND task_id IS NOT NULL)`)}
      SELECT target,project_id FROM linked
    ),` : sql``;
  const taskRules = overview ? sql`EXISTS (SELECT FROM authored WHERE project_id=p.id AND target=r.task_id)`
    : sql`p."boundBy" IS NOT NULL AND r.task_id IN (SELECT id FROM lineage)`;
  // A new draft does not withdraw the last published revision.
  const totals = sql`SELECT count(*) FILTER (WHERE head.state='draft' ${overview ? sql`AND r.task_id IS NULL` : sql``})::int AS drafts,
      count(*) FILTER (WHERE active.state='published')::int AS published
    FROM rule_nodes r
    JOIN LATERAL (SELECT state FROM rule_revisions v WHERE v.node_id=r.id AND v.owner_id=r.owner_id
      ORDER BY revision DESC LIMIT 1) head ON true
    LEFT JOIN LATERAL (SELECT state FROM rule_revisions v WHERE v.node_id=r.id AND v.owner_id=r.owner_id
      AND state<>'draft' ORDER BY revision DESC LIMIT 1) active ON true
    WHERE r.owner_id=${owner} AND r.kind='addition'`;

  // Legacy imports have no owner. Their project metadata remains available
  // only to the administrator. Rule content always belongs to this account.
  const projects = await tx.execute<ScopedProject>(sql`
    WITH ${authored} lineage AS (
      SELECT ${taskId}::text AS target, value AS id, ordinality AS depth FROM jsonb_array_elements_text(
        ${JSON.stringify(ancestry)}::jsonb) WITH ORDINALITY
    ), ${singleTaskProjects(owner,sql`${taskId}`,sql`${launchKey}`)}
    SELECT p.id, p.display_name AS name, p.canonical_key AS repository,
      p."boundBy",p."taskLinked",p.removable,counts.published,counts.drafts
    FROM scoped p
      CROSS JOIN LATERAL (
        ${totals} AND r.project_id=p.id AND r.repository=p.canonical_key
          AND (r.task_id IS NULL OR (${taskRules}))
      ) counts
    ORDER BY p.main DESC NULLS LAST, (counts.published+counts.drafts>0) DESC,
      lower(p.display_name),p.id`);
  const [counts] = await tx.execute<{published:number; drafts:number}>(sql`
    ${totals} AND r.project_id IS NULL AND r.repository=${globalScope} AND r.task_id IS NULL`);
  const global: ScopedProject = {id:globalScope, name:'PCP global', repository:globalScope,
    published:counts.published, drafts:counts.drafts, boundBy:taskId, taskLinked:taskId !== null, removable:false};
  return { owner, taskId, ancestry, launchKey, policy, projects: labeledProjects(projects), global };
}

export function deliveryScopes(scope:RuleScope) {
  const linked = scope.projects.filter(p => p.taskLinked && p.published);
  return scope.global?.published && scope.taskId ? [scope.global, ...linked] : linked;
}

export function storedProject(id:string) {
  return id === globalScope ? null : id;
}

export function catalog(scope: RuleScope): RuleCatalog {
  const { taskId, projects } = scope;
  const linked = projects.filter(p => p.boundBy !== null);
  const selected = taskId === null ? projects[0]?.id ?? null : linked.length === 1 ? linked[0].id : null;
  function projectSummary({repository, ...item}: ScopedProject): RuleProject {
    return repository.startsWith('maintenance:') ? {...item, maintenance:true} : item;
  }
  return {taskId, projects:projects.map(projectSummary), global:scope.global && projectSummary(scope.global),
    selected, delivery:ruleDeliveryEnabled(scope.owner)};
}

export function scopedProject(scope: RuleScope, projectId: string, forBinding = false) {
  if (projectId === globalScope && scope.global && !forBinding) return scope.global;
  if (projectId === globalScope) throw new RuleProblem('RULE_PROJECT_NOT_FOUND', 404);
  const project = scope.projects.find(p => p.id === projectId);
  if (!project || (!forBinding && scope.taskId !== null && project.boundBy === null)) {
    throw new RuleProblem('RULE_PROJECT_NOT_FOUND', 404);
  }
  return project;
}
