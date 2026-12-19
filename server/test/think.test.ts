import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Provider } from '@novelmaker/shared';
import { streamChat, ThinkSplitter, type StreamEvent } from '../src/llm/client';

/** Ereignisse zusammenfassen: alles Nachdenken, aller sichtbarer Text */
function collect(events: StreamEvent[]) {
  let reasoning = '';
  let text = '';
  for (const ev of events) {
    if (ev.type === 'reasoning') reasoning += ev.text;
    else if (ev.type === 'delta') text += ev.text;
  }
  return { reasoning, text };
}

function split(chunks: string[]) {
  const s = new ThinkSplitter();
  const events = [...chunks.flatMap((c) => s.push(c)), ...s.end()];
  // keine leeren Stücke
  for (const ev of events) if (ev.type === 'delta' || ev.type === 'reasoning') expect(ev.text).not.toBe('');
  return collect(events);
}

/** [Eingabe, erwartetes Nachdenken, erwarteter Text] */
const CASES: [string, string, string][] = [
  ['<think>Plan.</think>\n\nProsa.', 'Plan.', 'Prosa.'],
  [' \n<think>\nPlan.\n</think>Prosa.', '\nPlan.\n', 'Prosa.'],
  ['</think>Prosa.', '', 'Prosa.'],
  [' \n</think>\nProsa.', '', 'Prosa.'],
  ['Prosa mit <think> darin.', '', 'Prosa mit <think> darin.'],
  ['Prosa.</think> mehr', '', 'Prosa.</think> mehr'],
  ['<think>Offen geblieben', 'Offen geblieben', ''],
  ['<thinking>Prosa</thinking>', '', '<thinking>Prosa</thinking>'],
  ['<thi', '', '<thi'],
  ['</thi', '', '</thi'],
  ['<think>a</thi', 'a</thi', ''],
  ['<think>x</think>y<think>z</think>', 'x', 'y<think>z</think>'],
  ['<think>a <b> </t c <think></think>Prosa', 'a <b> </t c <think>', 'Prosa'],
  ['<think></think>', '', ''],
  ['  \n', '', '  \n'],
  ['  Prosa', '', '  Prosa'],
  ['', '', ''],
];

describe('ThinkSplitter', () => {
  it('trennt Nachdenken und Text am Stück', () => {
    for (const [input, reasoning, text] of CASES) expect(split([input]), JSON.stringify(input)).toEqual({ reasoning, text });
  });

  it('jede Trennstelle über zwei Stückgrenzen ergibt dasselbe (Fuzz)', () => {
    for (const [input, reasoning, text] of CASES)
      for (let i = 0; i <= input.length; i++)
        for (let j = i; j <= input.length; j++) {
          const chunks = [input.slice(0, i), input.slice(i, j), input.slice(j)];
          expect(split(chunks), JSON.stringify(chunks)).toEqual({ reasoning, text });
        }
  });

  it('Zeichen für Zeichen ergibt dasselbe', () => {
    for (const [input, reasoning, text] of CASES) expect(split([...input]), JSON.stringify(input)).toEqual({ reasoning, text });
  });

  it('gibt Text vor dem Ende weiter und hält nur ein angefangenes Tag zurück', () => {
    const s = new ThinkSplitter();
    expect(s.push('<thi')).toEqual([]);
    expect(s.push('nk>Pl')).toEqual([{ type: 'reasoning', text: 'Pl' }]);
    expect(s.push('an</th')).toEqual([{ type: 'reasoning', text: 'an' }]);
    expect(s.push('ink>\n')).toEqual([]);
    expect(s.push('Er ging.')).toEqual([{ type: 'delta', text: 'Er ging.' }]);
    expect(s.push(' <think>')).toEqual([{ type: 'delta', text: ' <think>' }]);
    expect(s.end()).toEqual([]);
    // gewöhnliche Prosa wird sofort weitergegeben
    const p = new ThinkSplitter();
    expect(p.push('Hallo ')).toEqual([{ type: 'delta', text: 'Hallo ' }]);
  });

  it('viel Leerraum vor dem ersten Zeichen, Zeichen für Zeichen: kein quadratischer Aufwand', () => {
    const started = performance.now();
    expect(split([...'\n'.repeat(200000), '<think>', 'a', '</think>', 'b'])).toEqual({ reasoning: 'a', text: 'b' });
    expect(split([...' '.repeat(200000), 'b']).text.length).toBe(200001);
    // großzügige Grenze für langsame CI-Rechner; quadratischer Aufwand bräuchte ein Vielfaches
    expect(performance.now() - started).toBeLessThan(15000);
  }, 30000);

  it('Zufallstexte mit Tag-Bruchstücken: Inhalt bleibt vollständig erhalten', () => {
    const parts = ['<think>', '</think>', '<', '</', '<thi', '>', ' ', '\n', 'a', 'Wort. '];
    let seed = 7;
    const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed % n);
    for (let round = 0; round < 2000; round++) {
      const input = Array.from({ length: 1 + rnd(12) }, () => parts[rnd(parts.length)]).join('');
      const whole = split([input]);
      const chunks: string[] = [];
      for (let k = 0; k < input.length; ) {
        const n = 1 + rnd(5);
        chunks.push(input.slice(k, k + n));
        k += n;
      }
      expect(split(chunks), JSON.stringify(chunks)).toEqual(whole);
      // nichts außer den beiden erkannten Tags und dem Leerraum dazwischen geht verloren
      const lost = input.length - whole.reasoning.length - whole.text.length;
      expect(lost).toBeGreaterThanOrEqual(0);
      if (!/<\/?think>/.test(input)) expect(whole).toEqual({ reasoning: '', text: input });
    }
  });
});

