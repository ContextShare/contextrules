'use client';

import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { SelectionCheckbox } from '@cdk/bulk-table';
import { Pager } from '@cdk/pager';
import { sortControls } from '@cdk/sort';
import { Table, type Column } from '@cdk/table';
import { defaultChangeScope, globalScope, type RuleActivity, type RuleProject, type RuleUsage } from '@/lib/rules/library-contract';
import { button, input, note, primary, warning } from './styles';
import { useRuleChange } from './use-rules';

const labels = {
  reads:'Most read', applies:'Most triggered', recent:'Most recent',
  useful:'Most helpful votes', cost:'Most repeated text',
};
export type RuleSort = keyof typeof labels;

export function ruleSorting(value:RuleSort, change:(next:RuleSort)=>void) {
  return sortControls<RuleSort>({labels, value, change});
}

export function rulePageOffset(offset:number, total:number, limit:number) {
  return Math.min(offset, Math.max(0, Math.ceil(total/limit)-1)*limit);
}

export const copyLimit=50;
export type RuleSelectionMap=ReadonlyMap<string,RuleUsage>;

// Keep the exact published revision the user selected, even after sorting or paging.
export function toggleRules(selected:RuleSelectionMap, rules:readonly RuleUsage[]):RuleSelectionMap {
  const remove=rules.every(rule=>selected.has(rule.id));
  const next=new Map(selected);
  for (const rule of rules) {
    if (remove) next.delete(rule.id);
    else if (!next.has(rule.id)) next.set(rule.id,rule);
  }
  return next.size>copyLimit ? selected : next;
}

export function copyTargets(projects:readonly RuleProject[], source:string) {
  const targets=new Map<string,string>();
  const names=new Map<string,number>();
  for (const project of projects) {
    if (project.id===globalScope || project.maintenance || targets.has(project.id)) continue;
    const name=project.name.trim() || project.id;
    targets.set(project.id,name);
    names.set(name,(names.get(name) ?? 0)+1);
  }
  targets.delete(source);
  return Array.from(targets,([id,name])=>({id,label:names.get(name)===1 ? name : name+' · '+id}));
}

export function ruleChangeScope(rule:RuleUsage,project:RuleProject) {
  return rule.changeScope ?? defaultChangeScope(project.id===globalScope,rule.taskId,rule.paths);
}

type Target=ReturnType<typeof copyTargets>[number];
type Receipt={target:Target; copied:number; skipped:number};

