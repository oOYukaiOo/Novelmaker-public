// Edge cases for context-window trimming: prompts without {storySoFar} and repeated {storySoFar}.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app';
import { openDb, type DB } from '../src/db';
import { seedBuiltins } from '../src/repo/prompts';
import { updateAppSettings } from '../src/repo/settings';
import type { Novel, Outline, Prompt } from '@novelmaker/shared';

let db: DB;
let app: FastifyInstance;
async function api<T = any>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await app.inject({ method: method as any, url, payload: body as any });
  if (res.statusCode >= 400) throw new Error(`${method} ${url} → ${res.statusCode} ${res.body}`);
  return res.json() as T;
}

beforeAll(async () => {
  db = openDb(':memory:');
  updateAppSettings(db, { language: 'en' });
  seedBuiltins(db);
  app = await buildApp(db, { serveWeb: false });
});
afterAll(async () => {
  await app.close();
  db.close();
});

describe('fitPrompt storySoFar detection', () => {
  it('does not claim storySoFar was trimmed when the prompt does not include storySoFar, and fits repeated storySoFar', async () => {
    const novel = await api<Novel>('POST', '/api/novels', { title: 'Long Novel', language: 'English' });
    const outline = await api<Outline>('GET', `/api/novels/${novel.id}/outline`);
    const act = outline.acts[0].id;
    let lastScene = '';
    for (let i = 1; i <= 6; i++) {
      const ch = i === 1 ? outline.acts[0].chapters[0] : await api('POST', '/api/chapters', { actId: act, title: `C${i}` });
      const o = await api<Outline>('GET', `/api/novels/${novel.id}/outline`);
      const sceneId = o.acts[0].chapters.find((c) => c.id === ch.id)!.scenes[0].id;
      await api('PATCH', `/api/scenes/${sceneId}`, { summary: `Summary ${i}. ${'Important events happen here. '.repeat(80)}` });
      lastScene = sceneId;
    }
    const providerId = (await api('POST', '/api/providers', { name: 'local', kind: 'custom', baseUrl: 'http://127.0.0.1:9/v1', apiKey: '' })).id;
    db.prepare('UPDATE providers SET models = ? WHERE id = ?').run(JSON.stringify([{ id: 'small', contextLength: 4000 }]), providerId);

    // 1. Rewrite prompt does not use {storySoFar}; overflowing 4000-2000=2000 tokens must warn of overflow without claiming storySoFar was trimmed.
    const rewrite = (await api<Prompt[]>('GET', '/api/prompts')).find((p) => p.type === 'text-replacement')!;
    const longSelection = 'The rain fell steadily on the cobblestones. '.repeat(250);
    const rNoStory = await api('POST', '/api/preview', {
      kind: 'rewrite',
      promptId: rewrite.id,
      novelId: novel.id,
      sceneId: lastScene,
      selection: longSelection,
      sceneText: longSelection,
      model: { providerId, modelId: 'small' },
      params: { max_tokens: 2000 },
    });
    expect(rNoStory.warnings.some((w: any) => /story so far keeps only/i.test(w.message))).toBe(false);
    expect(rNoStory.warnings.some((w: any) => w.level === 'warning' && /larger than the room/i.test(w.message))).toBe(true);

    // 2. Custom prompt referencing {storySoFar} twice must still fit within limit (4000 - 1000 = 3000).
    const rTwice = await api('POST', '/api/preview', {
      kind: 'preview',
      prompt: {
        type: 'scene-beat-completion',
        name: 'Double Story',
        messages: [{ type: 'user', text: 'A:\n{storySoFar}\n\nB:\n{storySoFar}', format: 'aic2' }],
        inputs: [],
      },
      novelId: novel.id,
      sceneId: lastScene,
      textBefore: '',
      textAfter: '',
      model: { providerId, modelId: 'small' },
      params: { max_tokens: 1000 },
    });
    expect(rTwice.tokens).toBeLessThanOrEqual(3000);
    expect(rTwice.warnings.some((w: any) => w.level === 'info' && /story so far keeps only/i.test(w.message))).toBe(true);
    expect(rTwice.warnings.some((w: any) => w.level === 'warning')).toBe(false);
  });
});
