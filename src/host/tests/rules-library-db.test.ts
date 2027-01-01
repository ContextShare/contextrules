import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { sql as query } from 'drizzle-orm';
import { fixtureHash, postgresSuite, seedContextPolicy, seedProject, seedTask, type TestSql } from './isolated-postgres';
import { authRequest, expectStatus, jsonRequest, loginFor, loginPair, type Login } from './route-request';
import { beforeAll, expect, it, vi } from 'vitest';
import { ruleHash } from '../src/lib/rules/guard.mjs';

const repository = 'git:example.test/owner/project';
const commit = 'a'.repeat(40);
function file(path: string, text: string, paths: string[] = [], shared = false) {
  const digest = ruleHash(text);
  const blob = createHash('sha1').update('blob ' + Buffer.byteLength(text) + '\0' + text).digest('hex');
  return { path, text, paths, digest, blob, kind: shared ? 'shared' : 'git',
    commit: shared ? 'b'.repeat(40) : commit, repository: shared ? 'git:example.test/owner/shared' : repository };
}
const rules = [
  file('AGENTS.md/AGENTS.md', 'Shared foundation', [], true),
  file('AGENTS.md', 'Project direction'),
  file('docs/AGENTS.md', 'Documentation only', ['docs/**']),
];
const bundle = { ownerTask: 'root', repositories: [{ repository, commit, linkOwnerTask: true, rules }] };
const libraryPath = '/api/v1/rules/library';