describe('streamChat mit Nachdenken im Text', () => {
  let llm: Server;
  let provider: Provider;
  /** Antworten des Mocks je Modell: Liste von SSE-Datenobjekten */
  const scripts: Record<string, unknown[]> = {};
  const sse = (j: unknown) => `data: ${JSON.stringify(j)}\n\n`;
  const content = (c: string) => ({ choices: [{ delta: { content: c } }] });

  beforeAll(async () => {
    llm = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const model = JSON.parse(body).model as string;
        if (model.startsWith('plainjson')) {
          const text = model === 'plainjson' ? '<think>Erst denken.</think>\n\nFertiger Text.' : '<thi';
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { content: text } }] }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        for (const j of scripts[model]) res.write(sse(j));
        res.end('data: [DONE]\n\n');
      });
    });
    await new Promise<void>((r) => llm.listen(0, '127.0.0.1', () => r()));
    const port = (llm.address() as { port: number }).port;
    provider = { id: 'p', name: 'Mock', kind: 'custom', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'x', models: [], modelsFetchedAt: null, createdAt: '' };
  });

  afterAll(() => llm.close());

  async function run(model: string, script?: unknown[]) {
    if (script) scripts[model] = script;
    const events: StreamEvent[] = [];
    for await (const ev of streamChat({ provider, model, messages: [{ role: 'user', content: 'x' }] })) events.push(ev);
    return { events, ...collect(events), finish: events.filter((e) => e.type === 'finish').map((e) => (e as { reason: string }).reason) };
  }

  it('Tags über mehrere Stücke verteilt: Nachdenken getrennt, Text ohne Tags', async () => {
    const r = await run('inline', [content('<th'), content('ink>Plan'), content(' A.</thi'), content('nk>\n\n'), content('Er ging.'), { choices: [{ delta: {}, finish_reason: 'stop' }] }]);
    expect(r.reasoning).toBe('Plan A.');
    expect(r.text).toBe('Er ging.');
    expect(r.finish).toEqual(['stop']);
  });

  it('natives Nachdenken und Tags im Text: beides ist Nachdenken, in Reihenfolge', async () => {
    const r = await run('mixed', [{ choices: [{ delta: { reasoning: 'A' } }] }, content('<think>B'), { choices: [{ delta: { reasoning_content: 'C' } }] }, content('</think>D'), { choices: [{ delta: {}, finish_reason: 'stop' }] }]);
    expect(r.events.filter((e) => e.type === 'reasoning' || e.type === 'delta')).toEqual([
      { type: 'reasoning', text: 'A' },
      { type: 'reasoning', text: 'B' },
      { type: 'reasoning', text: 'C' },
      { type: 'delta', text: 'D' },
    ]);
  });

  it('ohne schließendes Tag ist alles Nachdenken', async () => {
    const r = await run('unclosed', [content('<think>Ich überlege'), content(' noch'), { choices: [{ delta: {}, finish_reason: 'length' }] }]);
    expect(r.reasoning).toBe('Ich überlege noch');
    expect(r.text).toBe('');
    expect(r.finish).toEqual(['length']);
  });

  it('angefangenes Tag am Ende des Streams bleibt Text', async () => {
    const r = await run('partial', [content('Er sagte <'), content('thi'), { choices: [{ delta: {}, finish_reason: 'stop' }] }]);
    expect(r.text).toBe('Er sagte <thi');
  });

  it('auch ohne finish_reason kommt das zurückgehaltene Tag-Stück noch an', async () => {
    const r = await run('cut', [content('<thi')]);
    expect(r.text).toBe('<thi');
    expect(r.finish).toEqual([]);
  });

  it('Completions-Format (choice.text) wird genauso getrennt', async () => {
    const r = await run('completions', [{ choices: [{ text: '<think>X</th' }] }, { choices: [{ text: 'ink>Y' }] }, { choices: [{ finish_reason: 'stop' }] }]);
    expect(r).toMatchObject({ reasoning: 'X', text: 'Y' });
  });

  it('fertige JSON-Antwort statt Stream wird genauso getrennt', async () => {
    const r = await run('plainjson');
    expect(r).toMatchObject({ reasoning: 'Erst denken.', text: 'Fertiger Text.' });
    expect((await run('plainjson-partial')).text).toBe('<thi');
  });
});
