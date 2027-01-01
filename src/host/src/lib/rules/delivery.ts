import { assessments, decisionScope } from './decisions';
import { oidcMember } from '@/lib/oidc-access';
import { sql } from 'drizzle-orm';
import { componentEnabled } from '../component-settings';
import { db } from '../db';
import { ruleHash } from './guard.mjs';
import { defaultChangeScope } from './library-contract';
import { deliveryScopes, ruleDeliveryEnabled, RuleProblem, ruleScope, storedProject } from './library-scope';
import { snapshots } from './library-store';
import { resolveLibrary } from './resolve-library';

import type { DeliveredRules, Home, RuleReader } from '../rule-contract';
export type { DeliveredRules, RuleReader } from '../rule-contract';

type ActionRange = [start: number, end: number];
type Candidate = NonNullable<DeliveredRules['candidates']>[number] & { actionRange?: ActionRange; changeScope:string };

/**
 * Only called after the writer and context grant have been checked. Neither
 * caller-supplied paths nor a continuation confer access. The owner selects
 * additions by publishing a revision in the private Rules editor.
 */
export async function deliveredRules(
  home: Home, reader: RuleReader | null, taskPath: string[], paths: string[] | null,
): Promise<DeliveredRules | undefined> {
  const owner = home.ownerUserId, taskId = home.taskId;
  if (!taskId || !owner || !reader || owner !== reader.owner || !ruleDeliveryEnabled(owner)) return;
  try {
    return await db.transaction(async tx => {
      if (!await componentEnabled('contextrules', owner, tx)) return;
      const [current] = await tx.execute(sql`SELECT 1 FROM sessions s JOIN users u ON u.id=s.owner_user_id
        JOIN task_context_grants g ON g.session_id=s.id AND g.token_hash=${reader.tokenHash}
        JOIN plugin_instances i ON i.id=g.instance_id AND i.owner_user_id=u.id
        JOIN session_writer_locks l ON l.session_id=s.id AND l.run_id=g.run_id AND l.owner_key='plugin:'||i.id
        WHERE s.id=${home.id} AND s.task_id=${taskId} AND s.owner_user_id=${owner}
          AND s.project_id IS NOT DISTINCT FROM ${home.projectId}::text AND NOT s.archived AND s.class<>'group'
          AND s.mode<>'locked' AND g.scope_hash=${reader.scopeHash}
          AND g.policy_task_id IS NOT DISTINCT FROM ${reader.policy?.id ?? null}::text
          AND g.expires_at>clock_timestamp() AND l.expires_at>clock_timestamp()
          AND NOT i.revoked AND i.credential_expires_at>clock_timestamp()
          AND i.desired_config->'sync_enabled' IS DISTINCT FROM 'false'::jsonb
          AND (g.policy_task_id IS NULL OR EXISTS (
            SELECT 1 FROM task_context_policies policy WHERE policy.task_id=g.policy_task_id
              AND policy.enabled AND policy.owner_user_id=u.id AND policy.revision=${reader.policy?.revision ?? null}
              AND policy.instance_ids ? i.id))
          AND ${oidcMember({strict:true})} FOR SHARE OF s,g,i,l`);
      if (!current) return;
      const scope = await ruleScope(tx, owner, taskId);
      if (JSON.stringify(taskPath) !== JSON.stringify(scope.ancestry) ||
          reader.policy?.id !== scope.policy?.id || reader.policy?.revision !== scope.policy?.revision) return;
      // Match the task's nearest links, independent of which session reads.
      // A launch key by itself is a restriction, never a Rules association.
      const projects=deliveryScopes(scope);
      if (!projects.length) return;
      const fingerprint=await decisionScope(tx,scope);
      const candidates: Candidate[] = [];
      const selected = new Map<string,ActionRange>();
      let text = '';
      const issues=new Set<string>();
      const deliveries=[];
      for (const project of projects) {
        const additions=await snapshots(tx,scope,project.id,true);
        if (!additions.length) continue;
        const result=resolveLibrary({projectId:project.id,taskId,paths},additions,scope.ancestry);
        await assessments(tx,scope,project,result.rules,fingerprint,home.id);
        for (const issue of result.issues) if (issue!=='unknown-paths') issues.add(issue);
        const revisions=[];
        for (const {active,match,assessment} of result.rules) {
          if (!active || !assessment || match==='inactive') continue;
          if (match==='miss') {
            revisions.push([active.id,active.revision,match,'excluded',null,assessment.key]);
            continue;
          }
          const exception=assessment.overrides[0];
          const applies=exception?.applies ?? assessment.applies;
          const decision=applies===null?'pending':applies?'apply':'skip';
          const {title,condition,revision,paths:patterns}=active;
          const changeScope=active.changeScope ?? defaultChangeScope(!!active.global,active.taskId,patterns);
          const candidate: Candidate = {key:assessment.key,title,condition,changeScope,revision,paths:patterns,decision,
            scope:active.global?'global':active.taskId?'task':'project',checked:!!assessment.checked,
            ...(match==='unresolved' && {needsPaths:true}),
            ...(exception && {overrideUntil:exception.expiresAt})};
          candidates.push(candidate);
          revisions.push([active.id,revision,match,decision,exception?.id,assessment.key,!!assessment.checked]);
          if (match==='unresolved' && applies!==false) issues.add('unknown-paths');
          if (applies && match!=='unresolved') {
            // A rule can contain blank lines and multiple rules can share one
            // action. Index the exact UTF-16 slice for each applied rule key.
            let range = selected.get(active.digest);
            if (!range) {
              if (text) text += '\n\n';
              range = [text.length,text.length + active.text.length];
              selected.set(active.digest,range);
              text += active.text;
            }
            candidate.actionRange = range;
          }
        }
        deliveries.push({project:project.id,engine:result.digest,revisions});
      }
      if (!deliveries.length) return;
      if (candidates.length>256) issues.add('too-many-rules');
      if (issues.size) for (const candidate of candidates) delete candidate.actionRange;
      if (Buffer.byteLength(text)+Buffer.byteLength(JSON.stringify(candidates))>1048576) issues.add('mandatory-overflow');
      const status=issues.size===0?'ready':issues.size===1 && issues.has('unknown-paths')?'paths_required':'blocked';
      // Refresh cached L1 selections with the scope description and this
      // session's own action eligibility. Task decision keys stay stable.
      const digest=ruleHash(JSON.stringify([4,fingerprint,deliveries,status]));
      for (const {project,revisions} of deliveries) {
        const manifest={version:2,status,scope:fingerprint,paths:paths?.map(ruleHash) ?? null,revisions};
        await tx.execute(sql`INSERT INTO rule_deliveries(owner_id,session_id,task_id,project_id,digest,manifest)
          VALUES(${owner},${home.id},${taskId},${storedProject(project)},${digest},${JSON.stringify(manifest)}::jsonb)
          ON CONFLICT (owner_id,session_id,task_id,project_id,digest)
          DO UPDATE SET last_seen=clock_timestamp(),refreshes=rule_deliveries.refreshes+1`);
      }
      return {status,digest,conditional:true,text:status==='ready'?text:null,
        issues:[...issues],...(status!=='blocked' && {candidates})} as DeliveredRules;
    }, { isolationLevel:'repeatable read' });
  } catch (error) {
    if (error instanceof RuleProblem && error.status===404) return;
    return {status:'blocked',conditional:true,text:null,digest:ruleHash('blocked'),issues:['rules-unavailable']};
  }
}
