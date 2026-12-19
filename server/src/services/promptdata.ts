import {
  collectPromptInputs,
  defaultInputValue,
  effectiveCodex,
  getLang,
  resolveCodexAt,
  codexHistoryAt,
  changeTargets,
  CODEX_AS_OF_END,
  codexSceneFromContext,
  type CodexChangeBlock,
  type CodexPosition,
  LENGTH_OPTION_NAMES,
  t,
  WORDS_OPTION_NAMES,
  wordsFactor,
  type ModelRef,
  type Lang,
  EDITOR_TYPES,
  REFERENCE_INPUT_KINDS,
  renderPrompt,
  type ChatMessageData,
  type CodexEntry,
  type CodexTimeline,
  type GenerateRequest,
  type InputValues,
  type Novel,
  type Prompt,
  type PromptActData,
  type PromptComponentData,
  type PromptData,
  type RefValue,
  type RenderablePrompt,
  type RenderResult,
  type Series,
  type Snippet,
} from '@novelmaker/shared';
import { HttpError, parseJson, type DB } from '../db';
import { listCodexForNovel, listSnippets } from '../repo/codex';
import { loadCodexTimeline } from './codexChanges';
import { collectionParams } from '../repo/llm';
import { getNovel, getSeries } from '../repo/novels';
import { getPrompt, listComponents } from '../repo/prompts';

type Row = Record<string, any>;

export function loadActs(db: DB, novelId: string): PromptActData[] {
  const acts = db.prepare('SELECT id, title, summary FROM acts WHERE novel_id = ? ORDER BY sort_order, rowid').all(novelId) as Row[];
  const chapters = db
    .prepare('SELECT c.id, c.act_id, c.title, c.summary FROM chapters c JOIN acts a ON a.id = c.act_id WHERE a.novel_id = ? ORDER BY c.sort_order, c.rowid')
    .all(novelId) as Row[];
  const scenes = db
    .prepare(
      `SELECT s.id, s.chapter_id, s.title, s.summary, s.text, s.pov_character_id, s.pov_type, s.labels, s.hide_from_ai
       FROM scenes s JOIN chapters c ON c.id = s.chapter_id JOIN acts a ON a.id = c.act_id
       WHERE a.novel_id = ? ORDER BY s.sort_order, s.rowid`,
    )
    .all(novelId) as Row[];
  return acts.map((a) => ({
    id: a.id,
    title: a.title,
    summary: a.summary,
    chapters: chapters
      .filter((c) => c.act_id === a.id)
      .map((c) => ({
        id: c.id,
        title: c.title,
        summary: c.summary,
        scenes: scenes
          .filter((s) => s.chapter_id === c.id)
          .map((s) => ({
            id: s.id,
            title: s.title,
            summary: s.summary,
            text: s.text,
            povCharacterId: s.pov_character_id ?? null,
            povType: s.pov_type ?? null,
            labels: parseJson(s.labels, []),
            hideFromAI: !!s.hide_from_ai,
          })),
      })),
  }));
}

export interface BuildDataInput {
  novelId: string;
  sceneId?: string | null;
  chapterId?: string | null;
  message?: string;
  textBefore?: string | null;
  textAfter?: string | null;
  beatsAfter?: string[];
  selection?: string;
  sceneText?: string;
  inputs?: InputValues;
  pinnedCodexIds?: string[];
  /** Kodex-Änderungen der aktuellen Szene vor dem Cursor; ohne = alle der Szene */
  codexChanges?: CodexChangeBlock[] | null;
  /** Ohne Szene (Chat): Stand am Ende dieser Szene bzw. CODEX_AS_OF_END; ohne = automatisch nach dem Kontext */
  codexAsOfSceneId?: string | null;
  /** Kontextauswahl des Chats (nur für den automatischen Kodex-Stand) */
  context?: RefValue[];
  chat?: { history: ChatMessageData[]; message: string };
  /** Token limit for storySoFar when fitting into the context window (services/budget.ts) */
  storySoFarMaxTokens?: number;
}

/**
 * Stand des Kodex: Cursor bzw. Ende der Szene, Ende des Kapitels; im Chat der gewählte Stand oder
 * automatisch nach der letzten Szene im Kontext; sonst Ende (alle Änderungen).
 */
