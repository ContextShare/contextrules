import { oidcMember } from '@/lib/oidc-access';
import { sql } from 'drizzle-orm';
import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { boundedText } from '@/lib/bounded-body';
import { componentAvailable } from '@/lib/component-settings';
import { db } from '@/lib/db';
import { validFile } from '@/lib/rules/guard.mjs';
import { catalog, RuleProblem, ruleScope } from '@/lib/rules/library-scope';
import { changeRules, ruleHistory, snapshots } from '@/lib/rules/library-store';
import { authorizeSession } from '@/lib/session-access';
import { ruleActivity, ruleSessions, sessionActivity } from '@/lib/rules/activity';
import { annotatePreview, changeOverride } from '@/lib/rules/decisions';
import { globalScope } from '@/lib/rules/library-contract';
import { previewLibrary } from '@/lib/rules/resolve-library';
import { taskSnapshotHeader } from '@/lib/rules/task-prompts';
import { taskSnapshot } from '@/lib/rules/task-snapshot';
import { authenticateUi } from '@/lib/ui-auth';
import { readTaskGrouping } from '@/lib/task-grouping';
import { CSRF_HEADER, csrfMatches, SESSION_COOKIE, sha256Hex } from '@/lib/web-session';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const key = z.string().min(1).max(256).regex(/^[^\x00-\x1f\x7f]+$/);
const ruleId = z.string().uuid().transform(value => value.toLowerCase());
const revision = z.number().int().min(1).max(2147483646);
const rationale = z.string().trim().min(1).max(500);
const scope = { projectId: key, taskId: key.nullable() };
const access = z.object({ task_id: key.optional() }).strict().or(z.object({grouping:z.literal('1')}).strict());
const history = z.object({
  task_id: key.optional(), project_id: key, rule_id: ruleId,
  before: z.string().regex(/^[1-9]\d{0,9}$/).transform(Number).pipe(z.number().min(2).max(2147483647)).optional(),
  limit: z.string().regex(/^[1-9]\d?$/).transform(Number).pipe(z.number().max(64)).optional(),
}).strict();
const cursor=z.string().regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z\|[a-zA-Z0-9_-]{1,128}$/)
  .refine(v=>Number.isFinite(Date.parse(v.split('|')[0]))).optional();
const activity = z.union([
  z.object({activity:z.literal('session'),task_id:key,session_id:key,project_id:key.optional(),before:cursor,
    filter:z.enum(['checks','reads','reports','offers']).optional(),scope:z.enum(['global','project','task']).optional()}).strict(),
  z.object({activity:z.literal('sessions'),q:key.optional(),all:z.literal('1').optional(),
    offset:z.string().regex(/^\d{1,7}$/).transform(Number).optional()}).strict(),
  z.object({activity:z.literal('summary'),task_id:key.optional(),project_id:key,
    defaults:z.literal('1').optional(),sort:z.enum(['reads','useful','recent','applies','cost']).optional(),
    limit:z.enum(['10','25','50']).transform(Number).optional(),
    offset:z.string().regex(/^\d{1,7}$/).transform(Number).optional()}).strict(),
  z.object({activity:z.literal('export'),task_id:key.optional(),project_id:key,
    defaults:z.literal('1').optional(),rule_id:ruleId.optional(),
    revision:z.string().regex(/^[1-9]\d{0,9}$/).transform(Number).pipe(revision).optional(),
  }).strict().refine(q=>(!q.revision || !!q.rule_id) && !(q.defaults && q.task_id)),
  z.object({activity:z.literal('history'),task_id:key.optional(),project_id:key,rule_id:ruleId,
    before:cursor}).strict(),
]);
const selection = z.object({
  ...scope, paths: z.array(z.string().refine(p => validFile(p))).max(256).nullable(),
}).strict();
const changes = z.union([
  z.object({
    action:z.literal('setGrouping'), projectId:z.literal(globalScope), taskId:z.null(),
    version:ruleId.nullable(), rule:z.object({id:ruleId,revision}).strict().nullable(),
    groups:z.array(z.object({label:z.string().trim().min(1).max(256).regex(/^[^\x00-\x1f\x7f]+$/),
      parentId:key,isDefault:z.boolean()}).strict()).max(128),
  }).strict(),
  z.object({ ...scope, action: z.enum(['bind', 'unbind']) }).strict(),
  z.object({
    ...scope, action: z.literal('save'), id: ruleId.nullable(), revision: revision.or(z.literal(0)),
    projectPrompt: z.literal(true).optional(),
    condition: z.string().trim().min(1).max(1000),
    title: z.string().trim().min(1).max(100).regex(/^[^\x00-\x1f\x7f]+$/), rationale,
    text: z.string().max(65536).refine(value => !!value.trim()), paths: z.array(z.string().refine(p => validFile(p, true))).max(16),
  }).strict(),
  z.object({ ...scope, action: z.literal('approveOverride'), id: ruleId, revision,
    key: z.string().regex(/^[a-f0-9]{64}$/), sessionId: key, applies: z.boolean(), rationale,
    minutes: z.number().int().min(1).max(1440) }).strict(),
  z.object({ ...scope, action: z.literal('revokeOverride'), id: ruleId, revision,
    key: z.string().regex(/^[a-f0-9]{64}$/), sessionId: key, overrideId: ruleId }).strict(),
  z.object({ ...scope, action: z.enum(['retire', 'publish']), id: ruleId, revision, rationale }).strict(),
]);

