import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ruleHash } from '../src/lib/rules/guard.mjs';
import { globalScope } from '../src/lib/rules/library-contract';
import type { TaskGrouping } from '../src/lib/task-grouping';

const base = process.env.PCP_TEST_DATABASE_URL;
const target = base ? new URL(base) : null;
const safe = target && /test/i.test(target.pathname) && (
  ['localhost','127.0.0.1','[::1]'].includes(target.hostname) || /^pcp-dbtest-(?:\d+|local)-\d+-db$/.test(target.hostname)
);
type Login = {sessionValue:string; csrfValue:string};

describe.skipIf(!safe)('Opt-in grouping for new tasks (isolated PostgreSQL)', () => {
  const name = 'pcp_test_grouping_'+randomUUID().replaceAll('-','');
  const token = 'pcpi_'+randomBytes(32).toString('hex');
  const id = randomUUID();
  const scope = {projectId:globalScope,taskId:null};
  const groups = [
    {label:'General Life',parentId:'life',isDefault:true},
    {label:'General Mathematics',parentId:'math',isDefault:false},
    {label:'Study notes',parentId:'notes',isDefault:false},
  ];
  const input = {...scope,action:'setGrouping',version:null,rule:{id,revision:1},groups};
  let raw:ReturnType<typeof postgres>, created=false, login:Login, other:Login;
  let api:typeof import('../src/app/api/v1/rules/library/route');
  let lifecycle:typeof import('../src/app/api/v1/plugin/lifecycle/route');
  let db:typeof import('../src/lib/db').db;
  let resolve:typeof import('../src/lib/task-grouping').resolveTaskGroup;

  async function send(status:number, body?:object, user=login, query='?grouping=1') {
    const method = body ? 'PUT' : 'GET';
    const req = new NextRequest('https://pcp.test/api/v1/rules/library'+(body ? '' : query),{
      method,headers:{cookie:'__Host-pcp_session='+user.sessionValue,'X-PCP-CSRF':user.csrfValue,
        'content-type':'application/json'},body:body ? JSON.stringify(body) : undefined,
    });
    const result = await api[method](req);
    const data = await result.json();
    expect(result.status, data.code).toBe(status);
    expect(result.headers.get('cache-control')).toBe('private, no-store');
    return data;
  }
  const read = async (user=login): Promise<TaskGrouping> => send(200,undefined,user);
  const choose = (hints:Parameters<typeof resolve>[2], owner='owner') =>
    db.transaction(tx=>resolve(tx,owner,hints));
  async function advertised(credential=token,status=200) {
    const {POST}=await import('../src/app/api/v1/plugin/check-in/route');
    const response=await POST(new NextRequest('https://pcp.test/api/v1/plugin/check-in',{
      method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+credential},
      body:JSON.stringify({protocol:1,plugin_version:'0.4.0',agent_version:'test',platform:'linux',
        capabilities:[],applied_revision:0,config_state:'pending',effective_model:null,diagnostics:[]}),
    }));
    const data=await response.json();
    expect(response.status,data.code).toBe(status);
    if (status===200) expect(response.headers.get('cache-control')).toBe('no-store');
    return data.task_grouping;
  }

  async function start(title:string, extra:object={}) {
    const body = {action:'start',native_id:randomUUID(),run_id:randomUUID(),title,...extra};
    const result = await lifecycle.POST(new NextRequest('https://pcp.test/api/v1/plugin/lifecycle',{
      method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+token},
      body:JSON.stringify(body),
    }));
    const data = await result.json();
    expect(result.status,data.code).toBe(200);
    const [task] = await raw`SELECT t.id,t.parent_id,t.topic_id,s.project_id,s.topic_id AS session_topic
      FROM tasks t JOIN sessions s ON s.task_id=t.id WHERE s.id=${data.session_id}`;
    return {body,task};
  }

  beforeAll(async()=>{
    if (!safe || !base || !target) throw Error('Requires a disposable test database');
    const pg=postgres(base,{max:1});
    try { await pg`CREATE DATABASE ${pg(name)}`; created=true; } finally { await pg.end(); }
    target.pathname='/'+name;
    for (const [k,v] of Object.entries({DATABASE_URL:target.href,PCP_RULES_ENABLED:'true',PCP_RULES_DELIVERY:'true',
      PCP_OIDC_REQUIRED_GROUP:'',PCP_BREAK_GLASS_ADMIN_LOGIN:'1',PCP_ADMIN_TOKEN:randomBytes(32).toString('hex'),
      PCP_INSTANCE_SECRET:randomBytes(32).toString('hex')})) vi.stubEnv(k,v);
    execFileSync(process.execPath,['scripts/deploy-init.js'],{env:process.env,stdio:'pipe',timeout:20000});
    raw=postgres(target.href,{onnotice(){}});
    await raw`INSERT INTO users(id,oidc_issuer,oidc_sub,display_name,is_admin)
      VALUES('owner','https://id.test','one','One',false),('other','https://id.test','two','Two',true)`;
    await raw`INSERT INTO topics(id,title,owner_user_id) VALUES ('math-topic','General Mathematics','owner')`;
    await raw`INSERT INTO tasks(id,title,owner_user_id,topic_id,parent_id) VALUES
      ('math','General Mathematics','owner','math-topic',NULL),('life','General Life','owner',NULL,NULL),
      ('notes','Study notes','owner',NULL,NULL),('child','Child','owner',NULL,'life'),
      ('blocked','Private','owner',NULL,NULL),('linked','Project','owner',NULL,NULL),
      ('elsewhere','General Mathematics','other',NULL,NULL),('closed','Finished','owner',NULL,NULL)`;
    await raw`UPDATE tasks SET completed=true WHERE id='closed'`;
    await raw`INSERT INTO task_context_policies(task_id,owner_user_id,enabled,instance_ids)
      VALUES('blocked','owner',false,'[]')`;
    await raw`INSERT INTO projects(id,canonical_key,display_name,owner_user_id)
      VALUES('p1','git:repo.test/team/site','Site','owner')`;
    await raw`INSERT INTO task_projects(task_id,project_id,is_primary) VALUES('linked','p1',true)`;
    await raw`INSERT INTO plugin_instances(id,owner_user_id,device_id,label,token_hash,desired_config,credential_expires_at)
      VALUES('capture','owner','local','Editor',${ruleHash(token)},
        ${raw.json({schema_version:1,sync_enabled:true,poll_seconds:30})},now()+interval '1 day')`;
    const text='Use the corresponding parent.';
    await raw`INSERT INTO rule_bodies(owner_id,digest,body) VALUES('owner',${ruleHash(text)},${text})`;
    await raw`INSERT INTO rule_nodes(id,owner_id,project_id,repository,kind)
      VALUES(${id},'owner',NULL,'pcp:global','addition')`;
    await raw`INSERT INTO rule_revisions(owner_id,node_id,revision,title,state,digest,rationale,applicability)
      VALUES('owner',${id},1,'Group tasks','published',${ruleHash(text)},'Review','When starting a task.')`;
    const {createWebSession}=await import('../src/lib/web-session');
    login=await createWebSession('owner');
    other=await createWebSession('other');
    db=(await import('../src/lib/db')).db;
    resolve=(await import('../src/lib/task-grouping')).resolveTaskGroup;
    api=await import('../src/app/api/v1/rules/library/route');
    lifecycle=await import('../src/app/api/v1/plugin/lifecycle/route');
  },30000);
  beforeEach(async()=>{
    await raw`DELETE FROM rule_task_grouping`;
    await raw`DELETE FROM rule_revisions WHERE node_id=${id} AND revision>1`;
    await raw`DELETE FROM task_context_policies WHERE task_id='math'`;
    vi.stubEnv('PCP_RULES_DELIVERY','true');
    vi.stubEnv('PCP_RULES_ENABLED','true');
  });
  afterAll(async()=>{
    vi.unstubAllEnvs();
    await raw?.end();
    if (!created || !base) return;
    const pg=postgres(base,{max:1});
    try {await pg`DROP DATABASE ${pg(name)} WITH (FORCE)`;} finally {await pg.end();}
  });

  it('requires personal authorization, eligible roots, unique labels and the current version',async()=>{
    const initial=await read();
    expect(initial.rules).toEqual([{id,title:'Group tasks',revision:1}]);
    expect(initial.parents.map(p=>p.id)).toEqual(['life','math','notes']);
    expect((await read(other)).parents.map(p=>p.id)).toEqual(['elsewhere']);
    expect(await read(other)).toMatchObject({version:null,rule:null,rules:[],groups:[]});
    await send(400,undefined,login,'?grouping=1&task_id=life');
    await send(403,input,{...login,csrfValue:'forged'});
    await send(409,input,other);
    await send(400,{...input,projectId:'p1'});
    await send(400,{...input,groups:[{...groups[0],label:'   '}]});
    await send(409,{...input,rule:{id,revision:2}});
    for(const parentId of ['elsewhere','child','closed','blocked','linked','missing']) {
      await send(409,{...input,groups:[{...groups[0],parentId}]});
    }
    await send(409,{...input,groups:[...groups,{...groups[1],label:'general life'}]});
    await send(409,{...input,groups:groups.map(g=>({...g,isDefault:true}))});
    await send(200,input);
    await send(409,input);
    const saved=await read();
    expect(saved.groups).toEqual(groups);
    await send(200,{...input,version:saved.version,rule:null,groups:[]});
    expect(await read()).toMatchObject({version:null,rule:null,groups:[]});
  });

  it('routes explicit labels exactly, uses only an opted-in default and stops on access changes',async()=>{
    expect(await choose({label:'General Life'})).toBeNull();
    await send(200,input);
    expect(await choose({label:' general mathematics '})).toEqual({id:'math',topicId:'math-topic'});
    expect(await choose({label:'Study notes'})).toMatchObject({id:'notes'});
    expect(await choose({label:'study'})).toBeNull();
    expect(await choose({label:'unknown',title:'[General Life] sample'})).toBeNull();
    expect(await choose({title:'[unknown] solve a problem'})).toBeNull();
    expect(await choose({title:'Plan a mathematics conference'})).toMatchObject({id:'life'});
    expect(await choose({label:'General Life'},'other')).toBeNull();
    const {version}=await read();
    await send(200,{...input,version,groups:groups.map(g=>({...g,isDefault:false}))});
    expect(await choose({title:'Plan a mathematics conference'})).toBeNull();
    vi.stubEnv('PCP_RULES_DELIVERY','owner-sha256:'+ruleHash('other'));
    expect(await choose({label:'General Life'})).toBeNull();
    vi.stubEnv('PCP_RULES_DELIVERY','true');
    vi.stubEnv('PCP_RULES_ENABLED','false');
    expect(await choose({label:'General Life'})).toBeNull();
    vi.stubEnv('PCP_RULES_ENABLED','true');
    await raw`INSERT INTO task_context_policies(task_id,owner_user_id,enabled,instance_ids)
      VALUES('math','owner',false,'[]')`;
    expect(await choose({label:'General Mathematics'})).toBeNull();
  });

  it('groups only fresh non-project sessions and preserves explicit roots, categories and retries',async()=>{
    const prior=await start('Collect weekend plans');
    await send(200,input);
    const retry=await start(prior.body.title,prior.body);
    expect(retry.task).toMatchObject({id:prior.task.id,parent_id:null});
    expect((await start('[General Mathematics] Check a proof')).task)
      .toMatchObject({parent_id:'math',topic_id:'math-topic',session_topic:'math-topic'});
    expect((await start('Study notes: Prepare outline')).task.parent_id).toBe('notes');
    expect((await start('Organize groceries')).task.parent_id).toBe('life');
    for (const hint of [{project_key:'git:repo.test/team/site'},{project_key:'git:repo.test/team/missing'},
      {workspace_keys:[ruleHash('no workspace')]},{parent_native_id:randomUUID()}]) {
      expect((await start('Investigate project evidence',hint)).task.parent_id).toBeNull();
    }
    const {ensureTaskForSession,createTask}=await import('../src/lib/task-store');
    await raw`INSERT INTO sessions(id,title,owner_user_id,topic_id,class)
      VALUES('web','Review notes','owner','math-topic','trusted')`;
    expect((await ensureTaskForSession('web','Review notes','math-topic',null,'human')).parentId).toBe('math');
    const explicit=await createTask({ownerUserId:'owner',title:'An intentional root'},'human:owner');
    expect(explicit.parentId).toBeNull();
  },30000);

  it('groups fresh private web sessions, inheriting the selected category in the session, event and response',async()=>{
    const {POST}=await import('../src/app/api/v1/sessions/route');
    async function web(title:string,extra:object={},user=login) {
      const response=await POST(new NextRequest('https://pcp.test/api/v1/sessions',{
        method:'POST',headers:{cookie:'__Host-pcp_session='+user.sessionValue,'X-PCP-CSRF':user.csrfValue,
          'content-type':'application/json'},body:JSON.stringify({title,...extra}),
      }));
      const data=await response.json();
      expect(response.status,data.code).toBe(200);
      const [result]=await raw`SELECT t.parent_id,t.topic_id,s.topic_id AS session_topic,
        e.topic_id AS event_topic,e.details_json->>'topic_id' AS detail_topic FROM sessions s
        JOIN tasks t ON t.id=s.task_id JOIN events e ON e.session_id=s.id AND e.action='session.created'
        WHERE s.id=${data.id}`;
      expect(result).toMatchObject({topic_id:data.topic_id,session_topic:data.topic_id,
        event_topic:data.topic_id,detail_topic:data.topic_id});
      return {parent:result.parent_id,topic:data.topic_id};
    }
    const ungrouped={parent:null,topic:null}, study={parent:'math',topic:'math-topic'};
    expect(await web('First web session')).toEqual(ungrouped);
    await send(200,{...input,groups:groups.map(g=>({...g,isDefault:g.parentId==='math'}))});
    expect(await web('Check a theorem')).toEqual(study);
    await raw`INSERT INTO topics(id,title,owner_user_id) VALUES('other-topic','Study notes','owner')`;
    expect(await web('A different category',{topic_id:'other-topic'})).toEqual({parent:null,topic:'other-topic'});
    expect(await web('Study notes: Organize pages')).toEqual({parent:'notes',topic:null});
    expect(await web('[General Life] Make a plan',{topic_id:'math-topic'})).toEqual(study);
    expect(await web('[Unrecognized] New topic')).toEqual(ungrouped);
    expect(await web('Locked conversation',{mode:'locked'})).toEqual(ungrouped);
    expect(await web('Different account',{},other)).toEqual(ungrouped);
    const {version}=await read();
    await send(200,{...input,version,groups:groups.map(g=>({...g,isDefault:false}))});
    expect(await web('No default selected')).toEqual(ungrouped);
    expect(await web('[General Mathematics] Verify proof')).toEqual(study);
    expect(await raw`SELECT 1 FROM task_context_grants`).toHaveLength(0);
  });

  it('advertises only safe active labels to a synced account upload device, without task or rule metadata',async()=>{
    expect(await advertised()).toBeUndefined();
    const labels=['École','x'.repeat(65),'Two  spaces','</pcp_context>','a$cmd','pcpi_'+'a'.repeat(32)];
    await send(200,{...input,groups:[...groups,...labels.map(label=>({...groups[1],label}))]});
    const expected=[...groups.map(g=>g.label),'École'].sort();
    expect(await advertised('pcpi_'+'f'.repeat(64),401)).toBeUndefined();
    expect(await advertised()).toEqual({version:1,labels:expect.any(Array)});
    expect((await advertised()).labels.sort()).toEqual(expected);
    try {
      await raw`UPDATE users SET component_preferences='{"contextrules":false}' WHERE id='owner'`;
      expect(await advertised()).toBeUndefined();
      expect(await choose({})).toBeNull();
      await raw`UPDATE users SET component_preferences='{}',is_admin=true WHERE id='owner'`;
      vi.stubEnv('PCP_OIDC_USE_ENV','1');
      vi.stubEnv('PCP_OIDC_REQUIRED_GROUP','missing');
      expect(await advertised()).toBeUndefined();
      expect(await choose({label:'General Life'})).toBeNull();
    } finally {
      vi.stubEnv('PCP_OIDC_REQUIRED_GROUP','');
      await raw`UPDATE users SET component_preferences='{}',is_admin=false WHERE id='owner'`;
    }
    await raw`INSERT INTO task_context_policies(task_id,owner_user_id,enabled,instance_ids)
      VALUES('math','owner',false,'[]')`;
    expect(await advertised()).toEqual({version:1,labels:['General Life','Study notes']});
    vi.stubEnv('PCP_RULES_DELIVERY','false');
    expect(await advertised()).toBeUndefined();
    vi.stubEnv('PCP_RULES_DELIVERY','true');
    vi.stubEnv('PCP_RULES_ENABLED','false');
    expect(await advertised()).toBeUndefined();
    vi.stubEnv('PCP_RULES_ENABLED','true');
    await raw`INSERT INTO sessions(id,title,owner_user_id,class) VALUES('scope-example','Scoped','owner','trusted')`;
    for (const [client,purpose,scope,enabled,owner] of [
      ['plugin','upload',null,false,'owner'],['helper','resume',null,true,'owner'],
      ['manual','upload',null,true,'owner'],['plugin','upload','scope-example',true,'owner'],
      ['plugin','upload',null,true,'other'],
    ] as const) {
      const credential='pcpi_'+randomBytes(32).toString('hex');
      await raw`INSERT INTO plugin_instances(id,owner_user_id,device_id,label,token_hash,desired_config,
        credential_expires_at,client_type,purpose,scope_session_id)
        VALUES(${randomUUID()},${owner},${randomUUID()},'Editor',${ruleHash(credential)},
          ${raw.json({schema_version:1,sync_enabled:enabled,poll_seconds:30})},now()+interval '1 day',
          ${client},${purpose},${scope})`;
      expect(await advertised(credential)).toBeUndefined();
    }
  });

  it('keeps the published rule active while editing and pauses on replacement or retirement',async()=>{
    await send(200,input);
    await send(200,{action:'save',...scope,id,revision:1,title:'New instructions',text:'Choose the right parent.',
      paths:[],rationale:'Update',condition:'When starting new work.'});
    expect(await choose({label:'General Life'})).toMatchObject({id:'life'});
    await send(200,{action:'publish',...scope,id,revision:2,rationale:'Replace'});
    expect(await choose({label:'General Life'})).toBeNull();
    expect(await advertised()).toBeUndefined();
    const {version}=await read();
    await send(200,{...input,version,rule:{id,revision:3}});
    expect(await choose({label:'General Life'})).toMatchObject({id:'life'});
    await send(200,{action:'retire',...scope,id,revision:3,rationale:'Retire'});
    expect(await advertised()).toBeUndefined();
    expect(await choose({label:'General Life'})).toBeNull();
  });
});
