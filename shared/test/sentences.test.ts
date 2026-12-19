import { describe, expect, it } from 'vitest';
import { trimToLastSentence } from '../src/sentences';

describe('trimToLastSentence', () => {
  it('lässt vollständige Texte, wie sie sind', () => {
    expect(trimToLastSentence('Er ging. Sie blieb.')).toBe('Er ging. Sie blieb.');
    expect(trimToLastSentence('»Komm her!«\n\n')).toBe('»Komm her!«');
  });

  it('kürzt auf das letzte Satzende, samt schließender Anführungszeichen', () => {
    expect(trimToLastSentence('Er ging. Sie blieb. Dann kam')).toBe('Er ging. Sie blieb.');
    expect(trimToLastSentence('»Das ist medizinisch nicht lustig.« Er grinste kurz. »Und das sage ich als jemand, der dich für einen')).toBe(
      '»Das ist medizinisch nicht lustig.« Er grinste kurz.',
    );
    expect(trimToLastSentence('“Really?” she asked. He shrugged. “Well, I')).toBe('“Really?” she asked. He shrugged.');
    expect(trimToLastSentence('Er nickte langsam und sah auf die Uhr.\n\nMarkus stand auf und')).toBe('Er nickte langsam und sah auf die Uhr.');
  });

  it('endet nicht nach Abkürzungen, Ordnungszahlen oder Satzzeichen mitten im Satz', () => {
    expect(trimToLastSentence('Er sah zu Prof. Dr. Berger hinüber. Dann ging er zu Dr. Mül')).toBe('Er sah zu Prof. Dr. Berger hinüber.');
    expect(trimToLastSentence('Das Fest war am 3. Mai im Garten. Es gab z. B. Kuchen und')).toBe('Das Fest war am 3. Mai im Garten.');
    expect(trimToLastSentence('Er schwieg lange und sah aus dem Fenster. »Was?«, fragte sie und')).toBe('Er schwieg lange und sah aus dem Fenster.');
  });

  it('schließende Anführungszeichen mit Leerzeichen davor (Französisch) gehören zum Satzende', () => {
    // fr: Leerzeichen, geschütztes oder schmales geschütztes Leerzeichen vor »
    for (const sp of [' ', '\u00A0', '\u202F']) {
      expect(trimToLastSentence(`Il recula d'un pas. «${sp}Non${sp}!${sp}» et elle est par`)).toBe(`Il recula d'un pas. «${sp}Non${sp}!${sp}»`);
      expect(trimToLastSentence(`«${sp}Tu viens${sp}?${sp}» Elle hocha la tête. «${sp}Oui, je vi`)).toBe(`«${sp}Tu viens${sp}?${sp}» Elle hocha la tête.`);
    }
    // ein öffnendes « des nächsten Satzes gehört nicht dazu
    expect(trimToLastSentence('Il partit sans un mot. « Attends, je')).toBe('Il partit sans un mot.');
    // de: » mit Leerzeichen davor öffnet ein Zitat; am Textende gehört es nicht zum Satz
    expect(trimToLastSentence('Er schwieg lange und sah aus dem Fenster. Sie lachte. »')).toBe('Er schwieg lange und sah aus dem Fenster. Sie lachte.');
    expect(trimToLastSentence('Er schwieg lange und sah aus dem Fenster am 3. »')).toBe('Er schwieg lange und sah aus dem Fenster am 3.');
    // Zahl vor » mit Leerzeichen: kein Satzende, wie ohne Leerzeichen
    expect(trimToLastSentence("Il recula d'un pas et regarda longtemps par la fenêtre. « Je pars le 3. » et elle est par")).toBe("Il recula d'un pas et regarda longtemps par la fenêtre.");
    // de, en, es, it, uk unverändert
    expect(trimToLastSentence('Sie lachte. »Nein!« Und da')).toBe('Sie lachte. »Nein!«');
    expect(trimToLastSentence('Er ging lange durch den Wald. »Komm mit!«, rief sie und')).toBe('Er ging lange durch den Wald.');
    expect(trimToLastSentence('She laughed. “No!” And th')).toBe('She laughed. “No!”');
    expect(trimToLastSentence('Se rio. «¡No!» Y lue')).toBe('Se rio. «¡No!»');
    expect(trimToLastSentence('Rise. «No!» E po')).toBe('Rise. «No!»');
    expect(trimToLastSentence('Вона засміялася. «Ні!» А по')).toBe('Вона засміялася. «Ні!»');
  });

  it('» mit Leerzeichen davor am Textende: schließend (fr) behalten, öffnend (de) entfernen', () => {
    // fr: das letzte « davor öffnet ein Zitat (Leerraum davor und danach), also schließt »
    for (const sp of [' ', ' ', ' ']) {
      expect(trimToLastSentence(`Il recula d'un pas. «${sp}Non${sp}!${sp}»`)).toBe(`Il recula d'un pas. «${sp}Non${sp}!${sp}»`);
      expect(trimToLastSentence(`Elle se retourna lentement. «${sp}Je reste ici.${sp}»`)).toBe(`Elle se retourna lentement. «${sp}Je reste ici.${sp}»`);
    }
    // fr: « am Textanfang
    expect(trimToLastSentence('« Je reste ici, dit-elle doucement. »')).toBe('« Je reste ici, dit-elle doucement. »');
    // fr: Dialog mit Tirets und verschachtelte “ ” zwischen « und »
    expect(trimToLastSentence('Il entra. « Tu viens ? — Oui. — Alors, il a dit “ non ”. »')).toBe('Il entra. « Tu viens ? — Oui. — Alors, il a dit “ non ”. »');
    // fr: geschütztes oder schmales Leerzeichen vor » auch ohne « davor (Zitat begann vor dem Text)
    expect(trimToLastSentence('Je ne sais pas, dit-il. »')).toBe('Je ne sais pas, dit-il. »');
    expect(trimToLastSentence('Je ne sais pas, dit-il. »')).toBe('Je ne sais pas, dit-il. »');
    // de: das letzte Anführungszeichen davor ist ein schließendes «, also öffnet »
    expect(trimToLastSentence('»Nein!« Sie lachte lange und sah aus dem Fenster. »')).toBe('»Nein!« Sie lachte lange und sah aus dem Fenster.');
    expect(trimToLastSentence('»Nein!«, sagte sie. Sie lachte lange und sah aus dem Fenster. »')).toBe('»Nein!«, sagte sie. Sie lachte lange und sah aus dem Fenster.');
    // fr: das Zitat ist schon geschlossen, also öffnet das letzte »
    expect(trimToLastSentence('« Non ! » Elle rit longtemps et sortit sans un mot. »')).toBe('« Non ! » Elle rit longtemps et sortit sans un mot.');
    // mitten im Text bleibt » mit Leerzeichen davor und danach schließend, auch ohne « davor
    expect(trimToLastSentence('Il ne dit plus rien pendant longtemps. » Puis il sortit et')).toBe('Il ne dit plus rien pendant longtemps. »');
    // Auslassungspunkte mit Leerzeichen davor bleiben
    expect(trimToLastSentence('Sie wartete lange auf eine Antwort, aber er schwieg …')).toBe('Sie wartete lange auf eine Antwort, aber er schwieg …');
    // kein Hinweis im Text: wie bisher entfernen
    expect(trimToLastSentence('Il ne dit plus rien pendant longtemps. »')).toBe('Il ne dit plus rien pendant longtemps.');
    // Zahl davor: kein Satzende, auch wenn » schließt
    expect(trimToLastSentence("Il recula d'un pas et regarda longtemps par la fenêtre. « Je pars le 3. »")).toBe("Il recula d'un pas et regarda longtemps par la fenêtre.");
  });

  it('ohne brauchbares Satzende nur das angebrochene Wort entfernen', () => {
    expect(trimToLastSentence('Wort Wort Wo')).toBe('Wort Wort');
    expect(trimToLastSentence('Wort Wort ')).toBe('Wort Wort');
    // das letzte Satzende läge zu weit vorn
    expect(trimToLastSentence('Kurz. Ein sehr langer Satz, der einfach immer weitergeht und nie zu einem Ende kom')).toBe(
      'Kurz. Ein sehr langer Satz, der einfach immer weitergeht und nie zu einem Ende',
    );
  });
});
