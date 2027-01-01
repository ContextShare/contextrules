import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { expectFragments, renderHtml } from './render-html';
import { HistoryConflictError } from '@cdk/revisions';
import { loadTaskRules } from '../src/extensions/rules/widget';
import { loadRuleExport, loadRuleHistory } from '../src/components/rules/use-rules';
import { byteLength, decision, editable, fullPrompt, projectLibraryPath, projectLibraryRoute, relativeFiles, ruleGroups, ruleStatus, selectedProject, sourceKind, withCopiedDrafts, type TaskContext } from '../src/components/rules/library-model';
import { ProjectPrompt } from '../src/components/rules/resolution';
import { Editor, Revision, restoreRule } from '../src/components/rules/editor';
import { activityPages, checkLabel, reportLabel, RuleRow } from '../src/components/rules/activity';
import { FullPrompt } from '../src/components/rules/full-prompt';
import { CopyReceipt, CopyReview, CopyRules, copyActionPath, copyTargets, RuleTable, rulePageOffset, ruleSorting, selectedAction, toggleRules, type RuleSort } from '../src/components/rules/rule-table';
import { ruleSections, taskSections } from '../src/components/rules/prompt-sections';
import { labeledProjects, type RuleEntry, type RuleProject, type RuleResolution, type RuleRevision, type RuleUsage } from '../src/lib/rules/library-contract';
import { assemblePrompt, taskSnapshotHeader, type PromptRow } from '../src/lib/rules/task-prompts';

const revision: RuleRevision = {
  condition:'When reviewing a change.',
  changeScope:'Checkout screens and tests.',
  id: 'item', kind: 'addition', state: 'published', title: 'Review', taskId: null, revision: 2,
  text: 'First line\nSecond line', rationale: 'Synthetic change', digest: 'a'.repeat(64),
  paths: ['src/**'], createdAt: '2026-06-15T16:00:00Z',
};
const task: TaskContext = {
  taskId: 'leaf', scope: 'account', policy: null, sources: [], text: 'Root\n\nChild\n\nLeaf <b>literal</b>',
};
const resolved: RuleResolution = {
  projectId: 'project', taskId: task.taskId, paths: ['src/view.ts'], text: revision.text,
  digest: revision.digest, rules: [], bytes: byteLength(revision.text), issues: [],
};
const project: RuleProject = {
  id: 'project', name: 'Checkout',
  published: 3, drafts: 1, boundBy: 'leaf', removable: true,
};