function codexPosition(inp: BuildDataInput, acts: PromptActData[]): CodexPosition {
  if (inp.sceneId) {
    // vom Browser: nur das Nötige übernehmen
    const blocks = Array.isArray(inp.codexChanges)
      ? inp.codexChanges.map((b) => ({ id: String(b?.id ?? ''), text: typeof b?.text === 'string' ? b.text : '', targets: changeTargets(b?.targets), excluded: [] }))
      : null;
    return { sceneId: inp.sceneId, blocks };
  }
  if (inp.chapterId) {
    const ch = acts.flatMap((a) => a.chapters).find((c) => c.id === inp.chapterId);
    const last = ch?.scenes[ch.scenes.length - 1];
    if (last) return { sceneId: last.id };
  }
  if (inp.codexAsOfSceneId === CODEX_AS_OF_END) return {};
  // gewählte Szene gibt es nicht mehr (z. B. in einer alten Datenbank gelöscht): automatisch statt still „Ende des Romans“
  const chosen = inp.codexAsOfSceneId && acts.some((a) => a.chapters.some((c) => c.scenes.some((s) => s.id === inp.codexAsOfSceneId))) ? inp.codexAsOfSceneId : null;
  const sceneId = chosen || codexSceneFromContext(acts, inp.context);
  return sceneId ? { sceneId, narrative: true } : {};
}

/**
 * Was jeder Prompt eines Romans braucht, unabhängig von der Stelle: Roman, Kodex, Szenen, Kodex-Verlauf, Snippets.
 * Für viele Prompts hintereinander (Schätzung der Zusammenfassungen) einmal laden und an prepareRender weitergeben –
 * sonst liest jeder Render den ganzen Roman (samt früherer Bände) neu. Wird beim Rendern nicht verändert.
 */
export interface NovelPromptBase {
  novelId: string;
  /** POV-Figur schon auf die Band-Fassung umgeleitet */
  novel: Novel;
  series: Series | null;
  /** Band-Fassungen ersetzen gleichnamige Serien-Einträge (Stand ohne Kodex-Änderungen) */
  codex: CodexEntry[];
  /** Serien-ID → Band-Fassung */
  redirect: Map<string, string>;
  /** POV-Figuren schon auf Band-Fassungen umgeleitet */
  acts: PromptActData[];
  timeline: CodexTimeline;
  snippets: Snippet[];
}

const redirector = (redirect: Map<string, string>) => (id: string | null | undefined) => (id ? (redirect.get(id) ?? id) : (id ?? null));

export function loadNovelPromptBase(db: DB, novelId: string): NovelPromptBase {
  const novel = getNovel(db, novelId);
  const series = novel.seriesId ? getSeries(db, novel.seriesId) : null;
  // Band-Fassungen ersetzen gleichnamige Serien-Einträge; Verweise auf diese zeigen dann auf die Band-Fassung
  const { entries: codex, redirect } = effectiveCodex(listCodexForNovel(db, novel.id));
  const r = redirector(redirect);
  let acts = loadActs(db, novel.id);
  if (redirect.size)
    acts = acts.map((a) => ({ ...a, chapters: a.chapters.map((c) => ({ ...c, scenes: c.scenes.map((sc) => ({ ...sc, povCharacterId: r(sc.povCharacterId) })) })) }));
  return {
    novelId: novel.id,
    novel: redirect.size ? { ...novel, povCharacterId: r(novel.povCharacterId) } : novel,
    series,
    codex,
    redirect,
    acts,
    timeline: loadCodexTimeline(db, novel.id),
    snippets: listSnippets(db, novel.id),
  };
}

/** Szenentext aus dem Editor (ungespeichert) statt des gespeicherten – als Kopie, `acts` bleibt unverändert. */
function withSceneText(acts: PromptActData[], sceneId: string, text: string): PromptActData[] {
  return acts.map((a) => ({
    ...a,
    chapters: a.chapters.map((c) => (c.scenes.some((s) => s.id === sceneId) ? { ...c, scenes: c.scenes.map((s) => (s.id === sceneId ? { ...s, text } : s)) } : c)),
  }));
}

