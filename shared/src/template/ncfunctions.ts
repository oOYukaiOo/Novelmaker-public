// Novelcrafter-Kompatibilität: Funktionen, die Novelcrafter-Prompts unter diesen Namen aufrufen.
// Ohne sie würde ein importierter Prompt den Aufruf leer ausgeben (nur mit einer Warnung).
// Aliasse nutzen Novelmakers eigene Implementierung; der Rest sind kleine Helfer ohne Nebenwirkungen.
import { N_ } from '../i18n';
import type { CodexType } from '../types';
import { isObj, isTruthy, valuesEqual, type ObjKind, type Value } from './values';
import type { FnDef } from './functions';

const list = (v: Value | undefined): Value[] => (v == null ? [] : Array.isArray(v) ? v : [v]);
/** Zahl oder Zahl als Text; alles andere (leer, Leerzeichen, true, Listen) ist NaN. */
const n = (v: Value | undefined): number => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN);
/** Kleinste/größte Zahl ohne Spread (sehr lange Listen sprengen sonst den Stack); null ohne Zahlen. */
function extreme(args: Value[], pick: (a: number, b: number) => number): Value {
  let best: number | null = null;
  for (const v of args.flatMap(list)) {
    const x = n(v);
    if (!Number.isNaN(x)) best = best === null ? x : pick(best, x);
  }
  return best === null ? null : finite(best);
}
/** Datum als YYYY-MM-DD in Ortszeit (toISOString wäre UTC und um Mitternacht einen Tag daneben). */
function localDate(d: Date): string {
  const p = (x: number) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
const finite = (x: number): Value => (Number.isFinite(x) ? x : null);
const GROUP = N_('Novelcrafter compatibility');

/** Novelcrafter-Name → Novelmaker-Funktion mit derselben Bedeutung. */
const ALIASES: Record<string, string> = {
  uppercase: 'upper',
  lowercase: 'lower',
  asPlainText: 'asText',
  'snippets.get': 'snippet.get',
  'codex.detail': 'codex.field',
  isEqual: 'is',
};

function compare(name: string, test: (a: number, b: number) => boolean): FnDef {
  return {
    group: GROUP,
    name,
    sig: `${name}(a, b)`,
    doc: N_('Compares two numbers'),
    impl: (_env, a) => {
      return test(n(a[0]), n(a[1])); // NaN vergleicht immer falsch
    },
  };
}

function math1(name: string, f: (x: number) => number): FnDef {
  return { group: GROUP, name, sig: `${name}(number)`, doc: N_('Rounds a number'), impl: (_env, a) => finite(f(n(a[0]))) };
}

function kindFilter(name: string, kind: ObjKind): FnDef {
  return {
    group: GROUP,
    name,
    sig: `${name}(list)`,
    doc: N_('Keeps only items of this kind'),
    impl: (_env, a) => list(a[0]).filter((x) => isObj(x) && x.$kind === kind),
  };
}

function codexTypeFilter(name: string, type: CodexType): FnDef {
  return {
    group: GROUP,
    name,
    sig: `${name}(entries)`,
    doc: N_('Keeps only codex entries of this type'),
    impl: (env, a) => list(a[0]).filter((x) => isObj(x) && x.$kind === 'codex' && env.codexEntry(x.id)?.type === type),
  };
}

function povIs(name: string, test: (type: string) => boolean): FnDef {
  return {
    group: GROUP,
    name,
    sig: `${name}(scene?)`,
    doc: N_('Checks the point-of-view type of the current or given scene'),
    impl: (env, a) => {
      // Eine angegebene, aber unbekannte Szene hat keine Perspektive (nicht die des Romans).
      const loc = a.length ? env.resolveScene(a[0], false) : env.currentLoc();
      return a.length && !loc ? false : test(env.povOf(loc).type);
    },
  };
}

/** takeFirst(list, n) – die Reihenfolge der Argumente ist bei Novelcrafter nicht eindeutig beschrieben, daher geht auch (n, list). */
function take(name: string, fromEnd: boolean): FnDef {
  return {
    group: GROUP,
    name,
    sig: `${name}(list, n)`,
    doc: N_('First or last n items of a list'),
    impl: (_env, a) => {
      let [l, c] = [a[0], a[1]];
      if (!Array.isArray(l) && Array.isArray(c)) [l, c] = [c, l];
      const items = list(l);
      const count = Math.max(0, Math.floor(Number.isFinite(n(c)) ? n(c) : 1));
      return fromEnd ? items.slice(Math.max(0, items.length - count)) : items.slice(0, count);
    },
  };
}

const NEW: FnDef[] = [
  { group: GROUP, name: 'isNotEqual', sig: 'isNotEqual(a, b)', doc: N_('Inequality'), impl: (_env, a) => !valuesEqual(a[0], a[1]) },
  compare('isGreaterThan', (a, b) => a > b),
  compare('isGreaterOrEqual', (a, b) => a >= b),
  compare('isLessThan', (a, b) => a < b),
  compare('isLessOrEqual', (a, b) => a <= b),
  { group: GROUP, name: 'isNumber', sig: 'isNumber(a)', doc: N_('True if the value is a number'), impl: (_env, a) => Number.isFinite(n(a[0])) },
  math1('ceil', Math.ceil),
  math1('floor', Math.floor),
  math1('round', Math.round),
  { group: GROUP, name: 'min', sig: 'min(a, b, …)', doc: N_('Smallest number'), impl: (_env, a) => extreme(a, Math.min) },
  { group: GROUP, name: 'max', sig: 'max(a, b, …)', doc: N_('Largest number'), impl: (_env, a) => extreme(a, Math.max) },
  { group: GROUP, name: 'multiply', sig: 'multiply(a, b)', doc: N_('Product of two numbers'), impl: (_env, a) => finite(n(a[0]) * n(a[1])) },
  { group: GROUP, name: 'divide', sig: 'divide(a, b)', doc: N_('Quotient of two numbers (empty when dividing by 0)'), impl: (_env, a) => (n(a[1]) === 0 ? null : finite(n(a[0]) / n(a[1]))) },
  { group: GROUP, name: 'either', sig: 'either(a, b, …)', doc: N_('First value that isn’t empty'), impl: (_env, a) => a.find((x) => isTruthy(x)) ?? null },
  {
    group: GROUP,
    name: 'ifs',
    sig: 'ifs(condition, value, …, fallback?)',
    doc: N_('Value of the first true condition, else the fallback'),
    impl: (_env, a) => {
      for (let i = 0; i + 1 < a.length; i += 2) if (isTruthy(a[i])) return a[i + 1] ?? null;
      return a.length % 2 === 1 ? (a[a.length - 1] ?? null) : null;
    },
  },
  {
    group: GROUP,
    name: 'startsWith',
    sig: 'startsWith(text, start)',
    doc: N_('Does the text start with this (ignoring case)?'),
    impl: (env, a) => env.toText(a[0] ?? null).toLowerCase().startsWith(env.toText(a[1] ?? null).toLowerCase()),
  },
  {
    group: GROUP,
    name: 'endsWith',
    sig: 'endsWith(text, end)',
    doc: N_('Does the text end with this (ignoring case)?'),
    impl: (env, a) => env.toText(a[0] ?? null).toLowerCase().endsWith(env.toText(a[1] ?? null).toLowerCase()),
  },
  take('takeFirst', false),
  take('takeLast', true),
  {
    group: GROUP,
    name: 'asList',
    sig: 'asList(list)',
    doc: N_('Bulleted list, one item per line'),
    impl: (env, a) => list(a[0]).map((x) => env.toText(x)).filter(Boolean).map((s) => `- ${s}`).join('\n'),
  },
  {
    group: GROUP,
    name: 'asNumberedList',
    sig: 'asNumberedList(list)',
    doc: N_('Numbered list, one item per line'),
    impl: (env, a) => list(a[0]).map((x) => env.toText(x)).filter(Boolean).map((s, i) => `${i + 1}. ${s}`).join('\n'),
  },
  {
    group: GROUP,
    name: 'removePunctuation',
    sig: 'removePunctuation(text)',
    doc: N_('Text without punctuation'),
    impl: (env, a) => env.toText(a[0] ?? null).replace(/[\p{P}]/gu, ''),
  },
  { group: GROUP, name: 'hasMessage', sig: 'hasMessage', doc: N_('True if there is a beat text, instruction or chat message'), impl: (env) => !!(env.data.message ?? '').trim() },
  { group: GROUP, name: 'hasTextBefore', sig: 'hasTextBefore', doc: N_('True if there is text before the cursor'), impl: (env) => !!(env.data.textBefore ?? '').trim() },
  { group: GROUP, name: 'hasTextAfter', sig: 'hasTextAfter', doc: N_('True if there is text after the cursor'), impl: (env) => !!(env.data.textAfter ?? '').trim() },
  { group: GROUP, name: 'isEndOfText', sig: 'isEndOfText', doc: N_('True if there is no text after the cursor'), impl: (env) => !(env.data.textAfter ?? '').trim() },
  povIs('pov.isFirstPerson', (t) => t === 'first'),
  povIs('pov.isSecondPerson', (t) => t === 'second'),
  povIs('pov.isThirdPerson', (t) => t.startsWith('third')),
  povIs('pov.isLimited', (t) => t === 'third-limited'),
  povIs('pov.isOmniscient', (t) => t === 'third-omniscient'),
  kindFilter('isScene', 'scene'),
  kindFilter('isChapter', 'chapter'),
  kindFilter('isAct', 'act'),
  {
    group: GROUP,
    name: 'codex.has',
    sig: 'codex.has(value)',
    doc: N_('True if the value contains a codex entry'),
    impl: (_env, a) => a.flatMap(list).some((x) => isObj(x) && x.$kind === 'codex'),
  },
  codexTypeFilter('codex.isCharacter', 'character'),
  codexTypeFilter('codex.isLocation', 'location'),
  codexTypeFilter('codex.isObject', 'object'),
  codexTypeFilter('codex.isLore', 'lore'),
  codexTypeFilter('codex.isSubplot', 'subplot'),
  codexTypeFilter('codex.isOther', 'other'),
  {
    group: GROUP,
    name: 'codex.isOfType',
    sig: 'codex.isOfType(entries, type)',
    doc: N_('Keeps only codex entries of the given type(s)'),
    impl: (env, a) => {
      const types = a.slice(1).flatMap(list).map((x) => env.toText(x).trim().toLowerCase());
      return list(a[0]).filter((x) => isObj(x) && x.$kind === 'codex' && types.includes(env.codexEntry(x.id)?.type ?? ''));
    },
  },
  {
    group: GROUP,
    name: 'codex.hasTag',
    sig: 'codex.hasTag(entries, tag)',
    doc: N_('Keeps only codex entries with the given tag(s)'),
    impl: (env, a) => {
      const tags = a.slice(1).flatMap(list).map((x) => env.toText(x).trim().toLowerCase());
      return list(a[0]).filter((x) => isObj(x) && x.$kind === 'codex' && (env.codexEntry(x.id)?.tags ?? []).some((t) => tags.includes(t.toLowerCase())));
    },
  },
  {
    // Notizen sind privat und nie Teil des normalen Kodex-Kontexts; nur ein ausdrücklicher Aufruf im Prompt schickt sie.
    group: GROUP,
    name: 'codex.notes',
    sig: 'codex.notes(entries)',
    doc: N_('Private notes of the given codex entries (sent only when a prompt calls this explicitly)'),
    impl: (env, a) =>
      a
        .flatMap(list)
        .map((x) => env.findCodex(x)?.notes?.trim() ?? '')
        .filter(Boolean)
        .join('\n\n'),
  },
  {
    group: GROUP,
    name: 'date.today',
    sig: 'date.today',
    doc: N_('Today’s date (YYYY-MM-DD)'),
    impl: () => localDate(new Date()),
  },
];

/** Ergänzt eine Funktionsliste um die Novelcrafter-Namen (Aliasse nutzen die Implementierung des Ziels). */
export function withNovelcrafterFunctions(base: FnDef[]): FnDef[] {
  const byName = new Map(base.map((f) => [f.name.toLowerCase(), f]));
  const aliases: FnDef[] = [];
  for (const [nc, nm] of Object.entries(ALIASES)) {
    const target = byName.get(nm.toLowerCase());
    if (target && !byName.has(nc.toLowerCase())) aliases.push({ ...target, name: nc, sig: target.sig.replace(target.name, nc), group: GROUP });
  }
  return [...base, ...aliases, ...NEW.filter((f) => !byName.has(f.name.toLowerCase()))];
}
