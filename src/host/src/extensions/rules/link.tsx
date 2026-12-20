'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { ArrowUpRight } from 'lucide-react';
import { uiAuthHeaders } from '@/lib/client-auth';
import { useComponentSettings } from '@/lib/use-component-settings';

export function RulesLink({id, className}: {id: string; className: string}) {
  const settings = useComponentSettings();
  const enabled = settings?.editable && settings.components.some(c => c.id==='contextrules' && c.enabled);
  const [grant, setGrant] = useState<{id: string; settings: typeof settings}>();
  useEffect(() => {
    if (!enabled) return;
    const headers = uiAuthHeaders();
    if (!headers['X-PCP-CSRF'] || headers.Authorization) return;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(),10_000);
    // A linked session can grant board visibility without any right to see
    // task rules. Check the owner's scope without fetching prompt content.
    void fetch('/api/v1/rules/library?task_id='+encodeURIComponent(id), {
      method: 'HEAD', signal: controller.signal, headers, cache: 'no-store', redirect: 'error',
    }).then(response => {
      const next = uiAuthHeaders();
      if (response.ok && !controller.signal.aborted && !next.Authorization &&
        next['X-PCP-CSRF'] === headers['X-PCP-CSRF']) setGrant({id, settings});
    }).catch(() => {}).finally(() => window.clearTimeout(timeout));
    return () => {
      controller.abort();
      window.clearTimeout(timeout);
    };
  },[enabled,id,settings]);
  if (!enabled || !grant || grant.id!==id || grant.settings!==settings) return null;
  return <Link className={className} href={'/rules?task_id='+encodeURIComponent(id)} prefetch={false}>
    View task rules <ArrowUpRight aria-hidden size={15} />
  </Link>;
}
