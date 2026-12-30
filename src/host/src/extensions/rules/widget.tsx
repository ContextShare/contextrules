'use client';

import { useEffect, useMemo, useState } from 'react';
import { Access, libraryPath } from '@/components/rules/use-rules';
import { SessionActivity } from '@/components/rules/activity';
import { useComponentSettings } from '@/lib/use-component-settings';
import { breakGlassToken, csrfCookie, sameUiAccount, uiAuthHeaders } from '@/lib/client-auth';
import type { RuleCatalog, RuleResolution, RuleSelection } from '@/lib/rules/library-contract';
import { control } from '@cdk/styles';
import { usePersonalRead } from '@/components/account-snapshot';
import { ruleGroups, ruleStatus } from '@/components/rules/library-model';

type TaskPreview = Pick<RuleCatalog, 'projects' | 'selected' | 'delivery'> & { result?: RuleResolution };

export async function loadTaskRules(taskId: string, selected: string, signal: AbortSignal) {
  const headers = uiAuthHeaders();
  const csrf = !headers.Authorization && headers['X-PCP-CSRF'];
  const current = () => !signal.aborted && !document.hidden && !!csrf && sameUiAccount(headers);
  async function read<T>(suffix: string, selection?: RuleSelection): Promise<T> {
    if (!current()) throw Error();
    const response = await fetch(libraryPath + suffix, {
      signal, cache: 'no-store', redirect: 'error', headers: {...headers, 'Content-Type': 'application/json'},
      method: selection ? 'POST' : 'GET', body: JSON.stringify(selection),
    });
    if (!response.ok) throw Error();
    const data = await response.json();
    if (!current()) throw Error();
    return data;
  }
  const catalog = await read<RuleCatalog>('?task_id=' + encodeURIComponent(taskId));
  if (catalog.taskId !== taskId) throw Error();
  const projects = catalog.projects.filter(p => p.taskLinked);
  if (!projects.length && catalog.global?.published) projects.push(catalog.global);
  const projectId = projects.find(p => p.id === selected)?.id ?? projects[0]?.id ?? null;
  const data: TaskPreview = {projects, selected: projectId, delivery: catalog.delivery};
  if (projectId) {
    // Keep the verified project switcher available if this preview fails.
    const result = await read<RuleResolution>('', {projectId, taskId, paths: null}).catch(() => undefined);
    if (!current()) throw Error();
    if (result?.taskId === taskId && result.projectId === projectId &&
        Array.isArray(result.rules) && Array.isArray(result.issues)) data.result = result;
  }
  return data;
}

export function TaskRules({taskId}:{taskId:string}) {
  const [selected,select] = useState('');
  const {data, failed, refresh} = usePersonalRead(JSON.stringify([taskId, selected]), 15_000,
    signal => loadTaskRules(taskId, selected, signal));
  const result = data?.result;
  const {published, files} = ruleGroups(result?.rules ?? []);
  const rows = [...published, ...files];
  return <>
    {data && data.projects.length>1 && <select aria-label="Rules project" className={control}
      value={data.selected??''} onChange={e=>select(e.target.value)}>
      {data.projects.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}
    </select>}
    {failed || (data?.selected && !result) ? <p role="alert">Rules unavailable. <button className="underline" type="button" onClick={refresh}>Retry</button></p>
      : data && !data.selected ? <p>No rules project is linked to this task or its parents.</p>
      : !result ? <p role="status">Loading rules…</p>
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
