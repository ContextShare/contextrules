'use client';

import { useId, useState } from 'react';
import { ChevronDown, ExternalLink, History, Plus, Settings2 } from 'lucide-react';
import type { RuleAccess, RuleAccessPage, RuleActivity, RuleProject, RuleResolution, RuleUsage } from '@/lib/rules/library-contract';
import { type Edit, Editor, Revision } from './editor';
import { Help } from './help';
import { editable } from './library-model';
import { TaskDecision } from './overrides';
import { Prompt } from './prompt';
import { Actions } from './resolution';
import { button, focus, input, muted, note, primary, warning } from './styles';
import { libraryPath, useRuleChange, useRules } from './use-rules';

type Scope = {project:RuleProject; taskId:string|null};
const action = {apply:'Applied',skip:'Skipped',hook:'In prompt',read:'Read'};
const link = 'text-sky-800 underline-offset-2 hover:underline dark:text-sky-300'+focus;

function size(bytes:number) {
  return bytes<1024 ? bytes.toLocaleString()+' B' : (bytes/1024).toLocaleString(undefined,{maximumFractionDigits:1})+' KiB';
}
function Time({at,full=false}:{at:string;full?:boolean}) {
  const time = new Date(at);
  return <time dateTime={at} title={time.toLocaleString()}>
    {time.toLocaleString(undefined,full ? {dateStyle:'medium',timeStyle:'medium'} :
      {month:'short',day:'numeric',hour:'numeric',minute:'2-digit',...(time.getFullYear()!==new Date().getFullYear() && {year:'numeric'})})}
  </time>;
}
function Trigger({rule}:{rule:Pick<RuleUsage,'condition'|'paths'>}) {
  return <span className="block min-w-0">
    <span className="whitespace-pre-wrap">{rule.condition}</span>
    {!!rule.paths.length && <code className="mt-1 block text-xs">{rule.paths.join(' · ')}</code>}
  </span>;
}

function AccessEvent({item}:{item:RuleAccess}) {
  return <li className="grid min-w-0 gap-1 py-3 text-sm sm:grid-cols-[12rem_minmax(0,1fr)] sm:gap-3">
    <div>
      <p className="font-semibold">{action[item.action]}{item.exception && ' · Session exception'}</p>
      <span className={note}><Time at={item.at} full /></span>
    </div>
    <div className="min-w-0 space-y-1">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <a href={'/rules?task_id='+encodeURIComponent(item.taskId)} className={link+' font-medium'}>{item.taskTitle || item.taskId}</a>
        {item.sessionId && <a href={'/dashboard?session='+encodeURIComponent(item.sessionId)}
          className={link+' inline-flex min-w-0 items-center gap-1'}>
          <span>{item.sessionTitle || item.sessionId}</span><ExternalLink size={13} className="shrink-0" aria-hidden />
        </a>}
      </div>
      <Trigger rule={item} />
      <p className={note}>Revision {item.revision}{item.bytes>0 && ' · '+size(item.bytes)}
        {item.feedback && (item.feedback==='useful'?' · Helpful':' · Not helpful')}</p>
    </div>
  </li>;
}

function AccessHistory({project,taskId,rule}:{rule:RuleUsage} & Scope) {
  const [cursors, setCursors] = useState<string[]>([]);
  const cursor = cursors.at(-1);
  const params = new URLSearchParams({activity:'history',project_id:project.id,rule_id:rule.id});
  if (taskId) params.set('task_id',taskId);
  if (cursor) params.set('before',cursor);
  const {state,refresh}=useRules<RuleAccessPage>(libraryPath+'?'+params);
  if (state.status==='loading') return <p role="status" className={muted}>Loading history…</p>;
  if (state.status!=='ready' || state.data.id!==rule.id || state.data.projectId!==project.id || state.data.taskId!==taskId)
    return <p role="alert" className={warning}>Rule history unavailable. <button type="button" className="underline" onClick={refresh}>Retry</button></p>;
  const {items,next}=state.data;
  const ratings=rule.useful+rule.unhelpful;
  return <section aria-label="Access history" className="min-w-0">
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 py-2 tabular-nums">
      <h4 className="font-semibold">Access history</h4>
      {!!rule.tasks && <span>Applied to {rule.tasks} {rule.tasks===1?'task':'tasks'}</span>}
      {!!rule.skipped && <span>{rule.skipped} skipped</span>}
      {!!rule.bytes && <span>{size(rule.bytes)} read</span>}
      {!!ratings && <span>{rule.useful} of {ratings} rated helpful</span>}
    </div>
    {!!rule.repeatedBytes && <p className="rounded-md bg-sky-50 p-2 text-sky-950 dark:bg-sky-950 dark:text-sky-100">
      {size(rule.repeatedBytes)} of identical text reached the same session again. Reuse the last selection when the task and files are unchanged.
    </p>}
    {!!rule.unhelpful && !rule.useful && <p className={muted}>Review the trigger for tasks that rated this rule unhelpful.</p>}
    {!items.length && <p className={muted}>No plugin feedback recorded.</p>}
    <ol className="divide-y divide-slate-200 dark:divide-slate-700">
      {items.map((item,i) => <AccessEvent key={i} item={item} />)}
    </ol>
    {(next || cursor) && <div className="flex gap-2 py-2">
      {cursor && <button className={button} onClick={()=>setCursors(cursors.slice(0,-1))}>Newer</button>}
      {next && <button className={button} onClick={()=>setCursors([...cursors,next])}>Older</button>}
    </div>}
  </section>;
}

