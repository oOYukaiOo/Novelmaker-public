import { createContext, useContext } from 'react';
import { create } from 'zustand';
import type { Editor } from '@tiptap/core';
import { beatTexts, CODEX_CHANGE_NODE, docToPlainText, extractCodexChanges, frameNode, textToNodes, inlineMarkdown, type CodexChangeBlock, type PMDoc, type PMNode } from '@novelmaker/shared';
import { api, ApiError, wasDeletedHere } from '../lib/api';
import { keys, pendingSaves, queryClient, type Manuscript } from '../lib/queries';
import type { Outline, SceneMeta } from '@novelmaker/shared';
import { t, tn } from '../lib/i18n';
import { toast } from '../lib/store';

export interface SceneScope {
  novelId: string;
  sceneId: string;
}
export const SceneScopeContext = createContext<SceneScope | null>(null);
export function useSceneScope(): SceneScope {
  const s = useContext(SceneScopeContext);
  if (!s) throw new Error(t('SceneScope missing'));
  return s;
}

/** Zuletzt fokussierter Editor (für Werkzeugleiste und Panels). */
interface ActiveEditorState {
  editor: Editor | null;
  sceneId: string | null;
  novelId: string | null;
  set: (editor: Editor | null, sceneId: string | null, novelId: string | null) => void;
}
export const useActiveEditor = create<ActiveEditorState>((set) => ({
  editor: null,
  sceneId: null,
  novelId: null,
  set: (editor, sceneId, novelId) => set({ editor, sceneId, novelId }),
}));

// ---------------------------------------------------------------- Speichern

type SaveStatus = 'saved' | 'dirty' | 'saving' | 'error';
interface SaveState {
  status: Record<string, SaveStatus>;
  setStatus: (sceneId: string, s: SaveStatus) => void;
}
export const useSaveState = create<SaveState>((set) => ({
  status: {},
  setStatus: (sceneId, s) => set((st) => ({ status: { ...st.status, [sceneId]: s } })),
}));

export function patchManuscriptContent(novelId: string, sceneId: string, content: PMDoc) {
  queryClient.setQueryData<Manuscript>(keys.manuscript(novelId), (m) =>
    m && m.scenes[sceneId] ? { ...m, scenes: { ...m.scenes, [sceneId]: { ...m.scenes[sceneId], content } } } : m,
  );
}

function patchCaches(novelId: string, saved: SceneMeta, content: PMDoc) {
  const { conflict: _conflict, ...meta } = saved; // only an answer flag, not scene data
  queryClient.setQueryData<Outline>(keys.outline(novelId), (o) =>
    o
      ? {
          ...o,
          acts: o.acts.map((a) => ({
            ...a,
            chapters: a.chapters.map((c) => ({ ...c, scenes: c.scenes.map((s) => (s.id === meta.id ? { ...s, ...meta } : s)) })),
          })),
        }
      : o,
  );
  queryClient.setQueryData<Manuscript>(keys.manuscript(novelId), (m) =>
    m && m.scenes[meta.id] ? { ...m, scenes: { ...m.scenes, [meta.id]: { ...m.scenes[meta.id], content, updatedAt: meta.updatedAt, contentVersion: meta.contentVersion } } } : m,
  );
}

/** Editoren je Szene – damit Änderungen aus anderen Ansichten (Kodex) direkt im offenen Text landen */
const liveEditors = new Map<string, Editor>();
export function registerLiveEditor(sceneId: string, editor: Editor) {
  liveEditors.set(sceneId, editor);
  return () => {
    if (liveEditors.get(sceneId) === editor) liveEditors.delete(sceneId);
  };
}
export function getLiveEditor(sceneId: string): Editor | null {
  const ed = liveEditors.get(sceneId);
  return ed && !ed.isDestroyed ? ed : null;
}

/**
 * Speicherer geöffneter Editoren – und geschlossener, deren Änderungen noch nicht gespeichert werden konnten –,
 * damit Export, Kopieren, Sicherung und Beenden den neuesten Stand bekommen.
 */
const liveSavers = new Set<SceneSaver>();

/** This tab changed the scene's text on the server itself (e.g. split): its open saver continues from `version`. */
export function rebaseSaver(sceneId: string, version: number) {
  for (const s of liveSavers) s.rebase(sceneId, version);
}

/**
 * Der Server hat den Text der Szene ersetzt (Wiederherstellen, Beats aus dem Chat, Kodex-Zusammenführung): offene Editoren zeigen ihn
 * sofort, und das Manuskript im Zwischenspeicher bekommt ihn auch – sonst öffnet die Manuskript-Ansicht den alten Text mit alter Version.
 */
