// Several tabs on one novel: a save based on an older version of the scene must never silently replace newer text.
// The save still goes through (the tab that is typing keeps its text), but the replaced version is kept as a snapshot.
import { rmSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Outline, PMDoc } from '@novelmaker/shared';
import { buildApp } from '../src/app';
import { BACKUP_DIR, DATA_DIR, openDb, ROOT_DIR, type DB } from '../src/db';
import { seedBuiltins } from '../src/repo/prompts';

let db: DB;
let app: FastifyInstance;
const doc = (text: string): PMDoc => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
async function api<T = any>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await app.inject({ method: method as any, url, payload: body as any });
  if (res.statusCode >= 400) throw new Error(`${method} ${url} → ${res.statusCode} ${res.body}`);
  return res.json() as T;
}
async function newScene(text = 'Base.') {
  const n = await api('POST', '/api/novels', { title: 'Tabs' });
  const o = await api<Outline>('GET', `/api/novels/${n.id}/outline`);
  const id = o.acts[0].chapters[0].scenes[0].id;
  await api('PATCH', `/api/scenes/${id}`, { content: doc(text) });
  return id;
}
/** snapshots of a scene, with their text (the list itself carries only metadata) */
async function snaps(id: string) {
  const list = await api<{ id: string }[]>('GET', `/api/scenes/${id}/snapshots`);
  return Promise.all(list.map((s) => api<{ text: string; reason: string }>('GET', `/api/snapshots/${s.id}`)));
}

beforeAll(async () => {
  expect(DATA_DIR.startsWith(ROOT_DIR)).toBe(false);
  db = openDb(':memory:');
  seedBuiltins(db);
  app = await buildApp(db, { serveWeb: false });
});
afterAll(async () => {
  await app.close();
  db.close();
  rmSync(BACKUP_DIR, { recursive: true, force: true });
});

