'use client';

import { useEffect, useId, useState } from 'react';
import { ChevronDown, ExternalLink, History, Plus, RefreshCw, Settings2 } from 'lucide-react';
import type { RuleCheckState, RuleSessions, SessionPage, SessionRuleEvent, RuleAccess, RuleAccessPage, RuleActivity, RuleProject, RuleResolution, RuleSource, RuleUsage } from '@/lib/rules/library-contract';
import { type Edit, Editor, Revision, SourceCitation } from './editor';
import { Help } from './help';
import { editable } from './library-model';
import { TaskDecision } from './overrides';
import { Prompt } from './prompt';
import { Actions } from './resolution';
import { button, focus, input, muted, note, panel, primary, warning } from './styles';
import { libraryPath, useRuleChange, useRules } from './use-rules';

type Scope = {project:RuleProject; taskId:string|null};
export const action = {
  apply:'Selected for task',skip:'Skipped for task',hook:'In prompt',read:'Read',
  checked_apply:'Checked · Applies',checked_skip:'Checked · Skip',applied:'Reported applied',not_applied:'Reported unused',
};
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
        {item.sessionId && <a className={link+' text-xs'} href={'/rules?view=activity&task_id='+
          encodeURIComponent(item.taskId)+'&session_id='+encodeURIComponent(item.sessionId)}>Rule timeline</a>}
      </div>
      <Trigger rule={item} />
      {item.evidence && <p className="font-medium">{item.evidence}</p>}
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
      {!!rule.tasks && <span>Selected for {rule.tasks} {rule.tasks===1?'task':'tasks'}</span>}
      {!!rule.skipped && <span>{rule.skipped} skipped</span>}
      {!!rule.bytes && <span>{size(rule.bytes)} read</span>}
      {!!ratings && <span>{rule.useful} of {ratings} rated helpful</span>}
    </div>
    {!!rule.repeatedBytes && <p className="rounded-md bg-sky-50 p-2 text-sky-950 dark:bg-sky-950 dark:text-sky-100">
      {size(rule.repeatedBytes)} of identical text reached the same session again. Reuse the last selection when the task and files are unchanged.
    </p>}
    {!!rule.unhelpful && !rule.useful && <p className={muted}>Review the trigger for tasks that rated this rule unhelpful.</p>}
    {!items.length && <p className={muted}>No decisions, reads or reports recorded.</p>}
    <ol className="divide-y divide-slate-200 dark:divide-slate-700">
      {items.map((item,i) => <AccessEvent key={i} item={item} />)}
    </ol>
    {(next || cursor) && <div className="flex gap-2 py-2">
      {cursor && <button className={button} onClick={()=>setCursors(cursors.slice(0,-1))}>Newer</button>}
      {next && <button className={button} onClick={()=>setCursors([...cursors,next])}>Older</button>}
    </div>}
  </section>;
}

