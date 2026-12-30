'use client';

import { LockKeyhole, RotateCw } from 'lucide-react';
import { useContext, useMemo, useState, type ReactNode } from 'react';
import { sourceLabel, type TaskPrompt } from '@/lib/rules/task-prompts';
import type { TaskContext } from './library-model';
import { Access, useRules, type RulesAccess } from './use-rules';

const small = 'text-sm leading-6 text-slate-600 dark:text-slate-300';
const action = 'inline-flex min-h-10 items-center gap-1.5 rounded-md border border-slate-300 px-3 text-sm font-medium hover:bg-slate-100 focus-visible:ring-2 focus-visible:ring-sky-500 dark:border-slate-600 dark:hover:bg-slate-800';

function Sources({ prompt }: { prompt: TaskContext }) {
  return <details className="text-sm">
    <summary className="cursor-pointer py-2 font-medium text-slate-700 dark:text-slate-200">
      Task sources ({prompt.sources.length}) · {prompt.policy ? 'Approved connections only · policy rev ' + prompt.policy.revision : 'Default sharing'}
    </summary>
    {prompt.policy && <p className={small}>
      This preview follows the nearest configured sharing policy. Connection access may change.
      {prompt.policy.repositoryBound && ' This policy limits the available projects.'}
    </p>}
    <ol className="mt-2 space-y-2">
      {prompt.sources.map((source, index) => <li key={source.id} className="flex min-w-0 items-start gap-2">
        <span className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-slate-100 text-xs font-semibold tabular-nums dark:bg-slate-800">
          {index + 1}
        </span>
        <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
          <p className="text-sm font-medium">{source.title}</p>
          <p className="text-xs leading-5 text-slate-600 dark:text-slate-400">{sourceLabel(source)} · {source.id}</p>
        </div>
      </li>)}
    </ol>
  </details>;
}

export function Prompt({ id, reload, children, showSources = true }: {
  id: string; reload: () => void; showSources?:boolean; children: (task: TaskContext) => ReactNode;
}) {
  const { state, refresh } = useRules<TaskPrompt>('/api/v1/rules/tasks?task_id=' + encodeURIComponent(id));
  const parent = useContext(Access);
  const [stale, setStale] = useState(false);
  const snapshot = state.status === 'ready' ? state.snapshot : null;
  // Scope every nested library request, including history and writes, to
  // the exact task text shown here. Reload the tree as well on a conflict.
  const access = useMemo<RulesAccess | null>(() => {
    if (!parent || !snapshot || !/^[a-f0-9]{64}$/.test(snapshot)) return null;
    return { ...parent, snapshot, block(code) {
      if (code === 'TASK_PROMPT_CHANGED' || code === 'TASK_NOT_FOUND') setStale(true);
      else parent.block(code);
    }};
  }, [parent, snapshot]);
  if (stale) return <div role="alert" className="space-y-3">
    <p className={small}>The task or its sharing policy changed. Reload the prompt to review the current instructions.</p>
    <button className={action} type="button" onClick={reload}>
      <RotateCw size={15} aria-hidden />Reload task and prompt
    </button>
  </div>;
  if (state.status === 'loading') return <p role="status" className={small}>Loading task prompt…</p>;
  if (state.status !== 'ready' || state.data.taskId !== id || (state.data.text !== null && !access)) {
    const missing = state.status === 'missing' || state.status === 'denied';
    return <div role="alert" className="space-y-3">
      <p className={small}>{missing ? 'This prompt is no longer available to your account.' : 'The Rules service could not load this prompt.'}</p>
      <button className={action} type="button" onClick={missing ? reload : refresh}>
        <RotateCw size={15} aria-hidden />{missing ? 'Reload tasks' : 'Retry prompt'}
      </button>
    </div>;
  }
  if (state.data.text === null) {
    return <div role="status" className="flex items-start gap-2 rounded-md bg-slate-100 p-4 dark:bg-slate-800">
      <LockKeyhole size={18} aria-hidden className="mt-0.5 shrink-0" />
      <p className={small}>{state.data.scope === 'disabled'
        ? 'Task sharing is off. This task has no shared agent prompt.'
        : 'The prompt is unavailable. Check for an invalid brief, a cycle or more than 32 tasks in the hierarchy.'}</p>
    </div>;
  }
  return <Access.Provider value={access}>
    {showSources && <Sources prompt={state.data} />}
    {children(state.data)}
  </Access.Provider>;
}