describe('several tabs (MT1–MT3)', () => {
  it('a scene reports its content version, and every text change raises it', async () => {
    const id = await newScene();
    const v1 = (await api('GET', `/api/scenes/${id}`)).contentVersion;
    expect(Number.isInteger(v1)).toBe(true);
    const meta = await api('PATCH', `/api/scenes/${id}`, { content: doc('Two.'), baseVersion: v1 });
    expect(meta.contentVersion).toBe(v1 + 1);
    expect(meta.conflict).toBeFalsy();
    expect(await snaps(id)).toEqual([]);
  });

  it('title/summary changes do not raise the content version (no false conflicts)', async () => {
    const id = await newScene();
    const v = (await api('GET', `/api/scenes/${id}`)).contentVersion;
    expect(Number.isInteger(v)).toBe(true);
    await api('PATCH', `/api/scenes/${id}`, { summary: 'S', title: 'T' });
    expect((await api('GET', `/api/scenes/${id}`)).contentVersion).toBe(v);
  });

  it('MT1: a stale tab saves, the newer text is kept as a snapshot, and the answer says so', async () => {
    const id = await newScene('Base.');
    const v = (await api('GET', `/api/scenes/${id}`)).contentVersion; // both tabs loaded this
    await api('PATCH', `/api/scenes/${id}`, { content: doc('Base. ALPHA from tab A.'), baseVersion: v });
    const b = await api('PATCH', `/api/scenes/${id}`, { content: doc('Base. BETA from tab B.'), baseVersion: v });
    expect(b.conflict).toBe(true);
    expect((await api('GET', `/api/scenes/${id}`)).text).toBe('Base. BETA from tab B.');
    expect((await snaps(id)).map((s) => s.text)).toContain('Base. ALPHA from tab A.');
  });

  it('a stale tab that is closed (keepalive save with its base version) keeps the other tab\'s text as a snapshot', async () => {
    const id = await newScene('Base.');
    const v = (await api('GET', `/api/scenes/${id}`)).contentVersion; // both tabs loaded this
    await api('PATCH', `/api/scenes/${id}`, { content: doc('Base. ALPHA from tab A.'), baseVersion: v });
    await api('PATCH', `/api/scenes/${id}`, { content: doc('Base. BETA, tab B closing.'), baseVersion: v });
    expect((await api('GET', `/api/scenes/${id}`)).text).toBe('Base. BETA, tab B closing.');
    const kept = (await snaps(id)).find((s) => s.text === 'Base. ALPHA from tab A.');
    expect(kept?.reason).toBe('Replaced by a save from another tab');
  });

  it('MT3: beats added from chat (no base version) are kept when a stale editor saves later', async () => {
    const id = await newScene('Base.');
    const v = (await api('GET', `/api/scenes/${id}`)).contentVersion; // the Write tab loaded this
    await api('PATCH', `/api/scenes/${id}`, { content: doc('Base. Beats from chat.') }); // chat path sends no base
    const w = await api('PATCH', `/api/scenes/${id}`, { content: doc('Base. typed'), baseVersion: v });
    expect(w.conflict).toBe(true);
    expect((await snaps(id)).map((s) => s.text)).toContain('Base. Beats from chat.');
  });

  it('a save without a base version (other code paths) still works and makes no snapshot', async () => {
    const id = await newScene();
    const meta = await api('PATCH', `/api/scenes/${id}`, { content: doc('No base.') });
    expect(meta.conflict).toBeFalsy();
    expect(await snaps(id)).toEqual([]);
  });

  it('restoring a snapshot raises the version, so an editor holding the old version cannot silently undo it', async () => {
    const id = await newScene('One.');
    const v = (await api('GET', `/api/scenes/${id}`)).contentVersion;
    const snap = await api('POST', `/api/scenes/${id}/snapshots`, { reason: 'test' });
    await api('PATCH', `/api/scenes/${id}`, { content: doc('Two.') });
    await api('POST', `/api/snapshots/${snap.id}/restore`);
    expect((await api('GET', `/api/scenes/${id}`)).contentVersion).toBeGreaterThan(v + 1);
  });

  it('the manuscript gives each scene its content version', async () => {
    const id = await newScene();
    const s = await api('GET', `/api/scenes/${id}`);
    expect(Number.isInteger(s.contentVersion)).toBe(true);
    const novelId = (db.prepare('SELECT a.novel_id n FROM scenes s JOIN chapters c ON c.id = s.chapter_id JOIN acts a ON a.id = c.act_id WHERE s.id = ?').get(id) as { n: string }).n;
    const man = await api('GET', `/api/novels/${novelId}/manuscript`);
    expect(man.scenes[id].contentVersion).toBe(s.contentVersion);
  });

  it("split returns the shortened scene's new version, so the splitting tab can keep saving without a false conflict", async () => {
    const id = await newScene('One. Two.');
    const r = await api('POST', `/api/scenes/${id}/split`, { before: doc('One.'), after: doc('Two.'), mode: 'scene' });
    const now = (await api('GET', `/api/scenes/${id}`)).contentVersion;
    expect(r.contentVersion).toBe(now);
    const m = await api('PATCH', `/api/scenes/${id}`, { content: doc('One. more'), baseVersion: r.contentVersion });
    expect(m.conflict).toBeFalsy();
  });

  it('restore returns the scene with its new content version (previous + 1 for the text change)', async () => {
    const id = await newScene('One.');
    const snap = await api('POST', `/api/scenes/${id}/snapshots`, { reason: 'test' });
    await api('PATCH', `/api/scenes/${id}`, { content: doc('Two.') });
    const before = (await api('GET', `/api/scenes/${id}`)).contentVersion;
    const restored = await api('POST', `/api/snapshots/${snap.id}/restore`);
    expect(restored.contentVersion).toBe(before + 1);
    expect(restored.text).toBe('One.');
  });

  it('merging codex duplicates raises the version of the scenes it rewrote, so an old-version save is a conflict', async () => {
    const novel = await api('POST', '/api/novels', { title: 'Merge' });
    await api('POST', `/api/novels/${novel.id}/convert-to-series`, { title: 'S', codexIds: [] });
    const band = await api('POST', `/api/novels/${novel.id}/codex`, { type: 'character', name: 'Ada', description: 'x' });
    const top = await api('POST', `/api/novels/${novel.id}/codex`, { type: 'character', name: 'Ada', description: 'x', level: 'series' });
    const o = await api<Outline>('GET', `/api/novels/${novel.id}/outline`);
    const id = o.acts[0].chapters[0].scenes[0].id;
    const withRef = (entry: string): PMDoc => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: `ref ${entry}` }] }] });
    await api('PATCH', `/api/scenes/${id}`, { content: withRef(band.id) });
    const v = (await api('GET', `/api/scenes/${id}`)).contentVersion;
    const r = await api('POST', `/api/novels/${novel.id}/codex/merge-duplicates`);
    expect(r.merged).toBe(1);
    const after = await api('GET', `/api/scenes/${id}`);
    expect(after.contentVersion).toBeGreaterThan(v);
    expect(JSON.stringify(after.content)).toContain(top.id);
    const stale = await api('PATCH', `/api/scenes/${id}`, { content: withRef(band.id), baseVersion: v });
    expect(stale.conflict).toBe(true);
  });
});

