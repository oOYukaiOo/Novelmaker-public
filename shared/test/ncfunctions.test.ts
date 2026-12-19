import { afterEach, describe, expect, it, vi } from 'vitest';
import { getFunctionMap, renderPrompt } from '../src/template/engine';
import type { RenderablePrompt } from '../src/template/data';
import { testData } from './fixtures';

function render(text: string, data = testData()) {
  const prompt: RenderablePrompt = { type: 'scene-beat-completion', messages: [{ type: 'user', text }], inputs: [] };
  return renderPrompt(prompt, data);
}
const out = (text: string, data = testData()) => render(text, data).messages[0]?.content ?? '';
const unknown = (text: string) => render(text).warnings.filter((w) => /Unknown function/.test(w.message));

// Alle Namen, die Novelcrafter-Prompts verwenden und die Novelmaker kennen muss (Aliasse + eigene Hilfsfunktionen).
const NOVELCRAFTER_NAMES = [
  'uppercase', 'lowercase', 'asPlainText', 'snippets.get', 'codex.detail', 'isEqual',
  'isNotEqual', 'isGreaterThan', 'isGreaterOrEqual', 'isLessThan', 'isLessOrEqual', 'isNumber',
  'ceil', 'floor', 'round', 'min', 'max', 'multiply', 'divide', 'either', 'ifs', 'startsWith', 'endsWith',
  'takeFirst', 'takeLast', 'asList', 'asNumberedList', 'removePunctuation',
  'hasMessage', 'hasTextBefore', 'hasTextAfter', 'isEndOfText',
  'pov.isFirstPerson', 'pov.isSecondPerson', 'pov.isThirdPerson', 'pov.isLimited', 'pov.isOmniscient',
  'isScene', 'isChapter', 'isAct', 'codex.has',
  'codex.isCharacter', 'codex.isLocation', 'codex.isObject', 'codex.isLore', 'codex.isSubplot', 'codex.isOther',
  'codex.isOfType', 'codex.hasTag', 'codex.notes', 'date.today',
];

