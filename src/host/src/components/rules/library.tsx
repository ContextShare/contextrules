'use client';

import { useId, useState, type ReactNode } from 'react';
import { ChevronDown, ChevronRight, FolderGit2, Link2, RefreshCw, Unlink } from 'lucide-react';
import { globalScope } from '@/lib/rules/library-contract';
import type { RuleCatalog, RuleChange, RuleProject } from '@/lib/rules/library-contract';
import type { RuleTask } from '@/lib/rules/task-forest';
import { Activity } from './activity';
import { Prompt } from './prompt';
import { FullPrompt } from './full-prompt';
import { Help } from './help';
import { selectedProject, type TaskContext } from './library-model';
import { Resolution } from './resolution';
import { button, focus, input, muted, note, panel, primary, warning } from './styles';
import { libraryPath, useRuleChange, useRules, type RuleWriter } from './use-rules';

const notices: Record<RuleChange['action'], string> = {
  copySource: 'Source copied to a private draft. Review the condition before publishing.',
  save: 'Draft saved. Review and publish when ready.',
  publish: 'Rule published.',
  approveOverride: 'Temporary session exception approved.',
  revokeOverride: 'Session exception revoked.',
  retire: 'Rule retired.',
  bind: 'Project linked to this task.',
  unbind: 'Direct project link removed.',
};

const draftCount=(n:number)=>n+(n===1?' draft':' drafts');
export function coverage(p:RuleProject) {
  if (p.repository.startsWith('maintenance:')) return 'Device only';
  if (!p.scan) return 'Not checked';
  if (p.scan.status==='unavailable') return 'Unavailable';
  if (p.scan.missing) return 'Missing file';
  if (p.scan.outdated) return 'Source changed';
  if (p.scan.status==='workspace') return p.scan.files?'Workspace only':'No local files';
  return p.scan.files?'In sync':'No files';
}

function SourceState({project:p}:{project:RuleProject}) {
  const status=coverage(p);
  const style=status==='In sync'?'bg-emerald-50 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300':
    ['Missing file','Source changed','Unavailable','Not checked'].includes(status)
      ?'bg-amber-50 text-amber-900 dark:bg-amber-950 dark:text-amber-200':
      'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200';
  return <span className={'inline-flex items-center rounded px-2 py-1 text-xs font-medium '+style}>{status}</span>;
}

function scanDate(p:RuleProject) {
  return p.scan ? new Date(p.scan.checkedAt).toLocaleString(undefined,{dateStyle:'medium',timeStyle:'short'}) : '';
}

