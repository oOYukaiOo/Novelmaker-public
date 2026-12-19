// Ein Client für alle OpenAI-kompatiblen APIs (/v1/chat/completions mit Streaming).
import { t, type Provider, type ProviderModel, type RenderedMessage } from '@novelmaker/shared';
import { Agent, fetch, type Response } from 'undici';

// Lokale Modelle (LM Studio, Ollama) verarbeiten lange Prompts oft viele Minuten, bevor das erste Token kommt.
// Das eingebaute fetch bricht nach 5 Minuten ohne Daten ab („terminated“), daher hier ohne Zeitlimit.
// Abbrechen geht weiterhin über das AbortSignal (Stopp-Knopf, Job abbrechen).
const llmAgent = new Agent({ headersTimeout: 0, bodyTimeout: 0 });

export class LlmError extends Error {
  constructor(
    message: string,
    public status?: number,
  ) {
    super(message);
  }
}

function headers(p: Provider): Record<string, string> {
  const h: Record<string, string> = { 'Content-Type': 'application/json' };
  if (p.apiKey) h.Authorization = `Bearer ${p.apiKey}`;
  if (p.kind === 'openrouter') {
    h['HTTP-Referer'] = 'http://localhost:3000';
    h['X-Title'] = 'Novelmaker';
  }
  return h;
}

async function errorText(res: Response): Promise<string> {
  const body = await res.text().catch(() => '');
  try {
    const j = JSON.parse(body);
    const msg = j?.error?.message ?? j?.message ?? j?.error ?? body;
    const raw = j?.error?.metadata?.raw;
    return `${typeof msg === 'string' ? msg : JSON.stringify(msg)}${raw ? ` (${String(raw).slice(0, 300)})` : ''}`;
  } catch {
    return body.slice(0, 500) || res.statusText;
  }
}

/**
 * Netzwerkfehler lesbar machen: fetch meldet nur „fetch failed“ bzw. „terminated“, der eigentliche Grund
 * (z. B. „connect ECONNREFUSED …“, „other side closed“) steht in `cause`.
 * `connected`: Die Verbindung stand schon (Antwort lief bereits), die Gegenseite hat sie beendet.
 */
function networkError(p: Provider, e: Error, connected = false): LlmError {
  const cause = (e as { cause?: Error & { code?: string } }).cause;
  const error = cause?.message || cause?.code || e.message;
  const vars = { name: p.name, error };
  if (connected || cause?.code === 'UND_ERR_SOCKET') return new LlmError(t('The connection to {name} was interrupted ({error})', vars));
  return new LlmError(t('{name} is unreachable ({error})', vars));
}

export async function fetchModels(p: Provider): Promise<ProviderModel[]> {
  let res: Response;
  try {
    res = await fetch(`${p.baseUrl}/models`, { headers: headers(p), signal: AbortSignal.timeout(20000) });
  } catch (e) {
    throw networkError(p, e as Error);
  }
  if (!res.ok) throw new LlmError(`${p.name}: ${res.status} ${await errorText(res)}`, res.status);
  const j = (await res.json()) as { data?: any[]; models?: any[] };
  const list = j.data ?? j.models ?? [];
  return list
    .filter((m: any) => m.model_spec?.offline !== true)
    .map((m: any): ProviderModel => {
      // Venice.AI: Angaben stehen in model_spec, Preise in USD pro Million Tokens
      const spec = m.model_spec ?? {};
      const vp = spec.pricing;
      const pricing =
        m.pricing && (m.pricing.prompt != null || m.pricing.completion != null)
          ? { prompt: Number(m.pricing.prompt) || 0, completion: Number(m.pricing.completion) || 0 }
          : vp && (vp.input?.usd != null || vp.output?.usd != null)
            ? { prompt: (Number(vp.input?.usd) || 0) / 1e6, completion: (Number(vp.output?.usd) || 0) / 1e6 }
            : undefined;
      const maxOutput = Number(m.top_provider?.max_completion_tokens ?? spec.maxCompletionTokens);
      const name = m.name ?? spec.name;
      return {
        id: String(m.id ?? m.name ?? m.model),
        name: name && name !== m.id ? String(name) : undefined,
        contextLength: m.context_length ?? m.top_provider?.context_length ?? m.max_context_length ?? spec.availableContextTokens ?? undefined,
        maxOutput: maxOutput > 0 ? maxOutput : undefined,
        pricing,
      };
    })
    .filter((m: ProviderModel) => m.id && m.id !== 'undefined')
    .sort((a: ProviderModel, b: ProviderModel) => a.id.localeCompare(b.id));
}

/** Kosten laut Anbieter: OpenRouter in usage.cost, Venice.AI als cost.usd neben usage. */
function usageCost(j: any): number | null {
  if (typeof j.usage?.cost === 'number') return j.usage.cost;
  if (typeof j.cost?.usd === 'number') return j.cost.usd;
  return null;
}