export async function replaceSceneContent(novelId: string, sceneId: string, doc: PMDoc, version?: number) {
  queryClient.setQueryData<Manuscript>(keys.manuscript(novelId), (m) =>
    m && m.scenes[sceneId] ? { ...m, scenes: { ...m.scenes, [sceneId]: { ...m.scenes[sceneId], content: doc, ...(version != null && { contentVersion: version }) } } } : m,
  );
  await Promise.all([...liveSavers].filter((s) => s.sceneId === sceneId).map((s) => s.replace(doc, version)));
}

/**
 * Für eine Änderung des Textes auf dem Server: erst alles speichern, dann für diese Szenen nichts mehr senden, bis `fn` fertig ist.
 * Sonst könnte eine während der Anfrage fällige Speicherung mit veralteter Version die Änderung des Servers überschreiben.
 */
export async function withSavesHeld<T>(sceneIds: string[], fn: () => Promise<T>): Promise<T> {
  await saveAllOrThrow();
  let release!: () => void;
  const hold = new Promise<void>((ok) => (release = ok));
  const held = [...liveSavers].filter((s) => sceneIds.includes(s.sceneId));
  for (const s of held) s.hold(hold);
  try {
    return await fn();
  } finally {
    release();
  }
}

/** Nach einer Änderung an vielen Szenen (Kodex-Zusammenführung): offene Szenen neu laden, das Manuskript beim nächsten Öffnen frisch holen. */
export async function refreshOpenScenes(novelId: string) {
  queryClient.removeQueries({ queryKey: keys.manuscript(novelId) });
  await Promise.allSettled(
    openSceneIds().map(async (id) => {
      const s = await api.get<{ content: PMDoc; contentVersion?: number }>(`/api/scenes/${id}`);
      await replaceSceneContent(novelId, id, s.content, s.contentVersion);
    }),
  );
}

/** Szenen, die in diesem Tab einen Speicherer haben (Editor offen oder noch ungespeichert). */
export function openSceneIds(): string[] {
  return [...new Set([...liveSavers].map((s) => s.sceneId))];
}

export function registerSaver(saver: SceneSaver) {
  saver.mounted = true;
  liveSavers.add(saver);
  listenForUnload();
  return () => saver.close();
}

/** Nicht alle Änderungen ließen sich speichern (Export, Kopieren, Teilen brechen dann ab). */
export class UnsavedChangesError extends Error {}

/** Alle offenen Änderungen sofort speichern und abwarten. Ergebnis: Zahl der Szenen, die nicht gespeichert werden konnten. */
export async function flushAllSaves(): Promise<number> {
  const results = await Promise.all([...liveSavers].map((s) => s.flush()));
  return results.filter((ok) => !ok).length;
}

/** Wie flushAllSaves, wirft aber, wenn etwas nicht gespeichert werden konnte – damit z. B. ein Export keinen alten Stand enthält. */
export async function saveAllOrThrow(): Promise<void> {
  const failed = await flushAllSaves();
  if (failed)
    throw new UnsavedChangesError(
      tn(failed, 'The latest changes in {n} scene couldn’t be saved — please try again in a moment.', 'The latest changes in {n} scenes couldn’t be saved — please try again in a moment.'),
    );
}

