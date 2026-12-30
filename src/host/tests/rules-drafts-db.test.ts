import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ruleHash } from '../src/lib/rules/guard.mjs';
import { ruleScope } from '../src/lib/rules/library-scope';
import { ruleActivity } from '../src/lib/rules/activity';
import { changeRules, ruleHistory, snapshots } from '../src/lib/rules/library-store';
import { resolveLibrary } from '../src/lib/rules/resolve-library';
import { restoreRule } from '../src/components/rules/editor';

const base = process.env.PCP_TEST_DATABASE_URL;
const target = base ? new URL(base) : undefined;
const safe = target && /test/i.test(target.pathname) && (
  ['localhost', '127.0.0.1', '[::1]'].includes(target.hostname) || /^pcp-dbtest-(?:\d+|local)-\d+-db$/.test(target.hostname)
);
const repository = 'git:example.test/owner/project';
const commit = 'a'.repeat(40);
const foreign = 'git:example.test/other/foreign';
const empty = 'git:example.test/owner/empty';
const mirror = 'Original mirror';
const selection = { projectId: 'project', taskId: null, paths: ['docs/intro.md'] };
function draft(path: string, text: string, origin = 'local', paths: string[] = []) {
  return { condition:'When editing this project.', repository, path, origin, paths, commit, text, digest: ruleHash(text) };
}
const docs = draft('docs/AGENTS.md', '\uFEFFPrivate notes\r\n第二行\r\n', 'local', ['docs/**']);
const input = { ownerTask: 'root', drafts: [
  docs, draft('AGENTS.md', 'Checkout draft', 'checkout'),
  draft('.github/instructions/copilot.instructions.md', 'Private assistant notes', 'copilot'),
  draft('.github/copilot-instructions.md', 'Private assistant notes', 'copilot'),
] };