/** finish-Grund, wenn der Stream ohne Abschluss endete oder kaputte Stücke enthielt (Text womöglich unvollständig) */
export const INCOMPLETE = 'incomplete';

export type StreamEvent =
  | { type: 'delta'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'usage'; promptTokens: number | null; completionTokens: number | null; cost: number | null }
  | { type: 'finish'; reason: string };

export interface ChatRequest {
  provider: Provider;
  model: string;
  messages: RenderedMessage[];
  params?: Record<string, unknown>;
  signal?: AbortSignal;
}

const THINK_OPEN = '<think>';
const THINK_CLOSE = '</think>';

/** Länge des längsten Anfangs von `tag`, mit dem `s` endet (ein Tag, das im nächsten Stück weitergehen könnte) */
function partialTagAtEnd(s: string, tag: string): number {
  for (let k = Math.min(tag.length - 1, s.length); k > 0; k--) if (s.endsWith(tag.slice(0, k))) return k;
  return 0;
}

/**
 * Trennt Nachdenken in `<think>…</think>` vom sichtbaren Text, auch wenn die Tags über Stückgrenzen verteilt ankommen.
 * Es zählt nur ein `<think>` ganz am Anfang (nach Leerraum) oder ein einzelnes `</think>` vor jedem Text
 * (manche Modellvorlagen öffnen das Tag schon im Prompt); mitten im Text bleibt ein Tag Prosa.
 * Ohne schließendes Tag ist alles Nachdenken. Zurückgehalten wird nur ein angefangenes Tag.
 */
export class ThinkSplitter {
  private state: 'start' | 'think' | 'gap' | 'text' = 'start';
  /** Leerraum vor dem ersten Zeichen (gehört zum Text, falls kein Tag folgt) */
  private lead = '';
  /** angefangenes Tag */
  private held = '';

  push(chunk: string): StreamEvent[] {
    const out: StreamEvent[] = [];
    let s = this.held + chunk;
    this.held = '';
    while (s) {
      if (this.state === 'text') {
        out.push({ type: 'delta', text: s });
        break;
      }
      if (this.state === 'gap') {
        // Leerraum zwischen </think> und dem Text fällt weg
        s = s.replace(/^\s+/u, '');
        if (s) this.state = 'text';
        continue;
      }
      if (this.state === 'start') {
        const ws = /^\s*/u.exec(s)![0];
        this.lead += ws;
        s = s.slice(ws.length);
        if (!s) break;
        if (s.startsWith(THINK_OPEN)) {
          this.state = 'think';
          s = s.slice(THINK_OPEN.length);
        } else if (s.startsWith(THINK_CLOSE)) {
          this.state = 'gap';
          s = s.slice(THINK_CLOSE.length);
        } else if (THINK_OPEN.startsWith(s) || THINK_CLOSE.startsWith(s)) {
          this.held = s; // noch nicht entscheidbar
          break;
        } else {
          this.state = 'text';
          s = this.lead + s;
        }
        this.lead = '';
        continue;
      }
      const close = s.indexOf(THINK_CLOSE);
      if (close >= 0) {
        if (close) out.push({ type: 'reasoning', text: s.slice(0, close) });
        this.state = 'gap';
        s = s.slice(close + THINK_CLOSE.length);
        continue;
      }
      const keep = partialTagAtEnd(s, THINK_CLOSE);
      if (s.length > keep) out.push({ type: 'reasoning', text: s.slice(0, s.length - keep) });
      this.held = s.slice(s.length - keep);
      break;
    }
    return out;
  }

  /** Am Ende: Zurückgehaltenes ist doch kein Tag */
  end(): StreamEvent[] {
    const s = this.lead + this.held;
    this.lead = this.held = '';
    if (!s) return [];
    return [{ type: this.state === 'think' ? 'reasoning' : 'delta', text: s }];
  }
}

