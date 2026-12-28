import { sql } from 'drizzle-orm';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { boundedText } from '@/lib/bounded-body';
import { componentEnabled } from '@/lib/component-settings';
import { db } from '@/lib/db';
import { oidcMember } from '@/lib/oidc-access';
import { authenticatePlugin, pluginError } from '@/lib/plugin-auth';
import { LifecycleError } from '@/lib/session-writer-lock';
import { contextScope } from '@/lib/task-context';
import { decisionKey, decisionScope } from '@/lib/rules/decisions';
import { ruleTextIssue } from '@/lib/rules/guard.mjs';
import { deliveryScopes, RuleProblem, ruleDeliveryEnabled, ruleScope, storedProject } from '@/lib/rules/library-scope';
import { snapshots } from '@/lib/rules/library-store';

export const dynamic='force-dynamic';
const binding={
  session_id:z.string().min(1).max(256), run_id:z.string().uuid(),
  task_id:z.string().min(1).max(256), key:z.string().regex(/^[0-9a-f]{64}$/),
};
const note=z.string().trim().min(1).max(500).refine(v=>!ruleTextIssue(v));
const schema=z.union([
  z.object({...binding, applies:z.boolean(), evidence:note.optional()}).strict(),
  z.object({...binding, applied:z.boolean(), receipt:z.string().uuid(), evidence:note}).strict(),
]);