export function Coverage({choose}:{choose:(id:string)=>void}) {
  const {state,refresh}=useRules<RuleCatalog>(libraryPath);
  const [query,search]=useState('');
  const [filter,setFilter]=useState('all');
  if (state.status==='loading') return <p role="status" className={muted}>Checking project coverage…</p>;
  if (state.status!=='ready') return <div role="alert" className={warning}>
    Could not load coverage. The Rules service did not return a project list. <button className="underline" onClick={refresh}>Retry</button>
  </div>;
  const {projects}=state.data;
  const needsReview=(p:RuleProject)=>['Missing file','Source changed','Unavailable','Not checked'].includes(coverage(p));
  const filters=[
    {id:'all',label:'All projects',test:()=>true},
    {id:'review',label:'Needs review',test:needsReview},
    {id:'drafts',label:'With drafts',test:(p:RuleProject)=>p.drafts>0},
    {id:'sources',label:'With sources',test:(p:RuleProject)=>!!p.mirrors || !!p.scan?.files},
    {id:'empty',label:'No files found',test:(p:RuleProject)=>['No files','No local files'].includes(coverage(p))},
  ];
  const matches=projects.filter(p=>[p.name,p.repository,p.sourceRepository,coverage(p)].join(' ').toLowerCase().includes(query.trim().toLowerCase()));
  const shown=matches.filter(filters.find(f=>f.id===filter)!.test).sort((a,b)=>
    Number(needsReview(b))-Number(needsReview(a)) || b.drafts-a.drafts || b.mirrors-a.mirrors || a.name.localeCompare(b.name));
  const grid='grid min-w-0 gap-2 px-4 py-3 text-left lg:grid-cols-[minmax(12rem,1.7fr)_minmax(6rem,.45fr)_minmax(8rem,.75fr)_minmax(9rem,.8fr)_minmax(9rem,.8fr)_1rem] lg:items-center';
  return <section aria-label="Project coverage" className={panel+' min-w-0 text-sm [overflow-wrap:anywhere]'}>
    <div className="flex flex-wrap items-center justify-between gap-3 p-4">
      <h2 className="text-lg font-semibold">Project coverage</h2>
      <div className="flex w-full min-w-0 items-center gap-2 sm:w-auto">
        <input type="search" aria-label="Search coverage" className={input+' min-w-0 sm:w-72'} placeholder="Find a project or status"
          value={query} onChange={e=>search(e.target.value)} />
        <button type="button" className={button} onClick={refresh} aria-label="Refresh coverage"><RefreshCw size={15} aria-hidden /></button>
      </div>
    </div>
    <div className="flex flex-wrap gap-2 px-4 pb-4" role="group" aria-label="Coverage filters">
      {filters.map(f=><button type="button" key={f.id} aria-pressed={filter===f.id} className={filter===f.id?primary:button}
        onClick={()=>setFilter(f.id)}>{f.label} <span className="font-mono text-xs">{matches.filter(f.test).length}</span></button>)}
    </div>
    <div className={grid+' hidden bg-slate-50 text-xs font-semibold text-slate-600 dark:bg-slate-950/60 dark:text-slate-300 lg:grid'}>
      <span>Project</span><span>Files</span><span>Rules</span><span>Source status</span><span>Last check</span>
    </div>
    <ul className="divide-y divide-slate-200 dark:divide-slate-700">
      {shown.map(p=><li key={p.id}>
        <button type="button" onClick={()=>choose(p.id)} className={grid+' w-full grid-cols-[minmax(0,1fr)_auto] hover:bg-sky-50 dark:hover:bg-sky-950/40'+focus}>
          <span className="min-w-0">
            <span className="block font-semibold">{p.name}</span>
            <span className={note+' block'}>{p.repository.startsWith('maintenance:')?'Device maintenance':(p.sourceRepository??p.repository).replace(/^(git|name):/,'')}</span>
          </span>
          <span className="text-xs tabular-nums lg:text-sm">{p.scan?.status==='workspace'?p.scan.files:p.mirrors}
            <span className="lg:hidden"> files</span>
            {!!p.scan?.missing && <span className="block">{p.scan.missing} missing</span>}
          </span>
          <span className="text-xs tabular-nums lg:text-sm">{p.published} published<span className={note+' block'}>{draftCount(p.drafts)}</span></span>
          <span className="justify-self-end lg:justify-self-start"><SourceState project={p} /></span>
          <span className={note+' col-span-full lg:col-span-1'}>{scanDate(p) || '—'}</span>
          <ChevronRight className="hidden lg:block" size={16} aria-hidden />
        </button>
      </li>)}
    </ul>
    {!shown.length && <p className={muted+' p-4'} role="status">No projects match. Try another name or status.</p>}
  </section>;
}

