import { oidcMember } from '@/lib/oidc-access';
import { sql } from 'drizzle-orm';
import { NextResponse, type NextRequest } from 'next/server';
import { componentAvailable } from '@/lib/component-settings';
import { db } from '@/lib/db';
import { appliedTasks } from '@/lib/rules/decisions';
import { projectTasks } from '@/lib/rules/library-scope';
import type { RuleTask } from '@/lib/rules/task-forest';
import { taskSnapshotHeader } from '@/lib/rules/task-prompts';
import { taskSnapshot } from '@/lib/rules/task-snapshot';
import { authenticateUi } from '@/lib/ui-auth';
import { SESSION_COOKIE, sha256Hex } from '@/lib/web-session';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const reply = (body: unknown, status = 200) =>
  NextResponse.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } });
const absent = () => reply({ code: 'TASK_NOT_FOUND' }, 404);
const invalidId = (id: string | null) => id !== null && (!id || id.length > 256 || /[\x00-\x1f\x7f]/.test(id));

export async function GET(request: NextRequest) {
  try {
    const auth = await authenticateUi(request);
    if ('error' in auth) return reply({ code: auth.code }, auth.status);
    // Editing a board, administering the site or seeing an attached session
    // does not confer ownership of another account's published instructions.
    if (auth.actor.kind !== 'user') return reply({ code: 'ACCOUNT_REQUIRED' }, 403);
    const owner = auth.actor.userId;
    const cookie = request.cookies.get(SESSION_COOKIE)?.value;
    if (!cookie) return reply({ code: 'SESSION_EXPIRED' }, 401);
    const query = request.nextUrl.searchParams;
    const projectId = query.get('project_id');
    const id = query.get('task_id');
    const all = query.get('all');
    const include = query.get('include_task_id');
    return await db.transaction(async tx => {
      // Hold the account and this exact browser session for both reads.
      // A revocation, group change or opt-out may precede lock acquisition.
      const [account] = await tx.execute<{permitted: boolean; enabled: boolean}>(sql`
        WITH held AS MATERIALIZED (
          SELECT w.expires_at,
            ${oidcMember({strict: projectId !== null || (id === null && all === null)})} AS permitted,
            u.component_preferences->'contextrules' IS DISTINCT FROM 'false'::jsonb AS enabled
          FROM users u JOIN web_sessions w ON w.user_id=u.id
          WHERE u.id=${owner} AND w.id_hash=${sha256Hex(cookie)}
          FOR SHARE OF u,w
        )
        SELECT permitted,enabled FROM held WHERE expires_at>clock_timestamp()`);
      if (!account) return reply({ code: 'SESSION_EXPIRED' }, 401);
      if (!account.permitted) return reply({ code: 'GROUP_REQUIRED' }, 403);
      if (!account.enabled || !componentAvailable('contextrules')) return reply({ code: 'COMPONENT_DISABLED' }, 409);
      const keys = [...query.keys()];
      if (new Set(keys).size !== keys.length || keys.some(key => !['task_id','project_id','all','include_task_id'].includes(key)) ||
          (id !== null && keys.length !== 1) || (all !== null && (all !== '1' || include !== null)) ||
          invalidId(projectId) || invalidId(include)) {
        return reply({ code: 'INVALID_RULES_QUERY' }, 400);
      }
      if (id === null) {
        // Explicit navigation can open one task for authoring its first
        // rule. It still has to pass the owner and project checks below.
        const applied = all ? null : await appliedTasks(tx, owner, projectId);
        const visible = applied && new Set(applied.keys());
        if (include) visible?.add(include);
        if (projectId !== null) {
          const tasks = await projectTasks(tx, owner, projectId, visible);
          return reply({projectId, tasks});
        }
        const tasks = await tx.execute<RuleTask>(sql`
          SELECT t.id, parent.id AS "parentId", t.title, t.completed
          FROM tasks t LEFT JOIN tasks parent ON parent.id=t.parent_id AND parent.owner_user_id=${owner}
          WHERE t.owner_user_id=${owner}
            ${visible ? sql`AND t.id IN (SELECT jsonb_array_elements_text(${JSON.stringify([...visible])}::jsonb))` : sql``}
          ORDER BY t.completed, t.position, t.updated_at DESC, t.id`);
        if (applied) {
          // A hidden parent must not reappear as a folder or break linking.
          const shown = new Set(tasks.map(task => task.id));
          for (const task of tasks) {
            const path = applied.get(task.id)?.ancestry;
            task.parentId = path ? path.slice(0,-1).reverse().find(id => shown.has(id)) ?? null :
              task.parentId && shown.has(task.parentId) ? task.parentId : null;
          }
        }
        return reply({ tasks });
      }
      if (!id || id.length > 256 || id.includes('\0')) return absent();

      const { prompt, snapshot } = await taskSnapshot(tx, owner, id);
      if (!prompt) return absent();
      const response = reply(prompt);
      if (snapshot) response.headers.set(taskSnapshotHeader, snapshot);
      return response;
    });
  } catch {
    return reply({ code: 'RULES_UNAVAILABLE' }, 500);
  }
}
