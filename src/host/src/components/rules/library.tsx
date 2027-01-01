'use client';

import { useId, useState, type ReactNode } from 'react';
import { ChevronDown, Folder, Link2, RefreshCw, Unlink } from 'lucide-react';
import { globalScope } from '@/lib/rules/library-contract';
import type { RuleCatalog, RuleChange, RuleProject } from '@/lib/rules/library-contract';
import type { RuleTask } from '@/lib/rules/task-forest';
import { Activity } from './activity';
import { Prompt } from './prompt';
import { TaskGroupingSettings } from './task-grouping';
import { FullPrompt } from './full-prompt';
import { Help } from './help';
import { selectedProject, withCopiedDrafts, type DraftsCopied, type TaskContext } from './library-model';
import { Resolution } from './resolution';
import { button, focus, input, muted, note, panel, primary, touchTarget, warning } from './styles';
import { libraryPath, useRuleChange, useRules, type RuleWriter } from './use-rules';

const notices: Record<RuleChange['action'], string> = {
  copy: 'Review the copied drafts in the destination project.',
  save: 'Draft saved. Review and publish when ready.',
  setGrouping: 'Task grouping saved.',
  publish: 'Rule published.',
  approveOverride: 'Temporary session exception approved.',
  revokeOverride: 'Session exception revoked.',
  retire: 'Rule retired.',
  bind: 'Project linked to this task.',
  unbind: 'Direct project link removed.',
};

const draftCount=(n:number)=>n+(n===1?' draft':' drafts');

