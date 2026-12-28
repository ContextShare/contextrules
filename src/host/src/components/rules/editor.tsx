import { Markdown } from '@cdk/markdown';
import { useContext, useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { VersionHistory } from '@cdk/history';
import type { Citation, RuleEntry, RuleRevision } from '@/lib/rules/library-contract';
import { byteLength, editable, relativeFiles, sourceKind, type RuleScope } from './library-model';
import { button, codeBlock, input, muted, note, primary, warning } from './styles';
import { Access, loadRuleHistory, type RuleWriter } from './use-rules';

export type Edit = { mode: 'save'; row?: RuleEntry; restore?: RuleRevision; projectPrompt?: true } |
  { mode: 'publish' | 'retire' | 'history'; row: RuleEntry };

export function ShortDigest({ value }: {value: RuleRevision}) {
  return <span>SHA-256 <code title={value.digest}>{value.digest.slice(0, 12)}</code></span>;
}

export function sourceLink(c:Citation) {
  if (!c.commit || c.workspace || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(c.commit)) return;
  const match=/^git:(github\.com|gitlab\.com|gitee\.com|git\.trance-0\.com)\/([a-z0-9_.-]+(?:\/[a-z0-9_.-]+)+)$/.exec(c.repository);
  const parts=(c.sourcePath ?? c.path).split('/');
  if (!match || [...match[2].split('/'),...parts].some(p=>!p || p==='..' || p==='.' || p.includes('\\'))) return;
  const [,host,repo]=match;
  const revision=host==='gitlab.com'?'/-/blob/':host==='git.trance-0.com'?'/src/commit/':'/blob/';
  const lines=c.lines && c.lines>1 ? '#L1'+(host==='gitlab.com'?'-':'-L')+c.lines : '#L1';
  return 'https://'+host+'/'+repo+revision+c.commit+'/'+parts.map(encodeURIComponent).join('/')+lines;
}

export function SourceCitation({citation:c}: {citation:Citation}) {
  const href=sourceLink(c);
  const label=c.path+(c.lines ? ' · L1'+(c.lines>1?'–L'+c.lines:'') : '');
  return <div className={note+' space-y-1 [overflow-wrap:anywhere]'}>
    <p>{c.importOrigin ? 'Earlier import · '+(c.importOrigin==='copilot'?'Copilot':c.importOrigin) : c.workspace?'Workspace':'Source'} <code>{c.repository}</code></p>
    <p>File {href ? <a className="font-medium text-sky-800 underline dark:text-sky-300" href={href} target="_blank"
      rel="noopener noreferrer">{label}</a> : <code>{label}</code>}</p>
    {c.sourcePath && <p>In submodule <code>{c.sourcePath}</code></p>}
    {c.commit && <p>{c.workspace?'Base commit':'Commit'} <code>{c.commit}</code></p>}
    {c.parentCommit && c.parentCommit!==c.commit && <p>{c.workspace?'Base':'Parent'} commit <code>{c.parentCommit}</code></p>}
    {c.blob && <p>Blob <code>{c.blob}</code></p>}
    {c.digest && <p>Source SHA-256 <code>{c.digest}</code></p>}
  </div>;
}

export function Revision({ value }: {value: RuleRevision}) {
  const source=value.citation ?? value.source;
  return <div className="space-y-2 text-sm [overflow-wrap:anywhere]">
    <p className="font-medium">{value.title} · rev {value.revision} · {value.state}</p>
    <p className={note}>{sourceKind(value)} · {new Date(value.createdAt).toLocaleString()}</p>
    {source && <SourceCitation citation={value.source ? {...source,digest:value.digest,lines:source.lines ?? value.text.replace(/\n$/,'').split('\n').length} : source} />}
    <p className="whitespace-pre-wrap"><strong>Applies when</strong> · {value.condition}</p>
    <p className={note}>{value.paths.length ? 'Matches ' + value.paths.join(' or ') : 'No path restrictions'}</p>
    <p className="whitespace-pre-wrap"><strong>Rationale</strong> · {value.rationale}</p>
    <div tabIndex={0} className={codeBlock}><Markdown text={value.text} /></div>
    <p className={note}>SHA-256 · <code>{value.digest}</code></p>
  </div>;
}

function History({ scope, row, draft }: {scope: RuleScope; row: RuleEntry; draft: (restore?: RuleRevision) => void}) {
  const access = useContext(Access);
  const {latest, active} = row;
  const allowed = editable(latest, scope.taskId);
  return <div className="space-y-3">
    <p className={muted}>{allowed
      ? 'Restore a revision to review and edit it. Saving creates a new draft. Publishing is a separate step.'
      : 'These revisions are read-only in this view.'}</p>
    <VersionHistory<RuleRevision> expanded title="Rule revisions"
      historyKey={JSON.stringify([scope.projectId, scope.taskId, latest.id, latest.revision, access?.snapshot])}
      loadPage={(before, signal) => loadRuleHistory(access, scope, latest, before, signal)}
      getId={item => String(item.revision)}
      isCurrent={item => item.revision === latest.revision}
      summary={item => <>Revision {item.revision} · {item.state} · {item.title}
        {item.state === 'published' && item.revision === active?.revision && ' · Active publication'}</>}
      preview={item => <Revision value={item} />}
      canEdit={item => allowed && item.revision === latest.revision}
      editLabel={item => 'Edit revision ' + item.revision + ' as draft'}
      onEdit={() => draft()}
      canRestore={item => allowed && item.revision < latest.revision}
      restoreLabel={item => 'Restore revision ' + item.revision + ' as draft'}
      onRestore={item => draft(item)} />
  </div>;
}

function Form({ scope, edit, writer, close }: {
  scope: RuleScope; edit: Edit; writer: RuleWriter; close: () => void;
}) {
  const {mode, row} = edit;
  const latest = row?.latest;
  const revision = mode === 'save' ? edit.restore ?? latest : latest;
  const projectPrompt = latest?.projectPrompt || (mode === 'save' && edit.projectPrompt);
  const [title, setTitle] = useState(projectPrompt ? 'Project prompt' : revision?.title ?? '');
  const [condition, setCondition] = useState(revision?.condition ?? '');
  const [text, setText] = useState(revision?.text ?? '');
  const [paths, setPaths] = useState(projectPrompt ? '' : revision?.paths.join('\n') ?? '');
  const [reason, setReason] = useState('');
  const titleField = useRef<HTMLInputElement>(null);
  const textField = useRef<HTMLTextAreaElement>(null);
  const reasonField = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { (titleField.current ?? textField.current ?? reasonField.current)?.focus(); }, []);
  const patterns = relativeFiles(paths, true);
  const bytes = byteLength(text);
  const valid = !writer.busy && !!reason.trim() && reason.trim().length <= 500 &&
    (mode !== 'save' || (!!condition.trim() && condition.trim().length <= 1000 && !!title.trim() && title.trim().length <= 100 && !!text.trim() && bytes <= 65536 && patterns !== null));
  const action = mode === 'save' ? 'Save draft' : mode === 'publish' ? 'Confirm publish' : 'Confirm retirement';
  return <form className="space-y-3" onSubmit={event => {
    event.preventDefault();
    if (!valid || (latest && !editable(latest, scope.taskId))) return;
    const common = {...scope, revision: latest?.revision ?? 0, rationale: reason.trim()};
    if (mode === 'save' && patterns) {
      void writer.change({...common, action: mode, id: latest?.id ?? null, title: title.trim(), condition: condition.trim(), text, paths: patterns,
        ...(projectPrompt ? {projectPrompt: true} : {})});
    } else if ((mode === 'publish' || mode === 'retire') && latest) {
      void writer.change({...common, action: mode, id: latest.id});
    }
  }}>
    {mode === 'save' ? <>
      {revision && <div className={note + ' rounded-md bg-slate-50 p-3 [overflow-wrap:anywhere] dark:bg-slate-950/50'}>
        <p className="font-medium">{edit.restore ? 'Restoring' : 'Based on'} {revision.title} · rev {revision.revision} · <ShortDigest value={revision} /></p>
        <p className="whitespace-pre-wrap">Revision rationale · {revision.rationale}</p>
      </div>}
      {!projectPrompt && <label className="block space-y-1 font-medium">Rule title
        <input type="text" ref={titleField} required autoComplete="off" className={input} value={title} disabled={writer.busy}
          aria-invalid={title.trim().length > 100} onChange={event => setTitle(event.target.value)} />
      </label>}
      {title.trim().length > 100 && <p role="alert" className={warning}>Use up to 100 characters for the title.</p>}
      <label className="block space-y-1 font-medium">Applies when
        <textarea required rows={2} className={input} disabled={writer.busy} maxLength={1000}
          value={condition} onChange={event=>setCondition(event.target.value)}
          placeholder={projectPrompt ? 'Every task in this project.' : 'The task changes how a device records sessions.'} />
      </label>
      <label className="block space-y-1 font-medium">{projectPrompt ? 'Project prompt (Markdown)' : 'Markdown'}
        <textarea ref={textField} required rows={7} autoComplete="off" spellCheck={false} disabled={writer.busy}
          className={input + ' font-mono'} value={text} aria-invalid={bytes > 65536}
          onChange={event => setText(event.target.value)} />
      </label>
      <p className={bytes > 65536 ? warning : note}>{bytes.toLocaleString()} of 65,536 UTF-8 bytes. Keep credentials out of rules.</p>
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
          : 'Publishing makes this condition available for agents to evaluate.' :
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

export function Editor({ initial, scope, source, writer, close }: {
  initial: Edit; scope: RuleScope; source: string; writer: RuleWriter; close: () => void;
}) {
  const modal = useRef<HTMLDialogElement>(null);
  const [edit, setEdit] = useState(initial);
  useEffect(() => {
    const element = modal.current!;
    const trigger = document.activeElement;
    element.showModal();
    element.querySelector<HTMLElement>('input, textarea')?.focus();
    return () => {
      element.close();
      if (!document.hidden && trigger instanceof HTMLElement && trigger.isConnected) trigger.focus();
    };
  }, []);
  const subject = edit.row?.latest.projectPrompt ? 'project prompt' : 'rule';
  const label = edit.mode === 'history' ? 'Revision history' : edit.mode === 'publish' ? 'Publish ' + subject :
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
        <p className={note}>{source}</p>
        {edit.mode === 'save' && <p className={note + ' mt-1'} id="rule-editor-privacy">
          Save before switching tabs. For privacy, hiding this tab clears unsaved edits.
        </p>}
      </div>
      <button type="button" aria-label="Close rule dialog" className={button} disabled={writer.busy} onClick={close}>
        <X size={16} aria-hidden />
      </button>
    </div>
    {edit.mode === 'history' ? <History scope={scope} row={edit.row}
      draft={restore => setEdit({mode: 'save', row: edit.row, restore})} /> :
      <Form scope={scope} edit={edit} writer={writer} close={close} />}
  </dialog>;
}