// The main view never fetches source documents or task briefs. Bind the
// existing editor and its writes to a fresh task snapshot on demand.
function Properties({project,taskId,rule,done}:Scope & {rule:RuleUsage; done:()=>void}) {
  const scope={projectId:project.id,taskId};
  const {state,refresh}=useRules<RuleResolution>(libraryPath,JSON.stringify({...scope,paths:[]}));
  const [edit,setEdit]=useState<Edit>();
  const writer=useRuleChange(done);
  if (state.status==='loading') return <p className={muted} role="status">Loading properties…</p>;
  const data=state.status==='ready' && state.data.projectId===project.id && state.data.taskId===taskId ? state.data : null;
  const row=data?.rules.find(r=>r.active?.id===rule.id && r.active.revision===rule.revision);
  if (!row?.active || !data) return <p className={warning} role="alert">Rule unavailable or changed.
    {' '}<button className="underline" onClick={state.status==='ready'?done:refresh}>Reload</button></p>;
  const allowed=editable(row.latest,taskId);
  return <section aria-label="Rule properties" className="min-w-0 space-y-3 py-2">
    <Actions row={row} allowed={allowed} open={choice=>{writer.clear(); setEdit(choice);}} />
    {!allowed && <p className={note}>Edit this rule in {row.latest.taskId?'its original task':'New task defaults'}.</p>}
    <TaskDecision report={data} row={row} writer={writer} />
    <Revision value={row.active} />
    {row.latest.state==='draft' && <details>
      <summary className="cursor-pointer font-medium">Unpublished draft</summary>
      <Revision value={row.latest} />
    </details>}
    {edit && <Editor scope={scope} initial={edit} writer={writer} close={()=>setEdit(undefined)} source={project.name} />}
  </section>;
}

function Create({project,taskId,done,close}:Scope & {done:()=>void;close:()=>void}) {
  const writer=useRuleChange(done);
  return <Editor initial={{mode:'save'}} scope={{projectId:project.id,taskId}} source={project.name} writer={writer} close={close} />;
}

const layout='grid min-w-0 gap-x-3 xl:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)_5.25rem_4rem_8.5rem_2.5rem]';
const itemButton='inline-flex min-h-10 items-center justify-center gap-1 rounded-md hover:bg-sky-50 dark:hover:bg-sky-950'+focus;
const statuses={apply:'Applies',skip:'Skipped',pending:'Pending'};
function RuleRow({rule,project,taskId,select,reload,showCost}:Scope & {rule:RuleUsage;showCost:boolean;select:(id:string)=>void;reload:()=>void}) {
  const [open,toggle]=useState<'history'|'properties'>();
  const id=useId();
  const ratings=rule.useful+rule.unhelpful;
  const context=taskId ?? rule.taskId;
  const properties=<Properties rule={rule} project={project} taskId={context} done={reload} />;
  return <li className="min-w-0 px-1">
    <div className={layout+' grid-cols-[minmax(0,1fr)_minmax(0,1fr)_2.5rem] items-center gap-y-1 py-3 tabular-nums'}>
      <div className="col-span-full min-w-0 xl:col-span-1">
        <h3 className="font-semibold leading-5">{rule.summary}</h3>
        {!taskId && rule.taskTitle && rule.taskId && <button className={link+' mt-1 text-left text-xs'}
          onClick={()=>select(rule.taskId!)}>{rule.taskTitle}</button>}
        {rule.decision && <p className={note}>{statuses[rule.decision]}{rule.exceptions ? ' · '+rule.exceptions+' exceptions' : ''}</p>}
      </div>
      <div className={'col-span-full xl:col-span-1 '+muted}><Trigger rule={rule} /></div>
      <div className="flex flex-wrap gap-x-3 text-xs leading-5 sm:text-sm xl:contents">
        <span className="xl:text-center">{rule.applies.toLocaleString()}<span className="xl:hidden"> applied</span></span>
        <span className="xl:text-center">{rule.reads.toLocaleString()}<span className="xl:hidden">{rule.reads===1?' read':' reads'}</span>
          {showCost && <span className={'block '+note}>{size(rule.repeatedBytes)} repeated</span>}
          {!!ratings && <span className={'block '+note}>{rule.useful}/{ratings} helpful</span>}
        </span>
      </div>
      <button type="button" className={itemButton+' min-w-0 text-sky-800 dark:text-sky-300'} aria-expanded={open==='history'}
        aria-controls={id} aria-label={'History for '+rule.title} title="Access history" onClick={()=>toggle(open==='history'?undefined:'history')}>
        <span className="min-w-0 text-left text-xs leading-5">{rule.lastAt && rule.lastAction ?
          <><span className="block font-medium">{action[rule.lastAction]}</span><Time at={rule.lastAt} /></> :
          <span className="inline-flex items-center gap-1"><History size={14} aria-hidden />No history</span>}</span>
        <ChevronDown size={14} className={'shrink-0 '+(open==='history'?'rotate-180':'')} aria-hidden />
      </button>
      <button className={itemButton+' text-slate-600 dark:text-slate-300'} type="button" aria-label={'Properties for '+rule.title}
        aria-expanded={open==='properties'} aria-controls={id} title="Properties" onClick={()=>toggle(open==='properties'?undefined:'properties')}>
        <Settings2 size={17} aria-hidden />
      </button>
    </div>
    <div id={id} hidden={!open} className="mb-3 rounded-lg bg-slate-50 px-3 py-1 dark:bg-slate-950/70">
      {open==='history' && <AccessHistory rule={rule} project={project} taskId={taskId} />}
      {open==='properties' && (context ? <Prompt id={context} reload={reload} showSources={false}>{()=>properties}</Prompt> : properties)}
    </div>
  </li>;
}