describe.skipIf(!safe)('Conditional Rules inactive draft operator (isolated database)', () => {
  const name = 'pcp_test_drafts_' + randomUUID().replaceAll('-', '');
  let sql: ReturnType<typeof postgres>, created = false;
  let db: typeof import('../src/lib/db').db;
  function request(snapshot: unknown, fingerprint?: string, delivery = 'false') {
    const result = spawnSync(process.execPath, ['scripts/import-rule-drafts.mjs',
      ...(fingerprint ? ['--apply', fingerprint] : ['--plan'])], {
      input: JSON.stringify(snapshot), encoding: 'utf8', timeout: 15000,
      env: { ...process.env, PCP_RULES_DELIVERY: delivery },
    });
    expect(result.stdout + result.stderr).not.toMatch(/Private notes|assistant notes|example\.test|AGENTS\.md|Bearer|postgresql:/);
    return result;
  }
  function run(snapshot: unknown, fingerprint?: string) {
    const result = request(snapshot, fingerprint);
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    const output = JSON.parse(result.stdout);
    expect(Object.keys(output).sort()).toEqual(['applied','drafts','fingerprint','repositories','revisionsToAdd','unchanged']);
    expect(output.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    return output;
  }
  const preview = () => db.transaction(async tx => {
    const scope = await ruleScope(tx, 'owner', null);
    return resolveLibrary(selection, await snapshots(tx, scope, 'project'), scope.ancestry);
  });
  beforeAll(async () => {
    if (!safe || !base || !target) throw new Error('Requires a disposable test database');
    const admin = postgres(base, { max: 1 });
    try { await admin`CREATE DATABASE ${admin(name)}`; created = true; } finally { await admin.end(); }
    target.pathname = '/' + name;
    for (const [k,v] of Object.entries({ DATABASE_URL: target.href, PCP_RULES_ENABLED: 'true', PCP_RULES_DELIVERY: 'false',
      PCP_OIDC_REQUIRED_GROUP: '', PCP_BREAK_GLASS_ADMIN_LOGIN: '1', PCP_ADMIN_TOKEN: randomBytes(32).toString('hex'),
      PCP_INSTANCE_SECRET: randomBytes(32).toString('hex') })) vi.stubEnv(k, v);
    execFileSync(process.execPath, ['scripts/deploy-init.js'], { env: process.env, stdio: 'pipe', timeout: 20000 });
    sql = postgres(target.href, { onnotice() {} });
    db = (await import('../src/lib/db')).db;
    await sql`INSERT INTO users(id,oidc_issuer,oidc_sub,display_name,is_admin)
      VALUES ('owner','https://id.test','one','Owner',true),('other','https://id.test','two','Other',true)`;
    await sql`INSERT INTO projects(id,canonical_key,display_name,owner_user_id)
      VALUES ('project',${repository},'Original',NULL),('empty',${empty},'Empty','owner'),('foreign',${foreign},'Other','other')`;
    await sql`INSERT INTO tasks(id,title,owner_user_id,parent_id)
      VALUES ('root','Root','owner',NULL),('leaf','Leaf','owner','root'),('sibling','Sibling','owner','root'),
        ('another','Other','other',NULL)`;
    const id = randomUUID();
    await sql`INSERT INTO rule_nodes(id,owner_id,project_id,repository,kind,source_key)
      VALUES(${id},'owner','project',${repository},'git','AGENTS.md')`;
    await sql`INSERT INTO rule_bodies(owner_id,digest,body) VALUES('owner',${ruleHash(mirror)},${mirror})`;
    await sql`INSERT INTO rule_revisions(owner_id,node_id,revision,title,state,digest,source,rationale,applicability)
      VALUES('owner',${id},1,'AGENTS.md','mirror',${ruleHash(mirror)},
        ${sql.json({ repository, path: 'AGENTS.md', commit, parentCommit: commit })},'Fixture mirror','When in the repository.')`;
  }, 30000);

  afterEach(async () => {
    await sql`DELETE FROM rule_nodes WHERE kind='addition'`;
    await sql`DELETE FROM projects WHERE id='workspace'`;
    await sql`DELETE FROM rule_bodies WHERE digest<>${ruleHash(mirror)}`;
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await sql?.end();
    if (!created || !base) return;
    const admin = postgres(base, { max: 1 });
    try { await admin`DROP DATABASE ${admin(name)} WITH (FORCE)`; } finally { await admin.end(); }
  });

  it('pins a workspace addition to its registration without a fake Git commit or delivery',async()=>{
    await sql`INSERT INTO projects(id,canonical_key,display_name,owner_user_id)
      VALUES('workspace','name:fixture','Local project','owner')`;
    await sql`INSERT INTO project_workspaces(id,project_id,device_id,device_kind,directory)
      VALUES('w1','workspace','one','windows','fixture')`;
    const source={...draft('client/AGENT.md','Workspace text\nLine two\n','workspace',['client/**']),
      repository:'name:fixture',commit:undefined,workspaceId:'w1'};
    const bundle={ownerTask:'root',drafts:[source]};
    expect(request({...bundle,drafts:[{...source,workspaceId:'unknown'}]}).stderr).toContain('WORKSPACE_CONFLICT');
    expect(request({...bundle,drafts:[{...source,workspaceId:undefined}]}).stderr).toContain('WORKSPACE_REQUIRED');
    const old=run(bundle);
    await sql`UPDATE project_workspaces SET directory='moved' WHERE id='w1'`;
    expect(request(bundle,old.fingerprint).stderr).toContain('STALE_PLAN');
    expect(run(bundle,run(bundle).fingerprint)).toMatchObject({revisionsToAdd:1});
    expect(run(bundle)).toMatchObject({revisionsToAdd:0});
    await db.transaction(async tx=>{
      const scope=await ruleScope(tx,'owner',null);
      expect(await snapshots(tx,scope,'workspace',true)).toEqual([]);
      const [row]=await snapshots(tx,scope,'workspace');
      expect(row.latest).toMatchObject({state:'draft',text:source.text,condition:source.condition});
      expect(row.latest).not.toHaveProperty('citation');
      const [stored]=await sql`SELECT citation FROM rule_revisions WHERE node_id=${row.latest.id}`;
      expect(stored.citation).toMatchObject({path:source.path,workspaceId:'w1',
        digest:source.digest,lines:2,workspace:true,repository:'name:fixture'});
      expect(stored.citation).not.toHaveProperty('commit');
    });
  },30000);

  it('keeps verified earlier provenance private and preserves it after edits without rewriting history',async()=>{
    const placeholder='When working in this repository.';
    const bundle={...input,drafts:input.drafts.map(d=>d===docs ? {...d,condition:placeholder} : d)};
    run(bundle,run(bundle).fingerprint);
    await sql`UPDATE rule_revisions SET citation=NULL WHERE state='draft'`;
    const current=await preview();
    const row=current.rules.find(r=>r.latest.digest===docs.digest)!.latest;
    expect(row.condition).toBe('When the task changes files matching the listed paths.');
    expect(row).not.toHaveProperty('cited');
    const citation={path:docs.path,repository,parentCommit:commit,lines:2,workspace:true,digest:docs.digest,importOrigin:'local'};
    expect(row).not.toHaveProperty('citation');
    const fakeId=randomUUID();
    const imitation=fakeId.slice(0,14)+'8'+fakeId.slice(15);
    await sql`INSERT INTO rule_nodes(id,owner_id,project_id,repository,kind) VALUES(${imitation},'owner','project',${repository},'addition')`;
    await sql`INSERT INTO rule_revisions(owner_id,node_id,revision,title,state,digest,paths,rationale,applicability)
      SELECT owner_id,${imitation},revision,title,state,digest,paths,rationale,applicability FROM rule_revisions WHERE node_id=${row.id}`;
    await db.transaction(async tx=>{
      const scope=await ruleScope(tx,'owner',null);
      const result=await ruleActivity(tx,scope,{project_id:'project',activity:'summary'});
      if (!('rules' in result)) throw new Error('Expected activity summary');
      expect(result).not.toHaveProperty('sources');
      expect(JSON.stringify(result)).not.toMatch(/Private notes|Review imported|git:|citation/);
      const unverified=(await ruleHistory(tx,scope,'project',imitation)).revisions[0];
      expect(unverified).not.toHaveProperty('citation');
      expect(unverified.condition).toBe(placeholder);
      await changeRules(tx,scope,{action:'save',taskId:null,projectId:'project',id:imitation,revision:1,
        title:'Unverified',text:'Unverified edit',paths:[],rationale:'Review',condition:'When reviewing.'});
      expect(await snapshots(tx,scope,'project',true)).toEqual([]);
      await changeRules(tx,scope,{action:'save',taskId:null,projectId:'project',id:row.id,revision:1,
        title:'Edited',text:'Changed wording',paths:[],rationale:'Review',condition:'When editing.'});
      const history=await ruleHistory(tx,scope,'project',row.id);
      expect(history.revisions).toHaveLength(2);
      expect(JSON.stringify(history)).not.toMatch(/citation|git:|base commit/);
    });
    const saved=await sql`SELECT revision,citation FROM rule_revisions WHERE node_id=${row.id} ORDER BY revision`;
    expect(saved).toEqual([{revision:1,citation:null},{revision:2,citation}]);
    expect(await sql`SELECT citation FROM rule_revisions WHERE node_id=${imitation} AND revision=2`)
      .toEqual([{citation:null}]);
  },30000);

  it('converts reviewed instructions once, keeping scope, action bytes and prior decisions intact', async () => {
    const migrate = () => sql.unsafe(readFileSync('drizzle/066_markdown_conditional_rules.sql','utf8'));
    const project = 'legacy';
    const repo = 'git:example.test/owner/legacy';
    await sql`INSERT INTO projects(id,canonical_key,display_name) VALUES('legacy',${repo},'Legacy')`;
    try {
      const files: {path:string;digest:string}[] = [];
      async function seed(path:string, text:string, paths:string[] = [], options: {
        owner?:string; kind?:'git'|'shared'; condition?:string; missing?:boolean; invalid?:boolean;
      } = {}) {
        const {owner='owner',kind='git',condition='When working in the repository scope of this Git mirror.'}=options;
        const id=randomUUID();
        const digest=ruleHash(options.invalid ? text+'changed' : text);
        const source={path,repository:kind==='shared' ? 'git:example.test/team/common' : repo,
          commit,parentCommit:commit,...(kind==='shared' && {sourcePath:'AGENTS.md'})};
        if (!options.missing && owner==='owner') files.push({path,digest});
        await sql`INSERT INTO rule_bodies(owner_id,digest,body) VALUES(${owner},${digest},${text}) ON CONFLICT DO NOTHING`;
        await sql`INSERT INTO rule_nodes(id,owner_id,project_id,repository,kind,source_key)
          VALUES(${id},${owner},${project},${repo},${kind},${path})`;
        await sql`INSERT INTO rule_revisions(owner_id,node_id,revision,title,state,digest,paths,source,rationale,applicability)
          VALUES(${owner},${id},1,${path},'mirror',${digest},${sql.json(paths)},${sql.json(source)},'Snapshot',${condition})`;
      }
      const action='\uFEFF# Test the cart\r\n\r\n- Verify every item.\r\n';
      await seed('AGENTS.md',action);
      await seed('AGENT.md','Run checks.');
      await seed('AGENTS.md/AGENTS.md','Use the team style.',[],{kind:'shared'});
      await seed('packages/tool/AGENTS.md','Review tool changes.',['packages/tool/**'],{kind:'shared'});
      await seed('nested/docs/agent.md','Check links.');
      await seed('client/AGENTS.md','Use the sandbox.',['client/api/**'],{condition:'When reviewing payments.'});
      await seed('removed/AGENTS.md','Stale instructions.',[],{missing:true});
      await seed('blank/AGENTS.md','  \t\n');
      await seed('unsafe/AGENTS.md','Invalid digest.',[],{invalid:true});
      await seed('CODEX.md','A different source.');
      await seed('AGENTS.md',action,[],{owner:'other'});
      for (const state of ['draft','published','retired'] as const) {
        const path=state+'/AGENTS.md';
        const paths=[state+'/**'];
        const text='Old '+state+' instructions.';
        await seed(path,text,paths);
        const digest=ruleHash(text), id=randomUUID();
        const citation={repository:repo,path,digest,commit,parentCommit:commit};
        await sql`INSERT INTO rule_nodes(id,owner_id,project_id,repository,kind)
          VALUES(${id},'owner',${project},${repo},'addition')`;
        await sql`INSERT INTO rule_revisions(owner_id,node_id,revision,title,state,digest,paths,citation,rationale,applicability)
          VALUES('owner',${id},1,'Owner title','draft',${digest},${sql.json(paths)},${sql.json(citation)},'Reviewed','When needed.')`;
        await sql`INSERT INTO rule_revisions(owner_id,node_id,revision,title,state,digest,paths,citation,rationale,applicability)
          VALUES('owner',${id},2,'Owner change',${state},${ruleHash(mirror)},'[]',${sql.json(citation)},'Edited','When editing.')`;
      }
      await sql`INSERT INTO rule_source_scans(owner_id,project_id,repository,status,head,files)
        VALUES('owner',${project},${repo},'checked',${commit},${sql.json(files)})`;
      const previous=await sql`SELECT * FROM rule_revisions ORDER BY node_id,revision`;
      await migrate();
      const once=await sql`SELECT * FROM rule_revisions ORDER BY node_id,revision`;
      await migrate();
      expect(await sql`SELECT * FROM rule_revisions ORDER BY node_id,revision`).toEqual(once);
      expect(once).toEqual(expect.arrayContaining([...previous]));
      await db.transaction(async tx=>{
        const scope=await ruleScope(tx,'owner',null);
        const rows=await snapshots(tx,scope,project);
        const converted=rows.map(r=>r.latest).filter(r=>r.revision===1);
        expect(converted).toHaveLength(6);
        expect(new Set(converted.map(r=>r.title)).size).toBe(6);
        expect(JSON.stringify(converted)).not.toMatch(/mirror|AGENTS?[.]md|git:|citation|Stale instructions|A different source/i);
        const get=(text:string)=>converted.find(r=>r.text===text);
        expect(get(action)).toMatchObject({state:'draft',condition:'When working on this project.',paths:[],digest:ruleHash(action)});
        expect(get('Use the team style.')).toMatchObject({paths:[]});
        expect(get('Review tool changes.')).toMatchObject({paths:['packages/tool/**']});
        expect(get('Check links.')).toMatchObject({paths:['nested/docs/**']});
        expect(get('Use the sandbox.')).toMatchObject({paths:['client/api/**'],condition:'When reviewing payments.'});
        expect((await snapshots(tx,scope,project,true)).map(r=>r.active?.title)).toEqual(['Owner change']);
        const other=await ruleScope(tx,'other',null);
        expect(await snapshots(tx,other,project)).toMatchObject([{active:null,latest:{text:action,state:'draft'}}]);
      });
    } finally {
      await sql`DELETE FROM projects WHERE id=${project}`;
    }
  },30000);

  it('repairs only placeholder conditions on legacy imports and leaves the original revision untouched',async()=>{
    const placeholder='When working in the repository scope of this Git mirror.';
    const bundle={...input,drafts:input.drafts.map(d=>d===docs
      ? {...d,condition:placeholder} : d.path==='AGENTS.md' ? {...d,condition:'When in the repository.'} : d)};
    run(bundle,run(bundle).fingerprint);
    const original=await sql`SELECT * FROM rule_revisions WHERE digest=${docs.digest}`;
    const migration=readFileSync('drizzle/066_markdown_conditional_rules.sql','utf8');
    await sql.unsafe(migration);
    await sql.unsafe(migration);
    const current=await preview();
    expect(current.text).toBe('');
    expect(current.rules).toHaveLength(4);
    const changed=current.rules.find(r=>r.latest.digest===docs.digest);
    expect(changed).toMatchObject({active:null,latest:{revision:2,state:'draft',paths:docs.paths,
      text:docs.text,condition:'When the task changes files matching the listed paths.'}});
    expect(current.rules.filter(r=>r.latest.revision===1)).toHaveLength(2);
    await db.transaction(async tx=>{
      const scope=await ruleScope(tx,'owner',null);
      const latest=changed!.latest;
      const [first]=(await ruleHistory(tx,scope,'project',latest.id,2,1)).revisions;
      expect(first).toMatchObject({revision:1,condition:latest.condition,text:docs.text,paths:docs.paths});
      expect(JSON.stringify(first)).not.toMatch(/Git mirror|citation|cited|base commit/);
      const root=current.rules.find(r=>r.latest.text==='Checkout draft')!.latest;
      expect((await ruleHistory(tx,scope,'project',root.id)).revisions[1].condition).toBe('When working on this project.');
      const owner={projectId:'project',taskId:null};
      const restore=restoreRule(owner,latest,first);
      expect(restore).toMatchObject({action:'save',revision:2,condition:latest.condition});
      await changeRules(tx,scope,restore!);
      const history=await ruleHistory(tx,scope,'project',latest.id);
      expect(history.revisions.map(r=>r.revision)).toEqual([3,2,1]);
      expect(history.revisions[0]).toMatchObject({state:'draft',condition:latest.condition,text:docs.text});
      // A later author can use the same words deliberately, as can a new rule.
      for (const [id,revision] of [[latest.id,3],[null,0]] as const) {
        const written=await changeRules(tx,scope,{...owner,action:'save',id,revision,title:'Owner wording',
          condition:placeholder,text:placeholder,paths:[],rationale:'Keep this wording.'});
        expect((await ruleHistory(tx,scope,'project',written.id!)).revisions[0])
          .toMatchObject({condition:placeholder,text:placeholder});
      }
    });
    expect(await sql`SELECT * FROM rule_revisions WHERE digest=${docs.digest} AND revision=1`).toEqual(original);
  },30000);

  it('publishes the condition reviewed in a newly imported draft without changing its source bytes',async()=>{
    const condition='When working in the repository scope of this Git mirror.';
    const bundle={...input,drafts:[{...docs,condition}]};
    run(bundle,run(bundle).fingerprint);
    await db.transaction(async tx=>{
      const scope=await ruleScope(tx,'owner',null);
      const [{latest}]=await snapshots(tx,scope,'project');
      expect(latest.condition).toBe('When the task changes files matching the listed paths.');
      await changeRules(tx,scope,{projectId:'project',taskId:null,action:'publish',id:latest.id,revision:1,rationale:'Reviewed.'});
      const [{active}]=await snapshots(tx,scope,'project',true);
      expect(active).toMatchObject({revision:2,condition:latest.condition,paths:docs.paths,text:docs.text});
      const exported=await ruleActivity(tx,scope,{project_id:'project',activity:'export'});
      expect(JSON.stringify(exported)).not.toContain('Git mirror');
    });
    expect(await sql`SELECT revision,applicability FROM rule_revisions WHERE digest=${docs.digest} ORDER BY revision`)
      .toEqual([{revision:1,applicability:condition},{revision:2,applicability:'When the task changes files matching the listed paths.'}]);
    expect(run(bundle).unchanged).toBe(1);
  },30000);

  it('plans privately, preserves input bytes and keeps every staged draft outside the live prompt', async () => {
    const before = await preview();
    expect(before).toMatchObject({rules:[],text:''});
    const plan = run(input);
    expect(plan).toMatchObject({ applied: false, repositories: 1, drafts: 4, revisionsToAdd: 4, unchanged: 0 });
    expect(await sql`SELECT 1 FROM rule_nodes`).toHaveLength(1);
    expect(request(input, '0'.repeat(64)).stderr).toContain('STALE_PLAN');
    expect(run(input, plan.fingerprint)).toMatchObject({ applied: true, revisionsToAdd: 4 });
    expect(request(input, plan.fingerprint).stderr).toContain('STALE_PLAN');
    const after = await preview();
    expect(after).toMatchObject({ text: '', digest: before.digest, issues: [] });
    const staged = after.rules.filter(r => r.latest.kind === 'addition');
    expect(staged).toHaveLength(4);
    for (const r of staged) {
      expect(r).toMatchObject({ match: 'inactive', active: null, latest: { taskId: null, state: 'draft', revision: 1 } });
      expect(r.latest).not.toHaveProperty('source');
      expect(r.latest).not.toHaveProperty('citation');
      expect(z.string().uuid().safeParse(r.latest.id).success).toBe(true);
    }
    const original = staged.find(r => r.latest.digest === docs.digest)!.latest;
    expect(original).toMatchObject({ text: docs.text, paths: docs.paths });
    expect(original.rationale).toBe('Review the imported Markdown instructions.');
    const [audit]=await sql`SELECT rationale FROM rule_revisions WHERE node_id=${original.id} AND revision=1`;
    expect(audit.rationale).toContain(docs.path);
    expect(audit.rationale).toContain(commit);
    expect(await sql`SELECT 1 FROM rule_bodies`).toHaveLength(4);
    expect(await sql`SELECT 1 FROM rule_task_projects`).toHaveLength(0);
    expect(await sql`SELECT 1 FROM task_projects`).toHaveLength(0);
    expect(await sql`SELECT owner_user_id,display_name FROM projects WHERE id='project'`)
      .toEqual([{ owner_user_id: null, display_name: 'Original' }]);
  }, 30000);

  it('rejects stale heads, validates revision one and preserves later edits and publications on replay', async () => {
    run(input, run(input).fingerprint);
    const replay = run(input);
    expect(replay).toMatchObject({ unchanged: 4, revisionsToAdd: 0 });
    const id = (await preview()).rules.find(r => r.latest.digest === docs.digest)!.latest.id;
    const common = { projectId: 'project', taskId: null, id, rationale: 'Manual change' };
    await db.transaction(async tx => {
      const scope = await ruleScope(tx, 'owner', null);
      await changeRules(tx, scope, { ...common, action: 'save', condition:'When reviewing.', revision: 1, title: 'Revised', text: 'Owner content', paths: [] });
      await changeRules(tx, scope, { ...common, action: 'publish', revision: 2 });
    });
    expect(request(input, replay.fingerprint).stderr).toContain('STALE_PLAN');
    const fresh = run(input);
    expect(run(input, fresh.fingerprint)).toMatchObject({ applied: true, unchanged: 4, revisionsToAdd: 0 });
    expect((await preview()).text).toContain('Owner content');
    const changed = { ownerTask: 'root', drafts: [draft(docs.path, 'New private draft')] };
    expect(run(changed, run(changed).fingerprint)).toMatchObject({ revisionsToAdd: 1 });
    expect((await preview()).text).toContain('Owner content');
    expect(await sql`SELECT revision,state FROM rule_revisions WHERE node_id=${id} ORDER BY revision`)
      .toEqual([{ revision: 1, state: 'draft' }, { revision: 2, state: 'draft' }, { revision: 3, state: 'published' }]);
    expect(request({ ...input, drafts: [{ ...docs, paths: [] }] }).stderr).toContain('DRAFT_IDENTITY_CONFLICT');
    await sql`UPDATE rule_revisions SET title='Damaged history' WHERE node_id=${id} AND revision=1`;
    expect(request(input).stderr).toContain('DRAFT_IDENTITY_CONFLICT');
  }, 30000);

  it('blocks unsafe files, disabled accounts and missing, foreign or unmirrored registrations', async () => {
    const attempt = (d: object) => request({ ...input, drafts: [d] }).stderr;
    expect(request(input, undefined, 'true').stderr).toContain('DELIVERY_MUST_BE_DISABLED');
    expect(request(input, undefined, 'owner-sha256:' + ruleHash('owner')).stderr).toContain('DELIVERY_MUST_BE_DISABLED');
    expect(attempt({ ...docs, path: '../AGENTS.md' })).toContain('INVALID_BUNDLE');
    expect(attempt({ ...docs, paths: ['../secret/**'] })).toContain('INVALID_BUNDLE');
    expect(attempt({ ...docs, path: '.github/hidden.instructions.md', origin: 'copilot' })).toContain('UNSUPPORTED_SOURCE');
    expect(attempt({ ...docs, digest: '0'.repeat(64) })).toContain('DIGEST_MISMATCH');
    expect(attempt(draft('AGENTS.md', 'Bearer ' + 'a'.repeat(32)))).toContain('SECRET_DETECTED');
    expect(attempt(draft('AGENTS.md', '\uFEFF#!/bin/sh'))).toContain('EXECUTABLE_CONTENT');
    expect(attempt(draft('AGENTS.md', '界'.repeat(22000)))).toContain('INVALID_TEXT');
    expect(attempt({ ...docs, repository: empty })).toContain('MIRROR_REQUIRED');
    expect(attempt({ ...docs, repository: foreign })).toContain('PROJECT_IDENTITY_CONFLICT');
    expect(request({ ...input, ownerTask: 'another' }).stderr).toContain('MIRROR_REQUIRED');
    expect(request({ ...input, drafts: [docs, docs] }).stderr).toContain('DUPLICATE_DRAFT');
    expect(request({ ...input, drafts: [docs, { ...docs, repository: 'git:example.test/owner/missing' }] }).stderr)
      .toContain('PROJECT_NOT_REGISTERED');
    await sql`UPDATE users SET component_preferences='{"contextrules":false}' WHERE id='owner'`;
    try { expect(request(input).stderr).toContain('OWNER_OR_COMPONENT_UNAVAILABLE'); }
    finally { await sql`UPDATE users SET component_preferences='{}' WHERE id='owner'`; }
    expect(await sql`SELECT 1 FROM projects`).toHaveLength(3);
    expect(await sql`SELECT 1 FROM rule_nodes`).toHaveLength(1);
  }, 30000);

  it('counts project plus inherited task rules while keeping sibling capacities independent', async () => {
    const fill = async (task: string, count: number) => {
      await sql`WITH nodes AS (
        INSERT INTO rule_nodes(id,owner_id,project_id,repository,kind,task_id)
          SELECT gen_random_uuid(),'owner','project',${repository},'addition',${task}
          FROM generate_series(1,${count}::int) RETURNING id
        ) INSERT INTO rule_revisions(owner_id,node_id,revision,title,state,digest,rationale,applicability)
          SELECT 'owner',id,1,'Test','draft',${ruleHash(mirror)},'Fixture','When reviewing.' FROM nodes`;
    };
    await fill('leaf', 130);
    await fill('sibling', 130);
    await fill('root', 122);
    expect(run(input).revisionsToAdd).toBe(4);
    await fill('root', 1);
    expect(request(input).stderr).toContain('TOO_MANY_RULES');
    expect(await sql`SELECT 1 FROM rule_nodes WHERE task_id IS NULL`).toHaveLength(1);
  }, 30000);

  it('rolls the whole batch back on a corrupt deduplicated body', async () => {
    await sql`INSERT INTO rule_bodies(owner_id,digest,body)
      VALUES('owner',${input.drafts[1].digest},'Mismatched content')`;
    const plan = run(input);
    expect(request(input, plan.fingerprint).stderr).toContain('INTEGRITY_FAILURE');
    expect(await sql`SELECT 1 FROM rule_nodes`).toHaveLength(1);
    expect(await sql`SELECT 1 FROM rule_bodies WHERE digest=${docs.digest}`).toHaveLength(0);
  }, 30000);
});