function reply(data: unknown, status = 200) {
  return NextResponse.json(data, { status, headers: { 'Cache-Control': 'private, no-store' } });
}

async function parse(request: NextRequest, method: 'GET' | 'POST' | 'PUT') {
  const query = request.nextUrl.searchParams;
  if (method === 'GET') {
    if ([...query.keys()].some(k => query.getAll(k).length !== 1)) throw new RuleProblem('INVALID_RULES_QUERY', 400);
    const values = Object.fromEntries(query);
    const q = activity.or(history).or(access).parse(values);
    return { method, taskId: ('task_id' in q ? q.task_id : null) ?? null, query: q };
  }
  if (query.size || request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') {
    throw new RuleProblem('INVALID_RULES_QUERY', 400);
  }
  const data: unknown = JSON.parse(await boundedText(request, 512 * 1024));
  return method === 'PUT' ? { method, change: changes.parse(data) } : { method, selection: selection.parse(data) };
}

async function serve(request: NextRequest, method: 'GET' | 'POST' | 'PUT') {
  try {
    const auth = await authenticateUi(request);
    if ('error' in auth) return reply({ code: auth.code }, auth.status);
    if (auth.actor.kind !== 'user') return reply({ code: 'ACCOUNT_REQUIRED' }, 403);
    const owner = auth.userId;
    const cookie = request.cookies.get(SESSION_COOKIE)?.value;
    if (!cookie) return reply({ code: 'SESSION_EXPIRED' }, 401);
    const input = await parse(request, method);
    const expected = request.headers.get(taskSnapshotHeader);
    const taskId = input.method === 'PUT' ? input.change.taskId :
      input.method === 'POST' ? input.selection.taskId : input.taskId;
    if (expected !== null && (!taskId || !/^[a-f0-9]{64}$/.test(expected))) {
      throw new RuleProblem('INVALID_RULES_QUERY', 400);
    }
    if (input.method==='GET' && 'session_id' in input.query &&
        await authorizeSession(auth.actor,input.query.session_id,'Cannot open rule history')) {
      throw new RuleProblem('SESSION_NOT_FOUND',404);
    }
    const data = await db.transaction(async tx => {
      const [account] = await tx.execute<{ permitted: boolean; enabled: boolean; csrf_hash: string }>(sql`
        WITH held AS MATERIALIZED (
          SELECT w.csrf_hash,w.expires_at,
            ${oidcMember({strict:true})} AS permitted,
            u.component_preferences->'contextrules' IS DISTINCT FROM 'false'::jsonb AS enabled
          FROM users u JOIN web_sessions w ON w.user_id=u.id
          WHERE u.id=${owner} AND w.id_hash=${sha256Hex(cookie)} FOR SHARE OF u,w
        )
        SELECT permitted,enabled,csrf_hash FROM held WHERE expires_at>clock_timestamp()`);
      if (!account) throw new RuleProblem('SESSION_EXPIRED', 401);
      if (!account.permitted) throw new RuleProblem('GROUP_REQUIRED', 403);
      if (!account.enabled || !componentAvailable('contextrules')) throw new RuleProblem('COMPONENT_DISABLED');
      if (method !== 'GET' && !csrfMatches(request.headers.get(CSRF_HEADER), account.csrf_hash)) {
        throw new RuleProblem('CSRF_REJECTED', 403);
      }
      if (input.method === 'PUT') {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(51,hashtext(${owner}))`);
      }
      // Standalone library requests have no task text to combine. For a
      // combined view, check its exact prompt under the same snapshot as
      // the protected read or write. The fingerprint never grants access.
      if (input.method==='GET' && 'grouping' in input.query) return readTaskGrouping(tx,owner);
      const target = await ruleScope(tx, owner, taskId);
      if (expected !== null && taskId) {
        const current = await taskSnapshot(tx, owner, taskId);
        if (current.snapshot !== expected) throw new RuleProblem('TASK_PROMPT_CHANGED');
      }
      if (input.method === 'PUT') {
        if (input.change.action === 'approveOverride' || input.change.action === 'revokeOverride') {
          return changeOverride(tx, target, input.change);
        }
        return changeRules(tx, target, input.change);
      }
      if (input.method === 'POST') {
        const rows=await snapshots(tx,target,input.selection.projectId);
        if (target.taskId && target.global?.published && input.selection.projectId!==globalScope) {
          rows.unshift(...await snapshots(tx,target,globalScope,true));
        }
        const preview = previewLibrary(input.selection,rows,target.ancestry);
        return annotatePreview(tx, target, preview);
      }
      if ('activity' in input.query) {
        const q=input.query;
        if (q.activity==='sessions') return ruleSessions(tx,owner,q.offset,q.q,q.all==='1');
        if (q.activity==='session') return sessionActivity(tx,target,q);
        return ruleActivity(tx,target,q);
      }
      if (!('rule_id' in input.query)) return catalog(target);
      const { project_id, rule_id, before, limit } = input.query;
      return ruleHistory(tx, target, project_id, rule_id, before, limit);
    }, { isolationLevel: 'serializable' });
    const response = 'markdown' in data ? new NextResponse(data.markdown, {headers:{
      'Cache-Control':'private, no-store',
      'Content-Type':'text/markdown; charset=utf-8',
      'Content-Disposition':'attachment; filename="'+data.filename+'"',
      'X-Content-Type-Options':'nosniff',
    }}) : reply(data);
    if (expected !== null) response.headers.set(taskSnapshotHeader, expected);
    return response;
  } catch (error) {
    if (error instanceof RuleProblem) return reply({ code: error.code }, error.status);
    if (error instanceof z.ZodError || error instanceof SyntaxError) return reply({ code: 'INVALID_RULES_QUERY' }, 400);
    if (error instanceof Error && error.message === 'BODY_TOO_LARGE') return reply({ code: 'BODY_TOO_LARGE' }, 413);
    const pg = error as { code?: string; cause?: {code?: string} };
    if (['40001', '23505', '40P01'].includes(pg?.code ?? pg?.cause?.code ?? '')) {
      return reply({ code: 'RULE_CHANGED' }, 409);
    }
    return reply({ code: 'RULES_UNAVAILABLE' }, 500);
  }
}

export async function GET(request: NextRequest) { return serve(request, 'GET'); }
export async function POST(request: NextRequest) { return serve(request, 'POST'); }
export async function PUT(request: NextRequest) { return serve(request, 'PUT'); }