export function buildPromptData(db: DB, inp: BuildDataInput, components?: PromptComponentData[], base?: NovelPromptBase): PromptData {
  const b = base && base.novelId === inp.novelId ? base : loadNovelPromptBase(db, inp.novelId);
  const { redirect, timeline } = b;
  const r = redirector(redirect);
  const acts = inp.sceneId && inp.sceneText != null ? withSceneText(b.acts, inp.sceneId, inp.sceneText) : b.acts;
  // Kodex im Stand an dieser Stelle der Geschichte (Kodex-Änderungen im Text)
  const position = codexPosition(inp, acts);
  const resolved = resolveCodexAt(b.codex, timeline, position, redirect);
  const codex = resolved.entries;
  let inputs = inp.inputs ?? {};
  if (redirect.size) {
    inputs = Object.fromEntries(
      Object.entries(inputs).map(([k, v]) => [k, Array.isArray(v) ? v.map((ref) => (ref.type === 'codex' && ref.id ? { ...ref, id: r(ref.id)! } : ref)) : v]),
    );
  }
  return {
    novel: b.novel,
    series: b.series,
    acts,
    codex,
    snippets: b.snippets,
    components: components ?? listComponents(db),
    currentSceneId: inp.sceneId ?? null,
    currentChapterId: inp.chapterId ?? null,
    message: inp.message ?? '',
    textBefore: inp.textBefore ?? null,
    textAfter: inp.textAfter ?? null,
    beatsAfter: (inp.beatsAfter ?? []).filter((b): b is string => typeof b === 'string' && !!b.trim()),
    selection: inp.selection ?? '',
    inputs,
    pinnedCodexIds: (inp.pinnedCodexIds ?? []).map((id) => r(id)!),
    codexChangeCounts: resolved.applied,
    codexHistory: codexHistoryAt(timeline, position, redirect),
    chat: inp.chat,
    storySoFarMaxTokens: inp.storySoFarMaxTokens,
  };
}

/** Prompt für eine Generierung; lang = Sprache der benutzten Fassung (dazu passen die Komponenten). */
export function resolvePrompt(db: DB, req: Pick<GenerateRequest, 'promptId' | 'prompt' | 'lang'>): RenderablePrompt & { id: string | null; name: string; lang: Lang } {
  const lang = req.lang ?? getLang();
  if (req.prompt) return { ...req.prompt, id: req.promptId ?? null, name: req.prompt.name ?? t('Preview'), lang };
  if (!req.promptId) throw new HttpError(400, t('No prompt selected.'));
  const p: Prompt = getPrompt(db, req.promptId, lang);
  return { type: p.type, name: p.name, messages: p.messages, inputs: p.inputs, id: p.id, lang: p.lang };
}

/** Kontextauswahl (Chat) in das erste passende Eingabefeld (addToContext, Mehrfachauswahl) legen. */
export function applyContext(prompt: RenderablePrompt, components: PromptComponentData[], inputs: InputValues, context: RefValue[] | undefined): { inputs: InputValues; used: boolean } {
  if (!context?.length) return { inputs, used: true };
  const defs = collectPromptInputs(prompt, components);
  const target =
    defs.find((d) => d.addToContext && d.mode === 'multiple' && d.types.some((t) => REFERENCE_INPUT_KINDS.includes(t))) ??
    defs.find((d) => d.mode === 'multiple' && d.types.some((t) => REFERENCE_INPUT_KINDS.includes(t)));
  if (!target) return { inputs, used: false };
  const existing = Array.isArray(inputs[target.name]) ? (inputs[target.name] as RefValue[]) : [];
  return { inputs: { ...inputs, [target.name]: [...existing, ...context] }, used: true };
}

/** Zahl aus einem Eingabefeld (z. B. „Wörter“/„Words“); mehrere Namen = Alternativen. */
export function inputNumber(prompt: RenderablePrompt, components: PromptComponentData[], inputs: InputValues, names: string | string[]): number | null {
  const keys = (Array.isArray(names) ? names : [names]).map((n) => n.toLowerCase());
  for (const [k, v] of Object.entries(inputs)) {
    if (keys.includes(k.toLowerCase()) && typeof v === 'string' && v.trim()) {
      const n = parseInt(v, 10);
      return Number.isFinite(n) ? n : null;
    }
  }
  const def = collectPromptInputs(prompt, components).find((d) => keys.includes(d.name.toLowerCase()));
  const d = def ? defaultInputValue(def) : undefined;
  const n = d ? parseInt(d, 10) : NaN;
  return Number.isFinite(n) ? n : null;
}

/** Wortzahl-Faktor des Modells (Modellsammlung, vom Aufruf überschreibbar); 1 ohne Modell. */
function modelWordsFactor(db: DB, model: ModelRef | undefined, override: Record<string, unknown> | undefined): number {
  if (!model?.providerId || !model.modelId) return wordsFactor(override);
  return wordsFactor({ ...collectionParams(db, model.providerId, model.modelId), ...(override ?? {}) });
}

/**
 * Wortzahl-Eingaben („Wörter“, „Länge“) für den Prompt-Text mit dem Faktor des Modells umrechnen.
 * Nur reine Zahlen; Text wie „300–400“ bleibt unverändert.
 */
