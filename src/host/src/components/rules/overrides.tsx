import { useState } from 'react';
import type { RuleEntry, RuleResolution } from '@/lib/rules/library-contract';
import type { RuleWriter } from './use-rules';
import { button, input, note, primary, warning } from './styles';

export function TaskDecision({report,row,writer}: {report:RuleResolution;row:RuleEntry;writer:RuleWriter}) {
  const [sessionId,select]=useState('');
  const [minutes,duration]=useState('60');
  const [reason,explain]=useState('');
  const {active,assessment}=row;
  if (!assessment || !active || !report.taskId) return null;
  const {key,applies,overrides}=assessment;
  if (applies===null) return <p className={note}>Awaiting the agent’s decision for this task.</p>;
  const scope={projectId:active.global?'pcp:global':report.projectId,taskId:report.taskId,id:active.id,revision:active.revision,key};
  const eligible=report.sessions?.filter(s=>!overrides.some(o=>o.sessionId===s.id));
  const valid=eligible?.some(s=>s.id===sessionId) && !!reason.trim() && !writer.busy;
  return <section className="space-y-2 rounded-md bg-slate-50 p-3 dark:bg-slate-950/50" aria-label="Task decision">
    <p className="font-medium">{applies?'Applies to this task':'Skipped for this task'}</p>
    <p className={note}>All sessions share the agent’s decision unless you approve an exception.</p>
    {overrides.map(o=><div key={o.id} className="space-y-1 [overflow-wrap:anywhere]">
      <p>{report.sessions?.find(s=>s.id===o.sessionId)?.title} · {o.sessionId}</p>
      <p>{o.applies?'Apply':'Skip'} until {new Date(o.expiresAt).toLocaleString()} · {o.rationale}</p>
      <button className={button} type="button" disabled={writer.busy}
        onClick={()=>void writer.change({...scope,action:'revokeOverride',sessionId:o.sessionId,overrideId:o.id})}>
        Revoke exception
      </button>
    </div>)}
    {!!eligible?.length && <details>
      <summary className="cursor-pointer font-medium">Temporary session exception</summary>
      <form className="mt-3 space-y-3" onSubmit={event=>{
        event.preventDefault();
        if (valid) void writer.change({...scope,action:'approveOverride',sessionId,applies:!applies,
          minutes:Number(minutes),rationale:reason.trim()});
      }}>
        <label className="block">Session
          <select required className={input} value={sessionId} onChange={e=>select(e.target.value)}>
            <option value="">Choose one session</option>
            {eligible.map(s=><option key={s.id} value={s.id}>{s.title} · {s.id}</option>)}
          </select>
        </label>
        <label className="block">Duration
          <select className={input} value={minutes} onChange={e=>duration(e.target.value)}>
            <option value="15">15 minutes</option><option value="60">1 hour</option>
            <option value="240">4 hours</option><option value="1440">24 hours</option>
          </select>
        </label>
        <label className="block">Reason for the exception
          <textarea required maxLength={500} rows={2} className={input} value={reason} onChange={e=>explain(e.target.value)} />
        </label>
        <button type="submit" className={primary} disabled={!valid}>
          Approve {applies?'skipping':'applying'} for this session
        </button>
      </form>
    </details>}
    {writer.error && <p className={warning} role="alert">{writer.error}</p>}
  </section>;
}
