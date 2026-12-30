import type { NextRequest } from 'next/server';
import { privateJson as reply } from '@/lib/private-json';
import { z } from 'zod';
import { boundedJson } from '@/lib/bounded-body';
import { componentAvailable, componentEnabled } from '@/lib/component-settings';
import { sampleInput, samplePaths, maxSampleBytes } from '@/lib/rules/example';
import { previewRules } from '@/lib/rules/index.mjs';
import { authenticateUi } from '@/lib/ui-auth';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const preview = z.object({
  paths: z.array(z.enum(samplePaths)).max(samplePaths.length)
    .refine(paths => new Set(paths).size === paths.length).nullable(),
  maxBytes: z.number().int().min(0).max(maxSampleBytes),
}).strict();

export async function POST(request: NextRequest) {
  try {
    // Check the current session and preference after the small request body
    // has arrived, even if the browser was signed out during transfer.
    const body = await boundedJson(request, 1024);
    const auth = await authenticateUi(request);
    if ('error' in auth) return reply({ code: auth.code }, auth.status);
    const enabled = auth.actor.kind === 'user'
      ? await componentEnabled('contextrules', auth.userId)
      : componentAvailable('contextrules');
    if (!enabled) return reply({ code: 'COMPONENT_DISABLED' }, 409);
    const parsed = preview.safeParse(body);
    if (!parsed.success) return reply({ code: 'INVALID_PREVIEW' }, 400);

    return reply(previewRules(sampleInput(parsed.data.paths, parsed.data.maxBytes)));
  } catch {
    return reply({ code: 'PREVIEW_UNAVAILABLE' }, 500);
  }
}