describe('Conditional Rules library controls', () => {
  it('distinguishes unconfirmed actions, inherited decisions, path misses and explicit outcomes',()=>{
    const state={id:revision.id,revision:2,condition:revision.condition,paths:[],title:revision.title,
      scope:'project' as const,projectId:project.id,projectName:project.name,selected:true,inherited:false,
      checked:false,offered:true,lastMatch:'project',lastStatus:'ready',reads:0,applied:null,override:false,
      checkedAt:null,reportedAt:null,checkEvidence:null,reportEvidence:null};
    expect(checkLabel(state)).toBe('Decision only');
    expect(checkLabel({...state,inherited:true})).toBe('Inherited · No check');
    expect(checkLabel({...state,checked:true})).toBe('Checked here');
    expect(checkLabel({...state,lastMatch:'miss'})).toBe('Path excluded');
    expect(reportLabel(state)).toBe('No read recorded');
    expect(reportLabel({...state,reads:1})).toBe('No report');
    expect(reportLabel({...state,reads:1,applied:false})).toBe('Reported unused');
    expect(reportLabel({...state,reads:1,applied:true})).toBe('Reported applied');
  });

  it('separates project defaults, task decisions and file checks from library records', () => {
    const draft = {...revision, state:'draft' as const, revision:3, text:'Private draft'};
    const entry: RuleEntry = {active:revision,latest:draft,match:'path',matchedPath:'src/view.ts'};
    const mirror = {...revision, kind:'git' as const, state:'mirror' as const};
    const reference = {...entry, active:mirror, latest:mirror};
    const inactive = {...entry, active:null, match:'inactive' as const};
    const pending = {key:'pending',applies:null,overrides:[]};
    const accepted = {...entry, assessment:{...pending,applies:true}};
    const miss = {...accepted, match:'miss' as const, matchedPath:null};
    const unknown = {...miss, match:'unresolved' as const};
    expect(ruleGroups([reference, inactive, unknown, entry, miss])).toEqual({
      published:[entry], files:[unknown, miss], inactive:[inactive],
    });
    expect(ruleStatus(entry,false)).toBe('Requires decision');
    expect(ruleStatus(reference,true)).toBe('Unavailable');
    expect(ruleStatus(inactive,true)).toBe('Draft');
    expect(ruleStatus(entry,true)).toBe('Preview only');
    expect(ruleStatus({...entry,assessment:pending},true)).toBe('Pending decision');
    expect(ruleStatus(accepted,true)).toBe('Applies to task');
    expect(ruleStatus({...entry,assessment:{...pending,applies:false}},true)).toBe('Skipped for task');
    expect(ruleStatus(miss,true)).toBe('No matching files');
    expect(ruleStatus(unknown,true)).toBe('Needs files');
  });

  it('respects deep links and requires a selection for multiple linked projects', () => {
    const second = {...project,id:'local folder',name:'Local'};
    const catalog = {taskId:null,projects:[project,second],selected:project.id,delivery:true};
    expect(selectedProject(catalog)).toBe(project);
    expect(selectedProject(catalog,'local folder')).toBe(second);
    expect(selectedProject(catalog,'missing')).toBeUndefined();
    expect(selectedProject({...catalog,taskId:task.taskId})).toBeUndefined();
    expect(selectedProject({...catalog,taskId:task.taskId},project.id)).toBe(project);
  });

  it('opens the copy destination in project drafts and drops draft mode on ordinary navigation', () => {
    const route = (path: string) => projectLibraryRoute(new URL(path, 'https://example.test').searchParams);
    const destination = 'Other & project/1';
    const receipt = projectLibraryPath(destination, true);
    expect(receipt).toBe('/rules?project_id=Other%20%26%20project%2F1&drafts=1');
    expect(route(receipt)).toEqual({project:destination, validProject:true, drafts:true});
    for (const id of [destination, project.id]) {
      expect(route(projectLibraryPath(id))).toEqual({project:id, validProject:true, drafts:false});
    }
    const catalog = {taskId:null,projects:[project],selected:project.id,delivery:true};
    expect(selectedProject(catalog,route(receipt).project!)).toBeUndefined();
  });

  it('only honors a single draft flag in an unambiguous project library URL', () => {
    for (const query of [
      'drafts=1', 'project_id=&drafts=1', 'project_id=pcp%3Aglobal&drafts=1',
      'project_id=one&drafts=true', 'project_id=one&drafts=0', 'project_id=one%00&drafts=1',
      ...['drafts=1','project_id=two','task_id=leaf','session_id=other','rule_id=one','view=global']
        .map(extra => 'project_id=one&drafts=1&' + extra),
    ]) expect(projectLibraryRoute(new URLSearchParams(query)).drafts).toBe(false);
  });

  it('accepts concrete paths in a preview and allows only directory suffixes in rule patterns', () => {
    expect(relativeFiles('', false)).toEqual([]);
    expect(relativeFiles('src/file with spaces.ts\r\n\nsrc/file with spaces.ts\nREADME.md', false))
      .toEqual(['src/file with spaces.ts', 'README.md']);
    expect(relativeFiles('src/**\ndocs/readme.md', true)).toEqual(['src/**', 'docs/readme.md']);
    expect(relativeFiles('src/**', false)).toBeNull();
    expect(relativeFiles('abc/'.repeat(128), true)).toBeNull();
    expect(relativeFiles('a'.repeat(512), false)).toHaveLength(1);
    expect(relativeFiles('a'.repeat(513), false)).toBeNull();
    for (const path of ['../repo', 'src//a', '/tmp/test', 'a/./b', 'a ', 'D:\\tmp', 'x?', 'src/*.ts', '**', 'a[0]', 'a\0b']) {
      expect(relativeFiles(path, true)).toBeNull();
    }
    const lines = (n: number) => Array.from({length: n}, (_, i) => 'file-' + i).join('\n');
    expect(relativeFiles(lines(16), true)).toHaveLength(16);
    expect(relativeFiles(lines(17), true)).toBeNull();
    expect(relativeFiles(lines(256), false)).toHaveLength(256);
    expect(relativeFiles(lines(257), false)).toBeNull();
  });

  it('keeps Git mirrors and project or ancestor additions read-only in a task view', () => {
    expect(editable(revision, null)).toBe(true);
    expect(editable(revision, 'child')).toBe(false);
    expect(editable({...revision, taskId: 'parent'}, 'child')).toBe(false);
    expect(editable({...revision, taskId: 'child'}, 'child')).toBe(true);
    for (const kind of ['git','shared'] as const) {
      expect(editable({...revision,kind}, null)).toBe(false);
    }
    expect(sourceKind(revision)).toBe('Project rule');
    expect(sourceKind({...revision,taskId:'child'})).toBe('Task rule');
    expect(byteLength('😀'.repeat(16384))).toBe(65536);
    expect(byteLength('😀'.repeat(16384) + 'x')).toBeGreaterThan(65536);
  });

  it('explains the currently published path even with a different pending draft', () => {
    const draft: RuleRevision = {...revision, state: 'draft', revision: 3, paths: ['docs/**']};
    const reason = decision({latest: draft, active: revision, matchedPath: 'src/view.ts', match: 'path'});
    expect(reason).toContain('src/view.ts');
    expect(reason).toContain('src/**');
    expect(reason).not.toContain('docs/**');
  });

  it('prepends selected instructions only to the corresponding complete task prompt', () => {
    expect(fullPrompt(resolved, task)).toBe(revision.text + '\n\n' + task.text);
    expect(fullPrompt({...resolved, text: ''}, task)).toBe(task.text);
    expect(fullPrompt({...resolved, taskId: null})).toBe(revision.text);
    expect(fullPrompt(resolved)).toBeNull();
    expect(fullPrompt({...resolved, taskId: 'other'}, task)).toBeNull();
    expect(fullPrompt({...resolved, text: null}, task)).toBeNull();
    expect(fullPrompt({...resolved, issues: ['unknown-paths']}, task)).toBeNull();
  });
});