postgresSuite('library', 'Conditional Rules import, editor and delivery (isolated database)', database => {
  let sql: TestSql;
  let api: typeof import('../src/app/api/v1/rules/library/route');
  let owner: Login, other: Login;
  const token = randomBytes(32).toString('hex');
  const request = (snapshot: unknown, fingerprint?: string) => spawnSync(process.execPath,
    ['scripts/import-rules.mjs', ...(fingerprint ? ['--apply', fingerprint] : ['--plan'])],
    { input: JSON.stringify(snapshot), encoding: 'utf8', env: process.env, timeout: 15000 });
  function run(snapshot: unknown, fingerprint?: string) {
    const res = request(snapshot, fingerprint);
    expect(res.stderr).toBe('');
    expect(res.status).toBe(0);
    expect(res.stdout).not.toMatch(/Shared foundation|Project direction|owner\/project|Documentation only/);
    return JSON.parse(res.stdout);
  }
  async function http(who: Login | null, method: 'GET'|'POST'|'PUT', expected: number, payload?: unknown,
    search = '', snapshot?: string) {
    const headers: Record<string, string> = { 'content-type':'application/json' };
    if (snapshot !== undefined) headers['X-PCP-Task-Snapshot'] = snapshot;
    const res = await api[method](authRequest(libraryPath + search, method, who, payload, headers));
    const data = await res.json();
    expect(res.status, 'Rules returned ' + (data.code ?? res.status)).toBe(expected);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(res.headers.get('X-PCP-Task-Snapshot')).toBe(expected === 200 ? snapshot ?? null : null);
    return data;
  }
  const selection = { projectId: 'p1', taskId: 'leaf', paths: ['docs/readme.md'] };
  async function markdown(search:string, filename:string) {
    const req = authRequest(libraryPath + search, 'GET', owner, undefined, {}, false);
    const res = await expectStatus(api.GET(req), 200);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(res.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="'+filename+'.md"');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    return res.text();
  }
  const draft = { action:'save', condition:'When writing documentation.', projectId:'p1', taskId:'root', revision:0, id:null,
    title:'Planning', rationale:'Reviewed by the task owner', text:'Parent requirement', paths:[] };
  async function searchIds(userId = 'owner') {
    const { ruleResults } = await import('../src/extensions/rules/search');
    const { db } = await import('../src/lib/db');
    const result = await db.execute<{id:string}>(ruleResults(
      {kind:'user', userId, displayName:'Reader', isAdmin:true},
      {projects:undefined, tasks:undefined, sessions:undefined}, () => query`true`));
    return result.map(row => row.id);
  }
  beforeAll(async () => {
    sql = await database.migrate({
      PCP_RULES_ENABLED: 'true', PCP_RULES_DELIVERY: 'true',
      PCP_BREAK_GLASS_ADMIN_LOGIN: '1', PCP_ADMIN_TOKEN: token,
    });
    await sql`INSERT INTO users(id,oidc_issuer,oidc_sub,display_name,is_admin)
      VALUES('owner','https://id.test','first','Reviewer',true),('other','https://id.test','second','Other',true)`;
    await sql`INSERT INTO projects(id,canonical_key,display_name,owner_user_id)
      VALUES('p1',${repository},'Fixture',NULL),('p2','git:example.test/owner/another','Another','owner'),
        ('hidden','git:example.test/other/project','Foreign','other')`;
    await sql`INSERT INTO tasks(id,title,owner_user_id,parent_id) VALUES
      ('root','Root','owner',NULL),('leaf','Current','owner','root'),('elsewhere','Private','other',NULL),
      ('disabled','Off','owner','root'),('second','Second','owner','root')`;
    await seedContextPolicy(sql, 'disabled', 'owner', false, []);
    await sql`INSERT INTO sessions(id,title,owner_user_id,task_id,project_id)
      VALUES ('home','Worker','owner','leaf','p1')`;
    [owner, other] = await loginPair(loginFor, 'owner', 'other');
    api = await import('../src/app/api/v1/rules/library/route');
  }, 30000);

  it('shows delivery only to the selected account and keeps invalid deployment settings off', async () => {
    const fingerprint = fixtureHash('owner');
    try {
      vi.stubEnv('PCP_RULES_DELIVERY', 'owner-sha256:' + fingerprint);
      const catalog = await http(owner,'GET',200);
      expect(catalog.delivery).toBe(true);
      expect(JSON.stringify(catalog)).not.toContain(fingerprint);
      expect((await http(other,'GET',200)).delivery).toBe(false);
      for (const value of [undefined,'false','true ','owner','owner-sha256:',fingerprint,'owner-sha256:' + fingerprint + ',true']) {
        vi.stubEnv('PCP_RULES_DELIVERY',value);
        expect((await http(owner,'GET',200)).delivery).toBe(false);
      }
    } finally { vi.stubEnv('PCP_RULES_DELIVERY','true'); }
  });

  it('plans without writing, matches immutable Git bytes and preserves unowned project metadata on replay', async () => {
    const plan = run(bundle);
    expect(plan).toMatchObject({ applied:false, projectsToCreate:0, revisionsToAdd:3, linksToAdd:1 });
    expect(await sql`SELECT 1 FROM rule_nodes`).toHaveLength(0);
    expect(request(bundle, 'f'.repeat(64)).stderr).toContain('STALE_PLAN');
    expect(run(bundle, plan.fingerprint)).toMatchObject({ applied:true, revisionsToAdd:3 });
    expect(request(bundle, plan.fingerprint).stderr).toContain('STALE_PLAN');
    const replay = run(bundle);
    expect(run(bundle,replay.fingerprint)).toMatchObject({ revisionsToAdd:0, linksToAdd:0, unchanged:3 });
    expect(await sql`SELECT owner_user_id,display_name FROM projects WHERE id='p1'`)
      .toEqual([{ owner_user_id:null, display_name:'Fixture' }]);
    expect(await sql`SELECT 1 FROM task_projects`).toHaveLength(0);
    expect(await sql`SELECT 1 FROM rule_revisions`).toHaveLength(3);
    expect(await sql`SELECT 1 FROM rule_bodies`).toHaveLength(3);
  },30000);

  it('blocks changed sources, private data, wrong project, invalid Git object IDs and stale updates atomically', async () => {
    const project = bundle.repositories[0];
    const attempt = (item: object, target = repository) => request({ ownerTask:'root',
      repositories:[{ ...project,repository:target,rules:[item] }] });
    const changed = file('AGENTS.md','New proposed rule');
    expect(attempt(changed).stderr).toContain('REVISION_CONFLICT');
    expect(attempt({ ...changed,blob:'0'.repeat(40) }).stderr).toContain('BLOB_MISMATCH');
    expect(attempt({ ...changed,digest:'0'.repeat(64) }).stderr).toContain('DIGEST_MISMATCH');
    expect(attempt(file('AGENTS.md','Bearer ' + 'a'.repeat(24))).stderr).toContain('SECRET_DETECTED');
    const key = 'git:example.test/other/project';
    expect(attempt({ ...changed,repository:key },key).stderr).toContain('PROJECT_IDENTITY_CONFLICT');
    expect(await sql`SELECT 1 FROM rule_revisions`).toHaveLength(3);
    const newKey = 'git:example.test/owner/new';
    const next = { ownerTask:'root', repositories:[{ repository:newKey,commit,rules:[rules[0]] }] };
    const plan = run(next);
    expect(run(next,plan.fingerprint)).toMatchObject({ projectsToCreate:1, revisionsToAdd:1 });
    expect(await sql`SELECT 1 FROM rule_bodies`).toHaveLength(3);
    expect(await sql`SELECT 1 FROM projects WHERE canonical_key=${newKey} AND owner_user_id='owner'`).toHaveLength(1);
  },30000);

  it('preserves a verified renamed repository registration without changing launch policy or creating a duplicate', async () => {
    const old = 'git:github.com/former/repo', current = 'git:github.com/current/repo';
    const source = { ...file('AGENTS.md','Redirected Git'), repository:current };
    const renamed = { ownerTask:'root', repositories:[{
      repository:current,commit,registration:{key:old,githubId:'12345'},rules:[source],
    }] };
    expect(request(renamed).stderr).toContain('REGISTRATION_CONFLICT');
    await seedProject(sql, 'redirected', old, 'Existing', null);
    await sql`UPDATE projects SET git_remotes_json=${sql.json([current.slice(4)])} WHERE id='redirected'`;
    const plan = run(renamed);
    expect(run(renamed,plan.fingerprint)).toMatchObject({projectsToCreate:0,revisionsToAdd:1});
    expect(run(renamed)).toMatchObject({unchanged:1});
    expect(await sql`SELECT 1 FROM projects WHERE canonical_key=${current}`).toHaveLength(0);
    const catalog = await http(owner,'GET',200);
    expect(catalog.projects.find((p:{id:string})=>p.id==='redirected')).toMatchObject({name:'Existing',published:0,drafts:0});
    expect(JSON.stringify(catalog)).not.toMatch(/git:|repository|mirrors|sourceRepository|githubId/);
    const body = await http(owner,'POST',200,{projectId:'redirected',taskId:null,paths:[]});
    expect(body).toMatchObject({rules:[],text:''});
    const [stored]=await sql`SELECT v.source FROM rule_revisions v JOIN rule_nodes n ON v.node_id=n.id
      WHERE n.project_id='redirected' AND n.owner_id='owner'`;
    expect(stored.source).toMatchObject({repository:current,githubId:'12345'});
  }, 30000);

  it('keeps legacy snapshots private and unavailable for search, preview, history or copy',async()=>{
    const projectId='sources', repo='git:example.test/owner/sources';
    await seedProject(sql, projectId, repo, 'Sources', 'owner');
    const nested={...file('external/tools/AGENTS.md','Keep scope.\nCheck tools.\n',['external/tools/**'],true),sourcePath:'AGENTS.md'};
    const project={repository:repo,commit,complete:true,rules:[nested]};
    const input={ownerTask:'root',repositories:[project]};
    const reject=(change:object)=>request({...input,repositories:[{...project,rules:[{...nested,...change}]}]}).stderr;
    expect(reject({paths:[]})).toContain('SHARED_SOURCE_MISMATCH');
    expect(reject({paths:['elsewhere/**']})).toContain('SHARED_SOURCE_MISMATCH');
    expect(reject({sourcePath:'elsewhere/AGENTS.md'})).toContain('SHARED_SOURCE_MISMATCH');
    expect(run(input,run(input).fingerprint)).toMatchObject({scans:1,revisionsToAdd:1,scansChanged:1});
    expect(run(input)).toMatchObject({revisionsToAdd:0,scansChanged:0});
    const view={projectId,taskId:null,paths:['external/tools/a.ts']};
    const [row]=await sql`SELECT n.id,v.source FROM rule_nodes n JOIN rule_revisions v ON v.node_id=n.id
      WHERE n.owner_id='owner' AND n.project_id=${projectId}`;
    expect(row.source).toMatchObject({blob:nested.blob,path:nested.path,sourcePath:'AGENTS.md',
      lines:2,commit:nested.commit,parentCommit:commit});
    expect(await http(owner,'POST',200,view)).toMatchObject({rules:[],text:'',issues:[]});
    expect(await searchIds()).not.toContain(row.id);
    await http(owner,'GET',404,undefined,'?project_id=sources&rule_id='+row.id);
    const activity=await http(owner,'GET',200,undefined,'?activity=summary&project_id=sources');
    expect(activity.rules).toEqual([]);
    expect(activity).not.toHaveProperty('sources');
    expect(JSON.stringify(activity)).not.toContain('Check tools.');
    await http(other,'GET',404,undefined,'?activity=summary&project_id=sources');
    const copy={action:'copySource',taskId:null,projectId,id:row.id,revision:1};
    await http(owner,'PUT',400,copy);
    await http(owner,'PUT',400,{...copy,citation:{path:'forged'}});
    await http(owner,'PUT',404,{...draft,taskId:null,projectId,id:row.id,revision:1});
    await http(owner,'PUT',404,{...copy,action:'publish',rationale:'Reviewed.'});
    const empty={ownerTask:'root',repositories:[{...project,commit:'c'.repeat(40),rules:[]}]};
    const scan=run(empty);
    expect(run(empty,scan.fingerprint)).toMatchObject({revisionsToAdd:0,scansChanged:1});
    const catalog=await http(owner,'GET',200);
    const summary=catalog.projects.find((p:{id:string})=>p.id===projectId);
    expect(summary).toMatchObject({drafts:0,published:0});
    expect(summary).not.toHaveProperty('scan');
    expect(summary).not.toHaveProperty('mirrors');
    expect(await sql`SELECT files,status FROM rule_source_scans WHERE project_id=${projectId}`)
      .toEqual([{files:[],status:'checked'}]);
    await sql`DELETE FROM projects WHERE id=${projectId}`;
  },30000);

  it('enforces account, group, CSRF, membership, path validation and the nearest task policy', async () => {
    await http(null,'GET',401);
    await http({ ...owner, csrfValue:'stale' },'PUT',403,draft);
    await http(other,'GET',404,undefined,'?task_id=root');
    await http(owner,'GET',404,undefined,'?task_id=disabled');
    await http(owner,'POST',404,{ ...selection,projectId:'hidden' });
    await http(owner,'POST',400,{ ...selection,paths:['../private'] });
    await http(owner,'POST',400,{ ...selection,extra:true });
    await http(owner,'PUT',422,{ ...draft,text:'api_key = ' + 'b'.repeat(32) });
    await http(owner,'GET',400,undefined,'?task_id=root&task_id=leaf');
    expect((await http(other,'POST',200,{ ...selection,taskId:null })).rules).toEqual([]);
    vi.stubEnv('PCP_OIDC_REQUIRED_GROUP','current-members');
    try { await http(owner,'GET',403); } finally { vi.stubEnv('PCP_OIDC_REQUIRED_GROUP',''); }
    const library = await http(owner,'GET',200,undefined,'?task_id=leaf');
    expect(library.selected).toBe('p1');
    expect(library.projects.find((p:{id:string}) => p.id==='p1')).toMatchObject({boundBy:'root',drafts:0,published:0});
    expect(await http(owner,'POST',200,selection)).toMatchObject({rules:[],text:''});
    expect(await http(owner,'POST',200,{...selection,paths:null})).toMatchObject({rules:[],text:'',issues:[]});
    for (const scope of [{projectId:'p1',taskId:null},{projectId:'p1',taskId:'root'},{projectId:'pcp:global',taskId:null}]) {
      for (const blank of [undefined,'',' \r\n\t']) {
        await http(owner,'PUT',400,{...draft,...scope,text:blank});
        await http(owner,'PUT',400,{...draft,...scope,condition:blank});
      }
    }
    await http(owner,'PUT',200,{projectId:'p2',taskId:'second',action:'bind'});
    await http(owner,'POST',404,{...selection,taskId:'second'});
    await http(owner,'PUT',200,{projectId:'p2',taskId:'second',action:'unbind'});
    await http(owner,'POST',200,{...selection,taskId:'second'});
  });
  it('pages every revision under the same owner and restores an older condition as a new unpublished draft', async () => {
    const scope = {projectId: 'history', taskId: null};
    await seedProject(sql, 'history', 'git:example.test/owner/history', 'History', 'owner');
    try {
      const original = {...draft,...scope,title:'Docs',text:'Review documentation',paths:['docs/**']};
      const {id} = await http(owner,'PUT',200,original);
      const next = {...draft,...scope,id,title:'Code',text:'Review code',paths:['src/**']};
      await http(owner,'PUT',200,{...next,revision:1});
      await http(owner,'PUT',200,{...scope,action:'publish',id,revision:2,rationale:'Apply code review'});
      await sql`INSERT INTO rule_revisions(owner_id,node_id,revision,title,state,digest,paths,rationale,applicability)
        SELECT owner_id,node_id,n,title,'draft',digest,paths,rationale,applicability
        FROM rule_revisions CROSS JOIN generate_series(4,65) n WHERE node_id=${id}::uuid AND revision=2`;
      const url = '?project_id=history&rule_id=' + id;
      expect(await http(owner,'GET',200,undefined,url + '&limit=1'))
        .toMatchObject({latest:65,next:'65',revisions:[{revision:65}]});
      const first = await http(owner,'GET',200,undefined,url);
      expect(first).toMatchObject({latest:65,next:'2'});
      expect(first.revisions.map((r:{revision:number}) => r.revision))
        .toEqual(Array.from({length:64},(_,i) => 65-i));
      for (const invalid of ['before=0','before=1','before=2.5','before=2147483648','before=3&before=2',
        'limit=0','limit=-1','limit=65','limit=5e1','limit=2&limit=1']) {
        await http(owner,'GET',400,undefined,url + '&' + invalid);
      }
      await http(owner,'GET',400,undefined,'?limit=1');
      await http(other,'GET',404,undefined,url + '&before=2');
      await http(owner,'GET',404,undefined,url + '&before=2&task_id=leaf');
      await http(owner,'GET',404,undefined,'?project_id=p2&rule_id=' + id + '&before=2');
      const page = await http(owner,'GET',200,undefined,url + '&limit=2&before=4');
      expect(page).toMatchObject({latest:65,next:'2',revisions:[{revision:3},{revision:2}]});

      // The cursor still reaches revision 1 after a concurrent write. A draft
      // cannot use the older page to overwrite the newer revision.
      await http(owner,'PUT',200,{...next,revision:65});
      const last = await http(owner,'GET',200,undefined,url + '&before=' + first.next);
      expect(last).toMatchObject({latest:66,next:null,revisions:[{revision:1,text:original.text,paths:original.paths}]});
      const {title,text,paths} = last.revisions[0];
      const restore = {...next,title,text,paths,rationale:'Revisit the original condition'};
      await http(owner,'PUT',409,{...restore,revision:first.latest});
      await http(owner,'PUT',400,{...restore,revision:last.latest,rationale:''});
      expect(await http(owner,'PUT',200,{...restore,revision:last.latest})).toMatchObject({id,revision:67});
      const resolved = await http(owner,'POST',200,{...scope,paths:['src/main.ts']});
      expect(resolved).toMatchObject({text:next.text,rules:[{
        latest:{revision:67,state:'draft',title,text,paths,rationale:restore.rationale},
        active:{revision:3,state:'published',paths:next.paths},match:'path',
      }]});
      expect((await http(owner,'GET',200,undefined,url + '&before=2')).revisions).toEqual(last.revisions);
    } finally { await sql`DELETE FROM projects WHERE id='history'`; }
  });

  it('preserves one private project prompt across revisions, renames, restores and concurrent creation', async () => {
    const scope = {projectId:'local', taskId:null};
    const prompt = {...draft, ...scope, projectPrompt:true, title:'Project prompt', text:'Review local changes'};
    const preview = () => http(owner,'POST',200,{...scope,paths:[]});
    await seedProject(sql, 'local', 'name:local work', 'Local work', 'owner');
    try {
      await http(other,'PUT',404,prompt);
      await http(owner,'PUT',400,{...prompt,paths:['src/**']});
      await http(owner,'PUT',400,{...prompt,title:'   '});
      await http(owner,'PUT',400,{...prompt,taskId:'root',projectId:'p1'});
      await http(owner,'PUT',422,{...prompt,text:'api_key = ' + 'a'.repeat(20)});
      const save = () => api.PUT(jsonRequest(libraryPath, 'PUT', owner, prompt));
      const created = await Promise.all([save(),save()]);
      expect(created.map(r => r.status).sort()).toEqual([200,409]);
      const {id} = await created.find(r => r.ok)!.json();
      expect(await http(owner,'PUT',409,prompt)).toEqual({code:'RULE_CHANGED'});
      expect(await preview()).toMatchObject({text:'',draftPreview:{text:prompt.text,issues:[]},
        rules:[{latest:{projectPrompt:true,revision:1,state:'draft'},active:null}]});
      expect(await searchIds()).toContain(id);
      expect(await searchIds('other')).not.toContain(id);
      await http(owner,'PUT',400,{...draft,...scope,id:id.toUpperCase(),revision:1});
      const regular = await http(owner,'PUT',200,{...draft,...scope,title:prompt.title,text:'Separate rule'});
      await http(owner,'PUT',400,{...prompt,id:regular.id,revision:1});
      const publish = {...scope,action:'publish',id,revision:1,rationale:'Enable project guidance'};
      await http(owner,'PUT',200,publish);
      const active = await preview();
      expect(active.text).toBe(prompt.text);
      expect(active.draftPreview).toBeUndefined();
      await sql`UPDATE projects SET display_name='New name',git_remotes_json='["example.test/Group/One"]'
        WHERE id='local'`;
      await http(owner,'PUT',200,{...prompt,id,revision:2,title:'Review the interface',text:'Unpublished replacement'});
      expect(await preview()).toMatchObject({text:prompt.text,digest:active.digest,
        draftPreview:{text:'Unpublished replacement',issues:[]}});
      const url = '?project_id=local&rule_id=' + id;
      await http(other,'GET',404,undefined,url);
      const history = await http(owner,'GET',200,undefined,url);
      expect(history.revisions).toMatchObject([{revision:3,projectPrompt:true,title:'Review the interface'},{revision:2,projectPrompt:true},
        {revision:1,projectPrompt:true,text:prompt.text}]);
      await http(owner,'PUT',409,{...prompt,id,revision:2});
      const restore = {...prompt,id,revision:3,text:history.revisions[2].text,rationale:'Restore initial revision'};
      await http(owner,'PUT',200,restore);
      expect(await preview()).toMatchObject({text:prompt.text,digest:active.digest,draftPreview:{text:prompt.text}});
      await http(owner,'PUT',200,{...publish,action:'retire',revision:4});
      const retired = await preview();
      expect(retired.text).toBe('');
      expect(retired.draftPreview).toBeUndefined();
      expect(await searchIds()).not.toContain(id);
      expect((await http(owner,'GET',200,undefined,url)).revisions).toHaveLength(5);
      await sql`UPDATE projects SET archived=true WHERE id='local'`;
      await http(owner,'GET',404,undefined,url);
      expect(await searchIds()).not.toContain(regular.id);
    } finally { await sql`DELETE FROM projects WHERE id='local'`; }
  });

  it('preserves explicit change scope when an older client saves or publishes again',async()=>{
    const scope={projectId:'scope-project',taskId:null};
    await seedProject(sql, 'scope-project', 'name:scope-project', 'Scope', 'owner');
    try {
      const save={...draft,...scope,paths:['docs/**']};
      for (const changeScope of ['',null,' ','\n','line\nbreak','text\u2028next','x'.repeat(301)]) {
        await http(owner,'PUT',400,{...save,changeScope});
      }
      await http(owner,'PUT',422,{...save,changeScope:'Bearer '+'X'.repeat(20)});
      const {id}=await http(owner,'PUT',200,save);
      await http(owner,'PUT',200,{...save,id,revision:1,changeScope:'  Documentation and examples  '});
      await http(owner,'PUT',200,{...save,id,revision:2,text:'Check every example.'});
      await http(owner,'PUT',200,{...scope,id,revision:3,action:'publish',rationale:'Reviewed changes'});
      const result=await http(owner,'GET',200,undefined,'?project_id=scope-project&rule_id='+id);
      expect(result.revisions.map((r:{changeScope:string})=>r.changeScope)).toEqual([
        'Documentation and examples','Documentation and examples','Documentation and examples','This project · Matching files']);
      const activity=await http(owner,'GET',200,undefined,'?activity=summary&project_id=scope-project');
      expect(activity.rules).toMatchObject([{title:save.title,condition:save.condition,
        action:'Check every example.',changeScope:'Documentation and examples'}]);
    } finally { await sql`DELETE FROM projects WHERE id='scope-project'`; }
  });

  it('counts each eligible task publication once and disambiguates active project names',async()=>{
    const scope={projectId:'review-one',taskId:'review-task'};
    await sql`INSERT INTO projects(id,canonical_key,display_name,owner_user_id,archived) VALUES
      ('review-one','name:review-one','Review Hub','owner',false),
      ('review-two','name:review-two','review hub','owner',false),
      ('review-old','name:review-old','Review Hub','owner',true)`;
    await seedTask(sql, 'review-task', 'Private test title', 'owner');
    try {
      await sql`INSERT INTO project_aliases(alias_key,project_id) VALUES
        ('git:example.test/old/review','review-one'),('git:example.test/archive/review','review-old')`;
      await sql`INSERT INTO task_projects(task_id,project_id) VALUES ('review-task','review-one')`;
      await http(owner,'PUT',200,{...scope,action:'bind'});
      const {id}=await http(owner,'PUT',200,{...draft,...scope});
      await http(owner,'PUT',200,{...scope,id,action:'publish',revision:1,rationale:'Approved'});
      await http(owner,'PUT',200,{...draft,...scope,id,revision:2,text:'Unpublished edit'});
      async function checkCount(published:number) {
        const catalog=await http(owner,'GET',200);
        const projects=catalog.projects.filter((p:{id:string})=>p.id.startsWith('review-'));
        expect(projects).toHaveLength(2);
        expect(projects).toEqual(expect.arrayContaining([
          expect.objectContaining({id:'review-one',name:'Review Hub · review-one',published,drafts:0}),
          expect.objectContaining({id:'review-two',name:'review hub · review-two',published:0,drafts:0}),
        ]));
        expect(JSON.stringify(projects)).not.toMatch(/review-task|Private test title|Unpublished edit|example\.test/);
        const activity=await http(owner,'GET',200,undefined,'?activity=summary&project_id=review-one');
        expect(activity.total).toBe(published);
      }
      await checkCount(1);
      expect(JSON.stringify(await http(other,'GET',200))).not.toContain('review-one');
      await seedContextPolicy(sql, 'review-task', 'owner', false, []);
      await checkCount(0);
      await sql`DELETE FROM task_context_policies WHERE task_id='review-task'`;
      await http(owner,'PUT',200,{...scope,id,action:'retire',revision:3,rationale:'Retired'});
      await checkCount(0);
    } finally {
      await sql`DELETE FROM tasks WHERE id='review-task'`;
      await sql`DELETE FROM projects WHERE id IN ('review-one','review-two','review-old')`;
    }
  });

  it('copies only authorized published revisions into independent project drafts atomically',async()=>{
    const scope={projectId:'copy-from',taskId:null};
    const target={projectId:'copy-to',taskId:null,paths:[]};
    await sql`INSERT INTO projects(id,canonical_key,display_name,owner_user_id) VALUES
      ('copy-from','name:copy-from','Original','owner'),('copy-to','name:copy-to','Destination','owner')`;
    await seedTask(sql, 'copy-task', 'Private task label', 'owner');
    try {
      await http(owner,'PUT',200,{...scope,taskId:'copy-task',action:'bind'});
      const publish=async (taskId:string|null,text:string)=>{
        const {id}=await http(owner,'PUT',200,{...draft,...scope,taskId,text,paths:['docs/**'],changeScope:'Examples'});
        await http(owner,'PUT',200,{...scope,taskId,id,revision:1,action:'publish',rationale:'Private rationale'});
        return {id,revision:2};
      };
      const one=await publish(null,'First action'), two=await publish('copy-task','Task action');
      await http(owner,'PUT',200,{...draft,...scope,...one,text:'Unpublished edit'});
      const review='?project_id=copy-from&rule_id='+one.id+'&before=3&limit=1';
      const selected=await http(owner,'GET',200,undefined,review);
      expect(selected).toMatchObject({latest:3,revisions:[{revision:2,state:'published',text:'First action'}]});
      expect(selected.revisions).toHaveLength(1);
      await http(other,'GET',404,undefined,review);
      const taskReview='?project_id=copy-from&rule_id='+two.id+'&before=3&limit=1';
      await http(owner,'GET',404,undefined,taskReview);
      expect(await http(owner,'GET',200,undefined,taskReview+'&task_id=copy-task'))
        .toMatchObject({revisions:[{revision:2,state:'published',text:'Task action'}]});
      const copy={...scope,action:'copy',destinationProjectId:'copy-to',rules:[one,two],acknowledgeTaskScope:true};
      const read=()=>http(owner,'POST',200,target);
      await http({...owner,csrfValue:'bad'},'PUT',403,copy);
      await http(other,'PUT',404,copy);
      await http(owner,'PUT',404,{...copy,destinationProjectId:'hidden'});
      await http(owner,'PUT',400,{...copy,destinationProjectId:'pcp:global'});
      await http(owner,'PUT',400,{...copy,destinationProjectId:scope.projectId});
      await http(owner,'PUT',400,{...copy,acknowledgeTaskScope:false});
      await http(owner,'PUT',400,{...copy,rules:[one,one]});
      await http(owner,'PUT',400,{...copy,rules:[]});
      await http(owner,'PUT',400,{...copy,rules:Array(51).fill(one)});
      await http(owner,'PUT',409,{...copy,rules:[one,{...two,revision:1}]});
      await http(owner,'PUT',409,{...copy,rules:[{...one,revision:3}]});
      expect((await read()).rules).toEqual([]);
      const initial={published:0,drafts:2};
      expect(await http(owner,'PUT',200,copy)).toEqual({ok:true,id:null,revision:null,copied:2,skipped:0,destinationCounts:initial});
      const copied=await read();
      expect(copied.rules).toHaveLength(2);
      expect(copied.text).toBe('');
      expect(JSON.stringify(copied)).not.toMatch(/Unpublished edit|Private rationale|Private task label|copy-task/);
      for (const row of copied.rules) {
        expect(row).toMatchObject({active:null,latest:{revision:1,state:'draft',taskId:null,paths:['docs/**'],
          condition:draft.condition,title:draft.title,changeScope:'Examples'}});
        expect([one.id,two.id]).not.toContain(row.latest.id);
      }
      expect(copied.rules.map((r:{latest:{text:string}})=>r.latest.text).sort()).toEqual(['First action','Task action']);
      const bothSkipped={ok:true,id:null,revision:null,copied:0,skipped:2};
      expect(await http(owner,'PUT',200,{...copy,taskId:'copy-task'})).toEqual({...bothSkipped,destinationCounts:initial});
      const first=copied.rules.find((row:{latest:{text:string}})=>row.latest.text==='First action').latest;
      const destination={projectId:target.projectId,taskId:null,id:first.id};
      await http(owner,'PUT',200,{...destination,action:'publish',revision:1,rationale:'Reviewed'});
      // A mix of published and draft matches still has a draft to review.
      const reviewed={published:1,drafts:1};
      expect(await http(owner,'PUT',200,copy)).toEqual({...bothSkipped,destinationCounts:reviewed});
      const published={...copy,rules:[one]};
      const onlyPublished={...bothSkipped,skipped:1,publishedOnly:true};
      expect(await http(owner,'PUT',200,published)).toEqual({...onlyPublished,destinationCounts:reviewed});
      // Neither the other draft nor a newer edit to this very rule matches.
      await http(owner,'PUT',200,{...draft,...destination,revision:2,text:'Different proposed instruction'});
      const edited={published:1,drafts:2};
      expect(await http(owner,'PUT',200,published)).toEqual({...onlyPublished,destinationCounts:edited});
      // Even from a task, copy updates account sidebar counts. A different
      // task contributes its active publication, never its pending draft.
      const linked={projectId:target.projectId,taskId:'copy-destination-task'};
      await seedTask(sql, linked.taskId, 'Destination task', 'owner');
      await http(owner,'PUT',200,{...linked,action:'bind'});
      const {id}=await http(owner,'PUT',200,{...draft,...linked});
      await http(owner,'PUT',200,{...linked,id,action:'publish',revision:1,rationale:'Reviewed'});
      await http(owner,'PUT',200,{...draft,...linked,id,revision:2,text:'Task-only edit'});
      const retry={...published,taskId:'copy-task'};
      expect(await http(owner,'PUT',200,retry)).toEqual({...onlyPublished,destinationCounts:{published:2,drafts:2}});
      await seedContextPolicy(sql,linked.taskId,'owner',false,[]);
      expect(await http(owner,'PUT',200,retry)).toEqual({...onlyPublished,destinationCounts:edited});
      await http(owner,'PUT',200,{...scope,...two,taskId:'copy-task',action:'retire',rationale:'Superseded'});
      await http(owner,'PUT',404,copy);
      expect((await read()).rules).toHaveLength(2);
    } finally {
      await sql`DELETE FROM projects WHERE id IN ('copy-from','copy-to')`;
      await sql`DELETE FROM tasks WHERE id IN ('copy-task','copy-destination-task')`;
    }
  });

  it('keeps the first reviewed summary when equivalent publications are copied in either order',async()=>{
    const scope={projectId:'copy-order',taskId:null};
    const paths=['docs/**','src/**'];
    const publish=async (title:string,filters:string[])=>{
      const {id}=await http(owner,'PUT',200,{...draft,...scope,title,paths:filters,changeScope:'Examples'});
      await http(owner,'PUT',200,{...scope,id,revision:1,action:'publish',rationale:'Reviewed'});
      return {id,revision:2};
    };
    try {
      for (const id of [scope.projectId,'copy-left','copy-right']) await seedProject(sql,id,'name:'+id,id,'owner');
      const left=await publish('Left',paths), right=await publish('Right',[...paths].reverse());
      for (const [destinationProjectId,title,first,second] of [
        ['copy-left','Left',left,right],['copy-right','Right',right,left],
      ] as const) {
        const copy={...scope,action:'copy',destinationProjectId,acknowledgeTaskScope:false,
          rules:[{...first,id:first.id.toUpperCase()},second]};
        expect(await http(owner,'PUT',200,copy)).toMatchObject({copied:1,skipped:1});
        const result=await http(owner,'POST',200,{projectId:destinationProjectId,taskId:null,paths:[]});
        expect(result.rules).toMatchObject([{active:null,latest:{title,condition:draft.condition,text:draft.text,changeScope:'Examples',paths}}]);
      }
    } finally {
      await sql`DELETE FROM projects WHERE id IN ('copy-order','copy-left','copy-right')`;
    }
  });

  it('requires a direct maintenance link in both search and the task library', async () => {
    const scope = {projectId:'device-project',taskId:'device-child'};
    await sql`INSERT INTO projects(id,canonical_key,display_name,owner_user_id,maintenance_device_id)
      VALUES ('device-project','maintenance:local','Local','owner','local-device')`;
    try {
      await sql`INSERT INTO tasks(id,title,owner_user_id,parent_id) VALUES
        ('device-parent','Parent','owner',NULL),('device-child','Child','owner','device-parent')`;
      await sql`INSERT INTO task_projects(task_id,project_id) VALUES
        ('device-parent','device-project'),('device-parent','p2'),('device-child','device-project')`;
      const {id} = await http(owner,'PUT',200,{...draft,...scope});
      const preview = (status:number) => http(owner,'POST',status,{...scope,paths:[]});
      await preview(200);
      expect(await searchIds()).toContain(id);
      expect(await searchIds('other')).not.toContain(id);
      await sql`DELETE FROM task_projects WHERE task_id='device-child'`;
      await preview(404);
      expect(await searchIds()).not.toContain(id);
      await sql`INSERT INTO rule_task_projects(owner_id,task_id,project_id,repository)
        VALUES ('owner','device-child','device-project','maintenance:local')`;
      await preview(404);
      const inherited = await http(owner,'PUT',200,{...draft,...scope,projectId:'p2'});
      const results = await searchIds();
      expect(results).not.toContain(id);
      expect(results).toContain(inherited.id);
    } finally {
      await sql`DELETE FROM tasks WHERE id IN ('device-parent','device-child')`;
      await sql`DELETE FROM projects WHERE id='device-project'`;
    }
  });

  it('uses active remotes for launch policy and refuses to guess between overlapping project definitions', async () => {
    const scope = {projectId:'git-a',taskId:'overlap'};
    const launch = 'git:example.test/owner/overlap';
    const catalog = () => http(owner,'GET',200,undefined,'?task_id=overlap');
    await sql`INSERT INTO projects(id,canonical_key,display_name,owner_user_id,git_remotes_json) VALUES
      ('git-a','name:workspace','Local','owner','["example.test/owner/one","example.test/Owner/Overlap"]'),
      ('git-b',${launch},'Second','owner','[]'),
      ('git-c','name:foreign','Foreign','other','["example.test/owner/overlap"]')`;
    await seedTask(sql, 'overlap', 'Overlapping projects', 'owner');
    await sql`INSERT INTO task_context_policies(task_id,owner_user_id,enabled,instance_ids,launch_key)
      VALUES('overlap','owner',true,'["authorized"]',${launch})`;
    try {
      expect(await catalog()).toMatchObject({selected:null,projects:[{boundBy:null},{boundBy:null}]});
      await http(owner,'POST',404,{...scope,paths:[]});
      await http(owner,'POST',404,{...scope,projectId:'git-c',paths:[]});
      await http(owner,'PUT',200,{...scope,action:'bind'});
      expect((await catalog()).selected).toBe('git-a');
      const {id} = await http(owner,'PUT',200,{...draft,...scope});
      expect(await searchIds()).toContain(id);
      await http(owner,'PUT',200,{...scope,action:'unbind'});
      expect(await searchIds()).not.toContain(id);
      await sql`UPDATE projects SET sync_clock_json='{"git_remotes":{"device":"web"}}' WHERE id='git-b'`;
      expect(await catalog()).toMatchObject({selected:'git-a',projects:[{id:'git-a'}]});
      expect(await searchIds()).toContain(id);
      await sql`UPDATE task_context_policies SET enabled=false WHERE task_id='overlap'`;
      await http(owner,'GET',404,undefined,'?task_id=overlap');
      expect(await searchIds()).not.toContain(id);
      await sql`UPDATE task_context_policies SET enabled=true WHERE task_id='overlap'`;
      await sql`UPDATE projects SET git_remotes_json='[]' WHERE id='git-a'`;
      expect(await catalog()).toMatchObject({selected:null,projects:[]});
      expect(await searchIds()).not.toContain(id);
      await sql`INSERT INTO project_aliases(alias_key,project_id) VALUES (${launch},'git-a')`;
      expect((await catalog()).selected).toBe('git-a');
      await sql`UPDATE projects SET sync_clock_json='{"git_remotes":{"device":"web"}}' WHERE id='git-a'`;
      expect(await catalog()).toMatchObject({selected:null,projects:[]});
    } finally {
      await sql`DELETE FROM tasks WHERE id='overlap'`;
      await sql`DELETE FROM projects WHERE id IN ('git-a','git-b','git-c')`;
    }
  });

  it('binds library reads and changes to the current authorized hierarchy, brief and sharing policy', async () => {
    const tasks = await import('../src/app/api/v1/rules/tasks/route');
    const taskId = 'snapshot-leaf', query = '?task_id=' + taskId;
    const selected = { ...selection, taskId };
    const current = async () => {
      const req = authRequest('/api/v1/rules/tasks' + query, 'GET', owner, undefined, {}, false);
      const result = await expectStatus(tasks.GET(req), 200);
      expect(result.headers.get('cache-control')).toBe('private, no-store');
      const header = result.headers.get('X-PCP-Task-Snapshot');
      expect(header).toMatch(/^[a-f0-9]{64}$/);
      return header!;
    };
    await sql`INSERT INTO tasks(id,title,owner_user_id,parent_id) VALUES
      ('snapshot-root','Root','owner',NULL),('snapshot-other','Another','owner',NULL),
      (${taskId},'Leaf','owner','snapshot-root')`;
    await sql`INSERT INTO rule_task_projects(owner_id,task_id,project_id,repository)
      VALUES('owner',${taskId},'p1',${repository})`;
    try {
      const first = await current();
      await http(owner,'GET',200,undefined,query,first);
      await http(owner,'POST',200,selected,'',first);
      await http(owner,'POST',400,selected,'','malformed');
      await http(owner,'POST',400,{...selected,taskId:null},'',first);
      await http(other,'GET',404,undefined,query,first);
      await http(owner,'POST',404,{...selected,projectId:'hidden'},'',first);
      await http({...owner,csrfValue:'stale'},'PUT',403,{...draft,taskId},'',first);

      const conflict = {code:'TASK_PROMPT_CHANGED'};
      await sql`UPDATE tasks SET title='Updated parent' WHERE id='snapshot-root'`;
      expect(await http(owner,'GET',409,undefined,query,first)).toEqual(conflict);
      expect(await http(owner,'POST',409,selected,'',first)).toEqual(conflict);
      expect(await http(owner,'PUT',409,{...draft,taskId},'',first)).toEqual(conflict);
      expect(await sql`SELECT 1 FROM rule_nodes WHERE task_id=${taskId}`).toHaveLength(0);
      const renamed = await current();
      await sql`UPDATE tasks SET description='Updated instructions' WHERE id=${taskId}`;
      expect(await http(owner,'POST',409,selected,'',renamed)).toEqual(conflict);
      const edited = await current();
      await sql`INSERT INTO task_published_briefs(task_id,revision,publisher,body)
        VALUES (${taskId},1,'owner','{"goal":"Published replacement"}')`;
      expect(await http(owner,'POST',409,selected,'',edited)).toEqual(conflict);
      const published = await current();
      await sql`UPDATE tasks SET parent_id='snapshot-other' WHERE id=${taskId}`;
      expect(await http(owner,'POST',409,selected,'',published)).toEqual(conflict);
      const reparented = await current();
      await sql`INSERT INTO task_context_policies(task_id,owner_user_id,enabled,instance_ids,revision)
        VALUES(${taskId},'owner',true,'["allowed"]',3)`;
      expect(await http(owner,'POST',409,selected,'',reparented)).toEqual(conflict);
      const restricted = await current();
      await sql`UPDATE tasks SET title='Outside the boundary' WHERE id='snapshot-other'`;
      expect(await current()).toBe(restricted);
      await http(owner,'POST',200,selected,'',restricted);
      await sql`UPDATE task_context_policies SET revision=4 WHERE task_id=${taskId}`;
      expect(await http(owner,'GET',409,undefined,query,restricted)).toEqual(conflict);
      const revised = await current();
      await sql`UPDATE task_context_policies SET enabled=false,revision=5 WHERE task_id=${taskId}`;
      await http(owner,'POST',404,selected,'',revised);
    } finally {
      await sql`DELETE FROM tasks WHERE id IN ('snapshot-leaf','snapshot-root','snapshot-other')`;
    }
  });
  it('intersects a launch restriction with nearer bindings without resurrecting an outer project', async () => {
    await http(owner,'PUT',200,{projectId:'p2',taskId:'second',action:'bind'});
    await sql`INSERT INTO task_context_policies(task_id,owner_user_id,enabled,instance_ids,launch_key)
      VALUES('root','owner',true,'["authorized"]',${repository})`;
    try {
      const withConflict = await http(owner,'GET',200,undefined,'?task_id=second');
      expect(withConflict.selected).toBeNull();
      await http(owner,'POST',404,{ ...selection,taskId:'second' });
      await http(owner,'POST',404,{ ...selection,projectId:'p2',taskId:'second' });
      await http(owner,'POST',200,selection);
    } finally {
      await sql`DELETE FROM task_context_policies WHERE task_id='root'`;
      await http(owner,'PUT',200,{projectId:'p2',taskId:'second',action:'unbind'});
    }
  });

  it('requires a safe explicit applicability condition for project and task instructions',async()=>{
    for (const taskId of ['root',null]) {
      for (const condition of [undefined,'','   ','x'.repeat(1001)]) {
        await http(owner,'PUT',400,{...draft,taskId,condition});
      }
      await http(owner,'PUT',422,{...draft,taskId,condition:'token = '+ 'x'.repeat(20)});
    }
  });

  it('keeps drafts isolated, checks exact revisions, and delivers only published additions on verified branches', async () => {
    const { deliveredRules } = await import('../src/lib/rules/delivery');
    const home = {id:'home',ownerUserId:'owner',projectId:'p1',taskId:'leaf'};
    const reader = {owner:'owner',tokenHash:ruleHash('example-reader'),scopeHash:ruleHash('example-grant'),policy:null};
    await sql`INSERT INTO plugin_instances(id,owner_user_id,device_id,label,token_hash,desired_config,credential_expires_at)
      VALUES ('rule-reader','owner','test','Test',${ruleHash('example-connection')},
        '{"schema_version":1,"sync_enabled":true,"poll_seconds":30}',now()+interval '1 hour')`;
    await sql`INSERT INTO session_writer_locks(session_id,run_id,owner_key,expires_at)
      VALUES('home','writer','plugin:rule-reader',now()+interval '1 hour')`;
    const renew = async () => {
      await sql`INSERT INTO task_context_grants(token_hash,scope_hash,session_id,run_id,instance_id,expires_at)
        VALUES(${reader.tokenHash},${reader.scopeHash},'home','writer','rule-reader',now()+interval '1 hour')
        ON CONFLICT DO NOTHING`;
    };
    await renew();
    const read = (paths: string[] | null=null) => deliveredRules(home,reader,['root','leaf'],paths);
    expect(await read()).toBeUndefined();
    const { id } = await http(owner,'PUT',200,draft);
    const publish = {action:'publish',projectId:'p1',taskId:'root',id,revision:1,rationale:'Approved example'};
    expect(await read()).toBeUndefined();
    await http(owner,'PUT',200,publish);
    await http(owner,'PUT',409,publish);
    try {
      vi.stubEnv('PCP_RULES_DELIVERY','owner-sha256:' + ruleHash('other'));
      expect(await read()).toBeUndefined();
      expect(await sql`SELECT 1 FROM rule_deliveries`).toHaveLength(0);
      vi.stubEnv('PCP_RULES_DELIVERY','owner-sha256:' + ruleHash('owner'));
      expect(await read()).toMatchObject({status:'ready',text:'',candidates:[{decision:'pending',condition:draft.condition}]});
      expect(await deliveredRules(home,{...reader,owner:'other'},['root','leaf'],null)).toBeUndefined();
    } finally { vi.stubEnv('PCP_RULES_DELIVERY','true'); }
    expect(await read()).toMatchObject({status:'ready',text:'',candidates:[{decision:'pending',condition:draft.condition}]});
    expect(await deliveredRules(home,{...reader,owner:'other'},['root','leaf'],null)).toBeUndefined();
    expect(await deliveredRules(home,null,['root','leaf'],null)).toBeUndefined();
    expect(await deliveredRules(home,reader,['leaf'],null)).toBeUndefined();
    await http(owner,'PUT',404,{...draft,id,revision:2,taskId:'leaf'});
    await http(owner,'PUT',200,{...draft,id,revision:2,text:'Draft replacement'});
    expect((await read())?.candidates).toMatchObject([{revision:2,decision:'pending'}]);
    const history = await http(owner,'GET',200,undefined,'?project_id=p1&task_id=leaf&rule_id=' + id);
    expect(history.revisions.map((v:{state:string}) => v.state)).toEqual(['draft','published','draft']);
    await http(other,'GET',404,undefined,'?project_id=p1&rule_id=' + id);
    const leaf = await http(owner,'PUT',200,{...draft,taskId:'leaf',text:'Leaf condition',paths:['docs/**']});
    await http(owner,'PUT',200,{...publish,taskId:'leaf',id:leaf.id});
    expect(await read()).toMatchObject({status:'paths_required',text:null});
    expect((await read(['docs/secret-name.txt']))?.candidates).toHaveLength(2);
    expect((await read(['drizzle/002.sql']))?.candidates).toHaveLength(1);
    const ledger = await sql`SELECT manifest,refreshes FROM rule_deliveries`;
    expect(JSON.stringify(ledger)).not.toMatch(/secret-name|Documentation only|Parent requirement|Leaf condition/);
    expect(ledger.some(r=>Number(r.refreshes)>1)).toBe(true);
    await sql`UPDATE plugin_instances SET revoked=true WHERE id='rule-reader'`;
    expect(await read()).toBeUndefined();
    await sql`UPDATE plugin_instances SET revoked=false WHERE id='rule-reader'`;
    await http(owner,'PUT',200,{action:'unbind',projectId:'p1',taskId:'root'});
    expect(await read()).toBeUndefined();
    await http(owner,'PUT',200,{action:'bind',projectId:'p1',taskId:'root'});
    await sql`UPDATE sessions SET project_id='p2' WHERE id='home'`;
    expect(await read()).toBeUndefined();
    expect(await deliveredRules({...home,projectId:'p2'},reader,['root','leaf'],null)).toBeUndefined();
    await sql`UPDATE sessions SET project_id=NULL WHERE id='home'`;
    await renew();
    expect(await deliveredRules({...home,projectId:null},reader,['root','leaf'],null))
      .toMatchObject({status:'paths_required'});
    await sql`UPDATE sessions SET project_id='p1' WHERE id='home'`;
    await renew();
    await http(owner,'PUT',200,{...publish,action:'retire',taskId:'leaf',id:leaf.id,revision:2});
    await http(owner,'PUT',200,{...publish,action:'retire',revision:3});
    expect(await read()).toBeUndefined();
    const { text } = await http(owner,'POST',200,selection);
    expect(text).toBe('');
    await sql`UPDATE users SET component_preferences='{"contextrules":false}' WHERE id='owner'`;
    try {
      await http(owner,'GET',409);
      expect(await read()).toBeUndefined();
    } finally { await sql`UPDATE users SET component_preferences='{}' WHERE id='owner'`; }
  });

  it('requires task links and never derives a rule set from a session assignment', async () => {
    const { deliveredRules } = await import('../src/lib/rules/delivery');
    const home = {id:'assigned-home',ownerUserId:'owner',projectId:'assigned-project',taskId:'assigned-task'};
    const {projectId,taskId} = home;
    const reader = {owner:'owner',tokenHash:ruleHash('assigned-reader'),scopeHash:ruleHash('assigned-grant'),policy:null};
    const scope = {projectId,taskId};
    const prompt = {...draft,projectId,taskId:null,title:'Project prompt',projectPrompt:true,text:'Project guidelines'};
    const catalog = () => http(owner,'GET',200,undefined,'?task_id=' + taskId);
    const read = () => deliveredRules(home,reader,[taskId],null);
    await seedProject(sql, projectId, 'name:notes', 'Notes', 'owner');
    await seedTask(sql, taskId, 'Write notes', 'owner');
    await sql`INSERT INTO sessions(id,title,owner_user_id,task_id,project_id)
      VALUES(${home.id},'Worker','owner',${taskId},${projectId})`;
    await sql`INSERT INTO plugin_instances(id,owner_user_id,device_id,label,token_hash,desired_config,credential_expires_at)
      VALUES ('assigned-reader','owner','notes','Notes',${ruleHash('assigned-connection')},
        '{"schema_version":1,"sync_enabled":true,"poll_seconds":30}',now()+interval '1 hour')`;
    await sql`INSERT INTO session_writer_locks(session_id,run_id,owner_key,expires_at)
      VALUES(${home.id},'assigned-writer','plugin:assigned-reader',now()+interval '1 hour')`;
    await sql`INSERT INTO task_context_grants(token_hash,scope_hash,session_id,run_id,instance_id,expires_at)
      VALUES(${reader.tokenHash},${reader.scopeHash},${home.id},'assigned-writer','assigned-reader',now()+interval '1 hour')`;
    try {
      const virtual = await catalog();
      expect(virtual.selected).toBeNull();
      expect(virtual.projects.find((p:{id:string}) => p.id===projectId)).toMatchObject({boundBy:null});
      await http(owner,'PUT',404,{...draft,...scope});
      const {id} = await http(owner,'PUT',200,prompt);
      expect(await read()).toBeUndefined();
      const publish = {action:'publish',projectId,taskId:null,id,revision:1,rationale:'Publish prompt'};
      await http(owner,'PUT',200,publish);
      const active = await read();
      expect(active).toBeUndefined();
      await http(owner,'PUT',200,{...prompt,id,revision:2,text:'Private pending instructions'});
      expect(await read()).toEqual(active);
      await http(owner,'POST',404,{...scope,paths:[]});
      await http(owner,'PUT',200,{...scope,action:'bind'});
      const task = await http(owner,'PUT',200,{...draft,...scope});
      await http(owner,'PUT',200,{...publish,...scope,id:task.id});
      expect((await read())?.candidates).toMatchObject([{title:prompt.title},{title:draft.title}]);
      expect(await searchIds()).toContain(task.id);
      await http(owner,'PUT',200,{...scope,action:'unbind'});
      expect(await read()).toEqual(active);
      expect(await searchIds()).not.toContain(task.id);
      await http(owner,'GET',404,undefined,'?task_id=' + taskId + '&project_id=' + projectId + '&rule_id=' + task.id);
      await http(owner,'PUT',404,{...draft,...scope,id:task.id,revision:2});
      await sql`UPDATE sessions SET archived=true WHERE id=${home.id}`;
      expect((await catalog()).selected).toBeNull();
      expect(await read()).toBeUndefined();
      await sql`UPDATE sessions SET archived=false,mode='locked' WHERE id=${home.id}`;
      expect((await catalog()).selected).toBeNull();
      expect(await read()).toBeUndefined();
    } finally {
      await sql`DELETE FROM sessions WHERE id=${home.id}`;
      await sql`DELETE FROM plugin_instances WHERE id='assigned-reader'`;
      await sql`DELETE FROM tasks WHERE id=${taskId}`;
      await sql`DELETE FROM projects WHERE id=${projectId}`;
    }
  });

  it('requires an explicit private link for projectless children even when the launch policy selects the project', async () => {
    const { deliveredRules } = await import('../src/lib/rules/delivery');
    const root = { projectId:'p2', taskId:'policy-root' };
    const home = { id:'policy-home', ownerUserId:'owner', projectId:null, taskId:'policy-child' };
    const reader = { owner:'owner', tokenHash:ruleHash('policy-reader'), scopeHash:ruleHash('policy-grant'),
      policy:{ id:root.taskId, revision:1 } };
    await sql`INSERT INTO tasks(id,title,owner_user_id,parent_id) VALUES
      (${root.taskId},'Root','owner',NULL),(${home.taskId},'Subtask','owner',${root.taskId})`;
    await sql`INSERT INTO plugin_instances(id,owner_user_id,device_id,label,token_hash,desired_config,credential_expires_at)
      VALUES ('policy-reader','owner','policy-device','Reader',${ruleHash('policy-connection')},
        '{"schema_version":1,"sync_enabled":true,"poll_seconds":30}',now()+interval '1 hour')`;
    await sql`INSERT INTO task_context_policies(task_id,owner_user_id,enabled,instance_ids,launch_key)
      SELECT ${root.taskId},'owner',true,'["policy-reader"]',canonical_key FROM projects WHERE id=${root.projectId}`;
    await sql`INSERT INTO sessions(id,title,owner_user_id,task_id,project_id)
      VALUES (${home.id},'Worker','owner',${home.taskId},NULL)`;
    await sql`INSERT INTO session_writer_locks(session_id,run_id,owner_key,expires_at)
      VALUES(${home.id},'policy-writer','plugin:policy-reader',now()+interval '1 hour')`;
    await sql`INSERT INTO task_context_grants(token_hash,scope_hash,session_id,run_id,instance_id,policy_task_id,expires_at)
      VALUES(${reader.tokenHash},${reader.scopeHash},${home.id},'policy-writer','policy-reader',${root.taskId},now()+interval '1 hour')`;
    const read = () => deliveredRules(home, reader, [root.taskId,home.taskId], null);
    const catalog = () => http(owner,'GET',200,undefined,'?task_id=' + root.taskId);
    const { id } = await http(owner,'PUT',200,{...draft,...root});
    await http(owner,'PUT',200,{...root,action:'publish',id,revision:1,rationale:'Approved for children'});

    const implicit = { selected:root.projectId, projects:[{ boundBy:root.taskId, removable:false }] };
    expect(await catalog()).toMatchObject(implicit);
    expect((await http(owner,'POST',200,{...root,taskId:home.taskId,paths:[]})).text).toBe(draft.text);
    expect(await read()).toBeUndefined();

    await http(owner,'PUT',200,{...root,action:'bind'});
    expect(await catalog()).toMatchObject({ projects:[{ boundBy:root.taskId, removable:true }] });
    expect(await read()).toMatchObject({ status:'ready', text:'', candidates:[{decision:'pending'}] });
    await http(owner,'PUT',200,{...root,action:'unbind'});
    expect(await catalog()).toMatchObject(implicit);
    expect(await read()).toBeUndefined();
  });
  it('summarizes instructions without exposing headings, inline markup or later sentences',async()=>{
    const {ruleSummary}=await import('../src/lib/rules/activity');
    expect(ruleSummary('Project prompt','## Heading\n\n- Keep **this** short. Ignore the rest.')).toBe('Keep this short.');
    expect(ruleSummary('shared · docs/private/AGENTS.md','<strong>Help</strong> owners. More text.')).toBe('Help owners.');
    expect(ruleSummary('Prompt','保留原始版本。请勿覆盖。')).toBe('保留原始版本。');
    expect(ruleSummary('Guide','Test e.g. v2.4.1 locally. Next sentence.')).toBe('Test e.g. v2.4.1 locally.');
    const name='An intentionally descriptive and fairly long rule title';
    expect(ruleSummary(name,'## Review\n\nCheck the edit. Next step.')).toBe(name);
    expect(ruleSummary(name,'## Review')).toBe(name);
    const long=ruleSummary('Guide','🌏'.repeat(200));
    expect([...long]).toHaveLength(178);
    expect(long).toMatch(/…$/);
  });

  it('paginates tied titles consistently and exports every published rule in full',async()=>{
    const summary='?activity=summary&project_id=pages';
    const download='?activity=export&project_id=pages';
    const get=(params='')=>http(owner,'GET',200,undefined,summary+params);
    const action='## Checklist\n\n- **Review** '+ 'a'.repeat(2200)+'\n- Verify the end.';
    const digest=ruleHash(action);
    await seedProject(sql, 'pages', 'name:pages', 'Pages | One', 'owner');
    try {
      await sql`INSERT INTO rule_bodies(owner_id,digest,body) VALUES('owner',${digest},${action})`;
      await sql`WITH nodes AS (
        INSERT INTO rule_nodes(id,owner_id,project_id,repository,kind)
        SELECT gen_random_uuid(),'owner','pages','name:pages','addition' FROM generate_series(1,52) RETURNING id
      ) INSERT INTO rule_revisions(owner_id,node_id,revision,title,state,digest,rationale,applicability,paths)
        SELECT 'owner',id,1,'Review','published',${digest},'Release','When editing docs.','["docs/**"]' FROM nodes`;
      const first=await get();
      expect(first).toMatchObject({total:52,pageSize:50,next:50});
      expect(first.rules).toHaveLength(50);
      expect(JSON.stringify(first)).not.toContain('Verify the end.');
      const last=await get('&offset=50&limit=10');
      expect(last).toMatchObject({total:52,pageSize:10,next:null});
      expect(last.rules).toHaveLength(2);
      const ids=[...first.rules,...last.rules].map(r=>r.id);
      expect(new Set(ids).size).toBe(52);
      const middle=await get('&limit=25&offset=25');
      expect(middle).toMatchObject({total:52,pageSize:25,next:50});
      expect(middle.rules.map((r:{id:string})=>r.id)).toEqual(ids.slice(25,50));
      expect(await get('&offset=60&limit=10')).toMatchObject({rules:[],total:52,next:null});
      await http(owner,'GET',400,undefined,summary+'&limit=11');
      await http(owner,'GET',400,undefined,download+'&offset=50');
      await http(owner,'PUT',200,{...draft,taskId:null,projectId:'pages',id:ids[0],revision:1,text:'Private pending edits.'});
      const markdownText=await markdown(download,'conditional-rules-pages');
      expect(markdownText).toContain('# Pages \\| One · Conditional rules');
      expect(markdownText).toContain('- `docs/**`');
      expect(markdownText.match(/^### Summary$/gm)).toHaveLength(52);
      expect(markdownText.match(/^### Scope of change$/gm)).toHaveLength(52);
      expect(markdownText).toContain('This project · Matching files');
      expect(markdownText).toContain('### Action\n\n'+action+'\n\n## Review');
      expect(markdownText.match(/^### Statistics$/gm)).toHaveLength(52);
      expect(markdownText.match(/^\| 0 \| 0 \|$/gm)).toHaveLength(52);
      expect(markdownText).not.toContain('Private pending edits.');
      for (const id of ids) expect(markdownText).toContain(id);
    } finally {
      await sql`DELETE FROM projects WHERE id='pages'`;
      await sql`DELETE FROM rule_bodies WHERE digest=${digest}`;
    }
  });

  it('attributes only confirmed reads to the original condition, revision, project and linked task',async()=>{
    const projectId='activity',taskId='feedback-task',session='feedback-run';
    const scope={projectId,taskId};
    const condition='When generating a local report.';
    const text='Keep files private. Second sentence should stay in properties.';
    const key=ruleHash('applied'),delivery=ruleHash('sent');
    const summary='?activity=summary&project_id='+projectId;
    const get=(q=summary)=>http(owner,'GET',200,undefined,q);
    await seedProject(sql, projectId, 'name:reports', 'Reports', 'owner');
    await seedTask(sql, taskId, 'Weekly report', 'owner');
    await sql`INSERT INTO sessions(id,title,owner_user_id,task_id,project_id)
      VALUES(${session},'Report worker','owner',${taskId},${projectId})`;
    try {
      await http(owner,'PUT',200,{...scope,action:'bind'});
      const {id}=await http(owner,'PUT',200,{...draft,...scope,text,condition});
      const history='?activity=history&project_id='+projectId+'&rule_id='+id;
      const publish={...scope,id,action:'publish',revision:1,rationale:'Ready to review'};
      await http(owner,'PUT',200,publish);
      await sql`INSERT INTO rule_task_decisions(owner_id,task_id,node_id,revision,scope_hash,applies,decided_by)
        VALUES('owner',${taskId},${id},2,${key},true,${session})`;
      const manifest=sql.json({status:'ready',revisions:[[id,2,'task','apply',null,key]]});
      await sql`INSERT INTO rule_deliveries(owner_id,session_id,task_id,project_id,digest,manifest,refreshes)
        VALUES('owner',${session},${taskId},${projectId},${delivery},${manifest},4000)`;
      const selected=await get();
      expect(selected.rules).toMatchObject([{summary:draft.title,action:'Keep files private.',condition,reads:0,applies:1,
        tasks:1,lastAction:'apply',bytes:0,taskTitle:'Weekly report'}]);
      expect(JSON.stringify(selected)).not.toMatch(/rationale|source|Second sentence|repository|Report worker/);
      expect((await get(summary+'&defaults=1')).rules).toEqual([]);
      expect((await get(summary+'&task_id='+taskId)).rules[0].decision).toBe('pending');
      await http(other,'GET',404,undefined,summary);
      await http(other,'GET',404,undefined,history);
      await http(owner,'GET',400,undefined,history+'&before=nonsense');
      await http(owner,'GET',400,undefined,summary+'&sort=source');
      await http(owner,'GET',400,undefined,summary+'&project_id=another');
      // Identical times exercise the secondary key in both pages. An
      // unconfirmed response, omitted text and a different key add no votes.
      await sql`INSERT INTO events(id,session_id,action,actor,details_json,created_at)
        SELECT 'evt_check_'||g,${session},'context.usage','user:owner','{}',clock_timestamp()
        FROM generate_series(1,24) g`;
      await sql`INSERT INTO context_retrievals(event_id,owner_id,session_id,task_id,instance_id,run_id,home_hash,
        rule_digest,method,received_at,rules_included)
        SELECT 'evt_check_'||g,'owner',${session},${taskId},'plugin','writer',${key},${delivery},
          CASE WHEN g=24 THEN NULL WHEN g=1 THEN 'read' ELSE 'hook' END,
          CASE WHEN g<24 THEN now() END,g<23 FROM generate_series(1,24) g`;
      await sql`INSERT INTO context_rule_feedback(event_id,rule_key,feedback)
        VALUES('evt_check_1',${key},'useful'),('evt_check_2',${ruleHash('different')},'not_useful')`;
      await http(owner,'PUT',200,{...draft,...scope,id,revision:2,condition:'For a new version.',text:'Keep logs offline.'});
      await http(owner,'PUT',200,{...publish,revision:3});
      const current=await get(summary+'&sort=cost');
      expect(current.rules[0]).toMatchObject({summary:draft.title,action:'Keep logs offline.',condition:'For a new version.',reads:22,applies:1,
        useful:1,unhelpful:0,bytes:22*Buffer.byteLength(text),repeatedBytes:21*Buffer.byteLength(text)});
      const recent=await get(history);
      expect(recent.items).toHaveLength(20);
      const old=await get(history+'&before='+encodeURIComponent(recent.next));
      expect(old.next).toBeNull();
      const all=[...recent.items,...old.items];
      expect(all).toHaveLength(23);
      expect(all.filter(i=>i.action==='read')).toHaveLength(1);
      expect(all.filter(i=>i.feedback==='useful')).toHaveLength(1);
      expect(all.every(i=>i.condition===condition && i.revision===2 && i.sessionId===session && i.taskId===taskId)).toBe(true);
      expect(JSON.stringify(all)).not.toMatch(/Second sentence|evt_check_|receipt|rule_key/);
      const download='?activity=export&project_id='+projectId;
      const single=download+'&rule_id='+id;
      await http(other,'GET',404,undefined,download);
      await http(owner,'GET',409,undefined,single+'&revision=2');
      await http(owner,'GET',400,undefined,download+'&revision=4');
      await http(owner,'GET',400,undefined,download+'&defaults=1&task_id='+taskId);
      expect(await markdown(download+'&defaults=1','conditional-rules-activity')).toContain('No published rules');
      expect(await markdown(single,'rule-'+id)).toContain('| 1 | 0 |');
      await sql`INSERT INTO rule_application_reports(event_id,rule_key,applied,evidence)
        SELECT 'evt_check_'||g,${key},g<>3,'Private application evidence.'
        FROM unnest(ARRAY[1,2,3,23,24]) g`;
      await sql`UPDATE sessions SET title='Report | worker' WHERE id=${session}`;
      expect((await get()).rules[0]).toMatchObject({applies:1,appliedPairs:1,reported:2,notApplied:1});
      const exported=await markdown(single+'&revision=4&task_id='+taskId,'rule-'+id);
      expect(exported).toContain('### Summary\n\n'+draft.title+'\n');
      expect(exported).toContain('### Condition\n\nFor a new version.');
      expect(exported).toContain('### Action\n\nKeep logs offline.');
      expect(exported).toContain('| 1 | 1 |');
      expect(exported).toContain('| Weekly report `feedback-task` | Report \\| worker `feedback-run` |');
      expect(exported).not.toMatch(/Second sentence|evt_check_|Private application evidence|Ready to review/);
      await sql`UPDATE sessions SET archived=true WHERE id=${session}`;
      expect((await get(history)).items).toEqual([]);
      const afterArchive=await markdown(single,'rule-'+id);
      expect(afterArchive).toContain('| 0 | 0 |');
      expect(afterArchive).not.toContain(session);
      await sql`UPDATE sessions SET archived=false WHERE id=${session}`;
      await http(owner,'PUT',200,{...scope,action:'unbind'});
      expect((await get()).rules).toEqual([]);
      expect((await get(history)).items).toEqual([]);
      await http(owner,'GET',404,undefined,single);
      expect(await markdown(download,'conditional-rules-activity')).not.toContain(taskId);
    } finally {
      await sql`DELETE FROM events WHERE session_id=${session}`;
      await sql`DELETE FROM sessions WHERE id=${session}`;
      await sql`DELETE FROM tasks WHERE id=${taskId}`;
      await sql`DELETE FROM projects WHERE id=${projectId}`;
    }
  });
});
