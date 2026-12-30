'use client';

import { useContext, useEffect, useId, useRef, useState } from 'react';
import { HistoryButton } from '@cdk/history';
import { Pager } from '@cdk/pager';
import { ChevronDown, Download, ExternalLink, History, Plus, RefreshCw, Settings2 } from 'lucide-react';
import { exportFilename } from '@/lib/rules/export';
import type { RuleCheckState, RuleSessions, SessionPage, SessionRuleEvent, RuleAccess, RuleAccessPage, RuleActivity, RuleProject, RuleResolution, RuleUsage } from '@/lib/rules/library-contract';
import { type Edit, Editor, Revision } from './editor';
import { Help } from './help';
import { editable } from './library-model';
import { TaskDecision } from './overrides';
import { Prompt } from './prompt';
import { Actions } from './resolution';
import { rulePageOffset, RuleTable } from './rule-table';
import { button, focus, input, muted, note, panel, primary, warning } from './styles';
import { Access, libraryPath, loadRuleExport, useRuleChange, useRules } from './use-rules';

type Scope = {project:RuleProject; taskId:string|null};
export const action = {
  apply:'Selected for task',skip:'Skipped for task',hook:'In prompt',read:'Read',
  checked_apply:'Checked · Applies',checked_skip:'Checked · Skip',applied:'Reported applied',not_applied:'Reported unused',
};
const link = 'text-sky-800 underline-offset-2 hover:underline dark:text-sky-300'+focus;
const historySteps = {previousText:'Newer', nextText:'Older'};
const sessionSteps = {nextText:'More sessions'};

// Keep the server's exact cursor for each visited page, including numeric session offsets.
export function activityPages<T extends string | number>(cursors:T[], next:T|null, change:(values:T[])=>void) {
  const page = cursors.length+1;
  const hasMore = typeof next==='number' ? Number.isSafeInteger(next) && next>Number(cursors.at(-1) ?? 0)
    : !!next && !cursors.includes(next);
  return {page, hasMore, change:(target:number)=>{
    if (target===page-1 && cursors.length) change(cursors.slice(0,-1));
    if (target===page+1 && hasMore && next!==null) change([...cursors,next]);
  }};
}

function focusPage(node:HTMLElement|null) {
  if (!node) return;
  node.scrollTop=0;
  node.focus({preventScroll:true});
  node.scrollIntoView({block:'start'});
}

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
  const results=useRef<HTMLElement>(null);
  const cursor = cursors.at(-1);
  const params = new URLSearchParams({activity:'history',project_id:project.id,rule_id:rule.id});
  if (taskId) params.set('task_id',taskId);
  if (cursor) params.set('before',cursor);
  const {state,refresh}=useRules<RuleAccessPage>(libraryPath+'?'+params);
  const data=state.status==='ready' && state.data.id===rule.id && state.data.projectId===project.id &&
    state.data.taskId===taskId ? state.data : null;
  const paging=activityPages(cursors,data?.next ?? null,next=>{focusPage(results.current);setCursors(next);});
  const ratings=rule.useful+rule.unhelpful;
  return <section aria-label="Access history" ref={results} tabIndex={-1} className={'min-w-0 scroll-mt-20'+focus}>
    {state.status==='loading' ? <p role="status" className={muted}>Loading history…</p> : !data ?
      <p role="alert" className={warning}>Rule history unavailable. <button type="button" className="underline" onClick={refresh}>Retry</button></p> : <>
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
    {!data.items.length && <p className={muted}>No decisions, reads or reports recorded.</p>}
    <ol className="divide-y divide-slate-200 dark:divide-slate-700">
      {data.items.map((item,i) => <AccessEvent key={i} item={item} />)}
    </ol>
    </>}
    <Pager label="Access history" compact={false} busy={state.status==='loading'} {...historySteps} {...paging} />
  </section>;
}