// Context grants remain read-only. Require the registered plugin and its
// own live writer for a single current, authorized task decision.
export async function POST(request:NextRequest) {
  const instance=await authenticatePlugin(request);
  if (!instance) return pluginError('INSTANCE_CREDENTIAL_REJECTED',401);
  const body=schema.safeParse(await boundedText(request,4096).then(JSON.parse).catch(()=>null));
  if (!body.success) return pluginError('INVALID_RULE_DECISION',400);
  const {session_id:session,run_id:run,task_id:task,key,evidence}=body.data;
  const owner=instance.ownerUserId;
  try {
    const access=await contextScope(instance,session,run,'home');
    if (!access?.ruleReader || access.ruleReader!==owner || access.home.taskId!==task || !ruleDeliveryEnabled(owner))
      return pluginError('RULE_SCOPE_CHANGED',403);
    const result=await db.transaction(async tx=>{
      if (!await componentEnabled('contextrules',owner,tx)) throw new RuleProblem('COMPONENT_DISABLED',403);
      const scope=await ruleScope(tx,owner,task);
      if (scope.policy?.revision!==access.policy?.revision || scope.policy?.id!==access.policy?.task_id ||
          JSON.stringify(scope.ancestry)!==JSON.stringify(access.ancestors.map(t=>t.id).reverse()))
        throw new RuleProblem('RULE_SCOPE_CHANGED');
      const fingerprint=await decisionScope(tx,scope);
      for (const project of deliveryScopes(scope)) {
        const rows=await snapshots(tx,scope,project.id,true);
        const node=rows.find(r=>r.active && decisionKey(fingerprint,project,r.active)===key)?.active;
        if (!node) continue;
        const [live]=await tx.execute(sql`SELECT 1 FROM sessions s
          JOIN users u ON u.id=s.owner_user_id JOIN plugin_instances i ON i.owner_user_id=u.id
          JOIN session_writer_locks l ON l.session_id=s.id AND l.owner_key='plugin:'||i.id
          JOIN connection_sessions c ON c.session_id=s.id AND c.instance_id=i.id AND c.purpose='upload'
          WHERE s.id=${session} AND s.owner_user_id=${owner} AND s.task_id=${task}
            AND NOT s.archived AND s.mode<>'locked' AND s.class<>'group'
            AND i.id=${instance.id} AND i.token_hash=${instance.tokenHash} AND NOT i.revoked
            AND i.credential_expires_at>clock_timestamp() AND i.purpose='upload'
            AND i.desired_config->'sync_enabled'='true'::jsonb
            AND (c.expires_at IS NULL OR c.expires_at>clock_timestamp())
            AND l.run_id=${run} AND l.expires_at>clock_timestamp()
            AND (${scope.policy===null} OR EXISTS (SELECT FROM task_context_policies p
              WHERE p.task_id=${scope.policy?.id ?? null} AND p.enabled AND p.owner_user_id=u.id
              AND p.revision=${scope.policy?.revision ?? null} AND p.instance_ids ? i.id))
            AND ${oidcMember({strict:true})} FOR SHARE OF s,u,i,l,c`);
        if (!live) throw new RuleProblem('RULE_SCOPE_CHANGED',403);
        // An exact, acknowledged delivery binds the report to this reader,
        // writer, task, rule revision and an instruction the agent received.
        if ('applied' in body.data) {
          const {receipt,applied}=body.data;
          const [saved]=await tx.execute(sql`INSERT INTO rule_application_reports(event_id,rule_key,applied,evidence)
            SELECT r.event_id,${key},${applied},${evidence}
            FROM context_retrievals r
            WHERE r.receipt=${receipt}::uuid AND r.owner_id=${owner} AND r.session_id=${session}
              AND r.instance_id=${instance.id} AND r.task_id=${task} AND r.run_id=${run}
              AND r.home_hash=${access.homeHash} AND r.rules_included AND r.received_at IS NOT NULL
              AND EXISTS (SELECT FROM rule_deliveries d CROSS JOIN LATERAL jsonb_array_elements(d.manifest->'revisions') v
                WHERE d.owner_id=r.owner_id AND d.session_id=r.session_id AND d.task_id=r.task_id
                  AND d.project_id IS NOT DISTINCT FROM ${storedProject(project.id)}::text
                  AND d.digest=r.rule_digest AND d.manifest->>'status'='ready'
                  AND v->>0=${node.id} AND v->>1=${String(node.revision)} AND v->>5=${key}
                  AND v->>3='apply' AND v->>2 IN ('project','task','path'))
            ON CONFLICT (event_id,rule_key) DO UPDATE SET evidence=excluded.evidence
              WHERE rule_application_reports.applied=excluded.applied AND rule_application_reports.evidence=excluded.evidence
            RETURNING event_id`);
          if (!saved) throw new RuleProblem('RULE_REPORT_REJECTED');
          return {key,task_id:task,applied,receipt};
        }
        const {applies}=body.data;
        if (evidence) {
          const [offered]=await tx.execute(sql`SELECT FROM rule_deliveries d
            CROSS JOIN LATERAL jsonb_array_elements(d.manifest->'revisions') v
            WHERE d.owner_id=${owner} AND d.session_id=${session} AND d.task_id=${task}
              AND d.project_id IS NOT DISTINCT FROM ${storedProject(project.id)}::text
              AND d.manifest->>'status'<>'blocked' AND v->>5=${key}
              AND v->>0=${node.id} AND v->>1=${String(node.revision)}
              AND v->>2 IN ('project','task','path') LIMIT 1`);
          if (!offered) throw new RuleProblem('RULE_NOT_OFFERED');
        }
        const [written]=await tx.execute(sql`INSERT INTO rule_task_decisions(
            owner_id,task_id,node_id,revision,scope_hash,applies,decided_by)
          VALUES(${owner},${task},${node.id},${node.revision},${key},${applies},${session})
          ON CONFLICT DO NOTHING RETURNING applies`);
        if (!written) {
          const [prior]=await tx.execute(sql`SELECT applies FROM rule_task_decisions WHERE owner_id=${owner}
            AND task_id=${task} AND node_id=${node.id} AND revision=${node.revision} AND scope_hash=${key}`);
          if (prior?.applies!==applies) throw new RuleProblem('RULE_ALREADY_DECIDED');
        }
        if (evidence) {
          const [checked]=await tx.execute(sql`INSERT INTO rule_condition_checks(
              owner_id,task_id,node_id,revision,scope_hash,session_id,evidence)
            VALUES(${owner},${task},${node.id},${node.revision},${key},${session},${evidence})
            ON CONFLICT (owner_id,task_id,node_id,revision,scope_hash,session_id)
              DO UPDATE SET evidence=excluded.evidence WHERE rule_condition_checks.evidence=excluded.evidence
            RETURNING checked_at`);
          if (!checked) throw new RuleProblem('RULE_CHECK_CONFLICT');
        }
        return {key,task_id:task,applies,...(evidence && {checked:true})};
      }
      throw new RuleProblem('RULE_CHANGED');
    },{isolationLevel:'serializable'});
    return NextResponse.json(result,{headers:{'Cache-Control':'no-store'}});
  } catch(error) {
    if (error instanceof RuleProblem || error instanceof LifecycleError) return pluginError(error.code,error.status);
    const pg=error as {code?:string;cause?:{code?:string}};
    if (['40001','40P01'].includes(pg.code ?? pg.cause?.code ?? '')) return pluginError('RULE_CHANGED',409);
    return pluginError('RULE_DECISION_FAILED',500);
  }
}