describe('Inherited task rules', () => {
  const linked = {...project, taskLinked: true};
  const projects = [{...linked, id: 'other'}, linked];
  const catalog = {taskId: task.taskId, projects, delivery: true};
  const load = (signal = new AbortController().signal) => loadTaskRules(task.taskId, project.id, signal);
  function browser() {
    const read = vi.fn();
    vi.stubGlobal('document', {cookie: '__Host-pcp_csrf=owner', hidden: false});
    vi.stubGlobal('fetch', read);
    return read;
  }
  afterEach(() => vi.unstubAllGlobals());

  it('keeps the selected project and never accepts a preview from another task or project', async () => {
    const read = browser();
    for (const preview of [{...resolved, taskId: 'other'}, {...resolved, projectId: 'other'}, resolved]) {
      read.mockResolvedValueOnce(Response.json(catalog)).mockResolvedValueOnce(Response.json(preview));
      const data = await load();
      expect(data).toMatchObject({projects, selected: project.id});
      expect(data.result).toEqual(preview === resolved ? resolved : undefined);
      expect(read).toHaveBeenLastCalledWith('/api/v1/rules/library', expect.objectContaining({
        method: 'POST', body: JSON.stringify({projectId: project.id, taskId: task.taskId, paths: null}),
      }));
    }
  });

  it('stops before resolving a project for a missing login, stale task, changed owner or cancelled read', async () => {
    const read = browser();
    document.cookie = '';
    await expect(load()).rejects.toThrow();
    expect(read).not.toHaveBeenCalled();
    document.cookie = '__Host-pcp_csrf=owner';
    const controller = new AbortController();
    read.mockResolvedValueOnce(Response.json({...catalog, taskId: 'other'}))
      .mockImplementationOnce(() => { controller.abort(); return Response.json(catalog); })
      .mockImplementationOnce(() => { document.cookie = '__Host-pcp_csrf=next'; return Response.json(catalog); });
    await expect(load()).rejects.toThrow();
    await expect(load(controller.signal)).rejects.toThrow();
    await expect(load()).rejects.toThrow();
    vi.stubGlobal('window', {});
    vi.stubGlobal('localStorage', {getItem: () => 'admin-token'});
    await expect(load()).rejects.toThrow();
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('uses a published global fallback and invalidates the whole preview on account change', async () => {
    const globalProject = {...project, id: 'pcp:global'};
    const fallback = {...catalog, projects: [], global: globalProject};
    const preview = {...resolved, projectId: globalProject.id};
    const read = browser().mockResolvedValueOnce(Response.json(fallback)).mockResolvedValueOnce(Response.json(preview));
    expect(await load()).toMatchObject({projects: [globalProject], selected: globalProject.id, result: preview});
    read.mockResolvedValueOnce(Response.json(fallback)).mockImplementationOnce(() => {
      document.cookie = '__Host-pcp_csrf=next';
      return Response.json(preview);
    });
    await expect(load()).rejects.toThrow();
  });
});

describe('Rule activity pagination', () => {
  it('follows server offsets and returns through the actual visited pages', () => {
    const move=vi.fn();
    const first=activityPages<number>([],17,move);
    expect(first).toMatchObject({page:1,hasMore:true});
    first.change(0);
    first.change(3);
    expect(move).not.toHaveBeenCalled();
    first.change(2);
    expect(move).toHaveBeenLastCalledWith([17]);
    const second=activityPages([17],42,move);
    second.change(3);
    expect(move).toHaveBeenLastCalledWith([17,42]);
    const last=activityPages([17,42],null,move);
    expect(last).toMatchObject({page:3,hasMore:false});
    last.change(4);
    expect(move).toHaveBeenCalledTimes(2);
    last.change(2);
    expect(move).toHaveBeenLastCalledWith([17]);
    for (const invalid of [0,10,17,17.5,Infinity]) expect(activityPages([17],invalid,move).hasMore).toBe(false);
  });

  it('keeps opaque history cursors intact and blocks cycles without losing the way back', () => {
    const move=vi.fn();
    const start='2026-06-15T16:00:00Z+abc/123';
    const next='abc?old=42';
    activityPages([start],next,move).change(3);
    expect(move).toHaveBeenLastCalledWith([start,next]);
    const repeated=activityPages([start,next],start,move);
    expect(repeated.hasMore).toBe(false);
    repeated.change(4);
    expect(move).toHaveBeenCalledTimes(1);
    repeated.change(2);
    expect(move).toHaveBeenLastCalledWith([start]);
  });
});

describe('Published rule table', () => {
  afterAll(() => { vi.unstubAllGlobals(); });
  const rule:RuleUsage = {
    id:'one', title:'Review', revision:3, summary:'Review', action:'Run the test suite.', condition:'When changing code.',
    changeScope:'Test configuration.', paths:['src/**'],
    applies:9, appliedPairs:2, reported:4, skipped:3, checked:10, notApplied:1, tasks:6, reads:14,
    useful:1, unhelpful:0, bytes:123, repeatedBytes:0, lastAt:null, lastAction:null,
    taskId:'leaf', taskTitle:'Checkout flow', decision:'apply', exceptions:2,
  };
  function render(sort:RuleSort, offset=10, total=11) {
    const data={rules:[rule],total,pageSize:10,projectId:project.id,taskId:null,next:null};
    const row = createElement(RuleRow, {project,taskId:null,rule,sort,reload:vi.fn(),select:vi.fn(),selected:new Map(),change:vi.fn()});
    return renderHtml(RuleTable, {data,sorting:ruleSorting(sort,vi.fn()),offset,change:vi.fn(),children:row});
  }

  it('keeps the trigger count separate from applied pairs, raw reports and reads',()=>{
    const html=render('applies');
    expectFragments(html,
      '<table aria-label="Published rules"', 'aria-label="Resize Triggered column"',
      'aria-label="Resize Rule actions column"', 'hidden xl:flex',
    );
    expect(html.match(/scope="col"/g)).toHaveLength(10);
    for (const header of ['Summary','Condition','Action','Scope of change']) {
      expectFragments(html, 'aria-label="Resize '+header+' column"', '>'+header+'</span>');
    }
    expectFragments(html, 'aria-label="Select Review"', 'Run the test suite.', 'Test configuration.', 'Path conditions');
    expectFragments(html, 'scope="row"', 'aria-sort="descending">Triggered');
    expect(html).toMatch(/>Triggered<\/span><span[^>]*>9<\/span>/);
    expect(html).toMatch(/>Applied<\/span><span[^>]*>2<\/span>/);
    for (const label of [rule.summary,rule.condition,'src/**','4 reports','Applies · 2 exceptions','Checkout flow',
      'History for Review','Revision history for Review','Properties for Review','Export Markdown for Review','1/1 helpful']) expect(html).toContain(label);
    const actions = html.slice(html.lastIndexOf('<td '),html.lastIndexOf('</td>'));
    expectFragments(actions,'self-end','xl:align-bottom','aria-haspopup="dialog"');
    expect(actions.indexOf('Revision history for Review')).toBeGreaterThan(actions.indexOf('Export Markdown for Review'));
    expect(html).not.toContain('Access history</h4>');
    expect(html).not.toContain('0 B repeated');
    expect(render('cost')).toContain('0 B repeated');
    for (const sort of ['reads','cost','recent','useful'] as const) expect(render(sort).match(/aria-sort=/g)).toHaveLength(1);
  });

  it('only exposes supported rankings and marks the metric sharing the Reads column',()=>{
    const html=render('applies');
    expectFragments(html,'aria-label="Sort by reads"','aria-label="Sort by last activity"');
    expect(html.match(/aria-label="Sort by [^"]+"/g)).toHaveLength(2);
    for (const [sort,metric] of [['cost','Repeated'],['useful','Helpful']] as const) {
      const ranked=render(sort);
      expectFragments(ranked,'aria-label="Sort by triggered"','aria-sort="descending">Reads · '+metric,
        'aria-label="Resize Reads · '+metric+' column"');
      expect(ranked).not.toContain('aria-label="Sort by reads');
    }
  });

  it('retains the selected revision across pages and limits one copy to 50 rules',()=>{
    const other={...rule,id:'two'};
    const first=toggleRules(new Map(),[rule]);
    const second=toggleRules(first,[other]);
    expect([...second.keys()]).toEqual([rule.id,other.id]);
    expect([...toggleRules(second,[rule]).keys()]).toEqual([other.id]);
    const refreshed={...rule,revision:4};
    expect(toggleRules(first,[refreshed,other]).get(rule.id)).toBe(rule);
    const large=Array.from({length:50},(_,i)=>({...rule,id:'id'+i}));
    expect(toggleRules(first,large)).toBe(first);
    expect(toggleRules(new Map(),large).size).toBe(50);
    const props={project,projects:[project,{...project,id:'elsewhere'}],taskId:null,selected:first,change:vi.fn(),onCopy:vi.fn()};
    const mixed=renderHtml(CopyRules,{...props,page:[rule,other]});
    expectFragments(mixed,'Select rules on this page','aria-checked="mixed"','1 selected','Clear selection','Copy to project');
    const stale=renderHtml(CopyRules,{...props,page:[refreshed]});
    expectFragments(stale,'A selected rule changed.');
    expect(stale).toMatch(/<button[^>]*disabled=""[^>]*>Copy to project/);
  });

  it('links to matching drafts unless all selected instructions already have only published matches',()=>{
    const target={id:'other / 1',label:'Other'};
    for (const copied of [0,1]) {
      const html=renderHtml(CopyReceipt,{target,copied,skipped:1});
      expectFragments(html,'href="/rules?project_id=other%20%2F%201&amp;drafts=1"','Review drafts in Other');
    }
    const published=renderHtml(CopyReceipt,{target,copied:0,skipped:1,publishedOnly:true});
    expectFragments(published,'0 drafts copied · 1 duplicate skipped.','href="/rules?project_id=other%20%2F%201"','Open project Other');
    expect(published).not.toContain('Review drafts');
  });

  it('replaces just the destination totals when a repeated copy finds a published match',()=>{
    const other={...project,id:'other',published:0,drafts:0};
    const catalog={taskId:null,projects:[project,other],selected:project.id,delivery:true};
    const first=withCopiedDrafts(catalog,other.id,{published:0,drafts:5});
    expect(first.projects[1]).toEqual({...other,drafts:5});
    const updated=withCopiedDrafts(first,other.id,{published:1,drafts:4});
    expect(updated.projects[0]).toBe(project);
    expect(updated.projects[1]).toEqual({...other,published:1,drafts:4});
    expect(withCopiedDrafts(updated,other.id,{published:1,drafts:4})).toEqual(updated);
    expect(catalog.projects[1].drafts).toBe(0);
  });

  it('requests just the selected publication and rejects mismatched history',()=>{
    const selection={projectId:project.id,taskId:null,rule};
    const item={...revision,id:rule.id,revision:rule.revision,taskId:rule.taskId};
    const history={revisions:[item],latest:item.revision+1,next:'3'};
    const url='/api/v1/rules/library?project_id=project&rule_id=one&before=4&limit=1';
    expect(copyActionPath(selection)).toBe(url+'&task_id=leaf');
    expect(copyActionPath({...selection,taskId:'child / 1'})).toBe(url+'&task_id=child+%2F+1');
    expect(copyActionPath({...selection,rule:{...rule,taskId:null}})).toBe(url);
    expect(selectedAction(selection,history)).toBe(item.text);
    expect(selectedAction(selection,{...history,revisions:[]})).toBeNull();
    expect(selectedAction(selection,{...history,latest:2})).toBeNull();
    expect(selectedAction(selection,{...history,revisions:[item,item]})).toBeNull();
    for (const changed of [{id:'other'}, {revision:2}, {taskId:null}, {global:true},
      {state:'draft' as const}, {state:'retired' as const}, {kind:'git' as const}]) {
      expect(selectedAction(selection,{...history,revisions:[{...item,...changed}]})).toBeNull();
    }
    const global={...selection,projectId:'pcp:global',rule:{...rule,taskId:null}};
    expect(selectedAction(global,{...history,revisions:[{...item,global:true,taskId:null}]})).toBe(item.text);
  });

  it('keeps authored project names distinct from generated labels in the sidebar and copy menu',()=>{
    const catalog=[{...project,id:'a'},{...project,id:'b'},
      {...project,id:'c',name:'Checkout · a'},{...project,id:'d',name:'Checkout · A (2)'}];
    const labeled=labeledProjects(catalog);
    expect(labeled.map(p=>p.name)).toEqual(['Checkout · a (3)','Checkout · b','Checkout · a','Checkout · A (2)']);
    expect(labeledProjects(labeled)).toEqual(labeled);
    expect(copyTargets(labeled,'b')).toEqual(labeled.filter(p=>p.id!=='b').map(({id,name})=>({id,label:name})));
  });

  it('reviews unique destinations, path conditions and the broader scope of task rules',()=>{
    const targets=copyTargets([project,{...project,id:'pcp:global'},{...project,id:'internal',maintenance:true},
      {...project,id:'a'},{...project,id:'b'},{...project,id:'a'},{...project,id:'c',name:'Other'}],project.id);
    expect(targets).toEqual([{id:'a',label:'Checkout · a'},{id:'b',label:'Checkout · b'},{id:'c',label:'Other'}]);
    expect(copyTargets([project,{...project,id:'other'}],project.id)).toEqual([{id:'other',label:'Checkout · other'}]);
    expect(copyTargets([{...project,name:'Check out'},{...project,id:'other',name:'  ＣHECK   OUT  '}],project.id))
      .toEqual([{id:'other',label:'ＣHECK   OUT · other'}]);
    const props={project,taskId:null,targets,close:vi.fn(),done:vi.fn()};
    const review=renderHtml(CopyReview,{...props,rules:[rule]});
    expectFragments(review,'Destination project','Copy 1 published rule','Revision 3','Task · Checkout flow',
      'Summary · Review','Action · Run the test suite.','aria-label="Full action for Review"','aria-expanded="false"',
      'Scope of change · Test configuration.', 'src/**','Conditions and paths stay the same.', 'independent drafts',
      'Drafts stay inactive until you publish them.', 'broaden their scope', 'type="checkbox"');
    expect(review).toMatch(/<button[^>]*disabled=""[^>]*>Copy drafts/);
    const global=renderHtml(CopyReview,{...props,project:{...project,id:'pcp:global'},
      rules:[{...rule,taskId:null,paths:[],changeScope:undefined}]});
    expectFragments(global,'Account · All eligible tasks','Scope of change · All eligible tasks','All paths');
    expect(global).not.toContain('type="checkbox"');
  });

  it('shows scoped totals, correct page bounds and a single rule without redundant navigation',()=>{
    const html=render('reads');
    expectFragments(html, '11–11 of 11 rules', 'aria-label="Previous rules"');
    expect(html).toMatch(/disabled="" aria-label="Next rules"/);
    expect(render('reads',0,1)).not.toContain('aria-label="rules pages"');
    for (const size of [10,25,50]) {
      expect(rulePageOffset(size*2,size*2+1,size)).toBe(size*2);
      expect(rulePageOffset(size*2,size*2,size)).toBe(size);
      expect(rulePageOffset(size*2,0,size)).toBe(0);
    }
  });
});

describe('Rule revision pages', () => {
  it('copies the selected content to a new draft against the latest head only in the defining scope',()=>{
    const owner={projectId:project.id,taskId:null};
    const old={...revision,revision:1,title:'Earlier title',condition:'When testing.',text:'Test checkout.',paths:['app/**']};
    expect(restoreRule(owner,revision,old)).toEqual({
      ...owner,action:'save',id:revision.id,revision:2,title:old.title,condition:old.condition,
      text:old.text,changeScope:old.changeScope,paths:old.paths,rationale:'Restore revision 1 as a new draft.',
    });
    expect(restoreRule(owner,{...revision,projectPrompt:true},{...old,projectPrompt:true})).toMatchObject({projectPrompt:true});
    for (const invalid of [revision,{...old,id:'other'},{...old,taskId:'other'},{...old,kind:'git' as const},
      {...old,text:' '},{...old,condition:''},{...old,changeScope:'  '},{...old,changeScope:'a\nb'},
      {...old,changeScope:'x'.repeat(301)}]) expect(restoreRule(owner,revision,invalid)).toBeNull();
    expect(restoreRule(owner,revision,{...old,changeScope:undefined})).toMatchObject({changeScope:'This project · Matching files'});
    expect(restoreRule({...owner,taskId:'child'},revision,old)).toBeNull();
  });

  const scope = {projectId: 'working project', taskId: 'child'};
  const snapshot = 'a'.repeat(64);
  const access = () => ({snapshot, current: vi.fn(() => true), block: vi.fn()});
  const older = {...revision, revision:1, state:'draft'};
  const page = {latest:2, revisions:[older], next:null};
  const reply = (data: unknown, fingerprint = snapshot) => Response.json(data, {headers:{[taskSnapshotHeader]:fingerprint}});
  afterEach(() => vi.unstubAllGlobals());

  it('only downloads Markdown with the current login and matching snapshot', async () => {
    const auth=access();
    const file=(fingerprint=snapshot)=>new Response('# Rules',{headers:{
      'Content-Type':'text/markdown; charset=utf-8',[taskSnapshotHeader]:fingerprint,
    }});
    const read=vi.fn().mockResolvedValueOnce(file()).mockResolvedValueOnce(reply(page))
      .mockResolvedValueOnce(file('stale')).mockResolvedValueOnce(file());
    vi.stubGlobal('document',{cookie:'',hidden:false});
    vi.stubGlobal('fetch',read);
    const load=()=>loadRuleExport(auth,'/api/v1/rules/library?activity=export',new AbortController().signal);
    expect(await (await load())?.text()).toBe('# Rules');
    expect(await load()).toBeNull();
    expect(auth.block).not.toHaveBeenCalled();
    expect(await load()).toBeNull();
    expect(auth.block).toHaveBeenCalledWith('TASK_PROMPT_CHANGED');
    auth.current.mockReturnValueOnce(true).mockReturnValueOnce(false);
    expect(await load()).toBeNull();
    expect(auth.block).toHaveBeenCalledWith('IDENTITY');
  });

  it('reads the chosen page under the task snapshot and detects a newer draft on subsequent pages', async () => {
    const read = vi.fn().mockResolvedValueOnce(reply(page)).mockResolvedValueOnce(reply({...page,latest:3}));
    vi.stubGlobal('document',{cookie:'',hidden:false});
    vi.stubGlobal('fetch', read);
    const auth = access();
    const load = () => loadRuleHistory(auth,scope,revision,'2',new AbortController().signal);
    expect(await load()).toEqual({items:[older],next:null});
    const [url,init] = read.mock.calls[0];
    expect(Object.fromEntries(new URL(url,'https://pcp.test').searchParams)).toEqual({
      project_id:scope.projectId, task_id:scope.taskId, rule_id:revision.id, limit:'10', before:'2',
    });
    expect(init).toMatchObject({method:'GET',cache:'no-store',redirect:'error',headers:{[taskSnapshotHeader]:snapshot}});
    await expect(load()).rejects.toBeInstanceOf(HistoryConflictError);
    expect(auth.block).not.toHaveBeenCalled();
  });

  it('discards mismatched rules, hidden or aborted reads and replies from another task snapshot or login', async () => {
    const doc = {cookie:'',hidden:false};
    const read = vi.fn();
    vi.stubGlobal('document',doc);
    vi.stubGlobal('fetch',read);
    const auth = access();
    const load = (signal = new AbortController().signal) => loadRuleHistory(auth,scope,revision,'2',signal);
    await expect(load(AbortSignal.abort())).rejects.toThrow();
    doc.hidden = true;
    await expect(load()).rejects.toThrow();
    doc.hidden = false;
    expect(read).not.toHaveBeenCalled();
    for (const wrong of [{id:'other'},{taskId:'other'},{kind:'git'},{revision:2}]) {
      read.mockResolvedValueOnce(reply({...page,revisions:[{...older,...wrong}]}));
      await expect(load()).rejects.toThrow(/different revision or scope/);
    }
    read.mockResolvedValueOnce(reply(page,'other'));
    await expect(load()).rejects.toThrow();
    expect(auth.block).toHaveBeenCalledWith('TASK_PROMPT_CHANGED');
    auth.current.mockReturnValueOnce(true).mockReturnValueOnce(false);
    read.mockResolvedValueOnce(reply(page));
    await expect(load()).rejects.toThrow();
    expect(auth.block).toHaveBeenCalledWith('IDENTITY');
  });
});

describe('Rules prompt markup', () => {
  afterAll(() => { vi.unstubAllGlobals(); });

  it('requires a condition and Markdown action in each editor and omits legacy provenance', () => {
    for (const scope of [{taskId:null,projectId:project.id}, {taskId:'leaf',projectId:project.id},
      {taskId:null,projectId:'pcp:global'}]) {
      const writer = {busy:false,error:'',change:vi.fn(),clear:vi.fn()};
      const form = renderHtml(Editor, {
        initial:{mode:'save'},scope,writer,source:project.name,close:vi.fn(),
      });
      expect(form).toMatch(/Summary\s*<input[^>]+required/);
      expect(form).toMatch(/Condition\s*<textarea required/);
      expect(form).toMatch(/Action \(Markdown\)\s*<textarea required/);
      expect(form).toMatch(/Scope of change\s*<input[^>]+required[^>]+maxlength="300"/i);
      expect(form).toMatch(/Rationale\s*<textarea[^>]*required/);
      expect(form).toMatch(/type="submit"[^>]*disabled/);
      expect(form).not.toMatch(/repository|Git mirror|commit|citation/i);
    }
    const value = {...revision, text:'Run **tests**.', changeScope:'Only <tests>.', citation:{repository:'git:example.test/private',path:'AGENTS.md'}};
    const preview = renderHtml(Revision, {value});
    expectFragments(preview, revision.condition, '>Summary</dt>', '>Condition</dt>', '>Action</dt>', '>Scope of change</dt>', 'Only &lt;tests&gt;.');
    expect(preview).toMatch(/<strong[^>]*>tests<\/strong>/);
    expect(preview).not.toMatch(/git:|AGENTS[.]md|SHA-256|repository|commit|citation/i);
  });

  it('keeps literal Markdown and withholds copy on a blocked prompt', () => {
    const html = (blocked: boolean) => renderHtml(FullPrompt, {task, blocked});
    expect(html(false)).toContain('aria-label="Copy prompt"');
    expect(html(false)).toContain('aria-label="How agents load context"');
    expect(html(false)).not.toContain('Copy Rules only');
    expect(html(false)).toContain('Leaf &lt;b&gt;literal&lt;/b&gt;');
    expect(html(true)).toContain('Task text without project rules');
    expect(html(true)).not.toContain('Copy prompt');
    expect(html(true)).not.toContain('Copy Rules only');
    expect(html(true)).not.toContain('Full ContextShare task prompt');
  });

  it('uses exact UTF-16 lengths even if Markdown contains matching headings and extra blank lines', () => {
    const row: PromptRow = {
      id: 'leaf', title: 'Child \u{20000}', description: 'literal\n\n2. Child \u{20000} [leaf]\nTask description\n<script>bad()</script>',
      generated: false, revision: null, publication: null, goal: null, constraints: null, acceptance: null,
      policy_revision: null, sharing: null, repository_bound: false,
    };
    const current = assemblePrompt([row, {...row, id: 'root', title: 'Parent', publication: 7, goal: 'Goal \u{20001}\n\n'}]) as TaskContext;
    const parts = taskSections(current);
    expect(parts.map(p => p.kind)).toEqual(['context', 'brief', 'brief']);
    expect(parts.map(p => p.text).join('\n\n')).toBe(current.text);
    expect(parts[1].label).toContain('rev 7');
    expect(parts[2].sources[0]).toContain('Parent → Child \u{20000}');
    expect(parts[2].text).toContain(row.description);
    const html = renderHtml(FullPrompt, {task: current});
    expectFragments(html, 'aria-label="Source for 1 · Published brief · rev 7"', '&lt;script&gt;bad()&lt;/script&gt;');
    for (const length of [0, 7, 1e9, undefined]) {
      const fallback = taskSections({...current, sources: current.sources.map(s => ({...s, length}))});
      expect(fallback.map(p => p.text)).toEqual([current.text]);
    }
  });

  it('groups duplicate matches in server order and labels only active revisions', () => {
    const git: RuleRevision = {...revision, kind: 'git', state: 'mirror', paths: [], text: 'Old mirror', digest: 'git'};
    const shared: RuleRevision = {...git, kind: 'shared', text: 'Common', digest: 'shared'};
    const base = {...revision, paths: [], text: 'Defaults', digest: 'base'};
    const addition = {...revision, taskId: 'leaf', text: 'For task', digest: 'task'};
    const match = (active: RuleRevision, match: RuleEntry['match']): RuleEntry =>
      ({active, latest: active, match, matchedPath: active.paths.length ? 'src/view.ts' : null});
    const entries: RuleEntry[] = [
      match(shared, 'shared'), match(git, 'project'), match(base, 'project'),
      match({...base, id: 'second', title: 'Also active'}, 'project'),
      {...match(revision, 'path'), latest: {...revision, state: 'draft', title: 'Pending', text: 'UNPUBLISHED', revision: 3}},
      match(addition, 'task'), match({...revision, title: 'Ignored', text: 'WRONG PATH'}, 'miss'),
    ];
    const text = [base, revision, addition].map(r => r.text).join('\n\n');
    const report = {...resolved, rules: entries, text};
    const parts = ruleSections(report, project, task);
    expect(parts.map(p => p.kind)).toEqual(['project', 'path', 'addition']);
    expect(parts.map(p => p.text).join('\n\n')).toBe(report.text);
    expect(parts.filter(p => p.addedByPath).map(p => p.text)).toEqual([revision.text, addition.text]);
    expect(parts[0].sources).toHaveLength(2);
    expect(parts[0].sources[0]).toEqual(expect.arrayContaining([
      'Project rule · rev 2', 'Project · Checkout', 'Condition · ' + revision.condition,
      'Summary · Review', 'Scope of change · Checkout screens and tests.',
    ]));
    expect(parts[1].sources[0]).toContain('Matched file · src/view.ts');
    expect(JSON.stringify(parts)).not.toMatch(/UNPUBLISHED|Pending|WRONG PATH|Ignored|Old mirror|Common/);
    expect(ruleSections({...report, text: 'Unexpected format'}, project, task).map(p => p.text)).toEqual(['Unexpected format']);
  });

  it('compares matched paths with no changed files, accounting for duplicate unconditional text', () => {
    const conditional: RuleEntry = {active: revision, latest: revision, matchedPath: 'src/view.ts', match: 'path'};
    const always = {...revision, id: 'always', taskId: task.taskId, paths: []};
    const unconditional: RuleEntry = {active: always, latest: always, matchedPath: null, match: 'task'};
    for (const rules of [[conditional, unconditional], [unconditional, conditional]]) {
      const report = {...resolved, rules};
      const parts = ruleSections(report, project, task);
      expect(parts).toHaveLength(1);
      expect(parts[0].sources).toHaveLength(2);
      expect(parts[0].addedByPath).toBe(false);
      const show = (report: RuleResolution) => renderHtml(FullPrompt, {task, project, report});
      expectFragments(show(report),'aria-label="Path changes"','aria-label="About prompt views"');
      expect(show({...report, paths: []})).not.toContain('aria-label="Path changes"');
      expect(show({...report, text: 'Different format'})).not.toContain('aria-label="Path changes"');
    }
  });

  it('never renders a combined prompt or source tooltip with unresolved or mismatched scope', () => {
    for (const report of [{...resolved, projectId: 'elsewhere'}, {...resolved, taskId: null},
      {...resolved, text: null}, {...resolved, issues: ['unknown-paths']}]) {
      expect(ruleSections(report, project, task)).toEqual([]);
      expect(renderHtml(FullPrompt, {task, project, report})).toBe('');
    }
  });

  it('distinguishes an unpublished project prompt from its active revision and flags blocked previews', () => {
    const active = {...revision,projectPrompt:true,title:'Project prompt',paths:[]};
    const latest: RuleRevision = {...active,revision:3,state:'draft',text:'<b>pending</b>'};
    const row: RuleEntry = {latest,active,match:'project',matchedPath:null};
    const preview = {text:'<b>preview</b>',issues:[],bytes:14};
    const html = renderHtml(ProjectPrompt, {row,preview,open:vi.fn()});
    expect(html).toContain('Published revision 2');
    const visible = html.split('<details')[0];
    expectFragments(visible, active.condition, 'First line');
    expect(visible).not.toContain('pending');
    expectFragments(html,
      'Unpublished draft 3', 'Edit draft', 'History',
      '&lt;b&gt;pending&lt;/b&gt;', '&lt;b&gt;preview&lt;/b&gt;',
    );
    expect(html.indexOf('aria-label="History"')).toBeGreaterThan(html.lastIndexOf('</details>'));
    const blocked = renderHtml(ProjectPrompt, {row,
      preview:{...preview,issues:['unknown-paths']},open:vi.fn()});
    expect(blocked).toContain('Choose specific files');
    expect(blocked).not.toContain('&lt;b&gt;preview&lt;/b&gt;');
    const start = renderHtml(ProjectPrompt, {open:vi.fn()});
    expect(start).toContain('Add project prompt');
    expect(start).not.toContain('History');
    const scope = {taskId:null,projectId:project.id};
    const writer = {busy:false,error:'',change:vi.fn(),clear:vi.fn()};
    const edit = renderHtml(Editor, {initial:{mode:'save',row},
      scope, writer, source:project.name, close:vi.fn()});
    expectFragments(edit, 'Summary', 'Condition', 'Scope of change', 'Action (Markdown)', 'Based on Project prompt · rev 3', '&lt;b&gt;pending&lt;/b&gt;');
    expect(edit).toMatch(/Summary\s*<input[^>]+value="Project prompt"/);
    const create=renderHtml(Editor,{initial:{mode:'save',projectPrompt:true},scope,writer,source:project.name,close:vi.fn()});
    expect(create).toMatch(/Summary\s*<input[^>]+required/);
    expect(create).toMatch(/Scope of change\s*<input[^>]+required/);
    expect(edit).not.toContain('Path conditions');
    expect(edit).not.toContain('Rule title');
  });
});
