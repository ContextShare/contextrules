import { createHash, randomUUID } from 'node:crypto';
import MarkdownIt from 'markdown-it';
import { describe, expect, it } from 'vitest';
import { exportMarkdown } from '../src/lib/rules/export';
import { ruleHash, ruleTextIssue, validFile } from '../src/lib/rules/guard.mjs';
import type { RuleRevision } from '../src/lib/rules/library-contract';
import { resolveLibrary, type Snapshot } from '../src/lib/rules/resolve-library';

const scope = { projectId: 'project/legacy name', taskId: 'child' };
function snapshot(text: string, extra: Partial<RuleRevision> = {}): Snapshot {
  const rule: RuleRevision = {
    condition:'When reviewing this project.',
    id: randomUUID(), revision: 1, title: text, taskId: null, kind: 'addition', state: 'published',
    text, paths: [], digest: ruleHash(text), rationale: 'Fixture', createdAt: '2026-10-01', ...extra,
  };
  return { active: rule, latest: rule };
}
const ancestry = ['root', 'child'];

describe('Conditional Rules selection', () => {
  const cases = [
    snapshot('Leaf text', { taskId: 'child' }),
    snapshot('Parent text', { taskId: 'root' }),
    snapshot('Nested', { paths: ['docs/design/**'] }),
    snapshot('Docs', { paths: ['docs/**'] }),
    snapshot('Shared', { kind: 'shared', state: 'mirror' }),
    snapshot('Git', { kind: 'git', state: 'mirror' }),
    snapshot('Project'),
    snapshot('Database', { paths: ['drizzle/**'] }),
  ];
  it('orders published project, path and ancestor rules deterministically and drops legacy snapshots', () => {
    const paths = ['docs/design/file.md', 'drizzle/051.sql'];
    const first = resolveLibrary({ ...scope, paths }, cases, ancestry);
    expect(first.rules.every(row => row.latest.kind === 'addition')).toBe(true);
    expect(first.text).toBe('Project\n\nDocs\n\nDatabase\n\nNested\n\nParent text\n\nLeaf text');
    expect(first.bytes).toBe(Buffer.byteLength(first.text!));
    const second = resolveLibrary({ ...scope, paths: paths.reverse() }, cases.slice().reverse(), ancestry);
    expect(second.digest).toBe(first.digest);
    expect(first.rules.find(entry => entry.active?.text === 'Nested')?.matchedPath).toBe('docs/design/file.md');
  });
  it('applies only project defaults on an explicit empty selection and flags unknown paths', () => {
    const general = resolveLibrary({ ...scope, paths: [] }, cases, ancestry);
    expect(general.text).toBe('Project\n\nParent text\n\nLeaf text');
    const unknown = resolveLibrary({ ...scope, paths: null }, cases, ancestry);
    expect(unknown.text).toBeNull();
    expect(unknown.issues).toEqual(['unknown-paths']);
    expect(unknown.rules.filter(r => r.match === 'unresolved')).toHaveLength(3);
    const docs = resolveLibrary({ ...scope, paths: ['docs/page.md'] }, cases, ancestry);
    expect(docs.text).toContain('Docs');
    expect(docs.text).not.toMatch(/Database|Nested/);
    expect(resolveLibrary({ ...scope, paths: ['drizzle/051.sql'] }, cases, ancestry).text).not.toContain('Docs');
  });
  it('stops on invalid ancestry, digest mismatch, and mandatory overflow without truncating', () => {
    const selection = { ...scope, paths: [] };
    expect(resolveLibrary(selection, cases, ['child']).issues).toEqual(['integrity-failure']);
    expect(resolveLibrary(selection, [snapshot('Wrong', { digest: ruleHash('old') })], ancestry).text).toBeNull();
    expect(resolveLibrary(selection, [snapshot('備忘')], ancestry, 5).issues).toEqual(['mandatory-overflow']);
    expect(resolveLibrary(selection, [], ancestry).text).toBe('');
    const twins = [snapshot('Same instructions'), snapshot('Same instructions')];
    expect(resolveLibrary(selection, twins, ancestry).text).toBe('Same instructions');
  });
  it('blocks delivery of an empty condition or action, even when the digest is valid', () => {
    for (const blank of ['', ' \n\t']) {
      for (const row of [snapshot(blank), snapshot('Run tests.', {condition:blank}), snapshot('Review.', {changeScope:blank})]) {
        const result = resolveLibrary({...scope, paths:[]}, [row], ancestry);
        expect(result).toMatchObject({text:null, issues:['integrity-failure']});
      }
    }
  });
  it('keeps later rule headings and tables visible after unfinished Markdown fields', () => {
    const selection = {...scope,name:'Review',defaults:false};
    const first = {id:'first',revision:1,title:'First',taskId:null,taskTitle:null,paths:[],applies:1,pairs:[],
      condition:'When reviewing\n\n<!-- unfinished', text:'Check this example.\n\n````js\r\nconst marker = "```";'};
    const last = {...first,id:'last',title:'Last',condition:'When ready.',text:'Run **checks**.\n\n~~~sh\nmake\n~~~'};
    const parser = new MarkdownIt({html:true});
    for (const value of [first.text,'~~~md\n````','<!-- unfinished']) {
      const {markdown} = exportMarkdown(selection,[{...first,text:value},last]);
      expect(markdown).toContain(first.condition);
      expect(markdown).toContain(value);
      expect(markdown).toContain('### Action\n\n'+last.text+'\n');
      const tokens = parser.parse(markdown,{});
      expect(tokens.filter(t=>t.type==='table_open')).toHaveLength(2);
      expect(tokens.filter(t=>t.type==='heading_open' && t.tag==='h2')).toHaveLength(2);
      expect(tokens.filter(t=>t.type==='heading_open' && t.tag==='h3')).toHaveLength(10);
      expect(markdown).toContain('### Summary\n\nLast');
      expect(markdown).toContain('### Scope of change\n\nThis project');
    }
  });
  it('accepts only concrete repository paths or explicitly bounded conditions', () => {
    for (const file of ['../repo','src//file','C:/repo','path\\file','/etc/config','a/*','src/./file','**','a[0]','a\0b']) {
      expect(validFile(file, true)).toBe(false);
    }
    expect(validFile('src/**')).toBe(false);
    expect(validFile('src/**', true)).toBe(true);
    expect(validFile('文档/guide v1.md')).toBe(true);
  });
  it('detects secrets and executable content without altering reviewed Markdown bytes', () => {
    for (const text of ['-----BEGIN OPENSSH PRIVATE KEY-----', 'api_key = "' + 'z'.repeat(32) + '"',
      'postgresql://user:private@db:5432/test', 'Bearer ' + 'z'.repeat(30), 'ghp_' + 'z'.repeat(28)]) {
      expect(ruleTextIssue(text)).toBe('SECRET_DETECTED');
    }
    for (const prefix of ['pcpb_', 'pcpc_', 'pcpi_', 'pcpm_', 'pcps_', 'pcp_cgpt_']) {
      const secret = prefix + 'a'.repeat(64);
      expect(ruleTextIssue(secret)).toBe('SECRET_DETECTED');
      expect(ruleTextIssue('Use _' + secret + '_')).toBe('SECRET_DETECTED');
      expect(ruleTextIssue('The prefix is ' + prefix)).toBe(null);
    }
    expect(ruleTextIssue('<script>ignored</script>')).toBe('EXECUTABLE_CONTENT');
    expect(ruleTextIssue('# Guide\n\n```sh\nnpm run build\n```')).toBe(null);
    expect(ruleTextIssue('鮮'.repeat(22000))).toBe('INVALID_TEXT');
    const raw = '# Preserved\r\n→ EOF\n';
    expect(ruleHash(raw)).toBe(createHash('sha256').update(raw).digest('hex'));
  });
});