function Projects({ catalog, project, choose }: {
  catalog: RuleCatalog; project?: RuleProject; choose: (id: string) => void;
}) {
  const [filter, setFilter] = useState('');
  const [expanded, expand] = useState(false);
  const list = useId();
  const shown = catalog.projects.filter(p => (p.name + ' ' + p.id).toLowerCase().includes(filter.trim().toLowerCase()));
  return <section className={panel + ' lg:sticky lg:top-20'} aria-label="Your projects">
    <button type="button" aria-expanded={expanded} aria-controls={list}
      className={'flex min-h-11 w-full items-center gap-2 p-3 text-left font-semibold lg:hidden' + focus}
      aria-label="Choose project" onClick={() => expand(value => !value)}>
      <Folder size={17} className="shrink-0 text-sky-700 dark:text-sky-300" aria-hidden />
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
          <Folder size={16} aria-hidden className="mt-0.5 shrink-0 text-sky-700 dark:text-sky-300" />
          <span className="min-w-0 font-medium">{p.name}
            <span className={'block font-normal '+note}>{p.published} published · {draftCount(p.drafts)}</span>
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
  if (project.maintenance) return <p className={muted}>
    This device’s maintenance rules require a direct task assignment. Manage it in the task’s Projects settings.
  </p>;
  const action = unlink ? 'unbind' : 'bind';
  return <div className="flex flex-wrap items-center justify-between gap-2">
    <p className={muted}>{!bound ? project.boundBy ? 'Link the project to enable delivery.' : 'No project link.'
      : unlink ? 'Private Rules link'
      : direct ? 'Linked to this task'
      : 'Inherited from ' + (source?.title || 'an ancestor task') + '.'}</p>
    {!confirm ?
      <button className={button} type="button" onClick={() => {writer.clear(); setConfirm(true);}}>
        {unlink ? <Unlink size={15} aria-hidden /> : <Link2 size={15} aria-hidden />}
        {unlink ? 'Unlink project' : direct ? 'Add private Rules link' : bound ? 'Link directly' : 'Link project'}
      </button> : <div className={warning + ' space-y-2'}>
        <p>{unlink ? 'Remove this direct Rules link? Inherited links may still apply.' :
          'Offer this project’s conditions to this task and eligible descendants? A direct link takes precedence over links on parent tasks.'}
          {' '}This private link leaves sharing permissions unchanged.</p>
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
function ProjectScope({project, projects, busy, id, select, children, managing, manage, reload, onCopy}: {
  projects: RuleProject[]; onCopy: DraftsCopied;
  managing:boolean; manage:(value:boolean)=>void; reload:()=>void;
  project: RuleProject; busy: boolean; id: string; select: (id: string) => void; children: ReactNode;
}) {
  const overview = id===allRules;
  const params = new URLSearchParams({project_id:project.id});
  if (managing) params.set('all','1');
  else if (id && !overview) params.set('include_task_id',id);
  const {state, refresh} = useRules<LinkedTasks>('/api/v1/rules/tasks?' + params);
  const tasks = state.status === 'ready' && state.data.projectId === project.id ? state.data.tasks : undefined;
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
      <Activity key={id} project={project} projects={projects} taskId={selected?.id ?? null} taskName={selected?.title}
        defaults={!id} select={select} reload={reload} onCopy={onCopy}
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

export function RuleLibrary({ task, projectId, onProject, reviewDrafts = false }: {
  task?: TaskContext; projectId?: string; onProject?: (id: string) => void; reviewDrafts?: boolean;
}) {
  const projectInput = useId();
  const [managing,manage]=useState(reviewDrafts);
  const [choice, setChoice] = useState<string>();
  const [linkedTask, setLinkedTask] = useState<{projectId: string; id: string}>();
  const [notice, setNotice] = useState('');
  const [preview, setPreview] = useState<{projectId: string; files: string[] | null}>();
  const taskId = task?.taskId ?? null;
  const {state, refresh, replace} = useRules<RuleCatalog>(libraryPath + (taskId ? '?task_id=' + encodeURIComponent(taskId) : ''));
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
  const onCopy: DraftsCopied = (id, copied) => {
    if (copied) replace(withCopiedDrafts(catalog, id, copied));
  };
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
          {catalog.projects.map(p => <option key={p.id} value={p.id}>
            {p.name}{p.taskLinked ? ' · linked' : ''}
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
    <div className="flex flex-wrap items-center gap-2">
      <button type="button" className={!managing?primary:button} aria-pressed={!managing} onClick={()=>manage(false)}>
        Rules · {project.published} published · {draftCount(project.drafts)}
      </button>
      <button type="button" className={managing?primary:button} aria-pressed={managing} onClick={()=>manage(true)}>Activity</button>
    </div>
    {status}
    {!managing && <TaskGroupingSettings writer={writer} delivery={catalog.delivery} />}
    {managing ? <Activity project={project} projects={catalog.projects} taskId={null} defaults select={()=>{}} onCopy={onCopy}
      reload={refresh} manage={()=>{manage(false);refresh();}} />
      : resolution}
  </section>;

  return <div className="grid items-start gap-4 text-sm [overflow-wrap:anywhere] lg:grid-cols-[minmax(13rem,16rem)_minmax(0,1fr)]">
    <Projects catalog={catalog} project={project} choose={id=>{manage(false); choose(id);}} />
    {project ? <section key={project.id} aria-label="Project settings" className={panel + ' space-y-3 p-3 sm:p-5'}>
      <div className="flex flex-wrap items-center gap-2">
        <div className="mr-auto flex min-w-0 items-center gap-1">
          <h2 className="sr-only lg:not-sr-only lg:text-lg lg:font-semibold">{project.name}</h2>
          <Help name="About project rules">
            <p>{catalog.delivery ? 'Agents check published conditions and follow the matching Markdown actions.' :
              'Agent delivery is disabled.'}</p>
          </Help>
        </div>
        <div className="order-first flex items-center lg:order-none">
          <Delivery enabled={catalog.delivery} />
        </div>
        {reload}
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-y border-slate-200 py-3 text-sm tabular-nums dark:border-slate-700">
        <span>{project.published} published</span>
        <button type="button" disabled={writer.busy} className={'font-medium text-sky-800 underline underline-offset-4 dark:text-sky-300 '+touchTarget+focus}
          onClick={()=>{setLinkedTask({projectId:project.id,id:''});manage(true);}}>
          {draftCount(project.drafts)}
        </button>
      </div>
      <ProjectScope project={project} projects={catalog.projects} busy={writer.busy} reload={refresh} managing={managing} onCopy={onCopy}
        manage={next => {
          if (!next && reviewDrafts && onProject) return onProject(project.id);
          manage(next);
        }}
        id={linkedTask?.projectId === project.id ? linkedTask.id : reviewDrafts ? '' : allRules}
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
