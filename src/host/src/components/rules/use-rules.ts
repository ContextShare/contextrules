'use client';

import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { HistoryConflictError } from '@cdk/revisions';
import { uiAuthHeaders } from '@/lib/client-auth';
import type { RuleChange, RuleChangeResult, RuleHistory, RuleRevision } from '@/lib/rules/library-contract';
import { taskSnapshotHeader } from '@/lib/rules/task-prompts';
import type { RuleScope } from './library-model';

export const libraryPath = '/api/v1/rules/library';
export type RulesAccess = { current: () => boolean; block: (code: string) => void; snapshot?: string };
export const Access = createContext<RulesAccess | null>(null);

type Result<T> = { status: 'ready'; data: T; snapshot: string | null } |
  { status: 'loading' | 'failed' | 'missing' | 'denied'; code?: string };

// Validate the same personal login before sending private input and before
// accepting a response. Never expose untrusted API error text to the page.
async function request<T>(access: RulesAccess, url: string, method: 'GET' | 'POST' | 'PUT',
  signal: AbortSignal, body?: string, markdown = false): Promise<Result<T>> {
  const headers = uiAuthHeaders();
  if (document.hidden || signal.aborted) return {status: 'loading'};
  if (!access.current()) {
    access.block('IDENTITY');
    return {status: 'denied'};
  }
  if (access.snapshot) headers[taskSnapshotHeader] = access.snapshot;
  const response = await fetch(url, {
    method, signal, body, cache: 'no-store', redirect: 'error',
    headers: body === undefined ? headers : {...headers, 'Content-Type': 'application/json'},
  });
  const data = response.ok && markdown
    ? response.headers.get('content-type')?.split(';')[0] === 'text/markdown' ? await response.blob() : undefined
    : await response.json().catch(() => undefined);
  if (signal.aborted || document.hidden) return {status: 'loading'};
  if (!access.current()) {
    access.block('IDENTITY');
    return {status: 'denied'};
  }
  if (response.ok && data != null) {
    const snapshot = response.headers.get(taskSnapshotHeader);
    // A proxy or older server may omit the guard. Never pair an unverified
    // result with task text or automatically repeat an uncertain write.
    if (access.snapshot && snapshot !== access.snapshot) {
      access.block(method === 'PUT' ? 'UNCERTAIN' : 'TASK_PROMPT_CHANGED');
      return {status: 'denied'};
    }
    return {status: 'ready', data, snapshot};
  }
  const code = typeof data?.code === 'string' ? data.code : '';
  if ([401, 403, 404, 409].includes(response.status)) {
    access.block(response.status === 401 ? 'LOGIN' : code);
    return {status: response.status === 404 ? 'missing' : 'denied'};
  }
  if (method === 'PUT' && (response.status >= 500 || response.ok)) access.block('UNCERTAIN');
  return {status: 'failed', code};
}

export async function loadRuleExport(access: RulesAccess, url: string, signal: AbortSignal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
  const result = await request<Blob>(access,url,'GET',deadline,undefined,true);
  return result.status === 'ready' ? result.data : null;
}

export async function loadRuleHistory(access: RulesAccess | null, scope: RuleScope, latest: RuleRevision,
  before: string | null, signal: AbortSignal) {
  if (!access) throw Error('Cannot read rule history without the current library login.');
  const query = new URLSearchParams({project_id: scope.projectId, rule_id: latest.id, limit: '10'});
  if (scope.taskId) query.set('task_id', scope.taskId);
  if (before) query.set('before', before);
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  const state = await request<RuleHistory>(access, libraryPath + '?' + query, 'GET', deadline);
  if (state.status !== 'ready') throw Error('The Rules library could not load this history page.');
  const {revisions, next} = state.data;
  if (state.data.latest > latest.revision) {
    throw new HistoryConflictError('This rule changed. Close this dialog and refresh the library before editing.');
  }
  if (state.data.latest !== latest.revision || !revisions.length ||
      revisions.some(item => item.id !== latest.id || item.taskId !== latest.taskId ||
        item.kind !== latest.kind || item.revision > latest.revision || (before && item.revision >= Number(before))) ||
      (!before && revisions[0].revision !== latest.revision)) {
    throw Error('The Rules library returned a different revision or scope.');
  }
  return {items: revisions, next};
}

