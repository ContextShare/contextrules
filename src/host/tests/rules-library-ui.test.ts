import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { HistoryConflictError } from '@cdk/revisions';
import { loadRuleHistory } from '../src/components/rules/use-rules';
import { byteLength, decision, editable, fullPrompt, relativeFiles, ruleGroups, ruleStatus, selectedProject, sourceKind, type TaskContext } from '../src/components/rules/library-model';
import { ProjectPrompt } from '../src/components/rules/resolution';
import { Editor, sourceLink } from '../src/components/rules/editor';
import { checkLabel, reportLabel } from '../src/components/rules/activity';
import { coverage } from '../src/components/rules/library';
import { FullPrompt } from '../src/components/rules/full-prompt';
import { ruleSections, taskSections } from '../src/components/rules/prompt-sections';
import type { RuleEntry, RuleProject, RuleResolution, RuleRevision } from '../src/lib/rules/library-contract';
import { assemblePrompt, taskSnapshotHeader, type PromptRow } from '../src/lib/rules/task-prompts';

const revision: RuleRevision = {
  condition:'When reviewing a change.',
  id: 'item', kind: 'addition', state: 'published', title: 'Review', taskId: null, revision: 2,
  text: 'First line\nSecond line', rationale: 'Synthetic change', digest: 'a'.repeat(64),
  paths: ['src/**'], source: null, createdAt: '2026-06-15T16:00:00Z',
};
const task: TaskContext = {
  taskId: 'leaf', scope: 'account', policy: null, sources: [], text: 'Root\n\nChild\n\nLeaf <b>literal</b>',
};
const resolved: RuleResolution = {
  projectId: 'project', taskId: task.taskId, paths: ['src/view.ts'], text: revision.text,
  digest: revision.digest, rules: [], bytes: byteLength(revision.text), issues: [],
};
const project: RuleProject = {
  id: 'project', name: 'Checkout', repository: 'git:example.test/store/checkout', mirrors: 2,
  published: 3, drafts: 1, boundBy: 'leaf', removable: true,
};

