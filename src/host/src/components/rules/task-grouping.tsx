'use client';

import { useState } from 'react';
import { globalScope } from '@/lib/rules/library-contract';
import type { TaskGroup, TaskGrouping } from '@/lib/task-grouping';
import { Help } from './help';
import { button, focus, input, note, primary, warning } from './styles';
import { libraryPath, useRules, type RuleWriter } from './use-rules';

type Props = {writer:RuleWriter; delivery:boolean};
const publicationKey = (rule:TaskGrouping['rule']) => rule ? rule.id+'/'+rule.revision : '';

function Form({data, writer, delivery}: Props & {data:TaskGrouping}) {
  const [selection, choose] = useState(publicationKey(data.rule));
  const [groups, setGroups] = useState(data.groups);
  const [filter, search] = useState('');
  const rule = data.rules.find(r=>publicationKey(r)===selection);
  const labels = groups.map(g=>g.label.trim().normalize('NFC').toLowerCase());
  const repeated = new Set(labels).size!==labels.length;
  const parents = new Map(data.parents.map(p=>[p.id,p]));
  const candidates = data.parents.filter(p=>p.title.toLowerCase().includes(filter.trim().toLowerCase()));
  const valid = !!rule && groups.length>0 && !repeated && groups.every(g=>parents.has(g.parentId) && g.label.trim());
  const change = (index:number, patch:Partial<TaskGroup>) =>
    setGroups(groups.map((g,i)=>i===index ? {...g,...patch} : g));
  function save(disable=false) {
    if (writer.busy || (!disable && !valid)) return;
    void writer.change({action:'setGrouping',projectId:globalScope,taskId:null,version:data.version,
      rule:disable || !rule ? null : {id:rule.id,revision:rule.revision},groups:disable ? [] : groups});
  }
  return <form className="mt-3 space-y-3" onSubmit={event=>{event.preventDefault();save();}}>
    <div className="flex items-center gap-1">
      <p className={note}>Existing tasks stay in place.</p>
      <Help name="About task grouping">
        <p>Group new tasks by ChatGPT project, category or a title prefix such as [Course notes].</p>
        <p>Synced devices can suggest labels when naming a task outside a project. An unknown label leaves the task ungrouped.</p>
      </Help>
    </div>
    {!delivery && <p className={warning}>Grouping is paused while delivery is off.</p>}
    {data.rule && !data.rules.some(r=>publicationKey(r)===publicationKey(data.rule)) &&
      <p className={warning}>The selected revision is no longer published. Choose a current rule to resume grouping.</p>}
    {!data.rules.length ? <p>Publish a global rule without path restrictions to enable grouping.</p> : <>
      <label className="block space-y-1 font-medium">Published rule
        <select className={input} value={rule ? selection : ''} required disabled={writer.busy}
          onChange={event=>choose(event.target.value)}>
          <option value="">Choose a global rule</option>
          {data.rules.map(r=><option key={r.id} value={publicationKey(r)}>{r.title} · revision {r.revision}</option>)}
        </select>
      </label>
      <p className={note}>Agents with history access can discover parent and sibling tasks. Republishing or retiring this rule pauses grouping.</p>
      {!parents.size && <p>No eligible parent tasks. Choose an open top-level task without a project or a sharing policy.</p>}
      {parents.size>30 && <input type="search" className={input} value={filter} placeholder="Find a parent task"
        aria-label="Find a parent task" onChange={event=>search(event.target.value)} />}
      {groups.map((g,i)=>{
        const options = candidates.slice(0,80);
        const existing = parents.get(g.parentId);
        if (existing && !options.includes(existing)) options.unshift(existing);
        return <div key={i} className="grid gap-2 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
          <label className="min-w-0 space-y-1">Label
            <input className={input} required disabled={writer.busy} maxLength={256} value={g.label}
              onChange={event=>change(i,{label:event.target.value})} />
          </label>
          <label className="min-w-0 space-y-1">Parent task
            <select className={input} required disabled={writer.busy} value={g.parentId}
              onChange={event=>{
                const parentId=event.target.value;
                change(i,{parentId,label:g.label || parents.get(parentId)?.title || ''});
              }}>
              <option value="">Choose an existing task</option>
              {g.parentId && !existing && <option value={g.parentId} disabled>Unavailable parent</option>}
              {options.map(p=><option key={p.id} value={p.id}>{p.title} · {p.id}</option>)}
            </select>
          </label>
          <button type="button" className={button} disabled={writer.busy}
            onClick={()=>setGroups(groups.filter((_,index)=>index!==i))}>Remove</button>
        </div>;
      })}
      {repeated && <p role="alert" className={warning}>Each label needs a single parent.</p>}
      {candidates.length>80 && <p className={note}>Showing the first 80 matching parents. Narrow the search to find another task.</p>}
      <button type="button" className={button} disabled={writer.busy || !parents.size || groups.length>=128}
        onClick={()=>setGroups([...groups,{label:'',parentId:'',isDefault:false}])}>Add label</button>
      {!!groups.length && <label className="block space-y-1 font-medium">Unlabeled tasks
        <select className={input} disabled={writer.busy} value={groups.findIndex(g=>g.isDefault)}
          onChange={event=>{
            const selected = Number(event.target.value);
            setGroups(groups.map((g,i)=>({...g,isDefault:i===selected})));
          }}>
          <option value="-1">Leave ungrouped</option>
          {groups.map((g,i)=>g.label.trim() && <option key={i} value={i}>{g.label}</option>)}
        </select>
      </label>}
    </>}
    {writer.error && <p role="alert" className={warning}>{writer.error}</p>}
    <div className="flex flex-wrap gap-2">
      {!!data.rules.length && <button type="submit" className={primary} disabled={writer.busy || !valid}>Save task grouping</button>}
      {data.version && <button type="button" className={button} disabled={writer.busy} onClick={()=>save(true)}>Disable grouping</button>}
    </div>
  </form>;
}

function Settings(props:Props) {
  const {state,refresh}=useRules<TaskGrouping>(libraryPath+'?grouping=1');
  if (state.status==='loading') return <p role="status">Loading task grouping…</p>;
  if (state.status!=='ready') return <p role="alert">Unable to load task grouping.{' '}
    <button type="button" className="underline" onClick={refresh}>Retry</button></p>;
  return <Form {...props} data={state.data} />;
}

export function TaskGroupingSettings(props:Props) {
  const [open,setOpen]=useState(false);
  return <details className="min-w-0 border-y border-slate-200 py-2 dark:border-slate-700"
    onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary className={'cursor-pointer font-medium'+focus}>Task grouping</summary>
    {open && <Settings {...props} />}
  </details>;
}
