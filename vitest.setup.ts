// Die Tests prüfen deutsche Meldungen und Prompt-Texte (Standard der App beim ersten Start wäre Englisch).
// Server-Tests stellen zusätzlich die Spracheinstellung ihrer Test-Datenbank auf Deutsch (siehe api/import.test.ts).
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setLang } from './shared/src/i18n';

setLang('de');
// Eigener Datenordner je Test-Worker (vor dem ersten Import von server/src/config): Testdateien laufen parallel, und eine,
// die den Sicherungsordner aufräumt, ließ sonst die Sicherung einer anderen mit „disk I/O error“ scheitern.
process.env.NOVELMAKER_DATA = join(tmpdir(), `novelmaker-vitest-${process.env.VITEST_POOL_ID ?? '0'}`);