function Projects({ catalog, project, choose }: {
  catalog: RuleCatalog; project?: RuleProject; choose: (id: string) => void;
}) {
  const [filter, setFilter] = useState('');
  const [expanded, expand] = useState(false);
  const list = useId();
  const shown = catalog.projects.filter(p => (p.name + ' ' + p.repository + ' ' + (p.sourceRepository ?? '')).toLowerCase().includes(filter.trim().toLowerCase()));
  return <section className={panel + ' lg:sticky lg:top-20'} aria-label="Your projects">
    <button type="button" aria-expanded={expanded} aria-controls={list}
      className={'flex min-h-11 w-full items-center gap-2 p-3 text-left font-semibold lg:hidden' + focus}
      aria-label="Choose project" onClick={() => expand(value => !value)}>
      <FolderGit2 size={17} className="shrink-0 text-sky-700 dark:text-sky-300" aria-hidden />
      <span className="min-w-0 flex-1">{project?.name || 'Projects'}</span>
      <ChevronDown size={16} className={expanded ? 'rotate-180' : ''} aria-hidden />
    </button>
    <div id={list} className={expanded ? '' : 'hidden lg:block'}>
      <div className="space-y-2 p-3">
        <h2 className="hidden font-semibold lg:block">Projects · {catalog.projects.length}</h2>
        <input type="search" className={input} placeholder="Find a project" aria-label="Filter projects"
          value={filter} onChange={event => setFilter(event.target.value)} />
      </div>
      <div className="max-h-[20vh] overflow-y-auto border-t border-slate-200 p-2 lg:max-h-[65vh] dark:border-slate-700">
        {!shown.length && <p role="status" className={muted + ' p-2'}>No matching projects.</p>}
        {shown.map(p => <button key={p.id} type="button" aria-pressed={project?.id === p.id}
          className={'flex w-full items-start gap-2 rounded-md p-2 text-left text-sm focus-visible:ring-inset' + focus +
            (project?.id === p.id ? ' bg-sky-50 text-sky-950 dark:bg-sky-950 dark:text-sky-100' :
              ' hover:bg-slate-100 dark:hover:bg-slate-800')}
          onClick={() => {expand(false); choose(p.id);}}>
          <FolderGit2 size={16} aria-hidden className="mt-0.5 shrink-0 text-sky-700 dark:text-sky-300" />
          <span className="min-w-0 font-medium">{p.name}
            <span className={'block font-normal '+note}>{p.published} live · {draftCount(p.drafts)} · {p.mirrors} Git</span>
            {['Missing file','Source changed','Unavailable'].includes(coverage(p)) && <SourceState project={p} />}
          </span>
        </button>)}
      </div>
    </div>
  </section>;
}

function Binding({ task, project, writer }: {task: TaskContext; project: RuleProject; writer: RuleWriter}) {
  const [confirm, setConfirm] = useState(false);
  const source = task.sources.find(row => row.id === project.boundBy);
  const bound = !!project.taskLinked;
  const direct = bound && project.boundBy === task.taskId;
  const unlink = direct && project.removable;
  if (project.repository.startsWith('maintenance:')) return <p className={muted}>
    This device’s maintenance rules require a direct task assignment. Manage it in the task’s Projects settings.
  </p>;
  const action = unlink ? 'unbind' : 'bind';
  return <div className="flex flex-wrap items-center justify-between gap-2">
    <p className={muted}>{!bound ? project.boundBy ? 'Repository match only. Link the project for delivery.' : 'No project link.'
      : unlink ? 'Private Rules link'
      : direct ? 'Linked to this task'
      : 'Inherited from ' + (source?.title || 'an ancestor task') + '.'}</p>
    {!confirm ?
      <button className={button} type="button" onClick={() => {writer.clear(); setConfirm(true);}}>
        {unlink ? <Unlink size={15} aria-hidden /> : <Link2 size={15} aria-hidden />}
        {unlink ? 'Unlink project' : direct ? 'Add private Rules link' : bound ? 'Link directly' : 'Link project'}
      </button> : <div className={warning + ' space-y-2'}>
        <p>{unlink ? 'Remove this direct Rules link? Inherited links may still apply.' :
          'Offer this project’s conditions to this task and eligible descendants? A direct link supersedes higher-level project links on this branch.'}
          {' '}This private link leaves Git and sharing permissions unchanged.</p>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={primary} disabled={writer.busy}
            onClick={() => void writer.change({action, projectId: project.id, taskId: task.taskId})}>
            {unlink ? 'Confirm unlink' : 'Confirm link'}
          </button>
          <button type="button" className={button} disabled={writer.busy}
            onClick={() => {writer.clear(); setConfirm(false);}}>Cancel</button>
        </div>
        {writer.error && <p role="alert">{writer.error}</p>}
      </div>}
  </div>;
}

