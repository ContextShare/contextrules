import { sql, type SQL } from 'drizzle-orm';
import type { SearchFilters } from '@/lib/search-filters';
import type { UiActor } from '@/lib/ui-auth';
import { eligibleRuleProjects, permittedTaskLineages, singleTaskProjects } from '@/lib/rules/library-scope';
import { visibleCondition, visibleTitle } from '@/lib/rules/library-store';

export function ruleResults(
  actor: UiActor, filters: SearchFilters, match: (field: SQL) => SQL,
): SQL {
  const owner = actor.userId;
  const boundRule = sql`EXISTS (
    WITH RECURSIVE ${permittedTaskLineages(owner, sql`AND id=n.task_id`)},
      ${singleTaskProjects(owner, sql`n.task_id`, sql`(SELECT launch_key FROM boundary)`)}
    SELECT FROM scoped WHERE id=n.project_id AND "boundBy" IS NOT NULL
  )`;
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
