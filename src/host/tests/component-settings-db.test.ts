import { randomBytes } from 'node:crypto';
import { NextRequest } from 'next/server';
import { postgresSuite, type TestSql } from './isolated-postgres';
import { expectJson, expectStatus, jsonRequest, loginPair, type Login } from './route-request';
import { beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { componentIds, type ComponentId, type ComponentSettings } from '../src/lib/component-contract';

const switches: Record<ComponentId, string> = {
  contextapproval: 'PCP_APPROVAL_ENABLED', contextartifacts: 'PCP_ARTIFACTS_ENABLED',
  contextrules: 'PCP_RULES_ENABLED', contextsearch: 'PCP_SEARCH_ENABLED', contextstats: 'PCP_STATS_ENABLED',
};
type Auth = Login | string | undefined;
const endpoint = '/api/v1/components';
const disableStats = { id: 'contextstats', enabled: false };

const success = (pending: Promise<Response>): Promise<ComponentSettings> => expectJson(pending, 200, 'private, no-store');

postgresSuite('components', 'component preferences (disposable PostgreSQL)', database => {
  const token = randomBytes(32).toString('hex');
  let client: TestSql;
  let route: typeof import('../src/app/api/v1/components/route');
  let library: typeof import('../src/lib/component-settings');
  let browser: typeof import('../src/lib/web-session');
  let owner: Login, secondTab: Login, other: Login;

  beforeAll(async () => {
    await database.create({
      PCP_BREAK_GLASS_ADMIN_LOGIN: '1', PCP_ADMIN_TOKEN: token,
      PCP_INSTANCE_SECRET: randomBytes(32).toString('hex'),
    });
    database.deploy(token);
    client = database.connect();
    await client`INSERT INTO users (id, oidc_issuer, oidc_sub, display_name, is_admin) VALUES
      ('owner', 'https://id.test', 'one', 'First', false), ('other', 'https://id.test', 'two', 'Second', true)`;
    const [row] = await client`SELECT component_preferences FROM users WHERE id = 'owner'`;
    expect(row.component_preferences).toEqual({});
    browser = await import('../src/lib/web-session');
    [owner, secondTab] = await loginPair(browser.createWebSession, 'owner', 'owner');
    other = await browser.createWebSession('other');
    library = await import('../src/lib/component-settings');
    route = await import('../src/app/api/v1/components/route');
  }, 30_000);

  beforeEach(async () => {
    vi.stubEnv('PCP_OIDC_REQUIRED_GROUP', '');
    for (const name of Object.values(switches)) vi.stubEnv(name, undefined);
    await client`UPDATE users SET component_preferences = '{}'::jsonb`;
  });

  const get = (who?: Auth) => route.GET(jsonRequest(endpoint, 'GET', who));
  const patch = (who: Auth, body: unknown) => route.PATCH(jsonRequest(endpoint, 'PATCH', who, body));
  const read = async (who: Auth, id: ComponentId) =>
    (await success(get(who))).components.find(item => item.id === id);

  it('protects site defaults, checks both updates and rejects stale edits', async () => {
    const settings = await import('../src/app/api/v1/admin/settings/route');
    const { defaults } = await import('../src/lib/site-preferences');
    const getSettings = (who: Auth) => settings.GET(jsonRequest(endpoint, 'GET', who));
    const put = (who: Auth, body: unknown) => settings.PUT(jsonRequest(endpoint, 'PUT', who, body));
    const colors = {primary:'#123456',secondary:'#876543',revision:0};
    await expectStatus(getSettings(undefined), 401);
    await expectStatus(getSettings(owner), 403);
    await expectStatus(put(owner,colors), 403);
    const initial = await getSettings(other);
    expect(initial.headers.get('cache-control')).toBe('private, no-store');
    expect((await initial.json()).settings).toEqual(defaults);
    await expectStatus(put({...other, csrfValue:'wrong'},colors), 403);
    for (const invalid of [{primary:'#abc'}, {secondary:'url(abc)'}, {group:'admin'}, {revision:null}]) {
      await expectStatus(put(other,{...colors,...invalid}), 400);
    }
    const attempts = await Promise.all([put(other,colors),put(other,colors)]);
    expect(attempts.map(r=>r.status).sort()).toEqual([200,409]);
    const intervals = {cutoffSeconds:45,refreshSeconds:3,bellSeconds:20,connectionsSeconds:7,approvalsSeconds:10,revision:1};
    for (const invalid of [{cutoffSeconds:19},{refreshSeconds:0},{cutoffSeconds:301},{bellSeconds:1.5}]) {
      await expectStatus(put(other,{...intervals,...invalid}), 400);
    }
    const saved = await expectJson(put(other, intervals));
    expect(saved.settings).toEqual({...colors,...intervals,revision:2});
    const audit = await client`SELECT id FROM events WHERE action = 'site.settings.updated'`;
    expect(audit).toHaveLength(2);
    try {
      await client`UPDATE users SET is_admin=false WHERE id='other'`;
      await expectStatus(put(other,{...colors,revision:2}), 403);
    } finally {
      await client`UPDATE users SET is_admin=true WHERE id='other'`;
    }
  });

  it('defaults to all five components and returns only public settings fields', async () => {
    const defaults = componentIds.map(id => ({ id, available: true, preferred: true, enabled: true }));
    expect(await success(get())).toEqual({ editable: false, components: defaults });
    expect(await success(get(token))).toEqual({ editable: false, components: defaults });
    expect(await success(get(owner))).toEqual({ editable: true, components: defaults });
    for (const id of componentIds) expect(await library.componentEnabled(id, 'owner')).toBe(true);
    expect(await library.componentEnabled('contextstats', 'absent')).toBe(false);
  });

  it('applies a change to one account even when another user is an admin', async () => {
    const result = await success(patch(owner, disableStats));
    expect(result.components.find(row => row.id === 'contextstats')).toMatchObject({ enabled: false, preferred: false });
    expect(await read(secondTab, 'contextstats')).toMatchObject({ available: true, enabled: false });
    expect(await read(other, 'contextstats')).toMatchObject({ enabled: true });
    expect(await read(token, 'contextstats')).toMatchObject({ enabled: true });
    expect(await library.componentEnabled('contextstats', 'owner')).toBe(false);
    await success(patch(secondTab, { id: 'contextstats', enabled: true }));
    expect(await library.componentEnabled('contextstats', 'owner')).toBe(true);
  });

  it('merges concurrent edits to distinct keys without overwriting preferences', async () => {
    await Promise.all(componentIds.map((id, i) => success(patch(i % 2 ? owner : secondTab, { id, enabled: false }))));
    const [row] = await client`SELECT component_preferences FROM users WHERE id = 'owner'`;
    expect(row.component_preferences).toEqual(Object.fromEntries(componentIds.map(id => [id, false])));
    expect((await success(get(owner))).components.every(item => !item.enabled)).toBe(true);
  });

  it('applies each server override without changing the stored choice', async () => {
    for (const id of componentIds) {
      vi.stubEnv(switches[id], 'false');
      expect(await read(owner, id)).toEqual({ id, available: false, preferred: true, enabled: false });
      expect(await read(undefined, id)).toMatchObject({ available: false, enabled: false });
      expect(await library.componentEnabled(id, 'owner')).toBe(false);
      await expectStatus(patch(owner, { id, enabled: true }), 409);
      vi.stubEnv(switches[id], 'true');
      expect(await library.componentEnabled(id, 'owner')).toBe(true);
    }
  });

  it('restricts rule previews to signed-in, enabled callers and fixed examples', async () => {
    const { POST } = await import('../src/app/api/v1/rules/preview/route');
    const sample = { paths: ['docs/checkout.md'], maxBytes: 256 };
    const preview = (who: Auth, body: unknown = sample) => POST(jsonRequest('/api/v1/rules/preview', 'POST', who, body));
    await expectStatus(preview(undefined), 401);
    await expectStatus(preview({ ...owner, csrfValue: 'invalid' }), 403);
    const result = await expectJson(preview(owner), 200, 'private, no-store');
    expect(result).toMatchObject({ ready: true, matched: [{ id: 'team' }, { id: 'checkout' }, { id: 'docs' }] });
    for (const malicious of [
      { ...sample, paths: ['personal/private.md'] }, { ...sample, paths: ['README.md', 'README.md'] },
      { ...sample, text: 'personal' }, { ...sample, maxBytes: -1 }, { ...sample, maxBytes: 1.5 },
      { ...sample, maxBytes: 513 }, { ...sample, maxBytes: '256' }, { ...sample, extra: 'x'.repeat(1024) },
    ]) {
      const rejected = await expectStatus(preview(owner, malicious), 400);
      expect(await rejected.text()).not.toContain('personal');
    }
    await expectStatus(patch(owner, { id: 'contextrules', enabled: false }), 200);
    await expectStatus(preview(owner), 409);
    await expectStatus(preview(other), 200);
    vi.stubEnv('PCP_RULES_ENABLED', 'false');
    await expectStatus(preview(other), 409);
  });

  it('requires a personal cookie and valid CSRF token, rejects malformed writes privately', async () => {
    await expectStatus(patch(undefined, disableStats), 401);
    await expectStatus(patch(token, disableStats), 403);
    await expectStatus(patch({ ...owner, csrfValue: '' }, disableStats), 403);
    await expectStatus(patch({ ...owner, csrfValue: other.csrfValue }, disableStats), 403);
    await expectStatus(get({ ...owner, sessionValue: 'invalid' }), 401);
    for (const change of [
      { ...disableStats, user_id: 'other' }, { ...disableStats, enabled: 'false' },
      { ...disableStats, id: '__proto__' }, { id: 'contextstats' }, [disableStats],
      { ...disableStats, private: token }, { ...disableStats, data: 'x'.repeat(1025) },
    ]) {
      const response = await expectStatus(patch(owner, change), 400);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      expect(await response.text()).not.toContain(token);
    }
    expect(await library.componentEnabled('contextstats', 'owner')).toBe(true);
  });

  it('checks current group membership and permits an administrator to edit only their own choices', async () => {
    vi.stubEnv('PCP_OIDC_REQUIRED_GROUP', 'members');
    await expectStatus(get(owner), 403);
    await expectStatus(patch(owner, disableStats), 403);
    await success(patch(other, disableStats));
    expect(await library.componentEnabled('contextstats', 'owner')).toBe(true);
  });

  it('rejects logout, expiry or CSRF rotation while a write is in transit', async () => {
    for (const change of ['logout', 'expiry', 'csrf']) {
      const actor = await browser.createWebSession('owner');
      const hash = browser.sha256Hex(actor.sessionValue);
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (change === 'logout') await client`DELETE FROM web_sessions WHERE id_hash = ${hash}`;
          if (change === 'expiry') await client`UPDATE web_sessions SET expires_at = now() WHERE id_hash = ${hash}`;
          if (change === 'csrf') await client`UPDATE web_sessions SET csrf_hash = ${browser.sha256Hex('new')} WHERE id_hash = ${hash}`;
          controller.enqueue(new TextEncoder().encode(JSON.stringify(disableStats)));
          controller.close();
        },
      }, { highWaterMark: 0 });
      const {url, headers} = jsonRequest(endpoint, 'PATCH', actor);
      const init = { method: 'PATCH', headers, body, duplex: 'half' };
      await expectStatus(route.PATCH(new NextRequest(url, init)), change === 'csrf' ? 403 : 401);
    }
    expect(await library.componentEnabled('contextstats', 'owner')).toBe(true);
  });
});
