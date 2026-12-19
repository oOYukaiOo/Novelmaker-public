// Speichern der Szenen im Browser: nie zwei Speichervorgänge je Szene gleichzeitig, nach Fehlern wiederholen,
// nach dem Schließen des Editors trotzdem den letzten Stand speichern. Läuft ohne Browser: Nur die Browser-Objekte,
// die die Module brauchen, werden nachgebildet; fetch antwortet erst, wenn der Test es sagt.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PMDoc } from '@novelmaker/shared';

vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined, removeItem: () => undefined });
vi.stubGlobal('window', { addEventListener: () => undefined, matchMedia: () => ({ matches: false }) });

let scope: typeof import('../src/editor/scope');

interface Call {
  url: string;
  method: string;
  body: { content: PMDoc; baseVersion?: number };
  respond: (status: number, extra?: Record<string, unknown>) => void;
}
let calls: Call[] = [];

const doc = (text: string): PMDoc => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
const textOf = (c: Call) => c.body.content.content[0].content![0].text;
const status = (sceneId: string) => scope.useSaveState.getState().status[sceneId];
/** Mikro-Aufgaben und fällige (gefälschte) Timer abarbeiten */
const settle = async () => {
  for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(1);
};

function fakeEditor(text: string) {
  return {
    isDestroyed: false,
    current: doc(text),
    getJSON() {
      return this.current;
    },
  };
}
const asEditor = (ed: ReturnType<typeof fakeEditor>) => ed as unknown as import('@tiptap/core').Editor;

beforeAll(async () => {
  scope = await import('../src/editor/scope');
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  calls = [];
  vi.stubGlobal('fetch', (url: string, init: RequestInit) =>
    new Promise<Response>((resolve) =>
      calls.push({
        url,
        method: String(init.method),
        body: init.body ? JSON.parse(String(init.body)) : {},
        respond: (code, extra = {}) =>
          resolve(
            new Response(JSON.stringify(code < 400 ? { id: url.split('/').pop(), updatedAt: '2026-12-10T00:00:00Z', ...extra } : { error: 'kaputt' }), {
              status: code,
              headers: { 'Content-Type': 'application/json' },
            }),
          ),
      }),
    ),
  );
});

afterEach(() => {
  vi.useRealTimers();
});