type LinkedTasks = {projectId: string; tasks: Pick<RuleTask, 'id' | 'title' | 'completed'>[]};

function duplicateNames(names: string[]) {
  const seen = new Set<string>(), duplicates = new Set<string>();
  for (const name of names) {
    if (seen.has(name)) duplicates.add(name);
    seen.add(name);
  }
  return duplicates;
}

const allRules = '@all';
function ProjectScope({project, busy, id, select, children, managing, manage, reload}: {
  managing:boolean; manage:(value:boolean)=>void; reload:()=>void;
  project: RuleProject; busy: boolean; id: string; select: (id: string) => void; children: ReactNode;
}) {
  const {state, refresh} = useRules<LinkedTasks>('/api/v1/rules/tasks?project_id=' + encodeURIComponent(project.id));
  const tasks = state.status === 'ready' && state.data.projectId === project.id ? state.data.tasks : undefined;
  const overview = id===allRules;
  const selected = tasks?.find(t => t.id === id);
  const duplicates = duplicateNames(tasks?.map(t => t.title) ?? []);
  return <>
    <select aria-label="Task in project" className={input + ' font-medium'} value={id}
      disabled={busy} onChange={event => select(event.target.value)}>
      {!managing && <option value={allRules}>All project rules</option>}
      <option value="">New task defaults</option>
      {id && !overview && !selected && <option disabled value={id}>{tasks ? 'Task unavailable' : 'Checking task…'}</option>}
      {tasks && [false, true].map(completed => {
        const group = tasks.filter(t => t.completed === completed);
        return group.length > 0 && <optgroup key={String(completed)} label={completed ? 'Completed' : 'Open tasks'}>
          {group.map(t => <option key={t.id} value={t.id}>
            {t.title || t.id}{t.title && duplicates.has(t.title) && ' · ' + t.id}
          </option>)}
        </optgroup>;
      })}
    </select>
    {!tasks && state.status !== 'loading' && <p className={warning} role="alert">
      Linked tasks unavailable. <button type="button" onClick={refresh} className="underline">Retry</button>
    </p>}
    {managing && <button type="button" className={button} onClick={()=>manage(false)}>Back to activity</button>}
    {!managing && (overview || !id || selected) ?
      <Activity key={id} project={project} taskId={selected?.id ?? null} defaults={!id} select={select} reload={reload}
        manage={()=>{if (overview) select(''); manage(true);}} /> :
      !id || overview ? children : selected ? <Prompt key={id} id={id} reload={refresh}>
      {task => <RuleLibrary task={task} projectId={project.id} />}
    </Prompt> : state.status === 'loading' ? <p role="status">Checking task…</p> :
      <div className={warning} role="alert">
        <p>The selected task is no longer available in this project.</p>
        <button type="button" className={button} onClick={() => select('')}>Return to new task defaults</button>
      </div>}
  </>;
}

function Delivery({enabled}: {enabled: boolean}) {
  return <span className={'inline-flex items-center gap-1.5 text-sm font-medium ' +
    (enabled ? 'text-emerald-800 dark:text-emerald-300' : 'text-amber-800 dark:text-amber-300')}>
    <span className="h-2 w-2 rounded-full bg-current" aria-hidden />
    {enabled ? 'Delivery on' : 'Preview only'}
  </span>;
}