function scaleWordInputs(
  prompt: RenderablePrompt,
  components: PromptComponentData[],
  inputs: InputValues,
  factor: number,
): { inputs: InputValues; changes: { name: string; from: number; to: number }[] } {
  const names = new Set([...WORDS_OPTION_NAMES, ...LENGTH_OPTION_NAMES].map((n) => n.toLowerCase()));
  const out: InputValues = { ...inputs };
  const changes: { name: string; from: number; to: number }[] = [];
  const done = new Set<string>();
  const scale = (name: string, raw: unknown) => {
    const key = name.trim().toLowerCase();
    if (done.has(key)) return;
    done.add(key);
    if (typeof raw !== 'string' || !/^\s*\d+\s*$/.test(raw)) return;
    const from = parseInt(raw, 10);
    const to = Math.max(1, Math.round(from * factor));
    if (to === from) return;
    // gleicher Name in anderer Schreibweise (z. B. leer) würde sonst zuerst gefunden
    for (const k of Object.keys(out)) if (k.trim().toLowerCase() === key) delete out[k];
    out[name] = String(to);
    changes.push({ name, from, to });
  };
  for (const [k, v] of Object.entries(inputs)) if (names.has(k.trim().toLowerCase()) && typeof v === 'string' && v.trim()) scale(k, v);
  for (const def of collectPromptInputs(prompt, components)) if (names.has(def.name.trim().toLowerCase())) scale(def.name, defaultInputValue(def));
  return { inputs: out, changes };
}

export interface Prepared {
  prompt: RenderablePrompt & { id: string | null; name: string; lang: Lang };
  result: RenderResult;
  components: PromptComponentData[];
  /** Eingaben, wie der Nutzer sie gewählt hat (ohne Wortzahl-Faktor) – Grundlage für Grenze und Schätzung */
  inputs: InputValues;
  /** What the prompt was rendered with (to measure parts of it, e.g. storySoFar) */
  data: PromptData;
}

/** `base`: vorab geladene Romandaten (viele Renders hintereinander); ohne = frisch aus der Datenbank. */
export function prepareRender(
  db: DB,
  req: GenerateRequest & { chapterId?: string | null; context?: RefValue[]; storySoFarMaxTokens?: number },
  base?: NovelPromptBase,
): Prepared {
  const prompt = resolvePrompt(db, req);
  const components = listComponents(db, prompt.lang);
  let inputs = req.inputs ?? {};
  const ctx = applyContext(prompt, components, inputs, req.context);
  inputs = ctx.inputs;
  const factor = modelWordsFactor(db, req.model, req.params);
  const scaled = factor !== 1 ? scaleWordInputs(prompt, components, inputs, factor) : { inputs, changes: [] };
  const isEditor = req.kind === 'beat' || req.kind === 'continue' || req.kind === 'rewrite' || (req.kind === 'preview' && req.textBefore != null);
  const data = buildPromptData(
    db,
    {
      novelId: req.novelId,
      sceneId: req.sceneId,
      chapterId: req.chapterId,
      message: req.message,
      textBefore: isEditor ? (req.textBefore ?? '') : null,
      textAfter: isEditor ? (req.textAfter ?? '') : null,
      beatsAfter: isEditor && Array.isArray(req.beatsAfter) ? req.beatsAfter : [],
      selection: req.selection,
      sceneText: req.sceneText,
      inputs: scaled.inputs,
      pinnedCodexIds: req.pinnedCodexIds,
      codexChanges: Array.isArray(req.codexChanges) ? req.codexChanges : null,
      codexAsOfSceneId: typeof req.codexAsOfSceneId === 'string' ? req.codexAsOfSceneId : null,
      context: Array.isArray(req.context) ? req.context : undefined,
      chat: req.chatHistory || req.kind === 'chat' ? { history: req.chatHistory ?? [], message: req.message ?? '' } : undefined,
      storySoFarMaxTokens: req.storySoFarMaxTokens,
    },
    components,
    base,
  );
  // Werkstatt-Vorschau ohne Editorposition: so tun, als stünde der Beat am Ende der Szene
  if (req.kind === 'preview' && req.textBefore === undefined && data.currentSceneId && EDITOR_TYPES.includes(prompt.type)) {
    const scene = data.acts.flatMap((a) => a.chapters.flatMap((c) => c.scenes)).find((s) => s.id === data.currentSceneId);
    data.textBefore = scene?.text ?? '';
    data.textAfter = '';
  }
  const result = renderPrompt(prompt, data);
  if (!ctx.used)
    result.warnings.push({
      level: 'warning',
      message: t('The prompt doesn’t accept selected context (the “Choose context when running” block is off) — the selected context will be ignored.'),
    });
  for (const c of scaled.changes)
    result.warnings.push({
      level: 'info',
      message: t('“{name}”: {to} instead of {from} in the prompt (word count factor {factor} of this model).', { ...c, factor }),
    });
  return { prompt, result, components, inputs, data };
}
