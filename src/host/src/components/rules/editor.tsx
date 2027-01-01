import { Markdown } from '@cdk/markdown';
import { useContext, useEffect, useId, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { HistoryDialog } from '@cdk/history';
import { defaultChangeScope, validChangeScope } from '@/lib/rules/library-contract';
import type { RuleChange, RuleEntry, RuleRevision } from '@/lib/rules/library-contract';
import { byteLength, editable, relativeFiles, sourceKind, type RuleScope } from './library-model';
import { button, codeBlock, input, muted, note, primary, warning } from './styles';
import { Access, loadRuleHistory, type RuleWriter } from './use-rules';

export type Edit = { mode: 'save'; row?: RuleEntry; projectPrompt?: true } |
  { mode: 'publish' | 'retire' | 'history'; row: RuleEntry };

export function changeDescription(rule:RuleRevision) {
  return rule.changeScope ?? defaultChangeScope(!!rule.global, rule.taskId, rule.paths);
}

export function RuleFields({ value }: {value: RuleRevision}) {
  return <dl className="min-w-0 space-y-2 text-sm [overflow-wrap:anywhere]">
    <div><dt className="font-semibold">Summary</dt><dd>{value.title}</dd></div>
    <div><dt className="font-semibold">Condition</dt><dd className="whitespace-pre-wrap">{value.condition}</dd></div>
    <div><dt className="font-semibold">Action</dt>
      <dd tabIndex={0} className={codeBlock}><Markdown text={value.text} /></dd>
    </div>
    <div><dt className="font-semibold">Scope of change</dt><dd>{changeDescription(value)}</dd></div>
    {!!value.paths.length && <div className={note}><dt className="font-medium">Path conditions</dt>
      <dd><code>{value.paths.join(' · ')}</code></dd></div>}
  </dl>;
}

export function Revision({ value }: {value: RuleRevision}) {
  return <div className="min-w-0 space-y-2 text-sm [overflow-wrap:anywhere]">
    <p className={note}>{sourceKind(value)} · rev {value.revision} · {value.state} · {new Date(value.createdAt).toLocaleString()}</p>
    <RuleFields value={value} />
    <p className="whitespace-pre-wrap"><strong>Rationale</strong> · {value.rationale}</p>
  </div>;
}

export function restoreRule(scope:RuleScope,latest:RuleRevision,revision:RuleRevision):RuleChange|null {
  const changeScope=changeDescription(revision);
  if (!editable(latest,scope.taskId) || !editable(revision,scope.taskId) || revision.id!==latest.id ||
    revision.revision>=latest.revision || !revision.title.trim() || !revision.condition.trim() || !revision.text.trim() ||
    !validChangeScope(changeScope)) return null;
  return {...scope, action:'save', id:latest.id, revision:latest.revision,
    title:revision.title, condition:revision.condition, text:revision.text, changeScope, paths:revision.paths,
    rationale:'Restore revision '+revision.revision+' as a new draft.',
    ...(latest.projectPrompt ? {projectPrompt:true} : {})};
}

function History({scope,row,draft,close,writer}:{
  scope:RuleScope; row:RuleEntry; draft:()=>void; close:()=>void; writer:RuleWriter;
}) {
  const access = useContext(Access);
  const {latest, active} = row;
  const allowed = editable(latest,scope.taskId);
  return <HistoryDialog<RuleRevision> title="Revision history" disabled={writer.busy}
    historyKey={JSON.stringify([scope.projectId, scope.taskId, latest.id, latest.revision, access?.snapshot])}
    loadPage={(before, signal) => loadRuleHistory(access, scope, latest, before, signal)}
    getId={item => String(item.revision)} dateTime={item=>item.createdAt}
    isCurrent={item => item.revision === latest.revision}
    summary={item => <>Revision {item.revision} · {item.state} · {item.title}
      {item.state === 'published' && item.revision === active?.revision && ' · Active publication'}</>}
    preview={item => <>
      {!allowed && <p className={muted}>These revisions are read-only in this view.</p>}
      <Revision value={item} />
    </>}
    canEdit={item => allowed && item.revision === latest.revision}
    editLabel={item => 'Edit revision ' + item.revision + ' as draft'}
    onEdit={draft}
    canRestore={item => !!restoreRule(scope,latest,item)}
    confirmRestore="Apply this revision as a new draft? All earlier versions remain available. Publishing is a separate step."
    onRestore={async item=>{
      const change=restoreRule(scope,latest,item);
      if (!change || !await writer.change(change)) throw Error('The rule draft was not saved.');
    }}
    onClose={reason=>{if (reason!=='edit') close();}} />;
}

function Form({ scope, edit, writer, close }: {
  scope: RuleScope; edit: Edit; writer: RuleWriter; close: () => void;
}) {
  const {mode, row} = edit;
  const latest = row?.latest;
  const projectPrompt = latest?.projectPrompt || (mode === 'save' && edit.projectPrompt);
  const [title, setTitle] = useState(latest?.title ?? '');
  const [condition, setCondition] = useState(latest?.condition ?? '');
  const [text, setText] = useState(latest?.text ?? '');
  const [changeScope, setChangeScope] = useState(latest ? changeDescription(latest) : '');
  const scopeHint = useId();
  const [paths, setPaths] = useState(projectPrompt ? '' : latest?.paths.join('\n') ?? '');
  const [reason, setReason] = useState('');
  const titleField = useRef<HTMLInputElement>(null);
  const conditionField = useRef<HTMLTextAreaElement>(null);
  const reasonField = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { (titleField.current ?? conditionField.current ?? reasonField.current)?.focus(); }, []);
  const patterns = relativeFiles(paths, true);
  const bytes = byteLength(text);
  const valid = !writer.busy && !!reason.trim() && reason.trim().length <= 500 &&
    (mode !== 'save' || (!!condition.trim() && condition.trim().length <= 1000 && !!title.trim() && title.trim().length <= 100 &&
      !!text.trim() && bytes <= 65536 && validChangeScope(changeScope) && patterns !== null));
  const action = mode === 'save' ? 'Save draft' : mode === 'publish' ? 'Confirm publish' : 'Confirm retirement';
  return <form className="space-y-3" onSubmit={event => {
    event.preventDefault();
    if (!valid || (latest && !editable(latest, scope.taskId))) return;
    const common = {...scope, revision: latest?.revision ?? 0, rationale: reason.trim()};
    if (mode === 'save' && patterns) {
      void writer.change({...common, action: mode, id: latest?.id ?? null, title: title.trim(), condition: condition.trim(),
        text, changeScope: changeScope.trim(), paths: patterns,
        ...(projectPrompt ? {projectPrompt: true} : {})});
    } else if ((mode === 'publish' || mode === 'retire') && latest) {
      void writer.change({...common, action: mode, id: latest.id});
    }
  }}>
    {mode === 'save' ? <>
      {latest && <div className={note + ' rounded-md bg-slate-50 p-3 [overflow-wrap:anywhere] dark:bg-slate-950/50'}>
        <p className="font-medium">Based on {latest.title} · rev {latest.revision}</p>
        <p className="whitespace-pre-wrap">Revision rationale · {latest.rationale}</p>
      </div>}
      <label className="block space-y-1 font-medium">Summary
        <input type="text" ref={titleField} required autoComplete="off" className={input} value={title} disabled={writer.busy}
          placeholder="Check order totals" maxLength={100}
          aria-invalid={title.trim().length > 100} onChange={event => setTitle(event.target.value)} />
      </label>
      {title.trim().length > 100 && <p role="alert" className={warning}>Use up to 100 characters for the summary.</p>}
      <label className="block space-y-1 font-medium">Condition
        <textarea ref={conditionField} required rows={2} className={input} disabled={writer.busy} maxLength={1000}
          value={condition} onChange={event=>setCondition(event.target.value)}
          placeholder={projectPrompt ? 'When working on this project.' : 'When the task changes the order page.'} />
      </label>
      <label className="block space-y-1 font-medium">Action (Markdown)
        <textarea required rows={7} autoComplete="off" spellCheck={false} disabled={writer.busy}
          placeholder="Run the order tests and report any failures."
          className={input + ' font-mono'} value={text} aria-invalid={bytes > 65536}
          onChange={event => setText(event.target.value)} />
      </label>
      <p className={bytes > 65536 ? warning : note}>{bytes.toLocaleString()} of 65,536 UTF-8 bytes. Keep credentials out of rules.</p>
      <label className="block space-y-1 font-medium">Scope of change
        <input type="text" required maxLength={300} autoComplete="off" disabled={writer.busy}
          placeholder="Order totals and rounding tests. Leave payment processing unchanged."
          className={input} value={changeScope} aria-describedby={scopeHint}
          aria-invalid={!!changeScope && !validChangeScope(changeScope)} onChange={event=>setChangeScope(event.target.value)} />
      </label>
      <p id={scopeHint} className={note}>Describe what may change and what to leave alone in one line. {changeScope.length}/300</p>
      {!projectPrompt && <>
      <label className="block space-y-1 font-medium">Path conditions
        <textarea rows={2} autoComplete="off" spellCheck={false} disabled={writer.busy}
          className={input + ' font-mono'} value={paths} aria-invalid={!patterns} onChange={event => setPaths(event.target.value)} />
      </label>
      <p className={patterns ? note : warning}>Optional. Up to 16 paths, one per line, such as
        {' '}<code>README.md</code> or <code>src/**</code>.</p>
      </>}
    </> : latest && <>
      <div className={mode === 'publish' ? muted : warning}>
        {mode === 'publish' ? scope.projectId==='pcp:global'
          ? 'Publishing offers this condition to every eligible task in your account, including tasks without a project.'
          : 'Agents evaluate the condition and follow the action when it applies.' :
          'Retiring withdraws the rule, including any previously published revision. Its history is retained.'}
      </div>
      <Revision value={latest} />
    </>}
    <label className="block space-y-1 font-medium">Rationale
      <textarea rows={2} ref={reasonField} required value={reason} autoComplete="off" className={input} disabled={writer.busy}
        aria-invalid={reason.trim().length > 500} onChange={event => setReason(event.target.value)} />
    </label>
    {reason.trim().length > 500 && <p className={warning} role="alert">Use up to 500 characters for the rationale.</p>}
    {writer.error && <p role="alert" className={warning}>{writer.error}</p>}
    <div className="flex flex-wrap gap-2">
      <button type="submit" className={primary} disabled={!valid}>{writer.busy ? 'Saving…' : action}</button>
      <button type="button" className={button} disabled={writer.busy} onClick={close}>Cancel</button>
    </div>
  </form>;
}

export function Editor({ initial, scope, source, taskName, writer, close }: {
  initial: Edit; scope: RuleScope; source: string; taskName?: string; writer: RuleWriter; close: () => void;
}) {
  const modal = useRef<HTMLDialogElement>(null);
  const [edit, setEdit] = useState(initial);
  const history = edit.mode === 'history';
  useEffect(() => {
    if (history) return;
    const element = modal.current!;
    const trigger = document.activeElement;
    element.showModal();
    element.querySelector<HTMLElement>('input, textarea')?.focus();
    return () => {
      element.close();
      if (!document.hidden && trigger instanceof HTMLElement && trigger.isConnected) trigger.focus();
    };
  }, [history]);
  if (edit.mode === 'history') return <History scope={scope} row={edit.row} writer={writer} close={close}
    draft={() => setEdit({mode:'save', row:edit.row})} />;
  const subject = edit.row?.latest.projectPrompt ? 'project prompt' : 'rule';
  const label = edit.mode === 'publish' ? 'Publish ' + subject :
    edit.mode === 'retire' ? 'Retire ' + subject : edit.row ? 'Edit draft' :
      edit.mode === 'save' && edit.projectPrompt ? 'New project prompt' : scope.projectId==='pcp:global' ? 'New global rule' : scope.taskId ? 'New task rule' : 'New project rule';
  return <dialog ref={modal} aria-labelledby="rule-editor-label"
    aria-describedby={edit.mode === 'save' ? 'rule-editor-privacy' : undefined}
    className="m-auto max-h-[90dvh] w-[calc(100%-1rem)] max-w-2xl overflow-y-auto rounded-xl bg-white p-4 text-sm text-slate-950 shadow-xl backdrop:bg-slate-950/60 dark:bg-slate-900 dark:text-slate-50 sm:p-6"
    onKeyDown={event => event.stopPropagation()}
    onCancel={event => {event.preventDefault(); if (!writer.busy) close();}}>
    <div className="mb-4 flex items-start justify-between gap-2">
      <div className="min-w-0 [overflow-wrap:anywhere]">
        <h2 id="rule-editor-label" className="text-lg font-semibold">{label}</h2>
        <p className={note}>{scope.projectId==='pcp:global' ? 'Account · All your tasks' :
          'Project · '+source+(scope.taskId ? ' · Task · '+(taskName || scope.taskId) : '')}</p>
        {edit.mode === 'save' && <p className={note + ' mt-1'} id="rule-editor-privacy">
          Save before switching tabs. For privacy, hiding this tab clears unsaved edits.
        </p>}
      </div>
      <button type="button" aria-label="Close rule dialog" className={button} disabled={writer.busy} onClick={close}>
        <X size={16} aria-hidden />
      </button>
    </div>
    <Form scope={scope} edit={edit} writer={writer} close={close} />
  </dialog>;
}
