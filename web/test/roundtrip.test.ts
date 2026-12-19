// Wiederherstellen setzt den Text per setContent: die eigenen Knoten dürfen dabei nichts verlieren.
import { describe, expect, it, vi } from 'vitest';
import { getSchema } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import type { PMDoc } from '@novelmaker/shared';

vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined, removeItem: () => undefined });
vi.stubGlobal('window', { addEventListener: () => undefined, matchMedia: () => ({ matches: false }) });

describe('Knoten beim Ersetzen', () => {
  it('beat, codexChange, frame und hiddenNote überstehen den Weg durch das Schema unverändert', async () => {
    const { Beat, HiddenNote, CodexChange, Frame } = await import('../src/editor/extensions');
    const schema = getSchema([StarterKit.configure({ codeBlock: false, code: false }), Beat, HiddenNote, CodexChange, Frame]);
    const p = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] });
    const doc: PMDoc = {
      type: 'doc',
      content: [
        p('Text'),
        { type: 'beat', attrs: { id: 'b1', aiHidden: true }, content: [{ type: 'text', text: 'Beat' }] },
        { type: 'hiddenNote', content: [p('Notiz')] },
        { type: 'codexChange', attrs: { id: 'c1', targets: [], excluded: [] }, content: [p('Änderung')] },
        { type: 'frame', attrs: { title: 'Entwurf', excluded: false, collapsed: true }, content: [p('Rahmen')] },
      ],
    };
    const once = schema.nodeFromJSON(doc).toJSON();
    expect(once.content.map((n: { type: string }) => n.type)).toEqual(['paragraph', 'beat', 'hiddenNote', 'codexChange', 'frame']);
    expect(once.content[1].attrs).toMatchObject({ id: 'b1', aiHidden: true });
    expect(once.content[4].attrs).toMatchObject({ title: 'Entwurf', excluded: false, collapsed: true });
    expect(schema.nodeFromJSON(once).toJSON()).toEqual(once); // zweiter Durchlauf ändert nichts
  });
});
