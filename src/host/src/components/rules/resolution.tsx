import { Markdown } from '@cdk/markdown';
import { useId, useState } from 'react';
import { Plus } from 'lucide-react';
import type { RuleEntry, RuleProject, RuleResolution } from '@/lib/rules/library-contract';
import { Editor, Revision, ShortDigest, type Edit } from './editor';
import { TaskDecision } from './overrides';
import { FullPrompt } from './full-prompt';
import { Help } from './help';
import { blockedReason, decision, editable, fullPrompt, relativeFiles, ruleGroups, ruleStatus, type PreviewMode, type TaskContext } from './library-model';
import { button, codeBlock, focus, input, muted, note, panel, primary, warning } from './styles';
import { libraryPath, useRules, type RuleWriter } from './use-rules';

type Props = {
  project: RuleProject;
  task?: TaskContext;
  writer: RuleWriter;
  files: string[] | null;
};
const matches = (row: RuleEntry) => !['inactive', 'miss', 'unresolved'].includes(row.match);

type Open = (edit: Edit) => void;

export function Actions({row, allowed, open}: {row: RuleEntry; allowed: boolean; open: Open}) {
  const {latest} = row;
  return <div className="flex flex-wrap gap-2">
    {allowed && latest.state === 'draft' &&
      <button type="button" className={primary} onClick={() => open({mode: 'publish', row})}>Publish</button>}
    {allowed && <button type="button" className={button} onClick={() => open({mode: 'save', row})}>
      {latest.state === 'draft' ? 'Edit draft' : latest.projectPrompt ? 'Edit project prompt' : 'Create draft'}
    </button>}
    <button type="button" className={button} onClick={() => open({mode: 'history', row})}>History</button>
    {allowed && latest.state !== 'retired' &&
      <button type="button" className={button} onClick={() => open({mode: 'retire', row})}>Retire</button>}
  </div>;
}

export function ProjectPrompt({row, preview, open}: {
  row?: RuleEntry; preview?: RuleResolution['draftPreview']; open: Open;
}) {
  const active = row?.active;
  const draft = row?.latest.state === 'draft' ? row.latest : null;
  if (!row) return <section aria-label="Project prompt">
    <button type="button" className={button} onClick={() => open({mode: 'save', projectPrompt: true})}>
      <Plus size={15} aria-hidden />Add project prompt
    </button>
  </section>;
  return <section aria-label="Project prompt" className="space-y-3 rounded-lg border border-sky-200 bg-sky-50/50 p-3 dark:border-sky-800 dark:bg-sky-950/30">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="font-semibold">Project prompt</h3>
      <span className={note}>{active ? 'Published revision ' + active.revision :
        row.latest.state === 'retired' ? 'Retired · revision ' + row.latest.revision : 'No active publication'}
        {draft && ' · Unpublished draft ' + draft.revision}</span>
    </div>
    {active && <>
      <p className={muted + ' whitespace-pre-wrap'}>{active.condition}</p>
      <div tabIndex={0} className={'max-h-60 overflow-auto text-sm leading-6' + focus}>
        <Markdown text={active.text} />
      </div>
    </>}
    <Actions row={row} allowed={editable(row.latest, null)} open={open} />
    {draft && <details>
      <summary className="cursor-pointer font-medium">Unpublished prompt</summary>
      <Revision value={draft} />
    </details>}
    {draft && preview && <details>
      <summary className="cursor-pointer font-medium">Preview project rules with draft</summary>
      <p className={note}>Only you can see this preview. Agents continue to use published rules.</p>
      {preview.text === null || preview.issues.length > 0 ?
        <div className={warning} role="alert">{(preview.issues.length ? preview.issues : ['unavailable'])
          .map(issue => <p key={issue}>{blockedReason(issue)}</p>)}</div> :
        <div tabIndex={0} className={codeBlock}><Markdown text={preview.text} /></div>}
    </details>}
  </section>;
}