// The main view never fetches source documents or task briefs. Bind the
// existing editor and its writes to a fresh task snapshot on demand.
function Properties({project,taskId,rule,done,closeHistory}:Scope & {rule:RuleUsage; done:()=>void;closeHistory?:()=>void}) {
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
  if (closeHistory) return <Editor scope={scope} initial={{mode:'history',row}} writer={writer} close={closeHistory} source={project.name} />;
  return <section aria-label="Rule properties" className="min-w-0 space-y-3 py-2">
    <Actions row={row} allowed={allowed} showHistory={false} open={choice=>{writer.clear(); setEdit(choice);}} />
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

export function ExportRules({projectId,taskId,defaults,rule}:{
  projectId:string; taskId:string|null; defaults?:boolean; rule?:Pick<RuleUsage,'id'|'revision'|'title'>;
}) {
  const access = useContext(Access);
  const request = useRef<AbortController>();
  const [state, setState] = useState<'ready'|'busy'|'failed'>('ready');
  const params = new URLSearchParams({activity:'export',project_id:projectId});
  if (taskId) params.set('task_id',taskId);
  else if (defaults) params.set('defaults','1');
  if (rule) {
    params.set('rule_id',rule.id);
    params.set('revision',String(rule.revision));
  }
  const url = libraryPath+'?'+params;
  const label = rule ? 'Export Markdown for '+rule.title : 'Export Markdown';
  useEffect(() => {
    setState('ready');
    return () => { request.current?.abort(); request.current=undefined; };
  }, [access,url]);
  async function download() {
    if (!access || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setState('busy');
    try {
      const file = await loadRuleExport(access,url,controller.signal);
      if (controller.signal.aborted) return;
      if (!file?.size) { setState('failed'); return; }
      const anchor = document.createElement('a');
      anchor.download = exportFilename(projectId,rule?.id);
      anchor.href = URL.createObjectURL(file);
      try { anchor.click(); }
      finally { window.setTimeout(()=>URL.revokeObjectURL(anchor.href),1000); }
      setState('ready');
    } catch {
      if (!controller.signal.aborted) setState('failed');
    } finally { if (request.current===controller) request.current=undefined; }
  }
  return <>
    <button type="button" title={label} aria-label={label} aria-busy={state==='busy'}
      className={rule ? 'inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-md hover:bg-sky-50 dark:hover:bg-sky-950'+focus : button}
      disabled={!access || state==='busy'} onClick={()=>void download()}>
      <Download size={15} aria-hidden />{!rule && (state==='busy' ? 'Exporting…' : label)}
    </button>
    {state==='failed' && <span className={warning} role="alert">
      Rules could not download the Markdown file because the export did not finish. Refresh and retry.
    </span>}
  </>;
}

function Create({project,taskId,done,close}:Scope & {done:()=>void;close:()=>void}) {
  const writer=useRuleChange(done);
  return <Editor initial={{mode:'save'}} scope={{projectId:project.id,taskId}} source={project.name} writer={writer} close={close} />;
}

const itemButton='inline-flex min-h-10 items-center justify-center gap-1 rounded-md hover:bg-sky-50 dark:hover:bg-sky-950'+focus;
const statuses={apply:'Applies',skip:'Skipped',pending:'Pending'};
const mobileLabel='block text-xs font-medium text-slate-600 xl:hidden dark:text-slate-300';
const countCell='col-span-2 min-w-0 text-center xl:py-3';
export function RuleRow({rule,project,taskId,select,reload,sort}:Scope & {
  rule:RuleUsage; sort:string; select:(id:string)=>void; reload:()=>void;
}) {
  const [open,toggle]=useState<'history'|'properties'|'revisions'>();
  const id=useId();
  const ratings=rule.useful+rule.unhelpful;
  const context=taskId ?? rule.taskId;
  const properties=<Properties rule={rule} project={project} taskId={context} done={reload}
    closeHistory={open==='revisions'?()=>toggle(undefined):undefined} />;
  return <>
    <tr className="grid min-w-0 grid-cols-6 items-start gap-y-2 border-t border-slate-200 py-3 sm:grid-cols-12 xl:table-row xl:align-top dark:border-slate-700">
      <th scope="row" className="col-span-full min-w-0 text-left font-normal sm:col-span-6 sm:pr-4 xl:py-3">
        <span className={mobileLabel} aria-hidden>Action</span>
        <h3 className="font-semibold leading-5">{rule.summary}</h3>
        {!taskId && rule.taskTitle && rule.taskId && <button type="button" className={link+' mt-1 text-left text-xs'}
          onClick={()=>select(rule.taskId!)}>{rule.taskTitle}</button>}
        {rule.decision && <p className={note}>{statuses[rule.decision]}{rule.exceptions ? ' · '+rule.exceptions+' exceptions' : ''}</p>}
      </th>
      <td className={'col-span-full min-w-0 sm:col-span-6 xl:py-3 xl:pr-4 '+muted}>
        <span className={mobileLabel} aria-hidden>Condition</span><Trigger rule={rule} />
      </td>
      <td className={countCell}>
        <span className={mobileLabel} aria-hidden>Triggered</span>
        <span className="font-semibold">{rule.applies.toLocaleString()}</span>
        <span className={'block '+note}>{rule.skipped} skipped</span>
        {!!rule.checked && <span className={'block '+note}>{rule.checked} checked</span>}
      </td>
      <td className={countCell}>
        <span className={mobileLabel} aria-hidden>Applied</span>
        <span className="font-semibold">{rule.appliedPairs.toLocaleString()}</span>
        <span className={'block '+note}>{rule.reported} {rule.reported===1?'report':'reports'}</span>
        {!!rule.notApplied && <span className={'block '+note}>{rule.notApplied} unused</span>}
      </td>
      <td className={countCell}>
        <span className={mobileLabel} aria-hidden>Reads</span>
        <span className="font-semibold">{rule.reads.toLocaleString()}</span>
        {sort==='cost' && <span className={'block '+note}>{size(rule.repeatedBytes)} repeated</span>}
        {(ratings>0 || sort==='useful') && <span className={'block '+note}>{rule.useful}/{ratings} helpful</span>}
      </td>
      <td className="col-span-3 min-w-0 sm:text-center xl:py-3">
        <button type="button" className={itemButton+' max-w-full text-sky-800 dark:text-sky-300'} aria-expanded={open==='history'}
          aria-controls={open==='history'?id:undefined} aria-label={'History for '+rule.title} title="Access history"
          onClick={()=>toggle(open==='history'?undefined:'history')}>
          <span className="min-w-0 text-left text-xs leading-5">{rule.lastAt && rule.lastAction ?
            <><span className="block font-medium">{action[rule.lastAction]}</span><Time at={rule.lastAt} /></> :
            <span className="inline-flex items-center gap-1"><History size={14} aria-hidden />No history</span>}</span>
          <ChevronDown size={14} className={'shrink-0 '+(open==='history'?'rotate-180':'')} aria-hidden />
        </button>
      </td>
      <td className="col-span-3 min-w-0 xl:py-3">
        <div className="flex flex-wrap justify-end text-slate-600 dark:text-slate-300">
          <button className={itemButton+' w-10'} type="button" aria-label={'Properties for '+rule.title}
            aria-expanded={open==='properties'} aria-controls={open==='properties'?id:undefined}
            title="Properties" onClick={()=>toggle(open==='properties'?undefined:'properties')}>
            <Settings2 size={17} aria-hidden />
          </button>
          <ExportRules projectId={project.id} taskId={taskId} rule={rule} />
          <HistoryButton label={'Revision history for '+rule.title}
            onClick={()=>toggle(open==='revisions'?undefined:'revisions')} />
        </div>
      </td>
    </tr>
    {open && <tr className="block xl:table-row">
      <td colSpan={7} className={'block min-w-0 xl:table-cell'+(open==='revisions'?'':' pb-3')}>
        <div id={id} className={open==='revisions'?'':'rounded-lg bg-slate-50 px-3 py-1 dark:bg-slate-950/70'}>
          {open==='history' ? <AccessHistory rule={rule} project={project} taskId={taskId} /> :
            context ? <Prompt id={context} reload={reload} showSources={false}>{()=>properties}</Prompt> : properties}
        </div>
      </td>
    </tr>}
  </>;
}

export function Activity({project,taskId,defaults,select,reload,manage}:Scope & {
  defaults:boolean; select:(id:string)=>void; reload:()=>void; manage:()=>void;
}) {
  const [offset,page]=useState(0);
  const [limit,resize]=useState(10);
  const table=useRef<HTMLDivElement>(null);
  const [sort,order]=useState('reads');
  const [creating,create]=useState(false);
  const query=new URLSearchParams({project_id:project.id,activity:'summary',sort,offset:String(offset),limit:String(limit)});
  if (taskId) query.set('task_id',taskId);
  else if (defaults) query.set('defaults','1');
  const {state,refresh}=useRules<RuleActivity>(libraryPath+'?'+query);
  const data=state.status==='ready' && state.data.projectId===project.id && state.data.taskId===taskId &&
    state.data.pageSize===limit ? state.data : null;
  const target=data ? rulePageOffset(offset,data.total,limit) : offset;
  useEffect(()=>{
    if (target!==offset) page(target);
  },[offset,target]);
  const editor=<Create project={project} taskId={taskId} done={manage} close={()=>create(false)} />;
  return <section aria-label="Rule activity" className="min-w-0 space-y-2">
    <div className="flex flex-wrap items-center gap-2">
      <div className="mr-auto flex min-w-0 flex-wrap items-center gap-2">
        <select aria-label="Sort rules" className={input+' !w-auto max-w-full'} value={sort}
          onChange={e=>{page(0);order(e.target.value);}}>
          <option value="reads">Most read</option>
          <option value="applies">Most triggered</option>
          <option value="recent">Most recent</option>
          <option value="useful">Most helpful votes</option>
          <option value="cost">Most repeated text</option>
        </select>
        <select aria-label="Rules per page" className={input+' !w-auto'} value={limit}
          onChange={e=>{page(0);resize(Number(e.target.value));}}>
          {[10,25,50].map(n=><option key={n} value={n}>{n} per page</option>)}
        </select>
        <Help name="About rule activity">
          <p>Triggered counts positive task decisions. Applied counts distinct task and session pairs with at least one application report. A pair can submit several reports.</p>
          <p>Checked counts condition checks. Reads count confirmed prompt deliveries or explicit reads. Automatic checks and previews are excluded.</p>
          <p>Helpful votes are optional feedback for this rule. Open the date for the task, session and condition at the time.</p>
        </Help>
      </div>
      <ExportRules projectId={project.id} taskId={taskId} defaults={defaults} />
      <button type="button" className={button} onClick={manage}>Drafts &amp; preview</button>
      <button type="button" className={primary} onClick={()=>create(true)}><Plus size={14} aria-hidden />New rule</button>
    </div>
    <div ref={table} tabIndex={-1} className="min-w-0 scroll-mt-20 focus:outline-none">
    {state.status==='loading' || offset!==target ? <p role="status" className={muted}>Loading rules…</p> : !data ?
      <p role="alert" className={warning}>Rule activity unavailable. <button type="button" onClick={refresh} className="underline">Retry</button></p> :
      !data.rules.length ? <p className={muted+' border-t py-5 dark:border-slate-700'}>No published rules in this selection.</p> :
      <RuleTable data={data} sort={sort} offset={offset} change={next=>{table.current?.focus();page(next);}}>
        {data.rules.map(rule=><RuleRow key={rule.id} rule={rule} sort={sort} project={project} taskId={taskId} select={select} reload={reload} />)}
      </RuleTable>}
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
        <span className={'inline-flex items-center gap-1 text-xs '+link}>Condition and scope <ChevronDown size={12} aria-hidden /></span>
      </summary>
      <div className="mt-2 space-y-2 rounded-md bg-slate-50 p-3 dark:bg-slate-950/60">
        <Trigger rule={r} />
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
  const results=useRef<HTMLDivElement>(null);
  const [summary,showSummary]=useState(compact);
  const [attention,selectAttention]=useState('');
  const params=new URLSearchParams({activity:'session',task_id:taskId,session_id:sessionId});
  if (scope) params.set('scope',scope);
  if (project) params.set('project_id',project);
  if (!summary && filter) params.set('filter',filter);
  if (!summary && cursors.length) params.set('before',cursors.at(-1)!);
  const {state,refresh}=useRules<SessionPage>(libraryPath+'?'+params);
  const data=state.status==='ready' && state.data.taskId===taskId && state.data.sessionId===sessionId ? state.data : null;
  const paging=activityPages(cursors,data?.next ?? null,next=>{focusPage(results.current);page(next);});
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
    <div ref={results} tabIndex={-1} role="group" aria-label="Rule activity results" className={'scroll-mt-20 space-y-3'+focus}>
    {state.status==='loading' ? <p className={muted} role="status">Loading rule activity…</p> : !data ?
      <p className={warning} role="alert">Rule history is unavailable. Check this session’s task and your access. <button className="underline" onClick={refresh}>Retry</button></p> :
      <>
        <div className="flex items-center gap-1">
          <p className={note+' tabular-nums'}>{total} current · {checked} checked here · {applied} reported applied</p>
          <Help name="About rule evidence">
            <p>Agents report condition checks and applications. A receipt confirms delivery. Missing evidence stays unconfirmed.</p>
          </Help>
        </div>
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
        {summary && !total && scope!=='global' && (!data.projects.length ?
          <a className={link} href={'/rules?task_id='+encodeURIComponent(taskId)}>No linked project · Review task scope</a> :
          <div className={note+' space-y-1'}>
            {data.projects.filter(p=>!project || p.id===project).map(p=>
              <a key={p.id} className={'block '+link} href={'/rules?project_id='+encodeURIComponent(p.id)}>
                {p.name} · {p.drafts} {p.drafts===1?'draft':'drafts'}
              </a>)}
            <p>Only published rules can be offered to an agent.</p>
          </div>)}
      </>}
      {!summary && <Pager label="Rule timeline" compact={false} busy={state.status==='loading'} {...historySteps} {...paging} />}
    </div>
  </section>;
}

export function SessionExplorer({initial}:{initial?:{taskId:string;sessionId:string}}) {
  const [chosen,select]=useState(initial);
  const [all,showAll]=useState(false);
  const [query,search]=useState('');
  const [term,submit]=useState('');
  const [offsets,page]=useState<number[]>([]);
  const sessions=useRef<HTMLDivElement>(null);
  const offset=offsets.at(-1) ?? 0;
  useEffect(()=>{
    if (query.trim()===term) return;
    const timer=window.setTimeout(()=>{submit(query.trim());page([]);},250);
    return ()=>window.clearTimeout(timer);
  },[query,term]);
  const params=new URLSearchParams({activity:'sessions',offset:String(offset)});
  if (term) params.set('q',term);
  if (all) params.set('all','1');
  const {state,refresh}=useRules<RuleSessions>(libraryPath+'?'+params);
  const items=state.status==='ready'?state.data.items:[];
  const paging=activityPages(offsets,state.status==='ready'?state.data.next:null,next=>{
    focusPage(sessions.current);
    select(undefined);
    page(next);
  });
  const target=chosen ?? items[0];
  return <div className="grid min-w-0 items-start gap-4 text-sm lg:grid-cols-[minmax(14rem,20rem)_minmax(0,1fr)]">
    <section className={panel+' min-w-0 space-y-2 p-3'}>
      <h2 className="font-semibold">Sessions</h2>
      <label className="inline-flex min-h-10 cursor-pointer items-center gap-2">
        <input type="checkbox" className="h-4 w-4 accent-sky-600" checked={all}
          onChange={e=>{showAll(e.target.checked);page([]);select(undefined);}} />
        Show all sessions
      </label>
      <input type="search" aria-label="Find task or session" className={input} value={query}
        placeholder="Find task or session" maxLength={256} onChange={e=>{select(undefined);search(e.target.value);}} />
      <div ref={sessions} tabIndex={-1} role="group" aria-label="Session results"
        className={'max-h-[25vh] scroll-mt-20 overflow-y-auto lg:max-h-[62vh]'+focus}>
        {state.status==='loading' ? <p role="status">Loading sessions…</p> : state.status!=='ready' ?
          <p role="alert">The Rules session list did not load. <button className="underline" onClick={refresh}>Retry</button></p>
          : !items.length ? <p role="status" className={muted}>{term ? 'No sessions match this search.' :
            all ? 'No eligible sessions found.' : 'No sessions with applied rules.'}</p> : items.map(s=>
            <button type="button" key={s.sessionId} aria-pressed={target?.sessionId===s.sessionId} onClick={()=>select(s)}
              className={'block w-full rounded-md px-2 py-2 text-left [overflow-wrap:anywhere] '+focus+
                (s.sessionId===target?.sessionId?' bg-sky-50 text-sky-950 dark:bg-sky-950 dark:text-sky-100':' hover:bg-slate-50 dark:hover:bg-slate-800')}>
              <span className="block font-medium">{s.sessionTitle || s.sessionId}</span><span className={note}>{s.taskTitle || s.taskId}</span>
            </button>)}
      </div>
      <Pager label="Sessions" compact={false} busy={state.status==='loading' || query.trim()!==term}
        {...sessionSteps} {...paging} />
    </section>
    {target && <div className={panel+' min-w-0 p-3 sm:p-5'}>
      <SessionActivity key={target.sessionId} taskId={target.taskId} sessionId={target.sessionId}/>
    </div>}
  </div>;
}
