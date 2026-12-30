import { globalScope, type RuleUsage } from './library-contract';

type Pair = { taskId:string; taskTitle:string; sessionId:string; sessionTitle:string };
export type ExportRow = Pick<RuleUsage,'id'|'revision'|'title'|'condition'|'paths'|'taskId'|'taskTitle'|'applies'> &
  { text:string; pairs:Pair[] };
type Selection = { projectId:string; name:string; taskId:string|null; defaults:boolean; ruleId?:string };

export function exportFilename(projectId:string, ruleId?:string) {
  const id = (ruleId ?? projectId).replace(/[^a-z0-9_-]+/gi,'-').slice(0,100);
  return (ruleId ? 'rule-' : 'conditional-rules-') + id + '.md';
}

// Keep labels and identifiers in one cell, even with user-authored Markdown
// punctuation. The condition and Markdown action are exported in full.
const label = (value:string) => value.replace(/[\r\n]+/g,' ').replace(/[\\|`*\[\]<>]/g,'\\$&');
function code(value:string) {
  const delimiter = '`'.repeat(1 + Math.max(0,...(value.match(/`+/g) ?? []).map(run=>run.length)));
  return delimiter + (value.startsWith('`') ? ' ' : '') + value.replace(/\|/g,'\\|') +
    (value.endsWith('`') ? ' ' : '') + delimiter;
}
function reference(title:string | null, id:string) {
  return (title && title!==id ? label(title)+' ' : '') + code(id);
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
    lines.push('## '+label(rule.title),'',scope+' · Revision '+rule.revision+' · '+code(rule.id),'',
      '### Condition','',rule.condition,'');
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
    lines.push('### Action','',rule.text,'');
  }
  return {filename:exportFilename(selection.projectId,selection.ruleId),markdown:lines.join('\n')};
}