function Instructions({ row, task, open, report, writer }: {report: RuleResolution; writer: RuleWriter; row: RuleEntry; task?: TaskContext; open: (edit: Edit) => void}) {
  const [expanded, setExpanded] = useState(false);
  const {latest, active} = row;
  const previous = active?.revision !== latest.revision ? active : null;
  const shown = active ?? latest;
  const allowed = editable(latest, task?.taskId ?? null) && (!latest.global || report.projectId==='pcp:global');
  const from = task?.sources.find(t => t.id === latest.taskId);
  const status = ruleStatus(row, !!task);
  const tone = status === 'Applies to task' ? 'bg-emerald-50 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200' :
    status === 'Pending decision' || status === 'Requires decision' || status === 'Needs files'
      ? 'bg-amber-50 text-amber-900 dark:bg-amber-950 dark:text-amber-200'
      : 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200';
  const exceptions = row.assessment?.overrides.length ?? 0;
  const addition = shown.kind === 'addition';
  const preview = active && addition && matches(row) && row.assessment?.applies !== false;
  return <details className="min-w-0 px-3" onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary className={'cursor-pointer py-3 marker:text-slate-500' + focus}>
      <span className="inline-flex w-[calc(100%-1.5rem)] flex-wrap items-center justify-between gap-1 align-top">
        <span className="font-semibold">{shown.title}</span>
        <span className={'rounded-md px-2 py-0.5 text-xs font-medium ' + tone}>{status}</span>
      </span>
      <span className="sr-only">rev {shown.revision} · {shown.state}</span>
      {addition && active && <span className={'mt-1 block whitespace-pre-wrap ' + muted}>{active.condition}</span>}
      {preview && !expanded && <span className="mt-1 line-clamp-3 leading-6">
        {active.text.replace(/^#{1,6}\s+([^\n]+)\n+/u, '$1 — ')}
      </span>}
      {from && <span className={'block ' + note}>{from.id === task?.taskId ? 'This task' : 'From ' + from.title}</span>}
      {!!exceptions && <span className="block text-sm font-medium text-sky-800 dark:text-sky-200">
        {exceptions} session exception{exceptions === 1 ? '' : 's'}
      </span>}
      {shown.global && <span className={'block '+note}>PCP global</span>}
      {shown.source && <span className={'mt-1 block '+note}>{shown.source.repository.slice(4)} · {shown.source.commit.slice(0,9)}
        {shown.source.lines ? ' · L1–L'+shown.source.lines : ''}</span>}
      {shown.source && shown.source.path !== shown.title && <code className={'block ' + note}>{shown.source.path}</code>}
      {!!shown.paths.length && <span className={'block ' + note}>{row.matchedPath ? decision(row) : shown.paths.join(' · ')}</span>}
      {latest.state === 'draft' && <span className={'block ' + note}>
        {previous && 'draft rev ' + latest.revision + ' · ' + (latest.title !== shown.title ? latest.title + ' · ' : '')}
        <ShortDigest value={latest} />
      </span>}
    </summary>
    {expanded && <div className="space-y-3 border-t border-slate-200 py-3 dark:border-slate-700">
      <TaskDecision row={row} report={report} writer={writer} />
      {previous && <p className={note}>Revision {previous.revision} remains active while the newer draft is under review.</p>}
      {previous && <Revision value={previous} />}
      <Revision value={latest} />
      {!allowed && <p className={note}>{latest.global ? 'Edit this rule in PCP global.' : latest.kind !== 'addition' ? 'Read-only Git mirror.' :
        latest.taskId ? 'Edit this addition on the task that defines it.' : 'Edit this addition in the project library.'}</p>}
      {!task && latest.source && (latest.copied ? <p className={note}>Already imported as an addition</p> :
        <button type="button" className={button} disabled={writer.busy} onClick={()=>void writer.change({
          projectId:report.projectId,taskId:null,action:'copySource',id:latest.id,revision:latest.revision,
        })}>Copy to draft</button>)}
      <Actions row={row} allowed={allowed} open={open} />
    </div>}
  </details>;
}

function Result({ project, task, files, writer }: Props) {
  const scope = { projectId: project.id, taskId: task?.taskId ?? null };
  const {state, refresh} = useRules<RuleResolution>(libraryPath, JSON.stringify({...scope, paths: files}));
  const [edit, setEdit] = useState<Edit>();
  const open = (value?: Edit) => { writer.clear(); setEdit(value); };
  if (state.status === 'loading') return <p className={muted} role="status">Resolving rules…</p>;
  if (state.status !== 'ready' || state.data.projectId !== scope.projectId || state.data.taskId !== scope.taskId) {
    return <div className={warning} role="alert">Could not verify this preview.{' '}
      <button type="button" className={button} onClick={refresh}>Retry preview</button>
    </div>;
  }
  const data = state.data;
  const global=project.id==='pcp:global';
  const combined = fullPrompt(data, task);
  const rules = task ? data.rules : data.rules.filter(row => !row.latest.projectPrompt);
  const {published, files: byFile, inactive, mirrors} = ruleGroups(rules);
  const group = (entries: RuleEntry[], label?: string) => !!entries.length && <div className="min-w-0 space-y-1">
    {label && <h4 className="font-medium text-slate-700 dark:text-slate-200">{label} · {entries.length}</h4>}
    <div className={panel + ' divide-y divide-slate-200 dark:divide-slate-700'}>
      {entries.map(row => <Instructions report={data} writer={writer} key={row.latest.id} row={row} task={task} open={open} />)}
    </div>
  </div>;
  return <>
    {!task && !global && <ProjectPrompt row={data.rules.find(row => row.latest.projectPrompt)} preview={data.draftPreview} open={open} />}
    <section aria-label="Rules in scope" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold">{task ? 'Rules by scope' : global ? 'Global rules' : 'Additional rules'}</h3>
        {global && task ? <a className={button} href="/rules?view=global">Manage global rules</a> : <button type="button" className={primary} onClick={() => open({mode: 'save'})} disabled={writer.busy}>
          <Plus size={15} aria-hidden />{global ? 'New global rule' : task ? 'New task rule' : 'New project rule'}
        </button>}
      </div>
      {combined === null ? <div role="alert" className={warning}>
        <p className="font-medium">Rule preview blocked</p>
        {(data.issues.length ? data.issues : ['unavailable']).map(issue => <p key={issue}>{blockedReason(issue)}</p>)}
      </div> : null}
      {!published.length && <p className={muted}>{task ? 'No published rules match these files.' : 'No additional rules match these files.'}</p>}
      {task ? <div className="grid items-start gap-3 2xl:grid-cols-3">
        {(['PCP global','Project','Task'] as const).map((label,index)=>{
          const entries=published.filter(r=>(r.latest.global?0:r.latest.taskId?2:1)===index);
          return <section key={label} className="min-w-0 space-y-1" aria-label={label+' rules'}>
            <h4 className="font-medium">{label} · {entries.length}</h4>
            {entries.length ? group(entries) : <p className={note}>No matching rules</p>}
          </section>;
        })}
      </div> : group(published,'Published')}
      {group(byFile, 'Other file conditions')}
      {group(inactive.filter(row=>row.latest.state==='draft'), 'Drafts')}
      {group(inactive.filter(row=>row.latest.state==='retired'), 'Retired')}
      {group(mirrors, 'Git references')}
    </section>
    {writer.error && !edit && <p role="alert" className={warning}>{writer.error}</p>}
    {combined !== null ? <FullPrompt report={data} project={project} task={task} /> :
      task && <FullPrompt task={task} blocked />}
    {edit && <Editor initial={edit} scope={edit.row?.latest.global?{...scope,projectId:'pcp:global'}:scope} writer={writer} close={() => open()}
      source={global ? 'PCP global · All your tasks' : project.name + ' · ' + project.repository + (task ? ' · ' + task.sources.at(-1)?.title : '')} />}
  </>;
}

const modes = {
  defaults: 'Preview rules without file conditions. Use this when no files changed.',
  files: 'Check rules against up to 256 paths from the repository root, one per line.',
  unknown: 'If a rule depends on a path, the full preview waits until you specify the files.',
};
const previewHint = 'Recheck the rules and rebuild this preview without saving any changes.';

export function Resolution({ apply, ...props }: Props & {apply: (paths: string[] | null) => void}) {
  const control = useId();
  const {files} = props;
  const [mode, setMode] = useState<PreviewMode>(files === null ? 'unknown' : files.length ? 'files' : 'defaults');
  const [raw, setRaw] = useState(files?.join('\n') ?? '');
  const paths = mode === 'unknown' ? null : mode === 'defaults' ? [] : relativeFiles(raw, false);
  const invalid = mode === 'files' && !paths?.length;
  const changed = invalid || JSON.stringify(files) !== JSON.stringify(paths);
  return <>
    <section aria-label="Path preview" className="flex flex-wrap items-center gap-1">
      <div className="flex items-center gap-1">
        <label htmlFor={control} className="font-medium" title="Check which rules match paths without reading files">Path preview</label>
        <Help name="About path preview">
          <p>Check which rules would apply. ContextShare uses paths only and never reads or uploads the files.</p>
          <p><strong>No changed files</strong> — {modes.defaults}</p>
          <p><strong>Specific files</strong> — {modes.files} For example, <code>docs/setup.md</code> matches <code>docs/**</code>.</p>
          <p><strong>Files unknown</strong> — {modes.unknown}</p>
        </Help>
      </div>
      <select id={control} className={input + ' min-[375px]:w-auto min-[375px]:flex-1'} value={mode} title={modes[mode]} aria-describedby={control + '-hint'}
        onChange={event => setMode(event.target.value as PreviewMode)}>
        <option value="defaults" title={modes.defaults}>No changed files</option>
        <option value="files" title={modes.files}>Specific files</option>
        <option value="unknown" title={modes.unknown}>Files unknown</option>
      </select>
      <p className="sr-only" id={control + '-hint'}>{modes[mode]} Only paths go to ContextShare. Files are never read or uploaded.</p>
      {mode === 'files' && <label className="block w-full space-y-1 font-medium">Changed file paths
        <textarea className={input + ' font-mono'} rows={3} autoComplete="off" spellCheck={false} value={raw} aria-describedby={control + '-hint'}
          onChange={event => setRaw(event.target.value)} aria-invalid={!!raw && invalid} placeholder="src/ui/Cart.tsx" />
      </label>}
      {invalid && raw && <p role="alert" className={warning}>Use exact relative paths up to 512 characters, without wildcards or parent folders.</p>}
      {changed && <div className="flex items-center gap-1">
        <button type="button" className={button} title={previewHint} onClick={() => apply(paths)} disabled={invalid}>Preview selection</button>
        <Help name="About preview selection">
          <p>{previewHint} Review which rules match and why before copying the prompt.</p>
          <p>Only the selected paths are checked. Your files stay on your device.</p>
        </Help>
      </div>}
    </section>
    {!changed && <Result {...props} />}
  </>;
}