export function Activity({project,taskId,defaults,select,reload,manage}:Scope & {
  defaults:boolean; select:(id:string)=>void; reload:()=>void; manage:()=>void;
}) {
  const [offset,page]=useState(0);
  const [sort,order]=useState('reads');
  const [creating,create]=useState(false);
  const query=new URLSearchParams({project_id:project.id,activity:'summary',sort,offset:String(offset)});
  if (taskId) query.set('task_id',taskId);
  if (defaults) query.set('defaults','1');
  const {state,refresh}=useRules<RuleActivity>(libraryPath+'?'+query);
  const data=state.status==='ready' && state.data.projectId===project.id && state.data.taskId===taskId ? state.data : null;
  const editor=<Create project={project} taskId={taskId} done={manage} close={()=>create(false)} />;
  return <section aria-label="Rule activity" className="min-w-0 space-y-2">
    <div className="flex flex-wrap items-center gap-2">
      <div className="mr-auto flex w-full items-center justify-between gap-1 sm:w-auto">
      <select aria-label="Sort rules" className={input+' mr-auto !w-auto max-w-full'} value={sort}
        onChange={e=>{page(0);order(e.target.value);}}>
        <option value="reads">Most read</option>
        <option value="applies">Most applied</option>
        <option value="recent">Most recent</option>
        <option value="useful">Most helpful votes</option>
        <option value="cost">Most repeated text</option>
      </select>
        <Help name="About rule activity">
          <p>Applied counts the agent’s Apply decisions, including new decisions after a task or rule changes.</p>
          <p>Reads count plugin confirmations that the text was included in a prompt or an explicit read. Automatic checks and previews are excluded.</p>
          <p>Helpful votes are optional feedback for this rule. Open the date for the task, session and condition at the time.</p>
        </Help>
      </div>
      <button type="button" className={button} onClick={manage}>Drafts &amp; preview</button>
      <button type="button" className={primary} onClick={()=>create(true)}><Plus size={14} aria-hidden />New rule</button>
    </div>
    {state.status==='loading' ? <p role="status" className={muted}>Loading rules…</p> : !data ?
      <p role="alert" className={warning}>Rule activity unavailable. <button onClick={refresh} className="underline">Retry</button></p> :
      !data.rules.length ? <p className={muted+' border-t py-5 dark:border-slate-700'}>No published rules in this selection.</p> : <>
      <div className={layout+' hidden min-h-8 items-center border-b border-slate-200 px-1 text-xs font-medium text-slate-600 xl:grid dark:border-slate-700 dark:text-slate-300'}>
        <span>Rule</span><span>Trigger</span><span className="text-center">Applied</span>
        <span className="text-center">Reads</span><span className="text-center">Last activity</span>
        <span className="sr-only">Properties</span>
      </div>
      <ul className="divide-y divide-slate-200 dark:divide-slate-700">
        {data.rules.map(rule=><RuleRow key={rule.id} rule={rule} showCost={sort==='cost'} project={project} taskId={taskId} select={select} reload={reload} />)}
      </ul>
    </>}
    <div className="flex gap-2">
      {offset>0 && <button className={button} onClick={()=>page(Math.max(0,offset-50))}>Previous rules</button>}
      {data?.next!=null && <button className={button} onClick={()=>page(data.next!)}>More rules</button>}
    </div>
    {creating && (taskId?<Prompt id={taskId} reload={reload} showSources={false}>{()=>editor}</Prompt>:editor)}
  </section>;
}