describe('Novelcrafter-Funktionsnamen', () => {
  it('kennt jeden Namen (auch wenn ein Alias-Ziel umbenannt würde)', () => {
    const fns = getFunctionMap();
    expect(NOVELCRAFTER_NAMES.filter((n) => !fns.has(n.toLowerCase()))).toEqual([]);
  });
  it('Aliasse verwenden Novelmakers Funktionen', () => {
    expect(out('{uppercase("ab")} {lowercase("CD")}')).toBe('AB cd');
    expect(out('{#if isEqual(1, 1)}y{#else}n{#endif}')).toBe('y');
    expect(out('{codex.detail(codex.get("Carla"), "missing")}')).toBe('');
  });
  it('Vergleiche und Rechnen', () => {
    expect(out('{#if isGreaterThan(3, 2)}y{#endif}{#if isLessOrEqual(3, 2)}n{#endif}')).toBe('y');
    expect(out('{round(2.6)} {floor(2.6)} {ceil(2.1)} {max(1, 5, 3)} {min(4, 2)} {multiply(3, 4)} {divide(9, 3)}')).toBe('3 2 3 5 2 12 3');
    expect(out('[{divide(1, 0)}]')).toBe('[]');
    expect(out('{#if isNumber("12")}y{#endif}{#if isNumber("x")}n{#endif}')).toBe('y');
    expect(out('{#if isNotEqual("a", "b")}y{#endif}')).toBe('y');
  });
  it('leerer Text, Leerzeichen, Wahrheitswerte und Listen sind keine Zahlen', () => {
    expect(out('{#if isNumber(" ")}a{#endif}{#if isNumber(true)}b{#endif}{#if isNumber(list(5))}c{#endif}{#if isNumber(" 7 ")}d{#endif}')).toBe('d');
    expect(out('{#if isGreaterThan("", -1)}a{#endif}{#if isLessThan(" ", 1)}b{#endif}{#if isGreaterOrEqual(true, 1)}c{#endif}')).toBe('');
    expect(out('[{multiply("", 3)}] [{round("")}] [{max("", 2)}]')).toBe('[] [] [2]');
  });
  it('min und max vertragen sehr lange Listen', () => {
    const max = getFunctionMap().get('max')!;
    const min = getFunctionMap().get('min')!;
    const big = Array.from({ length: 300_000 }, (_, i) => i);
    const env = {} as Parameters<typeof max.impl>[0];
    expect(max.impl(env, [big])).toBe(299_999);
    expect(min.impl(env, [big, -1])).toBe(-1);
  });
  it('either, ifs, startsWith, endsWith', () => {
    expect(out('{either("", "b", "c")}')).toBe('b');
    expect(out('{ifs("", "a", "x", "b", "c")}')).toBe('b');
    expect(out('{ifs("", "a", "fallback")}')).toBe('fallback');
    expect(out('{#if startsWith("Hello", "he")}y{#endif}{#if endsWith("Hello", "LO")}z{#endif}')).toBe('yz');
  });
  it('Listen', () => {
    expect(out('{asList(list("a", "b"))}')).toBe('- a\n- b');
    expect(out('{asNumberedList(list("a", "b"))}')).toBe('1. a\n2. b');
    expect(out('{join(takeFirst(list("a", "b", "c"), 2))}')).toBe('a, b');
    expect(out('{join(takeLast(list("a", "b", "c"), 2))}')).toBe('b, c');
    expect(out('{join(takeFirst(1, list("a", "b")))}')).toBe('a');
    expect(out('{removePunctuation("Hi, you!")}')).toBe('Hi you');
  });
  it('Erzählperspektive und Kodex-Filter', () => {
    expect(out('{#if pov.isFirstPerson}first{#endif}{#if pov.isThirdPerson}third{#endif}')).toBe('first');
    expect(out('{join(codex.name(codex.isLocation(codex.all)))}')).toBe('Café Luna');
    expect(out('{join(codex.name(codex.isOfType(codex.all, "location")))}')).toBe('Café Luna');
    expect(out('{#if codex.has(codex.get("Carla"))}y{#endif}')).toBe('y');
  });
  it('jede Perspektive wird erkannt', () => {
    const pov = '{#if pov.isFirstPerson}1{#endif}{#if pov.isSecondPerson}2{#endif}{#if pov.isThirdPerson}3{#endif}{#if pov.isLimited}L{#endif}{#if pov.isOmniscient}O{#endif}';
    const as = (povType: string) => {
      const data = testData();
      data.novel.povType = povType as typeof data.novel.povType;
      return out(pov, data);
    };
    expect([as('first'), as('second'), as('third-limited'), as('third-omniscient')]).toEqual(['1', '2', '3L', '3O']);
  });
  it('Schlagwort- und Art-Filter', () => {
    const data = testData();
    data.codex.find((e) => e.name === 'Carla')!.tags = ['Hauptfigur'];
    expect(out('{count(codex.hasTag(codex.all, "hauptfigur"))} {codex.name(codex.hasTag(codex.all, "HAUPTFIGUR"))}', data)).toBe('1 Carla');
    const items = 'list(scene, scene, chapter, act, act, act)';
    expect(out(`{count(isScene(${items}))}{count(isChapter(${items}))}{count(isAct(${items}))}`)).toBe('213');
  });
  it('Perspektive einer Szene, die es nicht gibt, ist keine', () => {
    expect(out('{#if pov.isFirstPerson("no-such-scene")}y{#endif}{#if pov.isThirdPerson("no-such-scene")}t{#endif}')).toBe('');
  });
  it('Position im Text', () => {
    const data = testData({ textBefore: 'Before.', textAfter: '', message: 'Beat' });
    expect(out('{#if hasTextBefore}b{#endif}{#if hasTextAfter}a{#endif}{#if isEndOfText}e{#endif}{#if hasMessage}m{#endif}', data)).toBe('bem');
  });
  describe('date.today', () => {
    afterEach(() => vi.useRealTimers());
    it('nimmt das lokale Datum, nicht das UTC-Datum', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date(2026, 0, 1, 0, 30)); // 00:30 Ortszeit; in UTC ist es östlich von Greenwich noch der 31.12.
      expect(out('{date.today}')).toBe('2026-01-01');
      vi.setSystemTime(new Date(2026, 11, 31, 23, 30));
      expect(out('{date.today}')).toBe('2026-12-31');
    });
  });
  it('warnt bei diesen Namen nicht mehr', () => {
    expect(unknown('{uppercase("a")}{takeFirst(list("a"), 1)}{pov.isLimited}{date.today}')).toEqual([]);
  });
});

describe('codex.notes', () => {
  it('nur ein ausdrücklicher Aufruf schickt die privaten Notizen', () => {
    const data = testData();
    const carla = data.codex.find((e) => e.name === 'Carla')!;
    carla.notes = 'PRIVATE-NOTE';
    expect(out('{codex.notes(codex.get("Carla"))}', data)).toBe('PRIVATE-NOTE');
    expect(out('{codex.context}', data)).not.toContain('PRIVATE-NOTE');
    expect(out('{codex.get("Carla")}', data)).not.toContain('PRIVATE-NOTE');
    expect(out('{codex.all}', data)).not.toContain('PRIVATE-NOTE');
  });
  it('nimmt auch den Namen eines Eintrags, wie codex.field', () => {
    const data = testData();
    data.codex.find((e) => e.name === 'Carla')!.notes = 'PRIVATE-NOTE';
    expect(out('{codex.notes("Carla")}', data)).toBe('PRIVATE-NOTE');
  });
});