export function CopyReview({project,taskId,rules,targets,close,done}:{
  project:RuleProject; taskId:string|null; rules:RuleUsage[]; targets:Target[];
  close:()=>void; done:(receipt:Receipt)=>void;
}) {
  const title=useId();
  const dialog=useRef<HTMLDialogElement>(null);
  const [destination,choose]=useState('');
  const [acknowledged,acknowledge]=useState(false);
  const target=targets.find(item=>item.id===destination);
  const taskRules=rules.some(rule=>!!rule.taskId);
  const writer=useRuleChange((_,__,result)=>{
    if (target) done({target,copied:result.copied ?? 0,skipped:result.skipped ?? 0});
  });
  const ready=target && !!rules.length && rules.length<=copyLimit && (!taskRules || acknowledged) && !writer.busy;
  useEffect(()=>{
    const modal=dialog.current!;
    const trigger=document.activeElement;
    modal.showModal();
    return ()=>{
      modal.close();
      if (!document.hidden && trigger instanceof HTMLElement && trigger.isConnected) trigger.focus();
    };
  },[]);
  return <dialog ref={dialog} aria-labelledby={title} onKeyDown={event=>event.stopPropagation()}
    onCancel={event=>{event.preventDefault();if (!writer.busy) close();}}
    className="m-auto max-h-[90dvh] w-[calc(100%-1rem)] max-w-2xl space-y-3 overflow-y-auto rounded-xl bg-white p-4 text-sm text-slate-950 shadow-xl backdrop:bg-slate-950/60 [overflow-wrap:anywhere] dark:bg-slate-900 dark:text-slate-50 sm:p-6">
    <h2 id={title} className="text-lg font-semibold">Copy to project</h2>
    <label className="block space-y-1 font-medium">Destination project
      <select className={input} value={destination} disabled={writer.busy}
        onChange={event=>{choose(event.target.value);acknowledge(false);writer.clear();}}>
        <option value="">Choose a project</option>
        {targets.map(item=><option key={item.id} value={item.id}>{item.label}</option>)}
      </select>
    </label>
    <p>Copy {rules.length} published {rules.length===1?'rule':'rules'} from <strong>{project.id===globalScope?'PCP global':project.name}</strong>
      {target && <> to <strong>{target.label}</strong></>} as independent drafts.</p>
    <p>Conditions and paths stay the same. Duplicates are skipped. Drafts stay inactive until you publish them.</p>
    <ul aria-label="Selected revisions" tabIndex={0} className="max-h-[35dvh] divide-y divide-slate-200 overflow-y-auto dark:divide-slate-700">
      {rules.map(rule=><li key={rule.id} className="space-y-1 py-2">
        <p className="font-medium">Summary · {rule.summary} · Revision {rule.revision}</p>
        <p className={note}>{rule.taskId ? 'Task · '+(rule.taskTitle || rule.taskId) :
          project.id===globalScope ? 'Account · All eligible tasks' : 'Project · '+project.name}</p>
        <p>Condition · {rule.condition}</p>
        {rule.action && <p className="line-clamp-4 whitespace-pre-wrap">Action · {rule.action}</p>}
        <p>Scope of change · {ruleChangeScope(rule,project)}</p>
        <p>Path conditions · <code>{rule.paths.join(' · ') || 'All paths'}</code></p>
      </li>)}
    </ul>
    {taskRules && <label className={warning+' flex cursor-pointer items-start gap-2'}>
      <input type="checkbox" className="mt-1 h-4 w-4 shrink-0 accent-sky-700" checked={acknowledged}
        disabled={writer.busy} onChange={event=>acknowledge(event.target.checked)} />
      I understand that publishing these task rules will broaden their scope to the entire destination project.
    </label>}
    {writer.error && <p role="alert" className={warning}>{writer.error}</p>}
    <div className="flex flex-wrap gap-2">
      <button type="button" className={primary} disabled={!ready} onClick={()=>{
        if (ready && target) void writer.change({action:'copy',projectId:project.id,taskId,destinationProjectId:target.id,
          rules:rules.map(({id,revision})=>({id,revision})),acknowledgeTaskScope:taskRules && acknowledged});
      }}>{writer.busy?'Copying…':'Copy drafts'}</button>
      <button type="button" className={button} disabled={writer.busy} onClick={close}>Cancel</button>
    </div>
  </dialog>;
}