describe('SceneSaver', () => {
  it('speichert nacheinander: ein älterer Stand kann einen neueren nie überholen', async () => {
    const saver = new scope.SceneSaver('s1', 'n1', doc('Anfang'));
    const ed = fakeEditor('A');
    saver.schedule(asEditor(ed));
    const first = saver.flush();
    await settle();
    expect(calls).toHaveLength(1);

    ed.current = doc('B');
    saver.schedule(asEditor(ed));
    const second = saver.flush();
    await settle();
    expect(calls).toHaveLength(1); // wartet, bis der erste fertig ist

    calls[0].respond(200);
    await settle();
    expect(calls).toHaveLength(2);
    expect(textOf(calls[1])).toBe('B');
    calls[1].respond(200);
    expect(await first).toBe(true);
    expect(await second).toBe(true);
    expect(status('s1')).toBe('saved');
  });

  it('nach einem Fehler: Export & Co. brechen ab, gespeichert wird automatisch erneut', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined); // erwarteter Fehler
    const saver = new scope.SceneSaver('s2', 'n1', doc('Anfang'));
    const unregister = scope.registerSaver(saver);
    const ed = fakeEditor('Neu');
    saver.schedule(asEditor(ed));
    const all = scope.saveAllOrThrow();
    await settle();
    calls[0].respond(500);
    await expect(all).rejects.toBeInstanceOf(scope.UnsavedChangesError);
    expect(status('s2')).toBe('error');

    await vi.advanceTimersByTimeAsync(2000);
    expect(calls).toHaveLength(2);
    expect(textOf(calls[1])).toBe('Neu');
    calls[1].respond(200);
    await settle();
    expect(status('s2')).toBe('saved');
    expect(await scope.flushAllSaves()).toBe(0);
    unregister();
  });

  it('Editor wird geschlossen, während noch gespeichert wird: der letzte Stand geht trotzdem raus', async () => {
    const saver = new scope.SceneSaver('s3', 'n1', doc('Anfang'));
    const unregister = scope.registerSaver(saver);
    const ed = fakeEditor('Erster');
    saver.schedule(asEditor(ed));
    void saver.flush();
    await settle();
    ed.current = doc('Letzter');
    saver.schedule(asEditor(ed));
    unregister(); // Editor schließt …
    ed.isDestroyed = true; // … und TipTap zerstört ihn gleich danach
    calls[0].respond(200);
    await settle();
    expect(calls).toHaveLength(2);
    expect(textOf(calls[1])).toBe('Letzter');
    calls[1].respond(200);
    await settle();
    // nichts mehr offen: der Speicherer ist nicht mehr dabei
    expect(await scope.flushAllSaves()).toBe(0);
    expect(calls).toHaveLength(2);
  });

  it('Szene in diesem Tab gelöscht (404): nichts mehr zu speichern, keine Wiederholung', async () => {
    const { api } = await import('../src/lib/api');
    const del = api.del('/api/scenes/s4');
    await settle();
    calls[0].respond(200);
    await del;
    calls = [];
    const saver = new scope.SceneSaver('s4', 'n1', doc('Anfang'));
    saver.schedule(asEditor(fakeEditor('Weg')));
    const done = saver.flush();
    await settle();
    calls[0].respond(404);
    expect(await done).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toHaveLength(1);
  });

  it('several tabs: sends the version it is based on and follows the version the server returns', async () => {
    const saver = new scope.SceneSaver('s5', 'n1', doc('Anfang'), 7);
    const ed = fakeEditor('A');
    saver.schedule(asEditor(ed));
    const first = saver.flush();
    await settle();
    expect(calls[0].body.baseVersion).toBe(7);
    calls[0].respond(200, { contentVersion: 8 });
    await first;
    ed.current = doc('B');
    saver.schedule(asEditor(ed));
    const second = saver.flush();
    await settle();
    expect(calls[1].body.baseVersion).toBe(8);
    calls[1].respond(200, { contentVersion: 9 });
    expect(await second).toBe(true);
  });

  it('Tab wird geschlossen: auch der letzte Speichervorgang nennt die Version, auf der er beruht', async () => {
    const saver = new scope.SceneSaver('s9', 'n1', doc('Anfang'), 4);
    saver.schedule(asEditor(fakeEditor('Zuletzt getippt')));
    saver.flushOnUnload();
    expect(calls).toHaveLength(1);
    expect(textOf(calls[0])).toBe('Zuletzt getippt');
    expect(calls[0].body.baseVersion).toBe(4);
  });

  it('several tabs: a conflict answer is reported (the other text is under Versions)', async () => {
    const seen: string[] = [];
    scope.saveEvents.onConflict = (sceneId) => seen.push(sceneId);
    const saver = new scope.SceneSaver('s6', 'n1', doc('Anfang'), 3);
    saver.schedule(asEditor(fakeEditor('Mine')));
    const done = saver.flush();
    await settle();
    calls[0].respond(200, { contentVersion: 5, conflict: true });
    expect(await done).toBe(true);
    expect(seen).toEqual(['s6']);
    scope.saveEvents.onConflict = undefined;
  });

  it('several tabs (MT2): scene deleted elsewhere: not "saved", words kept and offered, no endless retry', async () => {
    const gone: { sceneId: string; text: string }[] = [];
    scope.saveEvents.onGone = (sceneId, _novelId, content) => gone.push({ sceneId, text: content.content[0].content![0].text! });
    const saver = new scope.SceneSaver('s7', 'n1', doc('Anfang'), 1);
    saver.schedule(asEditor(fakeEditor('Words typed elsewhere')));
    const done = saver.flush();
    await settle();
    calls[0].respond(404);
    expect(await done).toBe(false);
    expect(status('s7')).toBe('error');
    expect(gone).toEqual([{ sceneId: 's7', text: 'Words typed elsewhere' }]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toHaveLength(1);
    scope.saveEvents.onGone = undefined;
  });

  it('several tabs (MT2): once the user answered the rescue offer, the deleted scene no longer blocks "save everything" (export, quit)', async () => {
    let answer!: () => void;
    scope.saveEvents.onGone = () => new Promise<void>((ok) => (answer = ok));
    const saver = new scope.SceneSaver('s9', 'n1', doc('Anfang'), 1);
    scope.registerSaver(saver);
    saver.schedule(asEditor(fakeEditor('Words typed elsewhere')));
    const first = saver.flush();
    await settle();
    calls[0].respond(404);
    expect(await first).toBe(false);
    expect(await scope.flushAllSaves()).toBe(1); // dialog still open: not settled yet
    answer();
    await settle();
    expect(await scope.flushAllSaves()).toBe(0);
    expect(status('s9')).toBe('error'); // closing the tab still warns: the words were never stored
    expect(calls).toHaveLength(1);
    scope.saveEvents.onGone = undefined;
  });

  it('several tabs: after a change made by this tab on the server (split), the saver follows the new version', async () => {
    const saver = new scope.SceneSaver('s8', 'n1', doc('Anfang'), 2);
    scope.registerSaver(saver);
    scope.rebaseSaver('s8', 3);
    saver.schedule(asEditor(fakeEditor('Kürzer')));
    const done = saver.flush();
    await settle();
    expect(calls[0].body.baseVersion).toBe(3);
    calls[0].respond(200, { contentVersion: 4 });
    await done;
  });

  // keep last: it starts the 30-second "a container was deleted here" window
  it('several tabs: deletes made in this tab are recognised, also with a query (series with its volumes), not sub-resources', async () => {
    const { api, wasDeletedHere } = await import('../src/lib/api');
    const del = async (url: string) => { const p = api.del(url); await settle(); calls[calls.length - 1].respond(200); await p; };
    await del('/api/novels/n5/cover');
    expect(wasDeletedHere('sx', 'n5')).toBe(false);
    await del('/api/series/se1?volumes=delete');
    expect(wasDeletedHere('sx', 'ny')).toBe(true);
  });
});

