// The operator import and private editor share these limits. Never render a
// rule as HTML, fetch a URL from its contents or interpret executable hooks.
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';

export const ruleHash = value => createHash('sha256').update(value, 'utf8').digest('hex');

// A namespaced version 8 UUID keeps a replay independent of current revisions.
// A changed file creates a separate draft and leaves the earlier one intact.
export function draftId(owner, project, d) {
  const key=['pcp-draft-v1',owner,project,d.repository,d.path,d.digest];
  if (d.workspaceId) key.push(d.workspaceId);
  const hex = ruleHash(JSON.stringify(key));
  const variant = (8 | (parseInt(hex[16], 16) & 3)).toString(16);
  return [hex.slice(0, 8), hex.slice(8, 12), '8' + hex.slice(13, 16), variant + hex.slice(17, 20), hex.slice(20, 32)].join('-');
}

const sensitive = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i,
  /pcp(?:[bcims]|_cgpt)_[A-Za-z0-9_-]{20,}/,
  /\b(?:github_pat_|gh[oprsu]_|sk-(?:proj-)?|xox[baprs]-)[A-Za-z0-9_-]{20,}/,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{8,}/,
  /(?:https?|ssh|postgres(?:ql)?|mysql|redis):\/\/[^\s/@]+:[^\s/@]+@/i,
  /\b(?:authorization\s*:\s*)?(?:Bearer|Basic)\s+[A-Za-z0-9_/.+=-]{14,}/i,
  /(?:^|[\s{,"'])(?:[\w-]*_)?(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret)["']?\s*[:=]\s*["']?[A-Za-z0-9_/.+=-]{12,}/im,
];
export function ruleTextIssue(value) {
  if (typeof value !== 'string' || !value.trim() || !value.isWellFormed() ||
      Buffer.byteLength(value) > 65536 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(value)) {
    return 'INVALID_TEXT';
  }
  if (sensitive.some(re => re.test(value))) return 'SECRET_DETECTED';
  if (/^(?:#!|---\r?\n[\s\S]{0,4096}?\n(?:hooks?|command|exec):)|<(?:script|iframe|object|embed)[\s>]/i.test(value)) {
    return 'EXECUTABLE_CONTENT';
  }
  return null;
}

export { validFile } from '../repository-path.mjs';
