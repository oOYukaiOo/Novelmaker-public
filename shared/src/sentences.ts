// Text, der an einer Längengrenze abgebrochen wurde, auf das letzte vollständige Satzende kürzen.

/**
 * Satzzeichen am Satzende, danach evtl. schließende Anführungszeichen/Klammern, dann Leerraum oder Textende.
 * Vor » darf ein (schmales) Leerzeichen stehen, wie im Französischen: « Non ! ». Am Textende entscheidet `closesQuote`.
 */
const SENTENCE_END = /[.!?…]+(?:["'»«“”‘’)\]]|[ \u00A0\u202F]»(?=\s|$))*(?=\s|$)/gu;

/**
 * » mit Leerzeichen davor am Textende (Index `at`): schließt es ein französisches Zitat (« Non ! ») oder öffnet es
 * ein deutsches (Sie lachte. »)? Geschützte und schmale Leerzeichen setzt nur das Französische. Sonst schließt es,
 * wenn das letzte Anführungszeichen davor ein öffnendes « ist, mit Leerraum (oder Textanfang) davor.
 * Ein deutsches schließendes « folgt dagegen direkt auf Text (»Nein!« Sie). Ohne Hinweis gilt » als öffnend.
 */
function closesQuote(text: string, at: number): boolean {
  if (text[at - 1] !== ' ') return true;
  const last = Math.max(text.lastIndexOf('«', at - 1), text.lastIndexOf('»', at - 1));
  return text[last] === '«' && (last === 0 || /\s/u.test(text[last - 1]));
}

/** Abkürzungen (klein, ohne Punkt), nach denen der Satz meist weitergeht. Einzelne Buchstaben („z. B.“) und Zahlen („am 3. Mai“) gelten ohnehin nicht. */
const ABBREVIATIONS = new Set('dr prof dipl ing mag hr fr mr mrs ms st sr jr nr bzw ca vgl mme mlle sig sra dott проф др ст вул див'.split(' '));

function endsSentence(text: string, match: RegExpMatchArray): boolean {
  // „…“, „!“ und „?“ beenden immer; ein einzelner Punkt nicht nach Abkürzungen und Zahlen
  if (!/^\.(?:["'»«“”‘’)\]]|[ \u00A0\u202F]»)*$/u.test(match[0])) return true;
  const word = /[\p{L}\p{N}]+$/u.exec(text.slice(0, match.index))?.[0];
  if (!word) return true;
  return !(word.length === 1 || /^\p{N}+$/u.test(word) || ABBREVIATIONS.has(word.toLowerCase()));
}

/**
 * Kürzt `text` auf das letzte vollständige Satzende (samt schließender Anführungszeichen).
 * Bliebe davon weniger als `minKeep` (Anteil) übrig, wird nur das angebrochene letzte Wort entfernt.
 */
export function trimToLastSentence(text: string, minKeep = 0.5): string {
  const trimmed = text.trimEnd();
  let end = -1;
  for (const m of trimmed.matchAll(SENTENCE_END)) {
    if (!endsSentence(trimmed, m)) continue;
    end = m.index! + m[0].length;
    // ein öffnendes » am Textende gehört zum nächsten Satz
    if (end === trimmed.length && /[ \u00A0\u202F]»$/u.test(m[0]) && !closesQuote(trimmed, end - 1)) end -= 2;
  }
  if (end === trimmed.length) return trimmed;
  if (end > 0 && end >= trimmed.length * minKeep) return trimmed.slice(0, end);
  // kein brauchbares Satzende: wenigstens nicht mitten im Wort aufhören
  if (trimmed.length < text.length) return trimmed; // endete mit Leerraum: letztes Wort ist vollständig
  const lastSpace = trimmed.search(/\s+\S*$/u);
  return lastSpace > 0 ? trimmed.slice(0, lastSpace) : trimmed;
}
