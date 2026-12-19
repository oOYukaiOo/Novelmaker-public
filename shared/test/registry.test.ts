import { describe, expect, it } from 'vitest';
import { BLOCK_PROMPT_TYPES, defaultTexts, newBlockSpec } from '../src/blocks';
import { builtinPrompts } from '../src/builtin';
import { getTranslations, LANGS, TRANSLATED_LANGS } from '../src/i18n';
import { PROMPT_TYPES } from '../src/types';

// Schutztest: Ein neuer Prompt-Typ muss überall eingetragen sein, sonst ist er nur halb benutzbar
// (fehlt im Auswahlmenü, hat keine Standardtexte, keinen eingebauten Prompt oder keine Übersetzung).
describe('Prompt-Typ-Register', () => {
  const values = PROMPT_TYPES.map((p) => p.value);

  it('PROMPT_TYPES und BLOCK_PROMPT_TYPES nennen dieselben Typen (außer Komponente), ohne Doppelte', () => {
    expect(new Set(values).size).toBe(values.length);
    expect(new Set(BLOCK_PROMPT_TYPES).size).toBe(BLOCK_PROMPT_TYPES.length);
    expect([...BLOCK_PROMPT_TYPES].sort()).toEqual(values.filter((v) => v !== 'component').sort());
  });

  it('jeder Baustein-Typ hat Rolle und Aufgabe in jeder Sprache und mindestens einen aktiven Baustein', () => {
    for (const type of BLOCK_PROMPT_TYPES) {
      for (const lang of LANGS) {
        const d = defaultTexts(type, lang);
        expect(d.role, `${type}/${lang} Rolle`).not.toBe('');
        expect(d.task, `${type}/${lang} Aufgabe`).not.toBe('');
      }
      expect(Object.values(newBlockSpec(type, 'en').blocks).some((b) => b?.on), type).toBe(true);
    }
  });

  it('jeder Typ hat in jeder Sprache mindestens einen eingebauten Prompt, und jeder eingebaute Prompt hat einen eingetragenen Typ', () => {
    for (const lang of LANGS) {
      const types = new Set(builtinPrompts(lang).map((b) => b.type));
      for (const type of values) expect(types.has(type), `${type}/${lang}`).toBe(true);
      for (const type of types) expect(values, `${type}/${lang}`).toContain(type);
    }
  });

  it('jede Typ-Bezeichnung ist in allen Sprachdateien übersetzt', () => {
    for (const lang of TRANSLATED_LANGS) {
      const dict = getTranslations(lang);
      for (const { label } of PROMPT_TYPES) expect(dict[label], `${label}/${lang}`).toBeTruthy();
    }
  });
});
