'use client';

import { useEffect, useMemo, useState } from 'react';
import { Access } from '@/components/rules/use-rules';
import { SessionActivity } from '@/components/rules/activity';
import { useComponentSettings } from '@/lib/use-component-settings';
import { breakGlassToken, csrfCookie, uiAuthHeaders } from '@/lib/client-auth';
import type { RuleCatalog, RuleResolution } from '@/lib/rules/library-contract';
import { control } from '@cdk/styles';
import { ruleGroups, ruleStatus } from '@/components/rules/library-model';

export function TaskRules({taskId}:{taskId:string}) {
  const [data,setData] = useState<RuleCatalog>();
  const [selected,select] = useState('');
  const [result,setResult] = useState<RuleResolution>();
  const [failed,setFailed] = useState(false);
  const [retry,reload] = useState(0);
  useEffect(()=>{
    const controller = new AbortController();
    const csrf = csrfCookie();
    const current = () => !controller.signal.aborted && csrf && csrf === csrfCookie();
    const path = '/api/v1/rules/library';
    async function read<T>(suffix:string, selection?:object):Promise<T> {
      const response = await fetch(path+suffix,{
        signal:controller.signal, cache:'no-store',redirect:'error',headers:{...uiAuthHeaders(),'Content-Type':'application/json'},
        method:selection?'POST':'GET',body:JSON.stringify(selection),
      });
      if (!response.ok || !current()) throw Error();
      return response.json();
    }
    async function load() {
      setFailed(false); setResult(undefined); setData(undefined);
      const catalog = await read<RuleCatalog>('?task_id='+encodeURIComponent(taskId));
      if (!current() || catalog.taskId!==taskId) return;
      const projects = catalog.projects.filter(p=>p.taskLinked);
      if (!projects.length && catalog.global?.published) projects.push(catalog.global);
      const projectId = projects.find(p=>p.id===selected)?.id ?? projects[0]?.id;
      setData({...catalog,projects,selected:projectId??null});
      if (!projectId) return;
      const rules = await read<RuleResolution>('',{projectId,taskId,paths:null});
      if (current() && rules.taskId===taskId && projectId===rules.projectId) setResult(rules);
    }
    void load().catch(()=>{if(current())setFailed(true);});
    return ()=>controller.abort();
  },[taskId,selected,retry]);
  const {published, files} = ruleGroups(result?.taskId === taskId ? result.rules : []);
  const rows = [...published, ...files];
  return <>
    {data && data.projects.length>1 && <select aria-label="Rules project" className={control}
      value={data.selected??''} onChange={e=>{setResult(undefined); select(e.target.value);}}>
      {data.projects.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}
    </select>}
    {failed ? <p>Rules unavailable. <button className="underline" type="button" onClick={()=>reload(v=>v+1)}>Retry</button></p>
      : data && !data.selected ? <p>No rules project is linked to this task or its parents.</p>
      : !result || result.taskId !== taskId ? <p role="status">Loading rules…</p>
      : <>
        <p>{data?.projects.find(p=>p.id===result.projectId)?.name} · {data?.delivery?'Delivery enabled':'Preview only'}</p>
        {result.issues.some(issue => issue !== 'unknown-paths') && <p>The combined prompt is unavailable. Open the rules preview to check the cause.</p>}
        {!rows.length && <p>No published rules for this task.</p>}
        {rows.map(row => {
          const r = row.active;
          if (!r) return null;
          return <details key={r.id} className="rounded-lg bg-slate-50 p-2 [overflow-wrap:anywhere] dark:bg-slate-950">
            <summary className="cursor-pointer font-medium">{r.title} · {ruleStatus(row, true)}
              <span className="block text-sm font-normal text-slate-600 dark:text-slate-300">{r.condition}</span>
              {r.paths.length > 0 && <code className="block text-xs">{r.paths.join(' · ')}</code>}
            </summary>
            <p className="mt-2 text-xs">{r.global ? 'PCP global' : r.taskId === taskId ? 'This task' : r.taskId ? 'Parent task' : 'Project'} · rev {r.revision}</p>
            <pre className="mt-2 max-h-52 overflow-auto whitespace-pre-wrap text-sm">{r.text}</pre>
          </details>;
        })}
      </>}
    <a className="inline-block text-primary-700 underline dark:text-primary-300" href={'/rules?task_id='+encodeURIComponent(taskId)}>Open full rules preview</a>
  </>;
}

export function SessionRules({taskId,sessionId}:{taskId:string;sessionId:string}) {
  const settings=useComponentSettings();
  const enabled=settings?.editable && settings.components.some(item=>item.id==='contextrules' && item.enabled);
  const [blocked,block]=useState(false);
  const [login,setLogin]=useState<string>();
  useEffect(()=>{
    const check=()=>setLogin(!document.hidden && !breakGlassToken() ? csrfCookie()||undefined : undefined);
    check();
    document.addEventListener('visibilitychange',check);
    window.addEventListener('focus',check);
    return ()=>{document.removeEventListener('visibilitychange',check);window.removeEventListener('focus',check);};
  },[enabled]);
  const access=useMemo(()=>login?{current:()=>!breakGlassToken() && csrfCookie()===login,
    block:()=>block(true)}:null,[login]);
  if (!enabled || !access || blocked) return null;
  return <Access.Provider value={access}>
    <div className="mt-3 rounded-lg border border-slate-200 p-3 dark:border-slate-700">
      <SessionActivity key={sessionId} taskId={taskId} sessionId={sessionId} compact />
    </div>
  </Access.Provider>;
}