/** Streamt eine Chat-Completion. Wirft LlmError bei HTTP- oder API-Fehlern. */
export async function* streamChat(req: ChatRequest): AsyncGenerator<StreamEvent> {
  const { provider, model, messages, params, signal } = req;
  const think = new ThinkSplitter();
  const body: Record<string, unknown> = { ...(params ?? {}), model, messages, stream: true };
  if (provider.kind === 'openrouter') {
    body.usage = { include: true };
    body.stream_options = { include_usage: true };
  }
  if (provider.kind === 'venice') {
    body.stream_options = { include_usage: true };
    // Venice stellt sonst seinen eigenen System-Prompt vor unseren; eigene venice_parameters aus den Modell-Parametern gehen vor
    const own = body.venice_parameters;
    body.venice_parameters = { include_venice_system_prompt: false, ...(own && typeof own === 'object' ? own : {}) };
  }
  let res: Response;
  try {
    res = await fetch(`${provider.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: headers(provider),
      body: JSON.stringify(body),
      signal,
      dispatcher: llmAgent,
    });
  } catch (e) {
    if ((e as Error).name === 'AbortError') throw e;
    throw networkError(provider, e as Error);
  }
  if (!res.ok || !res.body) throw new LlmError(`${provider.name}: ${res.status} ${await errorText(res)}`, res.status);

  const ctype = res.headers.get('content-type') ?? '';
  if (!ctype.includes('event-stream') && ctype.includes('json')) {
    // Server ignoriert stream=true: dieselben Angaben wie beim Streamen aus der fertigen Antwort lesen
    const j = (await res.json()) as any;
    if (j.error) throw new LlmError(String(j.error.message ?? j.error));
    const choice = j.choices?.[0];
    const message = choice?.message ?? {};
    const reasoning = message.reasoning ?? message.reasoning_content;
    if (typeof reasoning === 'string' && reasoning) yield { type: 'reasoning', text: reasoning };
    const text = typeof message.content === 'string' ? message.content : typeof choice?.text === 'string' ? choice.text : '';
    yield* think.push(text);
    yield* think.end();
    if (choice?.finish_reason) yield { type: 'finish', reason: choice.finish_reason };
    else if (!choice) yield { type: 'finish', reason: INCOMPLETE };
    if (j.usage) yield { type: 'usage', promptTokens: j.usage.prompt_tokens ?? null, completionTokens: j.usage.completion_tokens ?? null, cost: usageCost(j) };
    return;
  }

  const reader = res.body.getReader();
  const read = () =>
    reader.read().catch((e: Error) => {
      if (e.name === 'AbortError') throw e;
      throw networkError(provider, e, true);
    });
  const decoder = new TextDecoder();
  let buf = '';
  // Vollständig ist eine Antwort nur mit Abschluss ([DONE] oder finish_reason) und ohne kaputte Datenzeilen.
  // Sonst endete die Verbindung zu früh oder es fehlen Stücke – der Text ist dann unvollständig.
  let completed = false;
  let malformed = 0;
  try {
    read: for (let last = false; !last; ) {
      const { value, done } = await read();
      if (done) {
        // letzte Zeile ohne abschließenden Zeilenumbruch noch auswerten
        buf += decoder.decode();
        if (!buf.trim()) break;
        buf += '\n';
        last = true;
      } else buf += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, '');
        buf = buf.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data) continue;
        if (data === '[DONE]') {
          completed = true;
          break read;
        }
        let j: any;
        try {
          j = JSON.parse(data);
        } catch {
          malformed++;
          continue;
        }
        if (j.error) throw new LlmError(String(j.error.message ?? JSON.stringify(j.error)));
        const choice = j.choices?.[0];
        const delta = choice?.delta ?? {};
        if (typeof delta.content === 'string' && delta.content) yield* think.push(delta.content);
        const reasoning = delta.reasoning ?? delta.reasoning_content;
        if (typeof reasoning === 'string' && reasoning) yield { type: 'reasoning', text: reasoning };
        if (choice?.text && typeof choice.text === 'string') yield* think.push(choice.text);
        if (choice?.finish_reason) {
          completed = true;
          yield { type: 'finish', reason: choice.finish_reason };
        }
        if (j.usage)
          yield {
            type: 'usage',
            promptTokens: j.usage.prompt_tokens ?? null,
            completionTokens: j.usage.completion_tokens ?? null,
            cost: usageCost(j),
          };
      }
    }
    yield* think.end();
    if (!completed || malformed) yield { type: 'finish', reason: INCOMPLETE };
  } finally {
    // Auch bei vorzeitigem Ende (Wortgrenze erreicht, Fehler) die Verbindung schließen,
    // damit der Anbieter aufhört zu generieren und nicht weiter abrechnet.
    await reader.cancel().catch(() => {});
  }
}

/** Nicht streamend (für Hintergrund-Jobs): sammelt den Stream ein. */
export async function completeChat(req: ChatRequest): Promise<{ text: string; promptTokens: number | null; completionTokens: number | null; cost: number | null; finish: string | null }> {
  let text = '';
  let usage = { promptTokens: null as number | null, completionTokens: null as number | null, cost: null as number | null };
  let finish: string | null = null;
  for await (const ev of streamChat(req)) {
    if (ev.type === 'delta') text += ev.text;
    else if (ev.type === 'usage') usage = { promptTokens: ev.promptTokens, completionTokens: ev.completionTokens, cost: ev.cost };
    else if (ev.type === 'finish') finish = ev.reason;
  }
  return { text, ...usage, finish };
}