export function CopyRules({project,projects,taskId,page,selected,change}:{
  project:RuleProject; projects:RuleProject[]; taskId:string|null;
  page:RuleUsage[]; selected:RuleSelectionMap; change:(selection:RuleSelectionMap)=>void;
}) {
  const [review,showReview]=useState(false);
  const [receipt,setReceipt]=useState<Receipt>();
  useEffect(()=>{if (selected.size) setReceipt(undefined);},[selected.size]);
  const targets=copyTargets(projects,project.id);
  const checked=page.filter(rule=>selected.has(rule.id));
  const overLimit=selected.size+page.length-checked.length>copyLimit;
  const stale=checked.some(rule=>selected.get(rule.id)?.revision!==rule.revision);
  return <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 [overflow-wrap:anywhere]">
    <SelectionCheckbox label="Select rules on this page" showLabel checked={!!page.length && checked.length===page.length}
      mixed={!!checked.length && checked.length<page.length} disabled={!page.length || overLimit}
      toggle={()=>change(toggleRules(selected,page))} />
    <span className={note} role="status">{selected.size} selected · Limit {copyLimit}</span>
    <button type="button" className={button} aria-haspopup="dialog"
      disabled={!selected.size || !targets.length || stale} onClick={()=>showReview(true)}>Copy to project</button>
    {!!selected.size && <button type="button" className={button} onClick={()=>change(new Map())}>Clear selection</button>}
    {!targets.length && <span className={note}>No other projects available.</span>}
    {overLimit && <span className={note}>Select individual rules to stay within the limit.</span>}
    {stale && <p role="alert" className={warning}>A selected rule changed. Clear the selection and review the new revision.</p>}
    {review && <CopyReview project={project} taskId={taskId} rules={Array.from(selected.values())} targets={targets}
      close={()=>showReview(false)} done={result=>{showReview(false);setReceipt(result);change(new Map());}} />}
    {receipt && !selected.size && <p role="status" className="basis-full">
      {receipt.copied} {receipt.copied===1?'draft':'drafts'} copied · {receipt.skipped} {receipt.skipped===1?'duplicate':'duplicates'} skipped.{' '}
      <a className="font-medium underline" href={'/rules?project_id='+encodeURIComponent(receipt.target.id)}>
        Review drafts in {receipt.target.label}</a>
    </p>}
  </div>;
}

function columns({value:sort, column}:ReturnType<typeof ruleSorting>):Column[] {
  const metric = sort==='cost' ? 'Reads · Repeated' : sort==='useful' ? 'Reads · Helpful' : 'Reads';
  return [
    {key:'select', label:'Select', header:<span className="sr-only">Select</span>, min:40, className:'w-10', resizable:false},
    {key:'summary', header:'Summary', min:92, className:'py-2 pr-3'},
    {key:'condition', header:'Condition', min:100, className:'py-2 pr-3'},
    {key:'action', header:'Action', min:104, className:'py-2 pr-3'},
    {key:'changeScope', header:'Scope of change', min:96, className:'py-2 pr-3'},
    {key:'applies', ...column('applies','Triggered'), min:76, className:'w-20 pr-2 text-center'},
    {key:'applied', header:'Applied', min:68, className:'w-20 pr-2 text-center'},
    {key:'reads', ...column(sort==='cost'||sort==='useful'?sort:'reads',metric), min:68, className:'w-20 pr-2 text-center'},
    {key:'recent', ...column('recent','Last activity'), min:96, className:'w-32 pr-2 text-center'},
    {key:'tools', label:'Rule actions', header:<span className="sr-only">Rule actions</span>, min:112, className:'w-32'},
  ];
}

export function RuleTable({data, sorting, offset, change, children}:{
  data:RuleActivity; sorting:ReturnType<typeof ruleSorting>; offset:number; change:(offset:number)=>void; children:ReactNode;
}) {
  const {pageSize, total, rules} = data;
  const page = 1+offset/pageSize;
  return <div className="min-w-0">
    <div className="flex flex-wrap items-center justify-between gap-2 py-1">
      <p role="status" className={note+' tabular-nums'}>{offset+1}–{offset+rules.length} of {total} {total===1?'rule':'rules'}</p>
      <Pager label="rules" page={page} total={total} limit={pageSize} change={next=>change((next-1)*pageSize)} />
    </div>
    <Table label="Published rules" storageKey="pcp_rules_columns" resizeAt="xl" columns={columns(sorting)}
      className="block w-full table-fixed text-left text-sm tabular-nums [overflow-wrap:anywhere] xl:table"
      headClassName="sr-only text-xs text-slate-600 max-xl:[&_button]:hidden xl:not-sr-only dark:text-slate-300"
      rowClassName="border-y border-slate-200 bg-slate-50 dark:border-slate-700 dark:bg-slate-950/60"
      bodyClassName="block xl:table-row-group">{children}</Table>
  </div>;
}
