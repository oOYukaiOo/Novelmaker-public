import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db';
import { exportJson } from '../src/services/backup';

/**
 * Tabellen, die der JSON-Export absichtlich weglässt (die .db-Sicherung enthält sie trotzdem).
 * generation_logs: begrenztes Protokoll mit vollständigen Prompts und Antworten, keine Buchdaten.
 */
const NICHT_EXPORTIERT = ['generation_logs'];

// Schutztest: Eine neue Tabelle, die in TABLES fehlt, würde im JSON-Export stillschweigend fehlen.
describe('JSON-Export: Tabellenliste', () => {
  const db = openDb(':memory:');
  const alle = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]).map((r) => r.name);
  const exportiert = Object.keys((exportJson(db) as { tables: Record<string, unknown[]> }).tables);

  it('exportiert jede Tabelle außer den ausdrücklich ausgenommenen', () => {
    expect([...exportiert].sort()).toEqual(alle.filter((n) => !NICHT_EXPORTIERT.includes(n)).sort());
  });

  it('jede Ausnahme gibt es wirklich und sie wird nicht exportiert', () => {
    for (const n of NICHT_EXPORTIERT) {
      expect(alle, n).toContain(n);
      expect(exportiert, n).not.toContain(n);
    }
  });
});