/** Seite wird geschlossen: offene Änderungen per keepalive-Fetch senden; nachfragen, wenn Speichern zuletzt fehlschlug. */
let unloadListening = false;
function listenForUnload() {
  if (unloadListening) return;
  unloadListening = true;
  window.addEventListener('beforeunload', (e) => {
    let failed = false;
    for (const s of liveSavers) if (s.flushOnUnload()) failed = true;
    if (failed) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
}

/** Speichern 0,8 s nach der letzten Eingabe – beim Durchschreiben aber spätestens alle 3 s. */
const SAVE_DELAY_MS = 800;
const SAVE_MAX_WAIT_MS = 3000;
/** Nach einem Fehler erneut versuchen, mit wachsendem Abstand */
const RETRY_MS = [2000, 5000, 10_000, 30_000];

/** Hooks for the several-tabs safety net; set once by the app (App.tsx), left empty in tests unless a test sets them. */
export const saveEvents: {
  /** The scene had changed in another tab; that text is now a snapshot under Versions. */
  onConflict?: (sceneId: string, novelId: string) => void;
  /** The scene was deleted in another tab or window; `content` holds the words typed here that could not be saved.
   *  Resolves once the user has decided (rescued the words or declined); until then "save everything" reports it as unsaved. */
  onGone?: (sceneId: string, novelId: string, content: PMDoc) => void | Promise<unknown>;
} = {};

export class SceneSaver {
  /** Editor ist eingeblendet (sonst bleibt der Speicherer nur, bis seine Änderungen gespeichert sind) */
  mounted = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retries = 0;
  private editor: Editor | null = null;
  /** Angezeigter Editor, auch vor der ersten Eingabe: nur zum Ersetzen des Textes, nicht zum Speichern (das normalisierte JSON kann vom geladenen abweichen) */
  private view: Editor | null = null;
  /** Inhalt beim Schließen – der Editor wird danach zerstört, gespeichert werden muss trotzdem */
  private detached: PMDoc | null = null;
  private lastSaved = '';
  /** deleted elsewhere: 'open' while the user decides what to do with the words, 'settled' after */
  private gone: false | 'open' | 'settled' = false;
  private dirtySince = 0;
  /** laufender Speichervorgang: immer nur einer je Szene, sonst könnte ein älterer Stand einen neueren überholen */
  private inFlight: Promise<boolean> | null = null;
  /** der Server ändert gerade den Text (withSavesHeld, auch mehrmals zugleich): bis alle fertig sind, nichts senden */
  private holds = new Set<Promise<void>>();

  constructor(
    readonly sceneId: string,
    private novelId: string,
    initial: PMDoc,
    /** content version the initial text has (server); sent with each save so a stale save can't silently replace newer text */
    private baseVersion?: number,
  ) {
    this.lastSaved = JSON.stringify(initial);
  }

  rebase(sceneId: string, version: number) {
    if (sceneId === this.sceneId) this.baseVersion = version;
  }

  attach(editor: Editor) {
    this.view = editor;
  }

  hold(until: Promise<void>) {
    this.holds.add(until);
    void until.then(() => this.holds.delete(until));
  }

  /**
   * Der Server hat den Text ersetzt: im offenen Editor sofort anzeigen (als Schritt im Rückgängig-Verlauf), ohne erneut zu speichern.
   * Was zwischen Anfrage und Ersetzen getippt wurde, wird ersetzt, lässt sich aber mit Strg+Z zurückholen.
   */
  async replace(doc: PMDoc, version?: number) {
    if (this.gone) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.dirtySince = 0;
    while (this.inFlight) await this.inFlight; // ein schon gesendeter Stand wird erst fertig gespeichert
    if (this.gone) return;
    // ein fehlgeschlagener Versuch hat vielleicht einen neuen Wiederholungs-Timer gesetzt: der Text ist jetzt ohnehin gespeichert
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.retries = 0;
    if (this.timer) clearTimeout(this.timer); // während des Wartens getippt: der Text wird ohnehin ersetzt
    this.timer = null;
    const ed = this.editor ?? this.view;
    if (ed && !ed.isDestroyed) ed.commands.setContent(doc, false);
    else this.detached = doc;
    this.lastSaved = JSON.stringify(doc);
    // nie zurück auf eine ältere Version (sonst meldet die nächste Speicherung einen falschen Konflikt)
    if (version != null && (this.baseVersion == null || version >= this.baseVersion)) this.baseVersion = version;
    useSaveState.getState().setStatus(this.sceneId, 'saved');
    this.release();
  }

  schedule(editor: Editor) {
    this.editor = editor;
    this.detached = null;
    useSaveState.getState().setStatus(this.sceneId, 'dirty');
    if (!this.dirtySince) this.dirtySince = Date.now();
    if (this.timer) clearTimeout(this.timer);
    const wait = Math.max(0, Math.min(SAVE_DELAY_MS, this.dirtySince + SAVE_MAX_WAIT_MS - Date.now()));
    this.timer = setTimeout(() => void this.flush(), wait);
  }

  private content(): PMDoc | null {
    const ed = this.editor;
    if (ed && !ed.isDestroyed) return ed.getJSON() as PMDoc;
    return this.detached;
  }

  /** Speichert den aktuellen Stand; true = gespeichert (oder nichts zu tun), false = fehlgeschlagen (wird wiederholt). */
  async flush(): Promise<boolean> {
    if (this.timer) clearTimeout(this.timer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.timer = this.retryTimer = null;
    this.dirtySince = 0;
    while (this.inFlight || this.holds.size) await (this.inFlight ?? Promise.all(this.holds));
    if (this.gone) {
      // deleted in another tab: nothing can be saved here any more. Status stays 'error' (closing the tab still warns);
      // once the user answered the rescue offer, it no longer blocks export/split/quit with an error that retrying can't fix.
      useSaveState.getState().setStatus(this.sceneId, 'error');
      this.release();
      return this.gone === 'settled';
    }
    // ab hier ohne Unterbrechung bis zum Senden: niemand sonst kann dazwischen speichern
    const content = this.content();
    const json = content ? JSON.stringify(content) : this.lastSaved;
    if (!content || json === this.lastSaved) {
      if (content) useSaveState.getState().setStatus(this.sceneId, 'saved');
      this.release();
      return true;
    }
    // Kodex-Änderungen im Text: nach dem Speichern den Verlauf neu laden
    const marker = `"${CODEX_CHANGE_NODE}"`;
    const changesTouched = json.includes(marker) || this.lastSaved.includes(marker);
    this.lastSaved = json;
    patchManuscriptContent(this.novelId, this.sceneId, content);
    useSaveState.getState().setStatus(this.sceneId, 'saving');
    const body = this.baseVersion != null ? { content, baseVersion: this.baseVersion } : { content };
    const p = api.patch<SceneMeta>(`/api/scenes/${this.sceneId}`, body).then(
      (meta) => {
        if (typeof meta.contentVersion === 'number') this.baseVersion = meta.contentVersion;
        if (meta.conflict) saveEvents.onConflict?.(this.sceneId, this.novelId);
        if (changesTouched) void queryClient.invalidateQueries({ queryKey: keys.codexTimeline(this.novelId) });
        patchCaches(this.novelId, meta, content);
        useSaveState.getState().setStatus(this.sceneId, 'saved');
        this.retries = 0;
        return true;
      },
      (e) => {
        if (e instanceof ApiError && e.status === 404) {
          if (wasDeletedHere(this.sceneId, this.novelId)) {
            // deleted in this tab: nothing more to save, don't retry
            useSaveState.getState().setStatus(this.sceneId, 'saved');
            return true;
          }
          // deleted in another tab/window while words were typed here: never claim "saved", keep the words, no retries
          this.gone = 'open';
          useSaveState.getState().setStatus(this.sceneId, 'error');
          void Promise.resolve(saveEvents.onGone?.(this.sceneId, this.novelId, content))
            .catch(() => undefined)
            .finally(() => (this.gone = 'settled'));
          return false;
        }
        this.lastSaved = '';
        useSaveState.getState().setStatus(this.sceneId, 'error');
        console.error(e);
        this.retryLater(e);
        return false;
      },
    );
    this.inFlight = p;
    pendingSaves.set(this.sceneId, p);
    const ok = await p;
    if (this.inFlight === p) this.inFlight = null;
    if (pendingSaves.get(this.sceneId) === p) pendingSaves.delete(this.sceneId);
    if (ok) this.release();
    return ok;
  }

  private retryLater(e: unknown) {
    if (this.retryTimer) return;
    if (this.retries === 0)
      toast.error(t('Couldn’t save the scene ({error}). Retrying automatically — please keep this page open until it says “Saved”.', { error: e instanceof Error ? e.message : String(e) }));
    const delay = RETRY_MS[Math.min(this.retries, RETRY_MS.length - 1)];
    this.retries++;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.flush();
    }, delay);
  }

  /** Geschlossener Editor ohne offene Änderungen: nicht länger mitführen. */
  private release() {
    if (!this.mounted && !this.timer && !this.retryTimer && !this.inFlight) liveSavers.delete(this);
  }

  /** Editor wird geschlossen: Inhalt sofort festhalten (der Editor wird gleich zerstört) und speichern. */
  close() {
    this.mounted = false;
    const ed = this.editor;
    if (ed && !ed.isDestroyed) this.detached = ed.getJSON() as PMDoc;
    this.editor = null;
    void this.flush();
  }

  /** Beim Schließen der Seite: synchron per keepalive-Fetch. true = zuletzt fehlgeschlagen (nachfragen). */
  flushOnUnload(): boolean {
    const failed = useSaveState.getState().status[this.sceneId] === 'error';
    const content = this.content();
    if (!content) return failed;
    const json = JSON.stringify(content);
    // läuft gerade ein Speichervorgang, bricht der Browser ihn beim Schließen womöglich ab – dann lieber doppelt senden
    if (json === this.lastSaved && !this.inFlight) return failed;
    this.lastSaved = json;
    patchManuscriptContent(this.novelId, this.sceneId, content);
    // mit Version, damit ein veralteter Tab den neueren Text eines anderen Tabs nicht still ersetzt (der landet als Snapshot)
    const body = this.baseVersion != null ? { content, baseVersion: this.baseVersion } : { content };
    void fetch(`/api/scenes/${this.sceneId}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), keepalive: true });
    return failed;
  }
}

// ---------------------------------------------------------------- Text rund um eine Position

export function textBeforePos(editor: Editor, pos: number): string {
  return docToPlainText(editor.state.doc.cut(0, pos).toJSON() as PMDoc);
}
export function textAfterPos(editor: Editor, pos: number): string {
  return docToPlainText(editor.state.doc.cut(pos).toJSON() as PMDoc);
}
/** Texte der Beats hinter einer Position (ohne ausgeblendete Rahmen). */
export function beatsAfterPos(editor: Editor, pos: number): string[] {
  return beatTexts((editor.state.doc.cut(pos).toJSON() as PMDoc).content);
}
/** Kodex-Änderungen vor einer Position (ohne Angabe: alle der Szene), auch ungespeicherte. */
export function codexChangesBefore(editor: Editor, pos?: number): CodexChangeBlock[] {
  const doc = pos == null ? editor.state.doc : editor.state.doc.cut(0, pos);
  return extractCodexChanges((doc.toJSON() as PMDoc).content);
}
export function fullText(editor: Editor): string {
  return docToPlainText(editor.getJSON() as PMDoc);
}

export async function snapshotBeforeAI(editor: Editor, sceneId: string, reason = t('Before accepting AI text')) {
  try {
    await api.post(`/api/scenes/${sceneId}/snapshots`, { reason, content: editor.getJSON() });
    queryClient.invalidateQueries({ queryKey: keys.snapshots(sceneId) });
  } catch (e) {
    console.error('Snapshot fehlgeschlagen', e);
  }
}

/** KI-Text an einer Position einfügen. Im laufenden Absatz wird der erste Teil angehängt. */
export function insertGeneratedAt(editor: Editor, pos: number, text: string) {
  const nodes = textToNodes(text);
  if (!nodes.length) return;
  const $pos = editor.state.doc.resolve(Math.min(pos, editor.state.doc.content.size));
  const parent = $pos.parent;
  if (parent.type.name === 'paragraph' && parent.textContent.trim() && nodes[0].type === 'paragraph') {
    const before = parent.textBetween(0, $pos.parentOffset);
    const first = nodes.shift()!;
    const needsSpace = before && !/\s$/.test(before);
    const inline: PMNode[] = needsSpace ? [{ type: 'text', text: ' ' }, ...(first.content ?? [])] : (first.content ?? []);
    let chain = editor.chain().insertContentAt(pos, inline);
    if (nodes.length) {
      // nach dem Einfügen: Ende des Absatzes neu bestimmen und restliche Absätze dahinter setzen
      chain = chain.command(({ tr }) => {
        const $p = tr.doc.resolve(tr.mapping.map(pos));
        const end = $p.after($p.depth);
        tr.insert(end, nodes.map((n) => editor.schema.nodeFromJSON(n)));
        return true;
      });
    }
    chain.run();
    return;
  }
  editor.chain().insertContentAt(pos, nodes).run();
}

/**
 * Generierten Text zwischenspeichern: als Rahmen (für die KI ausgeblendet) hinter dem Block, in dem `pos` liegt –
 * hinter bereits abgelegten Rahmen, damit die Varianten in Reihenfolge stehen. `title(n)` bekommt die Nummer der Variante.
 */
export function stashInFrame(editor: Editor, pos: number, text: string, title: (n: number) => string): boolean {
  if (editor.isDestroyed || !text.trim()) return false;
  const doc = editor.state.doc;
  const $pos = doc.resolve(Math.max(0, Math.min(pos, doc.content.size)));
  let at = $pos.depth >= 1 ? $pos.after(1) : $pos.pos;
  let n = 1;
  for (let next = doc.nodeAt(at); next?.type.name === 'frame'; next = doc.nodeAt(at)) {
    at += next.nodeSize;
    n++;
  }
  const frame = frameNode(text, title(n));
  return editor.chain().insertContentAt(at, frame, { updateSelection: false }).run();
}

export function splitParagraphsForInsert(text: string): PMNode[] {
  return textToNodes(text);
}

export { inlineMarkdown };
