import { sql, type SQL } from 'drizzle-orm';
import type { LifecycleTx } from '../session-writer-lock';
import type { RuleCatalog, RuleProject } from './library-contract';
import { globalScope } from './library-contract';
import { ruleHash } from './guard.mjs';

export class RuleProblem extends Error {
  constructor(readonly code: string, readonly status = 409) {
    super('Unable to resolve instructions in Conditional Rules. ' + code);
  }
}
export type RuleScope = {
  owner: string;
  taskId: string | null;
  // Ordered from the policy boundary to the selected leaf.
  ancestry: string[];
  launchKey: string | null;
  policy: { id: string; revision: number } | null;
  projects: RuleProject[];
  global?: RuleProject;
};
type ScopeRow = {
  id: string;
  revision: number | null;
  enabled: boolean;
  launch_key: string | null;
};

// The project ID and canonical key pin revisions. Match the host's
// activeProjectRemotes semantics for normalized registrations. An explicit
// web edit disables all inferred Git keys, even after clearing the last
// remote. Both library and search use this scope.
export function eligibleRuleProjects(owner: SQL, launch: SQL) {
  return sql`SELECT p.id,p.display_name,p.canonical_key FROM projects p JOIN users u ON u.id=${owner}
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

// A picker hint only. Opening a task still requires a fresh prompt and a
// snapshot-guarded catalog. Don't issue a separate scope query per task.
export async function projectTasks(tx: LifecycleTx, owner: string, projectId: string) {
  return tx.execute<{id: string; title: string; completed: boolean}>(sql`
    WITH RECURSIVE chain AS (
      SELECT id AS target,id,parent_id,1 AS distance FROM tasks WHERE owner_user_id=${owner}
      UNION ALL SELECT c.target,t.id,t.parent_id,c.distance+1 FROM chain c JOIN tasks t ON t.id=c.parent_id
      WHERE c.distance<33 AND t.owner_user_id=${owner}
    ), boundary AS (
      SELECT DISTINCT ON (c.target) c.target,c.distance,p.launch_key,
        CASE WHEN p.enabled AND p.owner_user_id=${owner} AND jsonb_typeof(p.instance_ids)='array'
          THEN jsonb_array_length(p.instance_ids)>0 ELSE false END AS enabled
      FROM chain c JOIN task_context_policies p ON p.task_id=c.id ORDER BY c.target,c.distance
    ), lineage AS (
      SELECT c.target,c.id,-c.distance AS depth FROM chain c LEFT JOIN boundary b ON b.target=c.target
      WHERE (b.target IS NULL OR (b.enabled AND c.distance<=b.distance))
        AND NOT EXISTS (SELECT FROM chain bad WHERE bad.target=c.target AND bad.distance=33)
    ), ${nearestLinks(owner)}
    SELECT matched.id,matched.title,matched.completed FROM (
    SELECT t.id,t.title,t.completed,t.updated_at FROM tasks t
    WHERE ${projectId === globalScope} AND t.owner_user_id=${owner}
      AND EXISTS (SELECT FROM lineage l WHERE l.target=t.id)
    UNION ALL
    SELECT t.id,t.title,t.completed,t.updated_at FROM nearest n JOIN tasks t ON t.id=n.target
      LEFT JOIN boundary b ON b.target=n.target
      JOIN LATERAL (${eligibleRuleProjects(sql`${owner}`, sql`b.launch_key`)}) p ON p.id=n.project_id
    WHERE n.project_id=${projectId}
    ) matched ORDER BY completed,updated_at DESC,id`);
}

export async function ruleScope(tx: LifecycleTx, owner: string, taskId: string | null): Promise<RuleScope> {
  let ancestry: string[] = [];
  let launchKey: string | null = null;
  let policy: RuleScope['policy'] = null;
  if (taskId !== null) {
    // Do not pass a private or disabled boundary, even when the reader owns
    // a continuation, can administer the site or owns the parent project.
    const rows = await tx.execute<ScopeRow>(sql`
      WITH RECURSIVE chain AS (
        SELECT id,parent_id,1 AS depth FROM tasks WHERE id=${taskId} AND owner_user_id=${owner}
        UNION ALL SELECT t.id,t.parent_id,c.depth+1 FROM chain c JOIN tasks t ON t.id=c.parent_id
        WHERE c.depth<33 AND t.owner_user_id=${owner}
      )
      SELECT c.id, p.revision, p.launch_key,
        CASE WHEN p.enabled AND p.owner_user_id=${owner} AND jsonb_typeof(p.instance_ids)='array'
          THEN jsonb_array_length(p.instance_ids)>0 ELSE false END AS enabled
      FROM chain c LEFT JOIN task_context_policies p ON p.task_id=c.id ORDER BY depth`);
    if (!rows.length || rows.length > 32 || new Set(rows.map(r => r.id)).size !== rows.length) {
      throw new RuleProblem('TASK_NOT_FOUND', 404);
    }
    const boundary = rows.findIndex(row => row.revision !== null);
    if (boundary >= 0) {
      if (!rows[boundary].enabled) throw new RuleProblem('TASK_NOT_FOUND', 404);
      launchKey = rows[boundary].launch_key;
      policy = { id: rows[boundary].id, revision: rows[boundary].revision! };
    }
    ancestry = rows.slice(0, boundary < 0 ? rows.length : boundary + 1).map(row => row.id).reverse();
  }

  // Legacy imports have no owner. Their project metadata remains available
  // only to the administrator. Rule content always belongs to this account.
  const projects = await tx.execute<RuleProject>(sql`
    WITH lineage AS (
      SELECT ${taskId}::text AS target, value AS id, ordinality AS depth FROM jsonb_array_elements_text(
        ${JSON.stringify(ancestry)}::jsonb) WITH ORDINALITY
    ), ${nearestLinks(owner)}, eligible AS (
      ${eligibleRuleProjects(sql`${owner}`, sql`${launchKey}`)}
    ), implicit AS (
      SELECT ${ancestry[0] ?? null}::text AS id WHERE ${launchKey}::text IS NOT NULL
        AND NOT EXISTS (SELECT FROM nearest) AND (SELECT count(*) FROM eligible)=1
    )
    SELECT p.id, p.display_name AS name, p.canonical_key AS repository,
      coalesce(n.id, (SELECT id FROM implicit)) AS "boundBy",
      n.id IS NOT NULL AS "taskLinked",
      coalesce(n.id=${taskId} AND n.removable,false) AS removable,
      counts.mirrors,counts.published,counts.drafts,counts.origin AS "sourceRepository",
      CASE WHEN scan.status IS NOT NULL THEN jsonb_build_object(
        'status',scan.status,'head',scan.head,'checkedAt',scan.checked_at,
        'files',jsonb_array_length(scan.files),'outdated',counts.outdated,
        'missing',CASE WHEN scan.status='checked' THEN (
          SELECT count(*)::int FROM jsonb_array_elements(scan.files) f WHERE NOT EXISTS (
            SELECT FROM rule_nodes n WHERE n.owner_id=${owner} AND n.project_id=p.id AND n.repository=p.canonical_key
              AND n.source_key=f->>'path' AND n.kind IN ('git','shared'))) ELSE 0 END) END AS scan
    FROM eligible p
      LEFT JOIN nearest n ON n.project_id=p.id
      LEFT JOIN rule_source_scans scan ON scan.owner_id=${owner} AND scan.project_id=p.id
        AND scan.repository=p.canonical_key
      CROSS JOIN LATERAL (
        SELECT min(h.source->>'repository') FILTER (WHERE r.kind='git' AND h.state='mirror'
          AND h.source->>'repository'<>p.canonical_key) AS origin,
          count(*) FILTER (WHERE h.state='mirror')::int AS mirrors,
          count(*) FILTER (WHERE h.state='mirror' AND scan.status='checked' AND
            NOT EXISTS (SELECT FROM jsonb_array_elements(scan.files) f
              WHERE f->>'path'=r.source_key AND f->>'digest'=h.digest))::int AS outdated,
          count(*) FILTER (WHERE h.state='draft')::int AS drafts,
          count(*) FILTER (WHERE a.state='published')::int AS published
        FROM rule_nodes r
        JOIN LATERAL (SELECT state,source,digest FROM rule_revisions v WHERE v.node_id=r.id
          AND v.owner_id=${owner} ORDER BY revision DESC LIMIT 1) h ON true
        LEFT JOIN LATERAL (SELECT state FROM rule_revisions v WHERE v.node_id=r.id
          AND v.owner_id=${owner} AND state<>'draft' ORDER BY revision DESC LIMIT 1) a ON true
        WHERE r.owner_id=${owner} AND r.project_id=p.id AND r.repository=p.canonical_key
          AND (r.task_id IS NULL OR ((n.id IS NOT NULL OR EXISTS (SELECT FROM implicit))
            AND r.task_id IN (SELECT id FROM lineage)))
      ) counts
    -- A maintenance scope requires the direct, device-fenced task link.
    -- A descendant, private link or launch hint cannot confer it.
    WHERE p.canonical_key NOT LIKE 'maintenance:%' OR ${taskId}::text IS NULL
      OR n.id=${taskId}
    ORDER BY n.main DESC NULLS LAST, (counts.mirrors+counts.published+counts.drafts>0) DESC,
      lower(p.display_name),p.id`);
  const [counts] = await tx.execute<{published:number; drafts:number}>(sql`
    SELECT count(*) FILTER (WHERE active.state='published')::int AS published,
      count(*) FILTER (WHERE head.state='draft')::int AS drafts
    FROM rule_nodes n
    JOIN LATERAL (SELECT state FROM rule_revisions v WHERE v.node_id=n.id AND v.owner_id=n.owner_id
      ORDER BY revision DESC LIMIT 1) head ON true
    LEFT JOIN LATERAL (SELECT state FROM rule_revisions v WHERE v.node_id=n.id AND v.owner_id=n.owner_id
      AND state<>'draft' ORDER BY revision DESC LIMIT 1) active ON true
    WHERE n.owner_id=${owner} AND n.project_id IS NULL AND n.repository=${globalScope} AND n.task_id IS NULL`);
  const global: RuleProject = {id:globalScope, name:'PCP global', repository:globalScope, mirrors:0,
    published:counts.published, drafts:counts.drafts, boundBy:taskId, taskLinked:taskId !== null, removable:false};
  return { owner, taskId, ancestry, launchKey, policy, projects: Array.from(projects), global };
}

export function deliveryScopes(scope:RuleScope) {
  const linked = scope.projects.filter(p => p.taskLinked && p.published);
  return scope.global?.published && scope.taskId ? [scope.global, ...linked] : linked;
}

export function storedProject(id:string) {
  return id === globalScope ? null : id;
}

// Check the authenticated account in both the UI and the context reader.
// A personal rollout must never change another publisher's delivery settings.
export function ruleDeliveryEnabled(owner: string): boolean {
  const mode = process.env.PCP_RULES_DELIVERY;
  return !!owner && (mode === 'true' || mode === 'owner-sha256:' + ruleHash(owner));
}

export function catalog(scope: RuleScope): RuleCatalog {
  const { taskId, projects } = scope;
  const linked = projects.filter(p => p.boundBy !== null);
  const selected = taskId === null ? projects[0]?.id ?? null : linked.length === 1 ? linked[0].id : null;
  return { taskId, projects, global:scope.global, selected, delivery: ruleDeliveryEnabled(scope.owner) };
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
