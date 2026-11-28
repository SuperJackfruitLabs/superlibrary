/**
 * A person's role is the workspace role in their verified token (`orgRole`), read on every request.
 * Accounts owner or admin is an owner here; member, a missing claim or anything else is a member.
 * Arriving first gives nobody anything, and a stored role is never authority.
 */
import { SELF, env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { roleOf } from '../src/auth/caller';
import { call, knowBoard, seedWorkRecord } from './helpers/library';
import { AGENT, HUMAN, HUMAN_2, devHeaders, planeToken, withOrgPlane } from './helpers/org-plane';
import { API, upload } from './helpers/upload';

const HUMAN_3 = 'prn_000000000000000000a7';
type Me = { workspaceId: string; role: string };
const as = async (sub: string, org: string, orgRole?: string) => ({ Authorization: `Bearer ${await planeToken({ sub, org, orgRole })}` });
const me = async (headers: Record<string, string>) => (await SELF.fetch(`${API}/api/v1/me`, { headers })).json<Me>();
const stored = (org: string, principal: string) =>
  env.DB.prepare(`SELECT m.role FROM members m JOIN workspaces w ON w.id = m.workspace_id WHERE w.external_id = ? AND m.principal_id = ?`).bind(org, principal).first<{ role: string }>();
const item = async (title: string, headers: Record<string, string>): Promise<string> => {
  const id: unknown = (await upload([{ path: `${title}.md`, body: `# ${title}` }], { title, headers })).body.itemId;
  if (typeof id !== 'string') throw new Error(`upload of ${title} made no item`);
  return id;
};
const post = (path: string, body: unknown, headers: Record<string, string>) => call(path, { method: 'POST', body, headers });
const statuses = async (calls: Array<Promise<Response>>) => (await Promise.all(calls)).map((r) => r.status);

describe('the token maps to a role', () => {
  it('owner and admin are owners; member, nothing and anything else are members', () => {
    expect(['owner', 'admin', 'member', undefined, null, '', 'OWNER', 'owner,member', 'viewer', 1, ['owner']].map(roleOf)).toEqual([
      'owner', 'owner', 'member', 'member', 'member', 'member', 'member', 'member', 'member', 'member', 'member',
    ]);
  });
});

describe('the workspace role comes from the token, not from who arrived first', () => {
  it('a member who arrives first is a member; the owner who arrives later is the owner', async () => {
    await withOrgPlane(async () => {
      const org = 'org_000000000000000000e1';
      const first = await me(await as(HUMAN_2, org, 'member'));
      expect(first.role).toBe('member');
      const second = await me(await as(HUMAN, org, 'owner'));
      expect(second).toEqual({ ...second, workspaceId: first.workspaceId, role: 'owner' });
      expect((await me(await as(HUMAN_2, org, 'member'))).role).toBe('member');
      expect((await stored(org, HUMAN_2))?.role).toBe('member');
      expect((await stored(org, HUMAN))?.role).toBe('owner');
    });
  });

  it('an admin is an owner; a token with no role is a member, even arriving first and alone', async () => {
    await withOrgPlane(async () => {
      const org = 'org_000000000000000000e2';
      expect((await me(await as(HUMAN_3, org))).role).toBe('member');
      expect((await me(await as(HUMAN_2, org, 'admin'))).role).toBe('owner');
      expect((await me(await as(HUMAN, org, 'superuser'))).role).toBe('member');
    });
  });

  it('a member, first to arrive, cannot revoke, expire, supersede or remove what is not theirs; the owner can', async () => {
    await withOrgPlane(async () => {
      const org = 'org_000000000000000000e3';
      const member = () => as(HUMAN_2, org, 'member');
      const owner = () => as(HUMAN, org, 'owner');
      const uploader = () => as(HUMAN_3, org, 'member');
      const { workspaceId: ws } = await me(await member());   // the member is the first person this workspace sees
      const ids = await Promise.all(['Revoke', 'Expire', 'Old', 'New', 'Remove'].map(async (t) => item(t, await uploader())));
      const [revoke, expire, old, next, remove] = ids;
      const record = 'itm_00000000000004e3';
      await knowBoard(ws);
      await seedWorkRecord({ id: record, ws });
      const col = await (await post('/api/v1/collections', { name: 'Theirs' }, await uploader())).json<{ id: string }>();
      const attempt = async (h: () => Promise<Record<string, string>>) => statuses([
        post(`/api/v1/items/${revoke}/revoke`, {}, await h()),
        call(`/api/v1/items/${expire}`, { method: 'PATCH', body: { expiresAt: new Date(Date.now() + 3_600_000).toISOString() }, headers: await h() }),
        post(`/api/v1/items/${old}/supersede`, { by: next }, await h()),
        post(`/api/v1/items/${record}/supersede`, { by: next }, await h()),
        post(`/api/v1/items/${remove}/remove`, { reason: 'tidying' }, await h()),
        post(`/api/v1/items/${record}/remove`, { reason: 'tidying' }, await h()),
        call(`/api/v1/collections/${col.id}`, { method: 'DELETE', headers: await h() }),
      ]);
      expect(await attempt(member)).toEqual([403, 403, 403, 403, 403, 403, 403]);
      expect((await attempt(owner)).filter((s) => s < 200 || s >= 300)).toEqual([]);
    });
  });

  it('a role changed at the issuer takes effect on the next request, both ways', async () => {
    await withOrgPlane(async () => {
      const org = 'org_000000000000000000e4';
      const theirs = await item('Theirs', await as(HUMAN_3, org, 'member'));
      const revoke = async (orgRole: string) => (await post(`/api/v1/items/${theirs}/versions/1/revoke`, {}, await as(HUMAN, org, orgRole))).status;
      expect((await me(await as(HUMAN, org, 'owner'))).role).toBe('owner');
      expect((await me(await as(HUMAN, org, 'member'))).role).toBe('member');
      expect(await revoke('member')).toBe(403);
      expect((await stored(org, HUMAN))?.role).toBe('member');
      expect(await revoke('admin')).toBe(200);
      expect((await stored(org, HUMAN))?.role).toBe('owner');
    });
  });

  it('an owner row written by the old first-arrival rule gives nothing once the token says member', async () => {
    await withOrgPlane(async () => {
      const org = 'org_000000000000000000e5';
      const theirs = await item('Theirs', await as(HUMAN_3, org, 'member'));
      const { workspaceId: ws } = await me(await as(HUMAN_3, org, 'member'));
      await env.DB.prepare(`INSERT INTO members (workspace_id, principal_id, role) VALUES (?, ?, 'owner')`).bind(ws, HUMAN_2).run();
      expect((await post(`/api/v1/items/${theirs}/revoke`, {}, await as(HUMAN_2, org, 'member'))).status).toBe(403);
      expect((await me(await as(HUMAN_2, org))).role).toBe('member');
      expect((await stored(org, HUMAN_2))?.role).toBe('member');
      // The workspace is never left without anyone: whoever the issuer names owner is one, with no row before.
      expect((await post(`/api/v1/items/${theirs}/revoke`, {}, await as(HUMAN, org, 'owner'))).status).toBe(200);
    });
  });

  it('an agent gets no role and no membership, whatever its token claims', async () => {
    await withOrgPlane(async () => {
      const org = 'org_000000000000000000e6';
      const theirs = await item('Theirs', await as(HUMAN_3, org, 'member'));
      const agent = { Authorization: `Bearer ${await planeToken({ sub: AGENT, principalKind: 'agent', org, orgRole: 'owner' })}` };
      expect((await post(`/api/v1/items/${theirs}/revoke`, {}, agent)).status).toBe(403);
      expect(await stored(org, AGENT)).toBeNull();
    });
  });
});

describe('standalone (no issuer, DEV_AUTH)', () => {
  const org = 'org_000000000000000000e7';
  const plain = (principal: string) => ({ 'X-Dev-Principal': principal, 'X-Dev-Org': org });

  it('the local person owns the workspace and can manage everything in it', async () => {
    expect((await me(plain(HUMAN))).role).toBe('owner');
    const theirs = await item('Theirs', devHeaders(HUMAN_2, org, 'member'));
    expect((await post(`/api/v1/items/${theirs}/revoke`, {}, plain(HUMAN))).status).toBe(200);
  });

  it('X-Dev-Role: member is a member, on the next request', async () => {
    const theirs = await item('Other', plain(HUMAN));
    expect((await me({ ...plain(HUMAN_3), 'X-Dev-Role': 'member' })).role).toBe('member');
    expect((await post(`/api/v1/items/${theirs}/revoke`, {}, { ...plain(HUMAN_3), 'X-Dev-Role': 'member' })).status).toBe(403);
    expect((await me(plain(HUMAN_3))).role).toBe('owner');
  });
});