describe('Conditional Rules library controls', () => {
  it('links to exact source paths and line ranges, never arbitrary remotes or workspace bases',()=>{
    const commit='a'.repeat(40);
    const original={repository:'git:github.com/owner/repo',path:'nested/AGENTS.md',sourcePath:'AGENTS.md',commit,lines:3};
    expect(sourceLink(original)).toBe('https://github.com/owner/repo/blob/'+commit+'/AGENTS.md#L1-L3');
    expect(sourceLink({...original,repository:'git:git.trance-0.com/org/repo'}))
      .toBe('https://git.trance-0.com/org/repo/src/commit/'+commit+'/AGENTS.md#L1-L3');
    expect(sourceLink({...original,sourcePath:'a b/#a.md'})).toContain('/a%20b/%23a.md#L1-L3');
    for (const change of [{sourcePath:'../a'},{workspace:true},{commit:'main'},{repository:'git:other.org/example/repo'},
      {repository:'git:github.com/../repo'},{repository:'git:github.com.attacker.test/a/b'}]) {
      expect(sourceLink({...original,...change})).toBeUndefined();
    }
  });

  it('distinguishes unconfirmed actions, inherited decisions, path misses and explicit outcomes',()=>{
    const state={id:revision.id,revision:2,condition:revision.condition,paths:[],title:revision.title,
      scope:'project' as const,projectId:project.id,projectName:project.name,selected:true,inherited:false,
      checked:false,offered:true,lastMatch:'project',lastStatus:'ready',reads:0,applied:null,override:false,
      checkedAt:null,reportedAt:null,checkEvidence:null,reportEvidence:null,citation:null};
    expect(checkLabel(state)).toBe('Decision only');
    expect(checkLabel({...state,inherited:true})).toBe('Inherited · No check');
    expect(checkLabel({...state,checked:true})).toBe('Checked here');
    expect(checkLabel({...state,lastMatch:'miss'})).toBe('Path excluded');
    expect(reportLabel(state)).toBe('No read recorded');
    expect(reportLabel({...state,reads:1})).toBe('No report');
    expect(reportLabel({...state,reads:1,applied:false})).toBe('Reported unused');
    expect(reportLabel({...state,reads:1,applied:true})).toBe('Reported applied');
  });

  it('separates inaccessible projects from verified empties and stale files',()=>{
    const scan={status:'checked' as const,head:'a'.repeat(40),checkedAt:'2026-01-01',files:2,outdated:0,missing:0};
    expect(coverage(project)).toBe('Not checked');
    expect(coverage({...project,scan})).toBe('In sync');
    expect(coverage({...project,scan:{...scan,status:'unavailable'}})).toBe('Unavailable');
    expect(coverage({...project,scan:{...scan,files:0}})).toBe('No files');
    expect(coverage({...project,scan:{...scan,status:'workspace',files:0}})).toBe('No local files');
    expect(coverage({...project,scan:{...scan,outdated:1}})).toBe('Source changed');
    expect(coverage({...project,scan:{...scan,missing:1}})).toBe('Missing file');
    expect(coverage({...project,repository:'maintenance:one'})).toBe('Device only');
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
      published:[entry], files:[unknown, miss], inactive:[inactive], mirrors:[reference],
    });
    expect(ruleStatus(entry,false)).toBe('Requires decision');
    expect(ruleStatus(reference,true)).toBe('Reference');
    expect(ruleStatus(inactive,true)).toBe('Draft');
    expect(ruleStatus(entry,true)).toBe('Preview only');
    expect(ruleStatus({...entry,assessment:pending},true)).toBe('Pending decision');
    expect(ruleStatus(accepted,true)).toBe('Applies to task');
    expect(ruleStatus({...entry,assessment:{...pending,applies:false}},true)).toBe('Skipped for task');
    expect(ruleStatus(miss,true)).toBe('No matching files');
    expect(ruleStatus(unknown,true)).toBe('Needs files');
  });

  it('respects deep links and requires a selection for multiple linked projects', () => {
    const second = {...project,id:'local folder',name:'Local',repository:'name:local'};
    const catalog = {taskId:null,projects:[project,second],selected:project.id,delivery:true};
    expect(selectedProject(catalog)).toBe(project);
    expect(selectedProject(catalog,'local folder')).toBe(second);
    expect(selectedProject(catalog,'missing')).toBeUndefined();
    expect(selectedProject({...catalog,taskId:task.taskId})).toBeUndefined();
    expect(selectedProject({...catalog,taskId:task.taskId},project.id)).toBe(project);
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
      expect(sourceKind({...revision,kind})).toContain('Git mirror');
    }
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

describe('Rule revision pages', () => {
  const scope = {projectId: 'working project', taskId: 'child'};
  const snapshot = 'a'.repeat(64);
  const access = () => ({snapshot, current: vi.fn(() => true), block: vi.fn()});
  const older = {...revision, revision:1, state:'draft'};
  const page = {latest:2, revisions:[older], next:null};
  const reply = (data: unknown, fingerprint = snapshot) => Response.json(data, {headers:{[taskSnapshotHeader]:fingerprint}});
  afterEach(() => vi.unstubAllGlobals());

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
  beforeAll(() => { vi.stubGlobal('React', React); });
  afterAll(() => { vi.unstubAllGlobals(); });

  it('keeps literal Markdown and withholds copy on a blocked prompt', () => {
    const html = (blocked: boolean) => renderToStaticMarkup(React.createElement(FullPrompt, {task, blocked}));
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
    const html = renderToStaticMarkup(React.createElement(FullPrompt, {task: current}));
    expect(html).toContain('aria-label="Source for 1 · Published brief · rev 7"');
    expect(html).toContain('&lt;script&gt;bad()&lt;/script&gt;');
    for (const length of [0, 7, 1e9, undefined]) {
      const fallback = taskSections({...current, sources: current.sources.map(s => ({...s, length}))});
      expect(fallback.map(p => p.text)).toEqual([current.text]);
    }
  });

  it('groups duplicate matches in server order and labels only active revisions', () => {
    const source = {repository: project.repository, commit: 'a'.repeat(40), path: 'AGENTS.md', parentCommit: 'b'.repeat(40)};
    const git: RuleRevision = {...revision, source, kind: 'git', state: 'mirror', paths: [], text: 'Checkout', digest: 'git'};
    const shared: RuleRevision = {...git, kind: 'shared', source: {...source, repository: 'git:example.test/common/rules'},
      text: 'Common', digest: 'shared'};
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
    const text = [shared, git, base, revision, addition].map(r => r.text).join('\n\n');
    const report = {...resolved, rules: entries, text};
    const renamed = {...project, sourceRepository: 'git:example.test/current/checkout'};
    const parts = ruleSections(report, renamed, task);
    expect(parts.map(p => p.kind)).toEqual(['shared', 'git', 'project', 'path', 'addition']);
    expect(parts.map(p => p.text).join('\n\n')).toBe(report.text);
    expect(parts.filter(p => p.addedByPath).map(p => p.text)).toEqual([revision.text, addition.text]);
    expect(parts[2].sources).toHaveLength(2);
    expect(parts[0].sources[0]).toEqual(expect.arrayContaining([
      'Source · git:example.test/common/rules', 'File · AGENTS.md', 'Commit · ' + source.commit,
      'Parent commit · ' + source.parentCommit, 'Current repository · ' + renamed.sourceRepository,
    ]));
    expect(parts[3].sources[0]).toContain('Matched file · src/view.ts');
    expect(JSON.stringify(parts)).not.toMatch(/UNPUBLISHED|Pending|WRONG PATH|Ignored/);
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
      const show = (report: RuleResolution) => renderToStaticMarkup(React.createElement(FullPrompt, {task, project, report}));
      expect(show(report)).toContain('aria-label="Path diff"');
      expect(show({...report, paths: []})).not.toContain('aria-label="Path diff"');
      expect(show({...report, text: 'Different format'})).not.toContain('aria-label="Path diff"');
    }
  });

  it('never renders a combined prompt or source tooltip with unresolved or mismatched scope', () => {
    for (const report of [{...resolved, projectId: 'elsewhere'}, {...resolved, taskId: null},
      {...resolved, text: null}, {...resolved, issues: ['unknown-paths']}]) {
      expect(ruleSections(report, project, task)).toEqual([]);
      expect(renderToStaticMarkup(React.createElement(FullPrompt, {task, project, report}))).toBe('');
    }
  });

  it('distinguishes an unpublished project prompt from its active revision and flags blocked previews', () => {
    const active = {...revision,projectPrompt:true,title:'Project prompt',paths:[]};
    const latest: RuleRevision = {...active,revision:3,state:'draft',text:'<b>pending</b>'};
    const row: RuleEntry = {latest,active,match:'project',matchedPath:null};
    const preview = {text:'<b>preview</b>',issues:[],bytes:14};
    const html = renderToStaticMarkup(React.createElement(ProjectPrompt,{row,preview,open:vi.fn()}));
    expect(html).toContain('Published revision 2');
    const visible = html.split('<details')[0];
    expect(visible).toContain(active.condition);
    expect(visible).toContain('First line');
    expect(visible).not.toContain('pending');
    expect(html).toContain('Unpublished draft 3');
    expect(html).toContain('Edit draft');
    expect(html).toContain('History');
    expect(html).toContain('&lt;b&gt;pending&lt;/b&gt;');
    expect(html).toContain('&lt;b&gt;preview&lt;/b&gt;');
    const blocked = renderToStaticMarkup(React.createElement(ProjectPrompt,{row,
      preview:{...preview,issues:['unknown-paths']},open:vi.fn()}));
    expect(blocked).toContain('Choose specific files');
    expect(blocked).not.toContain('&lt;b&gt;preview&lt;/b&gt;');
    const start = renderToStaticMarkup(React.createElement(ProjectPrompt,{open:vi.fn()}));
    expect(start).toContain('Add project prompt');
    expect(start).not.toContain('History');
    const scope = {taskId:null,projectId:project.id};
    const writer = {busy:false,error:'',change:vi.fn(),clear:vi.fn()};
    const edit = renderToStaticMarkup(React.createElement(Editor, {initial:{mode:'save',row,restore:active},
      scope, writer, source:project.name, close:vi.fn()}));
    expect(edit).toContain('Project prompt (Markdown)');
    expect(edit).toContain('Restoring');
    expect(edit).toContain(active.text);
    expect(edit).not.toContain('Path conditions');
    expect(edit).not.toContain('Rule title');
  });
});
