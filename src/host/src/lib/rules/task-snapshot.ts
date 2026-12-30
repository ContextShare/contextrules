import { sql } from 'drizzle-orm';
import type { LifecycleTx } from '../session-writer-lock';
import { ownedTaskPath } from '../task-ancestry';
import { ruleHash } from './guard.mjs';
import { assemblePrompt, type PromptRow } from './task-prompts';

// A former owner's policy still cuts off inheritance. Check ownership here,
// never in the join that finds the nearest policy.
export function sharingEnabled(owner: string) {
  return sql`CASE WHEN policy.owner_user_id=${owner} AND policy.enabled AND jsonb_typeof(policy.instance_ids)='array'
    THEN jsonb_array_length(policy.instance_ids)>0 ELSE false END`;
}

// Share the exact prompt inputs with the batched task list. No source
// messages, connection IDs, launch keys or history are read.
export function promptRows(owner: string) {
  return sql`
    SELECT t.id, t.title, t.description, r.id::text AS revision, COALESCE(r.generated, false) AS generated,
      b.revision AS publication, b.body->>'goal' AS goal, b.body->>'constraints' AS constraints,
      b.body->>'acceptance' AS acceptance, policy.revision AS policy_revision,
      ${sharingEnabled(owner)} AS sharing,
      policy.launch_key IS NOT NULL AS repository_bound
    FROM tasks t
    LEFT JOIN task_context_policies policy ON policy.task_id=t.id
    LEFT JOIN LATERAL (
      SELECT id, generated FROM task_context_revisions WHERE task_id=t.id ORDER BY id DESC LIMIT 1
    ) r ON true
    LEFT JOIN LATERAL (
      SELECT revision, body FROM task_published_briefs WHERE task_id=t.id AND publisher=${owner}
      ORDER BY revision DESC LIMIT 1
    ) b ON true
    WHERE t.owner_user_id=${owner}`;
}

export function snapshotFromRows(owner: string, path: PromptRow[], purpose: 'preview'|'decision') {
  // Generated recaps evolve as the agent works. Only a user brief or title
  // can change the task's intent. Keep the complete recap for the UI preview.
  const rows = purpose === 'decision' ? path.map(row =>
    row.generated && row.publication === null ? {...row, description:null, revision:null} : row) : path;
  const prompt = assemblePrompt(rows);
  const snapshot = prompt?.text ? ruleHash(JSON.stringify(['rules-task-v1', owner, prompt])) : null;
  return { prompt, snapshot };
}

// Use the caller's transaction, after rechecking the personal web session.
// Only the authorized prompt enters the fingerprint. Excluded ancestors,
// private policy data and source messages must have no observable effect.
export async function taskSnapshot(tx: LifecycleTx, owner: string, id: string, purpose: 'preview'|'decision' = 'preview') {
  // A 33rd row detects excessive depth (including corrupt parent cycles).
  const path = await tx.execute<PromptRow>(sql`
    ${ownedTaskPath(id, owner, {includeOverflow:true})}
    SELECT r.* FROM path p JOIN (${promptRows(owner)}) r ON r.id=p.id ORDER BY p.depth`);
  return snapshotFromRows(owner, path, purpose);
}