// A POST here is only a read-only path resolution. Writes are always
// explicit clicks in useRuleChange and are never retried by an effect.
export function useRules<T>(url: string, body?: string) {
  const access = useContext(Access);
  const [attempt, setAttempt] = useState(0);
  const [saved, setSaved] = useState<{
    access: RulesAccess; url: string; body?: string; attempt: number; state: Result<T>;
  }>();
  useEffect(() => {
    if (!access) return;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 15_000);
    let active = true;
    function finish(state: Result<T>) {
      if (active && access) setSaved({access, url, body, attempt, state});
    }
    void request<T>(access, url, body === undefined ? 'GET' : 'POST', controller.signal, body)
      .then(result => finish(controller.signal.aborted ? {status: 'failed'} : result))
      .catch(() => finish({status: 'failed'})).finally(() => window.clearTimeout(timeout));
    return () => {
      active = false;
      controller.abort();
      window.clearTimeout(timeout);
    };
  }, [access, url, body, attempt]);
  // Never render an earlier project or a now-invalid prompt during an effect transition.
  const state: Result<T> = saved && saved.access === access && saved.url === url && saved.body === body && saved.attempt === attempt
    ? saved.state : {status: 'loading'};
  // A confirmed change can update the displayed snapshot without unmounting
  // the receipt. Discard callbacks from an older login, scope or refresh.
  function replace(data: T) {
    if (!saved || state.status !== 'ready') return;
    setSaved(current => current === saved ? {...saved, state: {...state, data}} : current);
  }
  return {state, replace, refresh: () => setAttempt(value => value + 1)};
}

function changeError(code?: string) {
  switch (code) {
    case 'SECRET_DETECTED': return 'A possible secret was detected. Remove it before saving.';
    case 'EXECUTABLE_CONTENT': return 'Remove scripts and executable content from the rule.';
    case 'INVALID_TEXT': return 'Check the rule text and remove unsupported control characters.';
    case 'TOO_MANY_RULES': return 'The project would exceed its rule limit. Choose fewer rules or another project.';
    case 'TASK_SCOPE_REQUIRED': return 'Review the task rules and confirm the change to project scope.';
    default: return 'The change was rejected. Check the fields and the selected scope.';
  }
}

export function useRuleChange(onSuccess: (action: RuleChange['action'], projectId: string, result: RuleChangeResult) => void) {
  const access = useContext(Access);
  const current = useRef<AbortController>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => () => {
    current.current?.abort();
    current.current = undefined;
  }, []);

  async function change(input: RuleChange) {
    if (!access || current.current) return;
    const controller = new AbortController();
    current.current = controller;
    const timeout = window.setTimeout(() => controller.abort(), 20_000);
    setBusy(true);
    setError('');
    try {
      const result = await request<RuleChangeResult>(access, libraryPath, 'PUT', controller.signal, JSON.stringify(input));
      if (current.current !== controller) return;
      if (result.status === 'ready' && result.data.ok === true) {
        onSuccess(input.action, input.projectId, result.data);
        return true;
      }
      else if (result.status === 'failed') setError(changeError(result.code));
      else if (result.status === 'ready' || controller.signal.aborted) access.block('UNCERTAIN');
    } catch {
      if (current.current === controller) access.block('UNCERTAIN');
    } finally {
      window.clearTimeout(timeout);
      if (current.current === controller) {
        current.current = undefined;
        setBusy(false);
      }
    }
  }
  return { busy, error, change, clear: () => setError('') };
}
export type RuleWriter = ReturnType<typeof useRuleChange>;
