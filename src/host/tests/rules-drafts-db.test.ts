import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { sql as query } from 'drizzle-orm';
import { postgresSuite, type TestSql } from './isolated-postgres';
import { afterEach, beforeAll, expect, it } from 'vitest';
import { z } from 'zod';
import { ruleHash } from '../src/lib/rules/guard.mjs';
import { catalog, ruleScope } from '../src/lib/rules/library-scope';
import { ruleActivity, sessionActivity } from '../src/lib/rules/activity';
import { appliedTasks, decisionKey, decisionScope } from '../src/lib/rules/decisions';
import { ruleResults } from '../src/extensions/rules/search';
import { changeRules, ruleHistory, snapshots } from '../src/lib/rules/library-store';
import { resolveLibrary } from '../src/lib/rules/resolve-library';
import { restoreRule } from '../src/components/rules/editor';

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

postgresSuite('drafts', 'Conditional Rules inactive draft operator (isolated database)', database => {
  let sql: TestSql;
  let db: typeof import('../src/lib/db').db;
  function request(snapshot: unknown, fingerprint?: string, delivery = 'false', review = false) {
    const result = spawnSync(process.execPath, ['scripts/import-rule-drafts.mjs',
      ...(fingerprint ? [review ? '--publish-reviewed' : '--apply', fingerprint] : [review ? '--review-plan' : '--plan'])], {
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
  const edited={title:'Check documentation',condition:'When the examples change.',
    changeScope:'Examples and tests only.',text:'Verify the **private examples**.'};
  const second={...edited,title:'Check links',text:'Confirm each linked page exists.'};
  function review(snapshot:unknown,fingerprint?:string,refusal?:string) {
    const result=request(snapshot,fingerprint,'true',true);
    expect(result.stdout+result.stderr).not.toMatch(/Check documentation|private examples|Examples and tests|"project"|source\.md|^\s*postgres/i);
    if (refusal) {
      expect(result.status).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain(refusal);
      return;
    }
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    const output=JSON.parse(result.stdout);
    expect(Object.keys(output).sort()).toEqual(['additions','applied','fingerprint','items','projects','publications','retirements','revisionsToAdd']);
    expect(output.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    return output;
  }
  function reviewedItem({id,taskId,revision,digest}:{id:string;taskId:string|null;revision:number;digest:string},rules=[edited]) {
    return {id,projectId:'project',taskId,revision,digest,rules};
  }
  async function seedHead(taskId:string|null=null,state='draft',paths:string[]=[]) {
    const id=randomUUID();
    await sql`INSERT INTO rule_nodes(id,owner_id,project_id,repository,kind,task_id)
      VALUES(${id},'owner','project',${repository},'addition',${taskId})`;
    await sql`INSERT INTO rule_revisions(owner_id,node_id,revision,title,state,digest,paths,rationale,applicability)
      VALUES('owner',${id},1,'Earlier',${state},${ruleHash(mirror)},${sql.json(paths)},'Fixture','When reviewing.')`;
    return reviewedItem({id,taskId,revision:1,digest:ruleHash(mirror)});
  }
  const batch=(...items:ReturnType<typeof reviewedItem>[])=>({ownerTask:'root',items});
  beforeAll(async () => {
    sql = await database.migrate({
      PCP_RULES_ENABLED: 'true', PCP_RULES_DELIVERY: 'false', PCP_BREAK_GLASS_ADMIN_LOGIN: '1',
    });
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

  it('publishes reviewed splits with the original filters and private citations and retires only unused drafts',async()=>{
    const imports={...input,drafts:input.drafts.slice(0,2)};
    run(imports,run(imports).fingerprint);
    const staged=(await preview()).rules.map(r=>r.latest);
    const original=staged.find(r=>r.digest===docs.digest)!;
    const unused=staged.find(r=>r.id!==original.id)!;
    const changes=batch(reviewedItem(original,[edited,second]),reviewedItem(unused,[]));
    const plan=review(changes);
    expect(plan).toMatchObject({applied:false,projects:1,items:2,publications:2,retirements:1,additions:1,revisionsToAdd:5});
    expect((await preview()).text).toBe('');
    expect(review(changes,plan.fingerprint)).toEqual({...plan,applied:true});
    const result=await preview();
    expect(result.rules).toHaveLength(3);
    expect(result.text).toContain(edited.text);
    expect(result.text).toContain(second.text);
    expect(result.rules.find(r=>r.latest.id===unused.id)).toMatchObject({active:null,latest:{state:'retired',revision:2}});
    const published=result.rules.filter(r=>r.active);
    expect(published.find(r=>r.latest.id===original.id)?.active).toMatchObject({...edited,revision:3,paths:docs.paths});
    expect(published.find(r=>r.latest.id!==original.id)?.active).toMatchObject({...second,revision:2,paths:docs.paths});
    const rows=await sql`SELECT v.revision,v.state,v.citation,b.body FROM rule_revisions v JOIN rule_bodies b
      ON b.owner_id=v.owner_id AND b.digest=v.digest WHERE v.node_id=${original.id} ORDER BY revision`;
    expect(rows.map(r=>[r.revision,r.state,r.body])).toEqual([[1,'draft',docs.text],[2,'draft',edited.text],[3,'published',edited.text]]);
    for (const row of rows) expect(row.citation).toMatchObject({digest:docs.digest,path:docs.path});
    const split=await sql`SELECT citation FROM rule_revisions WHERE node_id=${published.find(r=>r.latest.id!==original.id)!.latest.id}`;
    expect(split.map(r=>r.citation)).toEqual([rows[0].citation,rows[0].citation]);
    expect(JSON.stringify(result)).not.toContain('citation');
    review(changes,plan.fingerprint,'STALE_PLAN');
    expect(request(imports,undefined,'true').stderr).toContain('DELIVERY_MUST_BE_DISABLED');
  },30000);

  it('preserves the exact task binding and checks private and shared links before publication',async()=>{
    const task=await seedHead('leaf','published');
    const general=await seedHead();
    const changes=batch({...task,rules:[edited,second]},general);
    review(changes,undefined,'INVALID_BINDING');
    await sql`INSERT INTO task_projects(task_id,project_id) VALUES('leaf','project')`;
    try {
      const shared=review(changes);
      await sql`DELETE FROM task_projects WHERE task_id='leaf' AND project_id='project'`;
      await sql`INSERT INTO rule_task_projects(owner_id,task_id,project_id,repository)
        VALUES('owner','leaf','project',${repository})`;
      review(changes,shared.fingerprint,'STALE_PLAN');
      review(batch({...task,taskId:null}),undefined,'INVALID_BINDING');
      review(batch({...task,taskId:'another'}),undefined,'INVALID_BINDING');
      review(batch({...task,rules:[]}),undefined,'ACTIVE_PUBLICATION');
      const plan=review(changes);
      expect(review(changes,plan.fingerprint)).toMatchObject({publications:3,additions:1});
      const live=await sql`SELECT n.task_id,v.title,v.revision FROM rule_nodes n JOIN rule_revisions v ON v.node_id=n.id
        WHERE v.state='published' AND v.revision>1 ORDER BY v.revision,n.task_id`;
      expect([...live]).toEqual([{task_id:'leaf',title:second.title,revision:2},
        {task_id:'leaf',title:edited.title,revision:3},{task_id:null,title:edited.title,revision:3}]);
      expect(await sql`SELECT 1 FROM task_projects WHERE task_id='leaf'`).toHaveLength(0);
      expect(await sql`SELECT 1 FROM rule_task_projects WHERE task_id='leaf'`).toHaveLength(1);
    } finally {
      await sql`DELETE FROM task_projects WHERE task_id='leaf' AND project_id='project'`;
      await sql`DELETE FROM rule_task_projects WHERE owner_id='owner' AND task_id='leaf' AND project_id='project'`;
    }
  },30000);

  it('binds the fingerprint to private input, neighboring heads, the owner and the current project',async()=>{
    const item=await seedHead();
    const changes=batch(item), plan=review(changes);
    await sql.begin(async tx=>{
      await tx`SELECT pg_advisory_xact_lock(51,hashtext('owner'))`;
      review(changes,plan.fingerprint,'OWNER_BUSY');
    });
    review(batch({...item,rules:[second]}),plan.fingerprint,'STALE_PLAN');
    review(batch({...item,revision:2}),undefined,'STALE_PLAN');
    review(batch({...item,digest:'0'.repeat(64)}),undefined,'STALE_PLAN');
    review({...changes,ownerTask:'another'},undefined,'INVALID_BINDING');
    for (const projectId of ['foreign','empty','pcp:global']) review(batch({...item,projectId}),undefined,'INVALID_BINDING');
    const [source]=await sql`SELECT id FROM rule_nodes WHERE kind='git'`;
    review(batch({...item,id:source.id}),undefined,'INVALID_BINDING');
    await seedHead();
    review(changes,plan.fingerprint,'STALE_PLAN');
    const fresh=review(changes);
    await sql`UPDATE projects SET archived=true WHERE id='project'`;
    try { review(changes,fresh.fingerprint,'INVALID_BINDING'); }
    finally { await sql`UPDATE projects SET archived=false WHERE id='project'`; }
    await sql`UPDATE projects SET canonical_key='name:renamed' WHERE id='project'`;
    try { review(changes,fresh.fingerprint,'INVALID_BINDING'); }
    finally { await sql`UPDATE projects SET canonical_key=${repository} WHERE id='project'`; }
    await sql`UPDATE users SET component_preferences='{"contextrules":false}' WHERE id='owner'`;
    try { review(changes,fresh.fingerprint,'OWNER_OR_COMPONENT_UNAVAILABLE'); }
    finally { await sql`UPDATE users SET component_preferences='{}' WHERE id='owner'`; }
    expect(await sql`SELECT 1 FROM rule_revisions WHERE revision>1`).toHaveLength(0);
  },30000);

  it('rejects duplicates, including a publication that remains active behind a draft',async()=>{
    const active=await seedHead(null,'draft',['a/**','b/**']);
    const other=await seedHead(null,'draft',['b/**','a/**']);
    const pending=await seedHead(null,'draft',['c/**']);
    review(batch(active,active),undefined,'DUPLICATE_ITEM');
    review(batch(active,other),undefined,'DUPLICATE_RULE');
    review(batch({...active,rules:[edited,{...edited,title:'New label'}]}),undefined,'DUPLICATE_RULE');
    const changes=batch(active);
    review(changes,review(changes).fingerprint);
    const draft=await db.transaction(async tx=>changeRules(tx,await ruleScope(tx,'owner',null),{
      projectId:'project',taskId:null,id:active.id,revision:3,action:'save',...second,paths:[],rationale:'Pending.'}));
    review(batch({...active,revision:draft.revision!,digest:ruleHash(second.text),rules:[]}),undefined,'ACTIVE_PUBLICATION');
    review(batch(other),undefined,'DUPLICATE_RULE');
    expect(review(batch(pending))).toMatchObject({publications:1});
    expect(await sql`SELECT 1 FROM rule_revisions WHERE state='published'`).toHaveLength(1);
  },30000);

  it('validates every field, rejects unsafe content and never discloses the reviewed material',async()=>{
    const item=await seedHead();
    const candidate=(patch:Partial<typeof edited>)=>batch({...item,rules:[{...edited,...patch}]});
    for (const patch of [{title:'x'.repeat(101)},{condition:'x'.repeat(1001)},{changeScope:'x'.repeat(301)},
      {changeScope:'one\ntwo'},{changeScope:''},{title:'  '},{condition:' '}]) {
      review(candidate(patch),undefined,'INVALID_REVIEW');
    }
    for (const field of Object.keys(edited)) review(candidate({[field]:'See GitHub.'}),undefined,'SOURCE_TERMS');
    review(candidate({text:'😀'.repeat(16385)}),undefined,'INVALID_TEXT');
    review(candidate({text:'\uFEFF#!/bin/sh'}),undefined,'EXECUTABLE_CONTENT');
    review(candidate({title:'Bearer '+'x'.repeat(24)}),undefined,'SECRET_DETECTED');
    review(candidate({text:'  '}),undefined,'INVALID_TEXT');
    review(batch(item),'bad','INVALID_PLAN');
    expect(review(candidate({text:'Inspect the mirror and trace the branch.'}))).toMatchObject({publications:1});
  },30000);

  it('rolls back earlier reviewed changes and split nodes on a corrupt body',async()=>{
    const item=await seedHead();
    const changes=batch({...item,rules:[edited,second]});
    const plan=review(changes);
    await sql`INSERT INTO rule_bodies(owner_id,digest,body) VALUES('owner',${ruleHash(second.text)},'Broken')`;
    review(changes,plan.fingerprint,'INTEGRITY_FAILURE');
    expect(await sql`SELECT 1 FROM rule_nodes WHERE kind='addition'`).toHaveLength(1);
    expect(await sql`SELECT 1 FROM rule_revisions WHERE revision>1`).toHaveLength(0);
    expect(await sql`SELECT 1 FROM rule_bodies WHERE digest=${ruleHash(edited.text)}`).toHaveLength(0);
    await sql`UPDATE rule_revisions SET digest=${ruleHash(second.text)} WHERE node_id=${item.id}`;
    review(batch({...item,digest:ruleHash(second.text)}),undefined,'INTEGRITY_FAILURE');
  },30000);

  it('uses just the project name for generated identifiers, including old aliases, while preserving edits', async()=>{
    await db.transaction(async tx=>{
      await tx.execute(query`INSERT INTO projects(id,canonical_key,display_name,owner_user_id) VALUES
        ('fallback','git:github.com/acme/cart','github.com/acme/cart','owner'),
        ('moved','name:orders','git:github.com/acme/orders','owner'),
        ('custom','git:github.com/acme/notes','Notes / Git workflows','owner')`);
      await tx.execute(query`INSERT INTO project_aliases(alias_key,project_id) VALUES('git:github.com/acme/orders','moved')`);
      const scope=await ruleScope(tx,'owner',null);
      const names=Object.fromEntries(catalog(scope).projects.map(p=>[p.id,p.name]));
      expect(names).toMatchObject({fallback:'cart',moved:'orders',custom:'Notes / Git workflows'});
      const exported=await ruleActivity(tx,scope,{project_id:'fallback',activity:'export'});
      expect(exported).toMatchObject({markdown:expect.stringMatching(/^# cart · Conditional rules/)});
      await tx.execute(query`UPDATE projects SET sync_clock_json='{"display_name":{"device":"web"}}' WHERE id='fallback'`);
      expect(catalog(await ruleScope(tx,'owner',null)).projects.find(p=>p.id==='fallback')?.name).toBe('github.com/acme/cart');
      await tx.execute(query`DELETE FROM projects WHERE id IN ('fallback','moved','custom')`);
    });
  });

  it('hides generated file labels on old copies and conversions, leaving owner titles intact',async()=>{
    await db.transaction(async tx=>{
      const scope=await ruleScope(tx,'owner',null);
      const owner={projectId:'project',taskId:null};
      for (const [path,title,note] of [
        ['AGENTS.md','AGENTS.md','Imported from a reviewed repository source.'],
        ['.github/AGENTS.md','Instructions for .github','Review the imported Markdown instructions.'],
        ['.github/AGENT.md','Instructions for .github (12)','Review the imported Markdown instructions.'],
      ]) {
        const id=randomUUID();
        const citation={repository,path,commit,parentCommit:commit,digest:ruleHash(mirror)};
        await tx.execute(query`INSERT INTO rule_nodes(id,owner_id,project_id,repository,kind)
          VALUES(${id},'owner','project',${repository},'addition')`);
        await tx.execute(query`INSERT INTO rule_revisions(owner_id,node_id,revision,title,state,digest,rationale,applicability,citation)
          VALUES('owner',${id},1,${title},'draft',${citation.digest},${note},'When reviewing.',${JSON.stringify(citation)}::jsonb)`);
        await changeRules(tx,scope,{...owner,action:'publish',id,revision:1,rationale:'Ready.'});
        const history=await ruleHistory(tx,scope,'project',id);
        const label = title.endsWith('(12)') ? 'Project instructions (12)' : 'Project instructions';
        expect(history.revisions.map(r=>r.title)).toEqual([label,label]);
        const saved=await changeRules(tx,scope,{...owner,action:'save',id:null,revision:0,title,paths:[],
          rationale:'Keep my own label.',condition:'When reviewing.',text:'Review the plan.'});
        expect((await ruleHistory(tx,scope,'project',saved.id!)).revisions[0].title).toBe(title);
      }
    });
  });

  it('cleans a generated folder label even when migration 066 changed it in revision two',async()=>{
    const nested={...docs,path:'.github/AGENTS.md',condition:'When in the repository.'};
    const bundle={...input,drafts:[nested]};
    run(bundle,run(bundle).fingerprint);
    await sql.unsafe(readFileSync('drizzle/066_markdown_conditional_rules.sql','utf8'));
    const row=(await preview()).rules.find(r=>r.latest.digest===nested.digest)!.latest;
    expect(row).toMatchObject({title:'Instructions for selected files',revision:2,paths:nested.paths});
    await db.transaction(async tx=>{
      const scope=await ruleScope(tx,'owner',null);
      const history=await ruleHistory(tx,scope,'project',row.id);
      expect(history.revisions.map(r=>r.title)).toEqual([row.title,row.title]);
    });
  },30000);

  it('presents imported publications consistently without changing an earlier decision or the action', async()=>{
    const condition='When working in the repository scope of this Git mirror.';
    const title='local · docs/AGENTS.md';
    const bundle={...input,drafts:[{...docs,condition}]};
    run(bundle,run(bundle).fingerprint);
    // A former client published the untouched original, including generated metadata.
    await sql`INSERT INTO rule_revisions(owner_id,node_id,revision,title,state,digest,paths,rationale,applicability,citation)
      SELECT owner_id,node_id,2,title,'published',digest,paths,'Reviewed.',applicability,citation
      FROM rule_revisions WHERE digest=${docs.digest} AND revision=1`;
    await db.transaction(async tx=>{
      await tx.execute(query`INSERT INTO task_projects(task_id,project_id) VALUES('root','project')`);
      await tx.execute(query`INSERT INTO sessions(id,title,owner_user_id,task_id) VALUES('reader','Reader','owner','root')`);
      const scope=await ruleScope(tx,'owner','root');
      const project=scope.projects.find(p=>p.id==='project')!;
      const [{active}]=await snapshots(tx,scope,'project',true);
      if (!active) throw new Error('Expected a published rule');
      const original={...active,title,condition};
      const current=resolveLibrary(selection,[{latest:active,active}],[]);
      expect(current.digest).toBe(resolveLibrary(selection,[{latest:original,active:original}],[]).digest);
      const fingerprint=await decisionScope(tx,scope);
      const key=decisionKey(fingerprint,project,original);
      expect(decisionKey(fingerprint,project,active)).toBe(key);
      await tx.execute(query`INSERT INTO rule_task_decisions(owner_id,task_id,node_id,revision,scope_hash,applies,decided_by)
        VALUES('owner','root',${active.id},2,${key},true,'reader')`);
      expect((await appliedTasks(tx,'owner','project')).get('root')?.applies).toBe(true);
      const search=await tx.execute(ruleResults({kind:'user',userId:'owner',displayName:'Reader',isAdmin:true},
        {projects:undefined,tasks:undefined,sessions:undefined},field=>query`${field} LIKE '%Instructions for selected files%'`));
      expect(search).toMatchObject([{title:'Instructions for selected files'}]);
      const summary=await ruleActivity(tx,scope,{project_id:'project',activity:'summary'});
      expect(summary).toMatchObject({rules:[{title:active.title,applies:1,decision:'apply'}]});
      const session=await sessionActivity(tx,scope,{task_id:'root',session_id:'reader'});
      expect(session).toMatchObject({items:[{title:active.title}],current:[{title:active.title,selected:true}]});
      const history=await ruleHistory(tx,scope,'project',active.id);
      const access=await ruleActivity(tx,scope,{project_id:'project',activity:'history',rule_id:active.id});
      const exported=await ruleActivity(tx,scope,{project_id:'project',activity:'export'});
      expect(exported).toMatchObject({markdown:expect.stringContaining(docs.text)});
      expect(JSON.stringify({current,search,summary,session,history,access,exported}))
        .not.toMatch(/git:|Git mirror|AGENTS[.]md|citation|base commit|shownTitle|shownCondition/);
      const edits=await ruleScope(tx,'owner',null);
      const ownerWords={title:'How to use Git',condition,text:'Review AGENTS.md before using git.',rationale:'My Git notes.'};
      await changeRules(tx,edits,{...ownerWords,action:'save',projectId:'project',taskId:null,
        id:active.id,revision:2,paths:[]});
      expect((await ruleHistory(tx,edits,'project',active.id)).revisions[0]).toMatchObject(ownerWords);
      await tx.execute(query`DELETE FROM sessions WHERE id='reader'`);
      await tx.execute(query`DELETE FROM task_projects WHERE task_id='root' AND project_id='project'`);
    });
    expect(await sql`SELECT title,applicability FROM rule_revisions WHERE digest=${docs.digest} AND revision=2`)
      .toEqual([{title,applicability:condition}]);
  },30000);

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
      expect(row.latest.title).toBe('Instructions for selected files');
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
    expect(row.title).toBe('Instructions for selected files');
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
      expect(unverified.title).toBe('local · docs/AGENTS.md');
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
      await seed('.github/AGENT.md','Review automation changes.');
      await seed('.github/AGENTS.md','Review automation logs.');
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
        expect(converted).toHaveLength(8);
        expect(new Set(converted.map(r=>r.title)).size).toBe(8);
        expect(JSON.stringify(converted)).not.toMatch(/mirror|AGENTS?[.]md|git:|citation|Stale instructions|A different source/i);
        const get=(text:string)=>converted.find(r=>r.text===text);
        expect(get(action)).toMatchObject({state:'draft',condition:'When working on this project.',paths:[],digest:ruleHash(action)});
        expect(get('Use the team style.')).toMatchObject({paths:[]});
        expect(get('Review tool changes.')).toMatchObject({paths:['packages/tool/**']});
        expect(get('Check links.')).toMatchObject({paths:['nested/docs/**']});
        expect(get('Use the sandbox.')).toMatchObject({paths:['client/api/**'],condition:'When reviewing payments.'});
        expect((await snapshots(tx,scope,project,true)).map(r=>r.active?.title)).toEqual(['Owner change']);
        const automation=[get('Review automation changes.')!,get('Review automation logs.')!];
        expect(automation.map(r=>r.title).sort()).toEqual(['Instructions for selected files','Instructions for selected files (2)']);
        const numbered=automation.find(r=>r.title.endsWith(' (2)'))!;
        expect(numbered.paths).toEqual(['.github/**']);
        await changeRules(tx,scope,{action:'publish',projectId:project,taskId:null,id:numbered.id,revision:1,rationale:'Reviewed.'});
        const history=await ruleHistory(tx,scope,project,numbered.id);
        expect(history.revisions.map(r=>r.title)).toEqual([numbered.title,numbered.title]);
        const exported=await ruleActivity(tx,scope,{project_id:project,activity:'export',rule_id:numbered.id});
        expect(exported).toMatchObject({markdown:expect.stringContaining('## '+numbered.title+'\n')});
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
      expect(active?.title).toBe('Instructions for selected files');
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
    expect(JSON.stringify(staged)).not.toMatch(/checkout ·|local ·|copilot ·|[.]github|AGENTS[.]md|base commit/i);
    expect(new Set(staged.map(r=>r.latest.title)).size).toBe(4);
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

  it('keeps converted drafts editable beside a full library without increasing publication or delivery limits', async () => {
    const text='Existing action.', digest=ruleHash(text);
    await sql`INSERT INTO rule_bodies(owner_id,digest,body) VALUES('owner',${digest},${text})`;
    const fill=(count:number,state:'published'|'retired')=>sql`WITH nodes AS (
      INSERT INTO rule_nodes(id,owner_id,project_id,repository,kind)
        SELECT gen_random_uuid(),'owner','project',${repository},'addition' FROM generate_series(1,${count}::int)
        RETURNING id
      ) INSERT INTO rule_revisions(owner_id,node_id,revision,title,state,digest,rationale,applicability)
        SELECT 'owner',id,rev,'Existing',status,${digest},'Fixture','When reviewing.'
        FROM nodes CROSS JOIN (VALUES (1,${state}::text),(2,'draft')) versions(rev,status)`;
    await fill(256,'published');
    await sql.unsafe(readFileSync('drizzle/066_markdown_conditional_rules.sql','utf8'));
    await fill(255,'retired'); // At the editor limit, with 256 live rules behind drafts.
    await db.transaction(async tx=>{
      const scope=await ruleScope(tx,'owner',null);
      const rows=await snapshots(tx,scope,'project');
      expect(rows).toHaveLength(512);
      expect(resolveLibrary(selection,rows,scope.ancestry).text).toBe(text);
      const converted=rows.find(r=>r.latest.text===mirror)!;
      expect(converted).toMatchObject({active:null,latest:{state:'draft',revision:1}});
      const exported=await ruleActivity(tx,scope,{project_id:'project',activity:'export'});
      if (!('markdown' in exported)) throw Error('Expected a Markdown export');
      expect(exported.markdown.match(/^## /gm)).toHaveLength(256);
      expect(exported.markdown).not.toContain(mirror);
      const publish={action:'publish',projectId:'project',taskId:null,rationale:'Reviewed.'} as const;
      const imported={...publish,id:converted.latest.id,revision:2};
      const save={...imported,action:'save' as const,revision:1,title:'Reviewed',condition:'When reviewing.',paths:[],text:'Edited action.'};
      await changeRules(tx,scope,save);
      await expect(changeRules(tx,scope,{...save,id:null,revision:0})).rejects.toMatchObject({code:'TOO_MANY_RULES'});
      await expect(changeRules(tx,scope,imported)).rejects.toMatchObject({code:'TOO_MANY_RULES'});
      const id=rows.find(r=>r.active)!.latest.id;
      await changeRules(tx,scope,{...publish,id,revision:2});
      await changeRules(tx,scope,{...publish,action:'retire',id,revision:3});
      await changeRules(tx,scope,imported);
      const history=await ruleHistory(tx,scope,'project',imported.id);
      expect(history.revisions).toMatchObject([{state:'published',text:save.text},{state:'draft',text:save.text},{state:'draft',text:mirror}]);
      const delivered=await snapshots(tx,scope,'project',true);
      expect(delivered).toHaveLength(256);
      expect(delivered.find(r=>r.active?.id===imported.id)?.active?.text).toBe(save.text);
    });
    await fill(1,'retired');
    await expect(preview()).rejects.toMatchObject({code:'TOO_MANY_RULES'});
    await fill(1,'published');
    await expect(db.transaction(async tx=>snapshots(tx,await ruleScope(tx,'owner',null),'project',true)))
      .rejects.toMatchObject({code:'TOO_MANY_RULES'});
  },30000);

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
