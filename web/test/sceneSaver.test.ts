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
  const ed = {
    isDestroyed: false,
    current: doc(text),
    /** Rückgängig-Verlauf: setContent legt den alten Stand dort ab, wie TipTaps History */
    undoStack: [] as PMDoc[],
    getJSON() {
      return this.current;
    },
    commands: {
      setContent(next: PMDoc, emitUpdate?: boolean) {
        ed.undoStack.push(ed.current);
        ed.current = next;
        return emitUpdate === false || true;
      },
    },
    undo() {
      const prev = ed.undoStack.pop();
      if (prev) ed.current = prev;
    },
  };
  return ed;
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

  it('Wiederherstellen: eine wartende Speicherung geht nie mit dem alten Text raus', async () => {
    const saver = new scope.SceneSaver('r1', 'n1', doc('Anfang'), 4);
    scope.registerSaver(saver);
    const ed = fakeEditor('Getippt');
    saver.schedule(asEditor(ed));
    await saver.replace(doc('Wiederhergestellt'), 5);
    expect(ed.current).toEqual(doc('Wiederhergestellt'));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toHaveLength(0);
    expect(status('r1')).toBe('saved');
    expect(await scope.flushAllSaves()).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it('Wiederherstellen: eine schon gesendete Speicherung wird fertig, danach gilt der neue Text', async () => {
    const saver = new scope.SceneSaver('r2', 'n1', doc('Anfang'), 1);
    scope.registerSaver(saver);
    const ed = fakeEditor('Alt');
    saver.schedule(asEditor(ed));
    void saver.flush();
    await settle();
    expect(calls).toHaveLength(1);
    let done = false;
    const replaced = saver.replace(doc('Neu'), 9).then(() => (done = true));
    await settle();
    expect(done).toBe(false);
    expect(ed.current).toEqual(doc('Alt')); // noch nicht ersetzt
    calls[0].respond(200, { contentVersion: 2 });
    await replaced;
    expect(ed.current).toEqual(doc('Neu'));
    expect(status('r2')).toBe('saved');
    expect(await scope.flushAllSaves()).toBe(0);
    expect(calls).toHaveLength(1);
  });

  it('Wiederherstellen: die nächste Änderung baut auf der wiederhergestellten Version auf (kein falscher Konflikt)', async () => {
    const saver = new scope.SceneSaver('r3', 'n1', doc('Anfang'), 2);
    const ed = fakeEditor('Anfang');
    await saver.replace(doc('Zurück'), 7);
    ed.current = doc('Zurück plus');
    saver.schedule(asEditor(ed));
    const done = saver.flush();
    await settle();
    expect(calls[0].body.baseVersion).toBe(7);
    calls[0].respond(200, { contentVersion: 8 });
    await done;
  });

  it('Wiederherstellen: während der Anfrage Getipptes wird ersetzt, Strg+Z holt es zurück', async () => {
    const saver = new scope.SceneSaver('r4', 'n1', doc('Anfang'), 1);
    scope.registerSaver(saver);
    const ed = fakeEditor('Anfang');
    saver.schedule(asEditor(ed)); // editor is registered with the saver
    await saver.flush(); // clean: nothing to send
    ed.current = doc('Anfang, getippt während der Anfrage');
    saver.schedule(asEditor(ed));
    await saver.replace(doc('Wiederhergestellt'), 3);
    expect(ed.current).toEqual(doc('Wiederhergestellt'));
    ed.undo();
    expect(ed.current).toEqual(doc('Anfang, getippt während der Anfrage'));
    // Rückgängig ist eine Änderung: sie wird auf Basis der wiederhergestellten Version gespeichert (kein falscher Konflikt)
    saver.schedule(asEditor(ed));
    const f = saver.flush();
    await settle();
    expect(calls[0].body.baseVersion).toBe(3);
    calls[0].respond(200, { contentVersion: 4 });
    expect(await f).toBe(true);
  });

  it('Wiederherstellen: ein Speicherer, dessen Szene gelöscht ist, tut nichts', async () => {
    const saver = new scope.SceneSaver('r5', 'n1', doc('Anfang'), 1);
    scope.registerSaver(saver);
    const ed = fakeEditor('Words');
    saver.schedule(asEditor(ed));
    const first = saver.flush();
    await settle();
    calls[0].respond(404);
    await first;
    await saver.replace(doc('Neu'), 5);
    expect(ed.current).toEqual(doc('Words'));
    expect(ed.undoStack).toHaveLength(0);
  });

  it('Wiederherstellen: alle Speicherer der Szene (Schreiben und Manuskript) werden ersetzt, andere nicht', async () => {
    const a = new scope.SceneSaver('r6', 'n1', doc('Anfang'), 1);
    const b = new scope.SceneSaver('r6', 'n1', doc('Anfang'), 1);
    const other = new scope.SceneSaver('r7', 'n1', doc('Anfang'), 1);
    for (const s of [a, b, other]) scope.registerSaver(s);
    const edA = fakeEditor('A');
    const edB = fakeEditor('B');
    const edO = fakeEditor('O');
    // nur eingeblendet, noch nichts getippt (so wie beim Öffnen): ersetzt wird trotzdem
    a.attach(asEditor(edA));
    b.attach(asEditor(edB));
    other.attach(asEditor(edO));
    expect(scope.openSceneIds()).toEqual(expect.arrayContaining(['r6', 'r7']));
    await scope.replaceSceneContent('n1', 'r6', doc('Neu'), 4);
    expect(edA.current).toEqual(doc('Neu'));
    expect(edB.current).toEqual(doc('Neu'));
    expect(edO.current).toEqual(doc('O'));
  });

  it('Wiederherstellen: während der Anfrage wird nichts gespeichert, auch nicht nach 800 ms – „Gespeichert“ stimmt danach', async () => {
    const saver = new scope.SceneSaver('h1', 'n1', doc('Anfang'), 1);
    scope.registerSaver(saver);
    const ed = fakeEditor('Anfang');
    saver.attach(asEditor(ed));
    let answer!: () => void;
    const done = scope.withSavesHeld(['h1'], async () => {
      await new Promise<void>((ok) => (answer = ok)); // Anfrage an den Server läuft
      await scope.replaceSceneContent('n1', 'h1', doc('Wiederhergestellt'), 2);
    });
    await settle();
    ed.current = doc('Anfang, getippt');
    saver.schedule(asEditor(ed));
    await vi.advanceTimersByTimeAsync(800);
    expect(calls).toHaveLength(0); // kein Speichern mit veralteter Version
    answer();
    await done;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toHaveLength(0);
    expect(ed.current).toEqual(doc('Wiederhergestellt'));
    expect(status('h1')).toBe('saved');
    ed.undo();
    expect(ed.current).toEqual(doc('Anfang, getippt'));
    saver.schedule(asEditor(ed));
    const f = saver.flush();
    await settle();
    expect(calls[0].body.baseVersion).toBe(2);
    calls[0].respond(200, { contentVersion: 3 });
    expect(await f).toBe(true);
  });

  it('Wiederherstellen: schlägt die Anfrage fehl, wird danach wieder normal gespeichert', async () => {
    const saver = new scope.SceneSaver('h2', 'n1', doc('Anfang'), 1);
    scope.registerSaver(saver);
    const ed = fakeEditor('Anfang');
    await expect(scope.withSavesHeld(['h2'], async () => { throw new Error('kaputt'); })).rejects.toThrow('kaputt');
    ed.current = doc('Weiter');
    saver.schedule(asEditor(ed));
    await vi.advanceTimersByTimeAsync(800);
    expect(calls).toHaveLength(1);
    expect(calls[0].body.baseVersion).toBe(1);
    calls[0].respond(200, { contentVersion: 2 });
    await settle();
    expect(status('h2')).toBe('saved');
  });

  it('Wiederherstellen: das Manuskript im Zwischenspeicher bekommt den neuen Text und die Version, auch ohne offenen Editor', async () => {
    const { queryClient, keys } = await import('../src/lib/queries');
    queryClient.setQueryData(keys.manuscript('n2'), { outline: {}, scenes: { m1: { content: doc('Alt'), contentVersion: 1, updatedAt: '' } } });
    await scope.replaceSceneContent('n2', 'm1', doc('Neu'), 4);
    const m = queryClient.getQueryData<{ scenes: Record<string, { content: PMDoc; contentVersion: number }> }>(keys.manuscript('n2'))!;
    expect(m.scenes.m1.content).toEqual(doc('Neu'));
    expect(m.scenes.m1.contentVersion).toBe(4);
  });

  it('Kodex zusammengeführt: offene Szenen neu laden, Manuskript verwerfen; ein Fehler bei einer Szene bricht nicht ab', async () => {
    const { queryClient, keys } = await import('../src/lib/queries');
    queryClient.setQueryData(keys.manuscript('n3'), { outline: {}, scenes: {} });
    const a = new scope.SceneSaver('k1', 'n3', doc('alte-id'), 1);
    const b = new scope.SceneSaver('k2', 'n3', doc('Anfang'), 1);
    scope.registerSaver(a);
    scope.registerSaver(b);
    const edA = fakeEditor('alte-id');
    a.attach(asEditor(edA));
    const done = scope.refreshOpenScenes('n3');
    await settle();
    const getA = calls.find((c) => c.url.endsWith('/k1'))!;
    const getB = calls.find((c) => c.url.endsWith('/k2'))!;
    expect(getA.method).toBe('GET');
    getA.respond(200, { content: doc('neue-id'), contentVersion: 2 });
    getB.respond(404);
    for (const c of calls) if (c !== getA && c !== getB) c.respond(404); // Szenen früherer Tests sind noch offen
    await expect(done).resolves.toBeUndefined();
    expect(edA.current).toEqual(doc('neue-id'));
    expect(queryClient.getQueryData(keys.manuscript('n3'))).toBeUndefined();
  });

  it('Belastung: drei Szenen offen, die mittlere wird wiederhergestellt, während in der ersten getippt wird – nur die mittlere ändert sich', async () => {
    const savers = ['x1', 'x2', 'x3'].map((id) => new scope.SceneSaver(id, 'n4', doc('Anfang'), 1));
    const eds = ['x1', 'x2', 'x3'].map(() => fakeEditor('Anfang'));
    savers.forEach((s, i) => (scope.registerSaver(s), s.attach(asEditor(eds[i]))));
    let answer!: () => void;
    const done = scope.withSavesHeld(['x2'], async () => {
      await new Promise<void>((ok) => (answer = ok));
      await scope.replaceSceneContent('n4', 'x2', doc('Wiederhergestellt'), 2);
    });
    await settle();
    eds[0].current = doc('Anfang und mehr');
    savers[0].schedule(asEditor(eds[0]));
    await vi.advanceTimersByTimeAsync(800);
    expect(calls.map((c) => c.url)).toEqual(['/api/scenes/x1']); // die erste Szene speichert weiter
    calls[0].respond(200, { contentVersion: 2 });
    answer();
    await done;
    expect(eds.map((e) => e.current)).toEqual([doc('Anfang und mehr'), doc('Wiederhergestellt'), doc('Anfang')]);
    expect(calls).toHaveLength(1);
  });

  it('Belastung: 20 Wiederherstellungen zugleich (Doppelklick & Co.), dazwischen getippt – nichts Veraltetes geht raus, die Version steigt nur', async () => {
    const saver = new scope.SceneSaver('z1', 'n5', doc('Anfang'), 1);
    scope.registerSaver(saver);
    const ed = fakeEditor('Anfang');
    saver.attach(asEditor(ed));
    const answers: (() => void)[] = [];
    const all = Array.from({ length: 20 }, (_, i) =>
      scope.withSavesHeld(['z1'], async () => {
        await new Promise<void>((ok) => answers.push(ok));
        await scope.replaceSceneContent('n5', 'z1', doc(`Version ${i + 2}`), i + 2);
      }),
    );
    await settle();
    for (let round = 0; answers.length || round < 25; round++) {
      ed.current = doc(`getippt ${round}`);
      saver.schedule(asEditor(ed));
      await vi.advanceTimersByTimeAsync(900);
      expect(calls).toHaveLength(0); // solange eine Wiederherstellung läuft, wird nichts gesendet
      // in gemischter Reihenfolge beantworten
      const next = answers.splice(round % 2 ? answers.length - 1 : 0, 1)[0];
      next?.();
      await settle();
      if (!answers.length && round > 2) break;
    }
    await Promise.all(all);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toHaveLength(0);
    expect(await scope.flushAllSaves()).toBe(0);
    ed.current = doc('danach');
    saver.schedule(asEditor(ed));
    await vi.advanceTimersByTimeAsync(800);
    expect(calls[0].body.baseVersion).toBe(21); // die höchste, nie eine ältere
    calls[0].respond(200, { contentVersion: 22 });
    await settle();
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

