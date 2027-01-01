import MarkdownIt from 'markdown-it';
import { defaultChangeScope, globalScope, type RuleUsage } from './library-contract';

type Pair = { taskId:string; taskTitle:string; sessionId:string; sessionTitle:string };
export type ExportRow = Pick<RuleUsage,'id'|'revision'|'title'|'condition'|'changeScope'|'paths'|'taskId'|'taskTitle'|'applies'> &
  { summary?:string; text:string; pairs:Pair[] };
type Selection = { projectId:string; name:string; taskId:string|null; defaults:boolean; ruleId?:string };

export function exportFilename(projectId:string, ruleId?:string) {
  const id = (ruleId ?? projectId).replace(/[^a-z0-9_-]+/gi,'-').slice(0,100);
  return (ruleId ? 'rule-' : 'conditional-rules-') + id + '.md';
}

// Keep labels and identifiers in one cell, even with user-authored Markdown
// punctuation. The condition and Markdown action are exported in full.
const label = (value:string) => value.replace(/[\r\n]+/g,' ').replace(/[\\|`*\[\]<>]/g,'\\$&');
// Plain text on its own line can otherwise start a heading, list or fence.
const plain = (value:string) => label(value.trim()).replace(/[~_#]/g,'\\$&')
  .replace(/^[-+=]/,'\\$&').replace(/^(\d+)([.)])(?=\s|$)/,'$1\\$2');
function ticks(value:string, minimum=1) {
  let length = minimum;
  for (const [run] of value.matchAll(/`+/g)) length = Math.max(length,run.length+1);
  return '`'.repeat(length);
}
function code(value:string) {
  const delimiter = ticks(value);
  return delimiter + (value.startsWith('`') ? ' ' : '') + value.replace(/\|/g,'\\|') +
    (value.endsWith('`') ? ' ' : '') + delimiter;
}
function reference(title:string | null, id:string) {
  return (title && title!==id ? label(title)+' ' : '') + code(id);
}

// Probe the next heading without rendering HTML. A dangling fence or comment
// can consume the rest of the file. Quote just that field as Markdown source.
let parser: InstanceType<typeof MarkdownIt> | undefined;
function block(value:string) {
  if (!/^ {0,3}(?:`{3}|~{3}|<)/m.test(value)) return value;
  parser ??= new MarkdownIt({html:true});
  if (parser.parse(value+'\n\n### Next section',{}).at(-1)?.type==='heading_close') return value;
  const fence = ticks(value,3);
  return fence+'markdown\n'+value+'\n'+fence;
}

export function exportMarkdown(selection:Selection, rules:ExportRow[]) {
  const lines = ['# '+label(selection.name)+' · Conditional rules',''];
  if (selection.taskId) lines.push('For task '+code(selection.taskId),'');
  else if (selection.defaults && selection.projectId!==globalScope) lines.push('New task defaults','');
  if (!rules.length) lines.push('No published rules in this selection.','');
  else lines.push('Triggers count Apply decisions across published revisions. Each task and session pair counts once when an agent reports applying the rule.','');
  for (const rule of rules) {
    const scope = rule.taskId ? 'Task '+reference(rule.taskTitle,rule.taskId) :
      selection.projectId===globalScope ? 'PCP global' : 'Project';
    const changeScope = rule.changeScope ?? defaultChangeScope(selection.projectId===globalScope,rule.taskId,rule.paths);
    lines.push('## '+label(rule.title),'',scope+' · Revision '+rule.revision+' · '+code(rule.id),'',
      '### Summary','',plain(rule.summary ?? rule.title),'',
      '### Condition','',block(rule.condition),'',
      '### Scope of change','',plain(changeScope),'');
    if (rule.paths.length) lines.push('### File patterns','',...rule.paths.map(path=>'- '+code(path)),'');
    lines.push('### Statistics','',
      '| Triggered | Applied task and session pairs |','| ---: | ---: |',
      '| '+rule.applies+' | '+rule.pairs.length+' |','');
    if (rule.pairs.length) {
      lines.push('| Task | Session |','| --- | --- |');
      for (const pair of rule.pairs) {
        lines.push('| '+reference(pair.taskTitle,pair.taskId)+' | '+reference(pair.sessionTitle,pair.sessionId)+' |');
      }
      lines.push('');
    }
    lines.push('### Action','',block(rule.text),'');
  }
  return {filename:exportFilename(selection.projectId,selection.ruleId),markdown:lines.join('\n')};
}