function Sources({project,files}:{project:RuleProject;files:RuleSource[]}) {
  return <section aria-label="Instruction files" className="min-w-0 space-y-1 pb-2">
    <h3 className="font-semibold">Instruction files</h3>
    <ul className="divide-y divide-slate-200 rounded-lg border border-slate-200 dark:divide-slate-700 dark:border-slate-700">
      {files.map(f=>{
        const c=f.citation;
        const href='/rules?project_id='+encodeURIComponent(project.id)+'&rule_id='+encodeURIComponent(f.id);
        const origin=c.importOrigin && ({local:'Local file',checkout:'Checkout',copilot:'Copilot'} as const)[c.importOrigin];
        const location=origin ? origin+' · '+f.state :
          c.workspace?'Workspace · '+f.state:f.kind==='shared'?'Shared Git':'Git';
        return <li className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3 py-2" key={f.id}>
          <div className="min-w-0 flex-1 basis-44">
            <a href={href} className={link+' font-medium underline'}>{f.path}
              {c.workspace && <span className="sr-only"> · {location} · {c.digest?.slice(0,12)}</span>}
            </a>
            <span className={note+' block'}>{f.paths.join(' · ') || 'Whole project'}</span>
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs">
            <span>{location}</span>
            {c.lines && <span className={note}>L1{c.lines>1?'–L'+c.lines:''}</span>}
            {c.workspace && c.digest ? <code title={'SHA-256 '+c.digest}>{c.digest.slice(0,12)}</code>
              : c.commit && <code title={c.commit}>{c.commit.slice(0,9)}</code>}
          </div>
        </li>;
      })}
    </ul>
    {project.mirrors>0 && <p className={note}>Git files are references. Open Drafts &amp; preview to copy one for publication.</p>}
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
        <p className={note}>{rule.applies} selected · {rule.skipped} skipped</p>
        {!taskId && rule.taskTitle && rule.taskId && <button className={link+' mt-1 text-left text-xs'}
          onClick={()=>select(rule.taskId!)}>{rule.taskTitle}</button>}
        {rule.decision && <p className={note}>{statuses[rule.decision]}{rule.exceptions ? ' · '+rule.exceptions+' exceptions' : ''}</p>}
      </div>
      <div className={'col-span-full xl:col-span-1 '+muted}><Trigger rule={rule} /></div>
      <div className="flex flex-wrap gap-x-3 text-xs leading-5 sm:text-sm xl:contents">
        <span className="xl:text-center">{rule.reported.toLocaleString()}<span className="xl:hidden"> reported applied</span>
          <span className={'block '+note}>{rule.checked} checked</span>
          {!!rule.notApplied && <span className={'block '+note}>{rule.notApplied} unused</span>}</span>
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
    {!!data?.sources?.length && <Sources project={project} files={data.sources} />}
    <div className="flex flex-wrap items-center gap-2">
      <div className="mr-auto flex w-full items-center justify-between gap-1 sm:w-auto">
      <select aria-label="Sort rules" className={input+' mr-auto !w-auto max-w-full'} value={sort}
        onChange={e=>{page(0);order(e.target.value);}}>
        <option value="reads">Most read</option>
        <option value="applies">Most selected</option>
        <option value="recent">Most recent</option>
        <option value="useful">Most helpful votes</option>
        <option value="cost">Most repeated text</option>
      </select>
        <Help name="About rule activity">
          <p>Selected and skipped are task decisions. Checked counts sessions that supplied condition evidence. Applied counts explicit agent reports for received instructions.</p>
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
        <span>Rule</span><span>Trigger</span><span className="text-center">Reported</span>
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

const eventNames:Record<SessionRuleEvent['action'],string>={
  ...action,offered:'Offered',excluded:'No matching path',paths_required:'Needs file paths',blocked:'Delivery blocked',
  inherited_apply:'Inherited · Applies',inherited_skip:'Inherited · Skip',
  override_apply:'Exception · Applies',override_skip:'Exception · Skip',
};
const scopeNames={global:'PCP global',project:'Project',task:'Task'};
const scopeName=(item:RuleCheckState|SessionRuleEvent)=>item.scope==='global'?scopeNames.global:
  scopeNames[item.scope]+' · '+item.projectName;
const success='text-emerald-800 dark:text-emerald-300';
const pending='text-amber-800 dark:text-amber-300';

export function checkLabel(r:RuleCheckState) {
  if (r.checked) return 'Checked here';
  if (r.lastMatch==='miss') return 'Path excluded';
  if (r.lastStatus==='blocked') return 'Delivery blocked';
  if (r.lastMatch==='unresolved') return 'Needs file paths';
  if (!r.offered) return 'No offer recorded';
  if (r.override) return 'Owner exception';
  if (r.inherited) return 'Inherited · No check';
  return r.selected===null?'No check recorded':'Decision only';
}

export function reportLabel(r:RuleCheckState) {
  if (r.applied!==null) return r.applied?'Reported applied':'Reported unused';
  if (r.reads) return 'No report';
  if (r.lastMatch==='miss' || r.selected===false) return 'Skipped';
  return 'No read recorded';
}

function CurrentChecks({rules}:{rules:RuleCheckState[]}) {
  if (!rules.length) return <p className={muted}>No published rules in the current scope.</p>;
  return <ul className="divide-y divide-slate-200 dark:divide-slate-700">
    {rules.map(r=><li key={r.id}>
      <details className="py-2">
        <summary className={'cursor-pointer list-none rounded'+focus}>
          <span className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1">
            <span className="min-w-0 flex-1 basis-44 font-medium">{r.title}
              <span className={note+' block'}>{scopeName(r)} · rev {r.revision}</span>
            </span>
            <span className="text-xs leading-5">
              <span className={'block font-medium '+(r.checked?success:r.offered?pending:'')}>{checkLabel(r)}</span>
              {r.selected===null?'Undecided':r.selected?'Applies':'Skip'}{r.override?' · Exception':''}
            </span>
            <span className="min-w-28 text-xs leading-5">
              <span className={'block font-medium '+(r.applied===true?success:r.applied===false || r.reads?pending:'')}>{reportLabel(r)}</span>
              {r.reads} {r.reads===1?'receipt':'receipts'}
            </span>
            <ChevronDown size={15} className="mt-0.5 shrink-0" aria-hidden />
          </span>
        </summary>
        <div className="mt-2 space-y-2 rounded-md bg-slate-50 p-3 dark:bg-slate-950/60">
          <Trigger rule={r} />
          {r.checkEvidence && <div>
            <p className={note}>Condition check{r.checkedAt && <> · <Time at={r.checkedAt} full /></>}</p>
            <p className="whitespace-pre-wrap">{r.checkEvidence}</p>
          </div>}
          {r.reportEvidence && <div>
            <p className={note}>Latest application report{r.reportedAt && <> · <Time at={r.reportedAt} full /></>}</p>
            <p className="whitespace-pre-wrap">{r.reportEvidence}</p>
          </div>}
          {r.citation && <SourceCitation citation={r.citation} />}
        </div>
      </details>
    </li>)}
  </ul>;
}

function TimelineEvent({event:r}:{event:SessionRuleEvent}) {
  const style=r.action==='applied'?success:r.action==='not_applied' || r.action==='blocked'?pending:'';
  return <li className="relative ml-1 border-l border-slate-200 pl-4 dark:border-slate-700">
    <span className="absolute -left-[5px] top-4 h-[9px] w-[9px] rounded-full bg-sky-600 dark:bg-sky-400" aria-hidden />
    <details className="py-2">
      <summary className={'cursor-pointer list-none rounded'+focus}>
        <span className="flex flex-wrap items-baseline justify-between gap-x-3">
          <span className="min-w-0 font-medium"><span className={style}>{eventNames[r.action]}</span> · {r.title}</span>
          <span className={note}><Time at={r.at} full /></span>
        </span>
        <span className={note+' block'}>{scopeName(r)} · rev {r.revision}{r.exception?' · Session exception':''}</span>
        {r.evidence && <span className="mt-1 block whitespace-pre-wrap">{r.evidence}</span>}
        <span className={'inline-flex items-center gap-1 text-xs '+link}>Condition and source <ChevronDown size={12} aria-hidden /></span>
      </summary>
      <div className="mt-2 space-y-2 rounded-md bg-slate-50 p-3 dark:bg-slate-950/60">
        <Trigger rule={r} />
        {r.citation && <SourceCitation citation={r.citation} />}
        {r.ruleTaskId && <a href={'/rules?task_id='+encodeURIComponent(r.ruleTaskId)} className={link}>Defining task</a>}
        {!r.ruleTaskId && <a className={link} href={r.scope==='global'?'/rules?view=global':'/rules?project_id='+encodeURIComponent(r.projectId)}>
          {r.scope==='global'?'PCP global settings':'Project rules'}</a>}
        {r.feedback && <span className={'ml-2 '+note}>{r.feedback==='useful'?'Helpful':'Not helpful'}</span>}
      </div>
    </details>
  </li>;
}

export function SessionActivity({taskId,sessionId,compact=false}:{taskId:string;sessionId:string;compact?:boolean}) {
  const [scope,selectScope]=useState('');
  const [project,selectProject]=useState('');
  const [filter,selectFilter]=useState('');
  const [cursors,page]=useState<string[]>([]);
  const [summary,showSummary]=useState(compact);
  const [attention,selectAttention]=useState('');
  const params=new URLSearchParams({activity:'session',task_id:taskId,session_id:sessionId});
  if (scope) params.set('scope',scope);
  if (project) params.set('project_id',project);
  if (!summary && filter) params.set('filter',filter);
  if (!summary && cursors.length) params.set('before',cursors.at(-1)!);
  const {state,refresh}=useRules<SessionPage>(libraryPath+'?'+params);
  const data=state.status==='ready' && state.data.taskId===taskId && state.data.sessionId===sessionId ? state.data : null;
  const current=data?.current ?? [];
  const shown=current.filter(r=>attention==='unchecked'?!r.checked && r.lastMatch!=='miss':
    attention==='unreported'?r.applied===null && (r.reads>0 || (r.selected===true && r.lastMatch!=='miss')):true);
  const total=current.length;
  const checked=current.filter(r=>r.checked).length;
  const applied=current.filter(r=>r.applied===true).length;
  const full='/rules?view=activity&task_id='+encodeURIComponent(taskId)+'&session_id='+encodeURIComponent(sessionId);
  return <section aria-label="Session rule activity" className="min-w-0 space-y-3 text-sm [overflow-wrap:anywhere]">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="min-w-0">
        <h3 className="font-semibold">{compact?'Rule activity':data?.sessionTitle || 'Session activity'}</h3>
        {data && <p className={note}>{compact?data.sessionTitle:data.taskTitle}</p>}
      </div>
      <div className="flex items-center gap-2">
        <a href={compact?full:'/dashboard?session='+encodeURIComponent(sessionId)} className={'inline-flex items-center gap-1 '+link}>
          {compact?'Open in Rules':'Open session'} <ExternalLink size={13} aria-hidden /></a>
        <button type="button" className={button} aria-label="Refresh rule activity" onClick={()=>{page([]);refresh();}}><RefreshCw size={14} aria-hidden /></button>
      </div>
    </div>
    <div className="flex flex-wrap items-center gap-2">
      <button type="button" aria-pressed={summary} className={summary?primary:button} onClick={()=>showSummary(true)}>Current rules</button>
      <button type="button" aria-pressed={!summary} className={!summary?primary:button} onClick={()=>showSummary(false)}>Timeline</button>
      <select className={input+' !w-auto max-w-full'} aria-label="Filter rule scope" value={scope}
        onChange={e=>{selectScope(e.target.value);if(e.target.value==='global')selectProject('');page([]);}}>
        <option value="">All scopes</option><option value="global">PCP global</option>
        <option value="project">Project</option><option value="task">Task</option>
      </select>
      {scope!=='global' && !!data?.projects.length && <select className={input+' !w-auto max-w-full'}
        aria-label="Filter rule project" value={project} onChange={e=>{selectProject(e.target.value);page([]);}}>
        <option value="">All projects</option>{data.projects.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}
      </select>}
      {summary && <select className={input+' !w-auto max-w-full'} aria-label="Filter evidence" value={attention}
        onChange={e=>selectAttention(e.target.value)}>
        <option value="">All current rules</option><option value="unchecked">No condition check</option>
        <option value="unreported">No application report</option>
      </select>}
      {!summary && <select className={input+' !w-auto max-w-full'} aria-label="Filter events" value={filter}
        onChange={e=>{selectFilter(e.target.value);page([]);}}>
        <option value="">All events</option><option value="offers">Offers and paths</option>
        <option value="checks">Checks and decisions</option><option value="reads">Reads and prompts</option>
        <option value="reports">Application reports</option>
      </select>}
    </div>
    {state.status==='loading' ? <p className={muted} role="status">Loading rule activity…</p> : !data ?
      <p className={warning} role="alert">Rule history is unavailable. Check this session’s task and your access. <button className="underline" onClick={refresh}>Retry</button></p> :
      <>
        <p className={note+' tabular-nums'}>{total} current · {checked} checked here · {applied} reported applied</p>
        <div className={compact?'max-h-60 overflow-y-auto pr-2':''}>
          {summary ? (total && !shown.length ? <p className={muted}>No rules match this filter.</p> : <CurrentChecks rules={shown} />) : data.items.length ?
            <ol aria-label="Rule timeline">{data.items.map((event,i)=><TimelineEvent key={i+'-'+event.id+'-'+event.at} event={event}/>)}</ol>
            : <div className={muted}>
              <p>No recorded events match this session and filter.</p>
              {total>0 && <button type="button" className={link} onClick={()=>showSummary(true)}>
                Review {total} current {total===1?'rule':'rules'}
              </button>}
            </div>}
        </div>
        {!summary && (data.next || cursors.length>0) && <div className="flex gap-2">
          {cursors.length>0 && <button className={button} type="button" onClick={()=>page(cursors.slice(0,-1))}>Newer</button>}
          {data.next && <button className={button} type="button" onClick={()=>page([...cursors,data.next!])}>Older</button>}
        </div>}
        {summary && !total && scope!=='global' && (!data.projects.length ?
          <a className={link} href={'/rules?task_id='+encodeURIComponent(taskId)}>No linked project · Review task scope</a> :
          <div className={note+' space-y-1'}>
            {data.projects.filter(p=>!project || p.id===project).map(p=>
              <a key={p.id} className={'block '+link} href={'/rules?project_id='+encodeURIComponent(p.id)}>
                {p.name} · {p.mirrors} Git {p.mirrors===1?'reference':'references'} · {p.drafts} {p.drafts===1?'draft':'drafts'}
              </a>)}
            <p>Only published rules can be offered to an agent.</p>
          </div>)}
        <p className={note}>Checks and applications are agent reports. A receipt confirms delivery. Missing evidence stays unconfirmed.</p>
      </>}
  </section>;
}

export function SessionExplorer({initial}:{initial?:{taskId:string;sessionId:string}}) {
  const [chosen,select]=useState(initial);
  const [query,search]=useState('');
  const [term,submit]=useState('');
  const [offset,page]=useState(0);
  useEffect(()=>{
    const timer=window.setTimeout(()=>{submit(query.trim());page(0);},250);
    return ()=>window.clearTimeout(timer);
  },[query]);
  const params=new URLSearchParams({activity:'sessions',offset:String(offset)});
  if (term) params.set('q',term);
  const {state,refresh}=useRules<RuleSessions>(libraryPath+'?'+params);
  const items=state.status==='ready'?state.data.items:[];
  const target=chosen ?? items[0];
  return <div className="grid min-w-0 items-start gap-4 text-sm lg:grid-cols-[minmax(14rem,20rem)_minmax(0,1fr)]">
    <section className={panel+' min-w-0 space-y-2 p-3'}>
      <h2 className="font-semibold">Sessions</h2>
      <input type="search" aria-label="Find task or session" className={input} value={query}
        placeholder="Find task or session" maxLength={256} onChange={e=>{select(undefined);search(e.target.value);}} />
      <div className="max-h-[25vh] overflow-y-auto lg:max-h-[62vh]">
        {state.status==='loading' ? <p role="status">Loading sessions…</p> : state.status!=='ready' ?
          <p role="alert">The Rules session list did not load. <button className="underline" onClick={refresh}>Retry</button></p>
          : !items.length ? <p className={muted}>No eligible sessions found.</p> : items.map(s=>
            <button type="button" key={s.sessionId} aria-pressed={target?.sessionId===s.sessionId} onClick={()=>select(s)}
              className={'block w-full rounded-md px-2 py-2 text-left [overflow-wrap:anywhere] '+focus+
                (s.sessionId===target?.sessionId?' bg-sky-50 text-sky-950 dark:bg-sky-950 dark:text-sky-100':' hover:bg-slate-50 dark:hover:bg-slate-800')}>
              <span className="block font-medium">{s.sessionTitle || s.sessionId}</span><span className={note}>{s.taskTitle || s.taskId}</span>
            </button>)}
      </div>
      <div className="flex gap-2">
        {offset>0 && <button type="button" className={button} onClick={()=>{select(undefined);page(Math.max(0,offset-30));}}>Previous</button>}
        {state.status==='ready' && state.data.next!==null && <button type="button" className={button}
          onClick={()=>{select(undefined);page(offset+30);}}>More sessions</button>}
      </div>
    </section>
    {target && <div className={panel+' min-w-0 p-3 sm:p-5'}>
      <SessionActivity key={target.sessionId} taskId={target.taskId} sessionId={target.sessionId}/>
    </div>}
  </div>;
}
