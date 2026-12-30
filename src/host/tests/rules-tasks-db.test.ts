import { randomBytes, randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { postgresSuite, type TestSql } from './isolated-postgres';
import { expectJson, jsonRequest, loginFor, loginPair, type Login } from './route-request';
import { beforeAll, expect, it, vi } from 'vitest';
import { ruleHash } from '../src/lib/rules/guard.mjs';

postgresSuite('rules', 'personal Rules task prompts (disposable PostgreSQL)', database => {
  const token = randomBytes(32).toString('hex');
  let sql: TestSql;
  let route: typeof import('../src/app/api/v1/rules/tasks/route');
  let owner: Login, other: Login;
  beforeAll(async () => {
    sql = await database.migrate({
      PCP_RULES_ENABLED: 'true', PCP_BREAK_GLASS_ADMIN_LOGIN: '1', PCP_ADMIN_TOKEN: token,
    });
    await sql`INSERT INTO users (id,oidc_issuer,oidc_sub,display_name,is_admin) VALUES
      ('owner','https://id.test','first','First',false),('other','https://id.test','second','Second',true)`;
    [owner, other] = await loginPair(loginFor, 'owner', 'other');
    route = await import('../src/app/api/v1/rules/tasks/route');
    await sql`INSERT INTO tasks(id,title,owner_user_id,parent_id,description,generated_description) VALUES
      ('outside','Outside private','other',NULL,'Outside private goal',NULL),
      ('legacy','Unowned private',NULL,NULL,NULL,NULL),
      ('root','Root','owner','outside','Replaced description',NULL),
      ('child','Child','owner','root','Generated text','Generated text'),
      ('leaf','Leaf','owner','child','Child assignment',NULL),
      ('private','Restricted','owner','root','Private instructions',NULL)`;
    await sql`INSERT INTO task_published_briefs(task_id,revision,publisher,body) VALUES
      ('root',1,'owner','{"goal":"Old goal"}'),
      ('root',2,'owner','{"goal":"Active goal","constraints":"Use fixture data","acceptance":"Tests pass","sources":["hidden-message"],"extra":"hidden-field"}'),
      ('root',3,'other','{"goal":"Outside private revision"}')`;
    await sql`INSERT INTO task_context_policies(task_id, owner_user_id, enabled, instance_ids, revision, launch_key)
      VALUES ('private','owner',false,'["hidden-instance"]',4,'git:example.test/hidden-project')`;
  }, 30_000);

  async function read(session: Login | null, query = '', status = 200, bearer?: string) {
    const headers: Record<string, string> = {};
    if (session) headers.cookie = '__Host-pcp_session=' + session.sessionValue;
    if (bearer) headers.authorization = 'Bearer ' + bearer;
    const req = new NextRequest('https://pcp.test/api/v1/rules/tasks' + query, {headers});
    return expectJson(route.GET(req), status, 'private, no-store');
  }

  it('never treats session visibility, break-glass access or an admin role as brief ownership', async () => {
    await read(null, '', 401);
    await read(null, '?task_id=root', 403, token);
    await read(owner, '?task_id=root&task_id=leaf', 400);
    await read(owner, '?session_id=unused', 400);
    const missing = await read(owner, '?task_id=missing', 404);
    expect(await read(owner, '?task_id=outside', 404)).toEqual(missing);
    expect(await read(owner, '?task_id=legacy', 404)).toEqual(missing);
    expect(await read(other, '?task_id=root', 404)).toEqual(missing);
    expect((await read(owner)).tasks).toEqual([]);
    const { tasks } = await read(owner, '?all=1');
    expect(tasks).toHaveLength(4);
    expect(tasks).toContainEqual({ id: 'root', title: 'Root', parentId: null, completed: false });
    expect(JSON.stringify(tasks)).not.toMatch(/outside|legacy|Active goal|description|hidden-/i);
  });

  it('allows an explicit owned task for first-time authoring without listing unrelated tasks', async () => {
    expect((await read(owner, '?include_task_id=leaf')).tasks).toEqual([
      {id:'leaf',title:'Leaf',parentId:null,completed:false},
    ]);
    for (const id of ['outside','legacy','missing']) {
      expect((await read(owner, '?include_task_id=' + id)).tasks).toEqual([]);
    }
    for (const q of ['all=0','all=1&all=1','all=1&task_id=root','include_task_id=',
      'include_task_id=leaf&include_task_id=root','include_task_id=root&all=1','include_task_id=leaf&task_id=leaf']) {
      await read(owner,'?' + q,400);
    }
  });

  it('rechecks required group membership on list and detail without broadening admin access', async () => {
    vi.stubEnv('PCP_OIDC_REQUIRED_GROUP', 'rules-readers');
    try {
      await sql`UPDATE users SET groups_json='["rules-readers"]' WHERE id='owner'`;
      expect((await read(owner, '?all=1')).tasks).toHaveLength(4);
      expect((await read(owner, '?task_id=root')).text).toContain('Active goal');
      await sql`UPDATE users SET groups_json='[]' WHERE id='owner'`;
      for (const query of ['', '?task_id=root']) {
        expect(await read(owner, query, 403)).toEqual({code: 'GROUP_REQUIRED'});
      }
      for (const query of ['', '?project_id=first&all=1']) {
        expect(await read(other, query, 403)).toEqual({code: 'GROUP_REQUIRED'});
      }
      expect((await read(other, '?all=1')).tasks.map((t: {id: string}) => t.id)).toEqual(['outside']);
      await read(other, '?task_id=root', 404);
    } finally {
      vi.stubEnv('PCP_OIDC_REQUIRED_GROUP', '');
    }
  });

  it('lists only owned tasks whose nearest effective links include the requested project', async () => {
    const query = '?project_id=first&all=1';
    const list = async () => (await read(owner, query)).tasks.map((t:{id:string}) => t.id).sort();
    await read(null, query, 401);
    await read(owner, query + '&project_id=second', 400);
    await read(owner, query + '&task_id=leaf', 400);
    await read(owner, '?project_id=', 400);
    await sql`INSERT INTO projects(id,canonical_key,display_name,owner_user_id) VALUES
      ('first','git:example.test/owner/first','First','owner'),('second','name:second','Second','owner')`;
    try {
      await sql`INSERT INTO task_projects(task_id,project_id) VALUES
        ('root','first'),('outside','first'),('legacy','first'),('private','first')`;
      expect((await read(owner, '?project_id=first')).tasks).toEqual([]);
      expect((await read(owner, '?project_id=second&include_task_id=leaf')).tasks).toEqual([]);
      expect((await read(owner, '?project_id=first&include_task_id=leaf')).tasks).toEqual([
        {id:'leaf',title:'Leaf',completed:false},
      ]);
      expect(await list()).toEqual(['child','leaf','root']);
      const catalog = await read(owner, query);
      expect(catalog.projectId).toBe('first');
      expect(catalog.tasks.every((t:object) => Object.keys(t).sort().join() === 'completed,id,title')).toBe(true);
      expect((await read(other, query)).tasks).toEqual([]);
      expect((await read(owner, '?project_id=missing')).tasks).toEqual([]);
      await sql`INSERT INTO rule_task_projects(owner_id,task_id,project_id,repository) VALUES
        ('owner','child','second','name:second')`;
      expect(await list()).toEqual(['root']);
      await sql`INSERT INTO rule_task_projects(owner_id,task_id,project_id,repository) VALUES
        ('owner','child','first','git:example.test/owner/first')`;
      expect(await list()).toEqual(['child','leaf','root']);
      await sql`INSERT INTO task_context_policies(task_id,owner_user_id,enabled,instance_ids,revision,launch_key)
        VALUES ('leaf','owner',true,'["fixture"]',1,'git:example.test/owner/first')`;
      // A repository-only launch hint cannot create a Rules link across a policy boundary.
      expect(await list()).toEqual(['child','root']);
      await sql`INSERT INTO task_projects(task_id,project_id) VALUES ('leaf','first')`;
      expect(await list()).toEqual(['child','leaf','root']);
      await sql`UPDATE task_context_policies SET launch_key='git:example.test/elsewhere' WHERE task_id='leaf'`;
      expect(await list()).toEqual(['child','root']);
      await sql`UPDATE projects SET archived=true WHERE id='first'`;
      expect(await list()).toEqual([]);
    } finally {
      await sql`DELETE FROM task_context_policies WHERE task_id='leaf'`;
      await sql`DELETE FROM projects WHERE id IN ('first','second')`;
    }
  });

  it('applies the same nearest policy and 32-task cap to the picker, sessions, rule scope and prompt', async () => {
    const {db}=await import('../src/lib/db');
    const {ruleScope}=await import('../src/lib/rules/library-scope');
    const {ruleSessions}=await import('../src/lib/rules/activity');
    const scope=(id:string)=>db.transaction(tx=>ruleScope(tx,'owner',id));
    const sessions=(offset=0)=>db.transaction(tx=>ruleSessions(tx,'owner',offset,'D%TH',true));
    const picker=async (id:string)=>(await read(owner,'?project_id=pcp:global&include_task_id='+id)).tasks;
    await sql`INSERT INTO tasks(id,title,owner_user_id,parent_id)
      SELECT 'd'||n,'Depth '||n,'owner',CASE WHEN n=3 THEN 'private' ELSE 'd'||(n-1) END FROM generate_series(3,33) n`;
    try {
      await sql`INSERT INTO task_context_policies(task_id,owner_user_id,enabled,instance_ids,revision)
        VALUES ('d31','owner',true,'["fixture"]',5)`;
      expect(await scope('d32')).toMatchObject({ancestry:['d31','d32'],policy:{id:'d31',revision:5}});
      expect((await read(owner,'?task_id=d32')).sources).toMatchObject([{id:'d31'},{id:'d32'}]);
      expect(await picker('d32')).toMatchObject([{id:'d32'}]);
      await expect(scope('d33')).rejects.toMatchObject({code:'TASK_NOT_FOUND'});
      expect((await read(owner,'?task_id=d33')).scope).toBe('invalid');
      expect(await picker('d33')).toEqual([]);
      // Newer sessions blocked by policy, overflow or literal search must
      // not consume slots. Each permitted session appears once per page.
      await sql`INSERT INTO sessions(id,title,owner_user_id,task_id,last_message_at) VALUES
        ('depth-disabled','D%th','owner','d30',now()+interval '1 day'),
        ('depth-overflow','D%th','owner','d33',now()+interval '1 day'),
        ('depth-other','Depth','owner','d32',now()+interval '1 day')`;
      await sql`INSERT INTO sessions(id,title,owner_user_id,task_id)
        SELECT 'depth-'||lpad(n::text,2,'0'),'D%th','owner','d32' FROM generate_series(1,31) n`;
      const first=await sessions();
      expect(first.next).toBe(30);
      expect(first.items.map(s=>s.sessionId)).toEqual(Array.from({length:30},(_,i)=>'depth-'+String(i+1).padStart(2,'0')));
      expect(await sessions(30)).toMatchObject({items:[{sessionId:'depth-31'}],next:null});
      await sql`UPDATE task_context_policies SET owner_user_id='other' WHERE task_id='d31'`;
      await expect(scope('d32')).rejects.toMatchObject({code:'TASK_NOT_FOUND'});
      expect(await picker('d32')).toEqual([]);
      expect(await sessions()).toEqual({items:[],next:null});
    } finally {
      await sql`DELETE FROM sessions WHERE id LIKE 'depth-%'`;
      await sql`DELETE FROM tasks WHERE id='d3'`;
    }
  });

  it('shows current Apply choices only, including inherited rules and live session exceptions', async () => {
    const projectId = 'scope', projectRule = randomUUID(), inherited = randomUUID();
    const library = await import('../src/app/api/v1/rules/library/route');
    const path = '/api/v1/rules/library';
    const list = async (query = '') => (await read(owner,query)).tasks as {id:string; parentId:string | null}[];
    const ids = async (query = '') => (await list(query)).map(t=>t.id).sort();
    const sessions = async (query = '') => {
      const req = jsonRequest(path + '?activity=sessions' + query, 'GET', owner);
      const {items} = await expectJson(library.GET(req));
      return items.map((s: {sessionId: string}) => s.sessionId).sort();
    };
    const decide = async (taskId:string, node:string, applies:boolean) => {
      const req = jsonRequest(path, 'POST', owner, {taskId, projectId, paths: []});
      const {rules} = await expectJson(library.POST(req));
      const {key} = rules.find((r:{active:{id:string}})=>r.active.id===node).assessment;
      await sql`INSERT INTO rule_task_decisions(owner_id,task_id,node_id,revision,scope_hash,applies)
        VALUES('owner',${taskId},${node},1,${key},${applies})`;
      return key;
    };
    const digest = ruleHash('Private instruction');
    await sql`INSERT INTO projects(id,canonical_key,display_name,owner_user_id)
      VALUES(${projectId},'name:scope','Scope','owner')`;
    try {
      await sql`INSERT INTO task_projects(task_id,project_id) VALUES ('root',${projectId})`;
      await sql`INSERT INTO sessions(id,title,owner_user_id,task_id) VALUES
        ('worker-a','Worker A','owner','child'),('worker-b','Worker B','owner','leaf')`;
      await sql`INSERT INTO rule_nodes(id,owner_id,project_id,repository,kind,task_id) VALUES
        (${projectRule},'owner',${projectId},'name:scope','addition',null),
        (${inherited},'owner',${projectId},'name:scope','addition','root')`;
      await sql`INSERT INTO rule_bodies(owner_id,digest,body) VALUES ('owner',${digest},'Private instruction')`;
      await sql`INSERT INTO rule_revisions(owner_id,node_id,revision,title,state,digest,rationale,applicability) VALUES
        ('owner',${projectRule},1,'Default','published',${digest},'Reviewed','For this project.'),
        ('owner',${inherited},1,'Inherited','published',${digest},'Reviewed','For this task.')`;
      expect(await ids()).toEqual([]);
      expect(await sessions()).toEqual([]);
      expect(await sessions('&all=1')).toEqual(['worker-a','worker-b']);
      const skip = await decide('child',projectRule,false);
      expect(await ids()).toEqual([]);
      const apply = await decide('leaf',inherited,true);
      expect(await list()).toEqual([{id:'leaf',parentId:null,title:'Leaf',completed:false}]);
      await decide('root',projectRule,true);
      expect(await ids()).toEqual(['leaf','root']);
      expect((await list()).find(t=>t.id==='leaf')?.parentId).toBe('root');
      expect(await ids('?project_id=scope')).toEqual(['leaf','root']);
      expect((await read(other)).tasks).toEqual([]);
      expect(await sessions()).toEqual(['worker-b']);

      await sql`INSERT INTO rule_session_overrides(owner_id,task_id,node_id,revision,scope_hash,session_id,
        applies,rationale,approved_by,expires_at) VALUES
        ('owner','child',${projectRule},1,${skip},'worker-a',true,'Approved','owner',now()+interval '1 hour'),
        ('owner','leaf',${inherited},1,${apply},'worker-b',false,'Approved','owner',now()+interval '1 hour')`;
      expect(await ids()).toEqual(['child','leaf','root']);
      expect(await sessions()).toEqual(['worker-a']);
      await sql`UPDATE rule_session_overrides SET approved_at=now()-interval '2 hours',
        expires_at=now()-interval '1 hour' WHERE session_id='worker-a'`;
      await sql`UPDATE rule_session_overrides SET revoked_at=now() WHERE session_id='worker-b'`;
      expect(await ids()).toEqual(['leaf','root']);
      expect(await sessions()).toEqual(['worker-b']);

      await sql`INSERT INTO rule_revisions(owner_id,node_id,revision,title,state,digest,rationale,applicability) VALUES
        ('owner',${projectRule},2,'Default','draft',${digest},'Proposed','For this project.')`;
      expect(await ids()).toEqual(['leaf','root']);
      await sql`INSERT INTO rule_revisions(owner_id,node_id,revision,title,state,digest,rationale,applicability) VALUES
        ('owner',${projectRule},3,'Default','published',${digest},'Reviewed','For this project.')`;
      expect(await ids()).toEqual(['leaf']);
      await sql`UPDATE projects SET archived=true WHERE id=${projectId}`;
      expect(await ids()).toEqual([]);
      await sql`UPDATE projects SET archived=false WHERE id=${projectId}`;
      expect(await ids()).toEqual(['leaf']);
      await sql`UPDATE tasks SET description='Changed owner brief' WHERE id='leaf'`;
      expect(await ids()).toEqual([]);
      expect(await sessions()).toEqual([]);
    } finally {
      await sql`UPDATE tasks SET description='Child assignment' WHERE id='leaf'`;
      await sql`DELETE FROM sessions WHERE id IN ('worker-a','worker-b')`;
      await sql`DELETE FROM projects WHERE id=${projectId}`;
      await sql`DELETE FROM rule_bodies WHERE owner_id='owner' AND digest=${digest}`;
    }
  }, 20000);

  it('rejects expiry, revocation or reassignment between UI authentication and the task transaction', async () => {
    const auth = await import('../src/lib/ui-auth');
    const web = await import('../src/lib/web-session');
    const authenticate = auth.authenticateUi;
    const probe = vi.spyOn(auth, 'authenticateUi');
    try {
      for (const [change, query] of [['revoke', ''], ['expire', '?task_id=root'], ['reassign', '?task_id=root']]) {
        const session = await web.createWebSession('owner');
        const {sessionValue} = session;
        probe.mockImplementationOnce(async request => {
          const result = await authenticate(request);
          if (change === 'reassign') {
            await sql`UPDATE web_sessions SET user_id='other' WHERE id_hash=${web.sha256Hex(sessionValue)}`;
          } else if (change === 'expire') {
            await sql`UPDATE web_sessions SET expires_at=clock_timestamp() WHERE id_hash=${web.sha256Hex(sessionValue)}`;
          } else {
            await web.destroyWebSession(sessionValue);
          }
          return result;
        });
        expect(await read(session, query, 401)).toEqual({code: 'SESSION_EXPIRED'});
        await web.destroyWebSession(sessionValue);
      }
    } finally {
      probe.mockRestore();
    }
  });

  it('rechecks expiry after waiting for the browser session lock', async () => {
    const web = await import('../src/lib/web-session');
    const session = await web.createWebSession('owner');
    const hash = web.sha256Hex(session.sessionValue);
    const { pending } = await sql.begin(async tx => {
      await tx`SELECT 1 FROM web_sessions WHERE id_hash=${hash} FOR UPDATE`;
      const pending = route.GET(jsonRequest('/api/v1/rules/tasks?task_id=root', 'GET', session));
      // The initial login lookup can read the row. Wait for the protected
      // read to block on this transaction before expiring the session.
      await vi.waitFor(async () => {
        expect(await tx`SELECT 1 FROM pg_locks WHERE NOT granted
          AND pg_backend_pid() = ANY(pg_blocking_pids(pid)) LIMIT 1`).toHaveLength(1);
      }, {timeout: 3000});
      await tx`UPDATE web_sessions SET expires_at=clock_timestamp() WHERE id_hash=${hash}`;
      return { pending };
    });
    expect(await expectJson(pending, 401, 'private, no-store')).toEqual({code: 'SESSION_EXPIRED'});
  }, 10000);

  it('selects the latest owner publication and references in lineage order, then rechecks updates', async () => {
    const result = await read(owner, '?task_id=leaf');
    expect(result.sources).toMatchObject([
      { id: 'root', kind: 'published', revision: '2' }, { id: 'child', kind: 'generated' }, { id: 'leaf', kind: 'description' },
    ]);
    expect(result.text).toMatch(/Active goal[\s\S]*Use fixture data[\s\S]*Tests pass[\s\S]*Generated text[\s\S]*Child assignment/);
    let end = result.text.length;
    for (const source of [...result.sources].reverse()) {
      expect(source.length).toBeGreaterThan(0);
      const start = end - source.length;
      expect(result.text.slice(start,end)).toContain(source.title + ' [' + source.id + ']');
      expect(result.text.slice(start-2,start)).toBe('\n\n');
      end = start - 2;
    }
    expect(result.text.slice(0,end)).toMatch(/reference material only\.$/);
    expect(JSON.stringify(result)).not.toMatch(/outside|hidden-|Old goal|Replaced description/i);
    expect(await read(owner, '?task_id=private')).toEqual({ taskId: 'private', scope: 'disabled', sources: [], text: null });
    await sql`INSERT INTO task_context_policies(task_id,owner_user_id,enabled,instance_ids,revision,launch_key)
      VALUES ('child','owner',true,'["hidden-instance"]',5,'git:example.test/hidden-binding')`;
    const limited = await read(owner, '?task_id=leaf');
    expect(limited).toMatchObject({ scope: 'restricted', policy: { revision: 5, repositoryBound: true } });
    expect(JSON.stringify(limited)).not.toMatch(/Active goal|hidden-|outside/);
    await sql`UPDATE task_context_policies SET owner_user_id='other' WHERE task_id='child'`;
    expect(await read(owner, '?task_id=leaf')).toEqual({taskId:'leaf', scope:'disabled', sources:[], text:null});
    await sql`UPDATE task_context_policies SET owner_user_id='owner', enabled=false WHERE task_id='child'`;
    expect((await read(owner, '?task_id=leaf')).text).toBeNull();
    await sql`UPDATE tasks SET parent_id=NULL WHERE id='leaf'`;
    expect((await read(owner, '?task_id=leaf')).sources).toHaveLength(1);
    const [grants] = await sql`SELECT count(*)::int AS count FROM task_context_grants`;
    expect(grants.count).toBe(0);
  });

  it('honors owner and server opt-outs on both list and detail', async () => {
    await sql`UPDATE users SET component_preferences='{"contextrules":false}'::jsonb WHERE id='owner'`;
    await read(owner, '', 409);
    await read(owner, '?task_id=root', 409);
    await read(other);
    vi.stubEnv('PCP_RULES_ENABLED', 'false');
    await read(other, '?task_id=outside', 409);
  });
});