export function RuleLibrary({ task, projectId, onProject }: {
  task?: TaskContext; projectId?: string; onProject?: (id: string) => void;
}) {
  const projectInput = useId();
  const [managing,manage]=useState(false);
  const [choice, setChoice] = useState<string>();
  const [linkedTask, setLinkedTask] = useState<{projectId: string; id: string}>();
  const [notice, setNotice] = useState('');
  const [preview, setPreview] = useState<{projectId: string; files: string[] | null}>();
  const taskId = task?.taskId ?? null;
  const {state, refresh} = useRules<RuleCatalog>(libraryPath + (taskId ? '?task_id=' + encodeURIComponent(taskId) : ''));
  const writer = useRuleChange((action, projectId) => {
    if (!task || projectId!==globalScope) setChoice(projectId);
    setNotice(notices[action]);
    refresh();
  });
  function choose(id: string) {
    if (writer.busy) return;
    if (onProject) return onProject(id);
    writer.clear();
    setPreview(undefined);
    setChoice(id);
    setNotice('');
  }
  if (state.status === 'loading') return <p role="status" className={muted}>Loading project rules…</p>;
  if (state.status !== 'ready' || state.data.taskId !== taskId) return <div className={warning} role="alert">
    <p>Could not verify the available projects.</p>
    <button className={button} type="button" onClick={refresh}>Retry library</button>
  </div>;
  const catalog = state.data;
  const bound = catalog.projects.filter(p => p.boundBy);
  const project = selectedProject(catalog, projectId ?? choice);
  const global=project?.id===globalScope;
  const ready = !task || !!project?.boundBy;
  const otherBinding = bound.length > 0;
  const pinned = !!task && projectId !== undefined;
  const reload = <button type="button" className={button} disabled={writer.busy}
    aria-label="Refresh library" title="Refresh library" onClick={() => {setNotice(''); refresh();}}>
    <RefreshCw size={15} aria-hidden />
  </button>;
  const status = notice && <p role="status" className="rounded-md bg-emerald-50 p-3 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200">{notice}</p>;
  const resolution = project && ready && <Resolution key={project.id} project={project} task={task} writer={writer}
    files={preview?.projectId === project.id ? preview.files : []}
    apply={files => setPreview({projectId: project.id, files})} />;

  if (task) {
    const duplicates = duplicateNames(catalog.projects.map(p => p.name));
    // Recheck the actual task link before showing any project-scoped editor.
    if (pinned && !project?.taskLinked) return <p role="alert" className={warning}>
      This task is no longer linked to the project. Refresh the library to check its rules.
    </p>;
    return <div className="min-w-0 space-y-3 text-sm [overflow-wrap:anywhere]">
      {!pinned && <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1">
          <label htmlFor={projectInput} className="font-medium">Project</label>
          <Help name="About project selection">
            <p>Choose one linked project to include its matching rules before the task briefs.</p>
            <p>Choosing another project only changes this view. Linking it requires confirmation.</p>
          </Help>
        </div>
        <div className="flex items-center gap-3">
          <Delivery enabled={catalog.delivery && !!project?.taskLinked} />
          {reload}
        </div>
        {catalog.projects.length > 0 || catalog.global?.published ? <select id={projectInput} aria-label="Project for task"
          className={input} value={project?.id ?? ''} disabled={writer.busy}
          onChange={event => choose(event.target.value)}>
          {!project && <option disabled value="">Choose a linked project</option>}
          {!!catalog.global?.published && <option value={globalScope}>PCP global only</option>}
          {catalog.projects.map(p => <option key={p.id} value={p.id} title={p.sourceRepository ?? p.repository}>
            {p.name}{duplicates.has(p.name) ? ' · ' + (p.sourceRepository ?? p.repository) : ''}{p.taskLinked ? ' · linked' : ''}
          </option>)}
        </select> : <p className={muted}>No eligible project is available for this task.</p>}
      </div>}
      {status}
      {project && !global && !pinned && <Binding key={project.id} task={task} project={project} writer={writer} />}
      {pinned && project && <p className={muted}>{project.boundBy === taskId ? 'Linked to this task' :
        'Inherited from ' + (task.sources.find(t => t.id === project.boundBy)?.title || 'an ancestor task') + '.'}</p>}
      {resolution}
      {!ready && <FullPrompt task={task} blocked={otherBinding} />}
    </div>;
  }

  if (global && project) return <section aria-label="PCP global settings" className={panel+' min-w-0 space-y-4 p-4 text-sm [overflow-wrap:anywhere] sm:p-5'}>
    <div className="flex flex-wrap items-center gap-3">
      <h2 className="mr-auto text-lg font-semibold">PCP global rules</h2>
      <Delivery enabled={catalog.delivery} />{reload}
    </div>
    <p className={muted}>Published conditions are offered before project rules, including on tasks without a linked project.</p>
    <div className="flex flex-wrap items-center gap-2">
      <button type="button" className={!managing?primary:button} aria-pressed={!managing} onClick={()=>manage(false)}>
        Rules · {project.published} published · {draftCount(project.drafts)}
      </button>
      <button type="button" className={managing?primary:button} aria-pressed={managing} onClick={()=>manage(true)}>Activity</button>
    </div>
    {status}
    {managing ? <Activity project={project} taskId={null} defaults select={()=>{}} reload={refresh} manage={()=>{manage(false);refresh();}} />
      : resolution}
  </section>;

  return <div className="grid items-start gap-4 text-sm [overflow-wrap:anywhere] lg:grid-cols-[minmax(13rem,16rem)_minmax(0,1fr)]">
    <Projects catalog={catalog} project={project} choose={id=>{manage(false); choose(id);}} />
    {project ? <section key={project.id} aria-label="Project settings" className={panel + ' space-y-3 p-3 sm:p-5'}>
      <div className="flex flex-wrap items-center gap-2">
        <div className="mr-auto flex min-w-0 items-center gap-1">
          <h2 className="sr-only lg:not-sr-only lg:text-lg lg:font-semibold">{project.name}</h2>
          <Help name="About project rules">
            <p>{project.sourceRepository ?? project.repository}</p>
            {project.sourceRepository && <p>Registered as {project.repository}</p>}
            <p>{catalog.delivery ? 'Agents evaluate published conditions once per task and revision.' :
              'Agent delivery is disabled.'} Git mirrors are read-only references.</p>
          </Help>
        </div>
        <div className="order-first flex items-center lg:order-none">
          <Delivery enabled={catalog.delivery} />
        </div>
        {reload}
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-y border-slate-200 py-3 text-sm tabular-nums dark:border-slate-700">
        <SourceState project={project} />
        <span>{project.published} published</span>
        <button type="button" disabled={writer.busy} className={'font-medium text-sky-800 underline underline-offset-4 dark:text-sky-300'+focus}
          onClick={()=>{setLinkedTask({projectId:project.id,id:''});manage(true);}}>
          {draftCount(project.drafts)} · {project.mirrors} Git {project.mirrors===1?'reference':'references'}
        </button>
        {project.scan && <span className={note+' sm:ml-auto'}>{scanDate(project)}
          {project.scan.head && <> · <code title={project.scan.head}>{project.scan.head.slice(0,9)}</code></>}</span>}
      </div>
      {project.scan?.status==='unavailable' && <p className={warning}>The source could not be checked. Saved instructions are still available.</p>}
      {!!project.scan?.outdated && <p className={warning}>{project.scan.outdated} saved references differ from the last scan. Review their pinned revisions.</p>}
      <ProjectScope project={project} busy={writer.busy} reload={refresh} managing={managing} manage={manage}
        id={linkedTask?.projectId === project.id ? linkedTask.id : allRules}
        select={id => {
          writer.clear();
          setNotice('');
          setPreview(undefined);
          setLinkedTask({projectId: project.id, id});
        }}>
        {status}
        {resolution}
      </ProjectScope>
    </section> : <div className={panel + ' flex items-center justify-between gap-2 p-4'}>
      {projectId !== undefined ? <p role="alert" className={warning}>This project is unavailable. Check your account or choose another project.</p> :
        <p className={muted}>No eligible projects yet.</p>}
      {reload}
    </div>}
  </div>;
}
