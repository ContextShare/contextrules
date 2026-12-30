import { sql, type SQL } from 'drizzle-orm';
import type { SearchFilters } from '@/lib/search-filters';
import type { UiActor } from '@/lib/ui-auth';
import { eligibleRuleProjects } from '@/lib/rules/library-scope';
import { visibleCondition, visibleTitle } from '@/lib/rules/library-store';

// For task additions, mirror ruleScope's owner boundary, closest policy and
// nearest project binding. An old rule must disappear after a task is unlinked.
const boundRule = sql`EXISTS (
  WITH RECURSIVE chain AS (
    SELECT id,parent_id,1 depth FROM tasks WHERE id=n.task_id AND owner_user_id=n.owner_id
    UNION ALL SELECT t.id,t.parent_id,c.depth+1 FROM chain c JOIN tasks t ON c.parent_id=t.id
      WHERE t.owner_user_id=n.owner_id AND c.depth<33
  ), policy AS (
    SELECT c.depth,p.* FROM chain c JOIN task_context_policies p ON p.task_id=c.id
      ORDER BY c.depth LIMIT 1
  ), lineage AS (
    SELECT * FROM chain WHERE depth<=coalesce((SELECT depth FROM policy),32)
  ), eligible AS (
    ${eligibleRuleProjects(sql`n.owner_id`, sql`(SELECT launch_key FROM policy)`)}
  ), links AS (
    SELECT l.depth,t.project_id FROM lineage l JOIN task_projects t ON t.task_id=l.id
    UNION ALL SELECT l.depth,r.project_id FROM lineage l JOIN rule_task_projects r ON r.task_id=l.id
      JOIN projects p ON p.id=r.project_id AND p.canonical_key=r.repository WHERE r.owner_id=n.owner_id
  )
  SELECT 1 WHERE NOT EXISTS (SELECT FROM chain WHERE depth>32)
    AND NOT EXISTS (SELECT FROM policy WHERE NOT enabled OR owner_user_id IS DISTINCT FROM n.owner_id
      OR CASE WHEN jsonb_typeof(instance_ids)='array' THEN jsonb_array_length(instance_ids)=0 ELSE true END)
    AND EXISTS (SELECT FROM eligible WHERE id=n.project_id)
    AND (EXISTS (SELECT FROM links WHERE project_id=n.project_id AND depth=(SELECT min(depth) FROM links))
      OR (NOT EXISTS (SELECT FROM links) AND (SELECT launch_key FROM policy) IS NOT NULL
        AND (SELECT count(*) FROM eligible)=1))
)`;

export function ruleResults(
  actor: UiActor, filters: SearchFilters, match: (field: SQL) => SQL,
): SQL {
  const owner = actor.userId;
  return sql`
    SELECT n.id::text AS id,${visibleTitle} AS title,v.created_at AS activity,n.project_id,n.task_id
    FROM rule_nodes n JOIN projects ON projects.id=n.project_id AND projects.canonical_key=n.repository
    JOIN LATERAL (SELECT * FROM rule_revisions WHERE owner_id=n.owner_id AND node_id=n.id
      ORDER BY revision DESC LIMIT 1) v ON true
    JOIN rule_bodies b ON b.owner_id=v.owner_id AND b.digest=v.digest
    WHERE n.owner_id=${owner} AND n.kind='addition' AND NOT projects.archived AND v.state<>'retired'
      AND projects.id IN (SELECT id FROM (${eligibleRuleProjects(sql`${owner}`, sql`NULL`)}) permitted)
      AND (projects.owner_user_id=${owner} OR (${actor.isAdmin} AND projects.owner_user_id IS NULL))
      AND (${filters.projects ?? sql`true`})
      AND (n.task_id IS NULL OR (${boundRule} AND EXISTS (
        SELECT FROM tasks WHERE tasks.id=n.task_id AND (${filters.tasks ?? sql`true`}))))
      AND ${match(sql`concat_ws(' ',${visibleTitle},${visibleCondition},v.paths,b.body)`)}`;
}
