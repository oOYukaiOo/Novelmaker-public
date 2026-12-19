// Fetch-Hilfen für die REST-API und SSE-Streams.

export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message);
  }
}

// Deletions made in THIS tab. A save that gets 404 for something deleted here is expected (stop quietly); a 404 for
// anything else means another tab or window deleted it, and the words typed here must not be dropped (scope.ts).
const deletedHere = new Set<string>();
let containerDeletedAt = 0;
function noteDeleted(url: string) {
  const m = url.match(/^\/api\/(scenes|chapters|acts|novels|series)\/([^/?]+)(?:\?.*)?$/); // also `?volumes=delete`; not sub-resources like /cover
  if (!m) return;
  deletedHere.add(m[2]);
  if (m[1] !== 'scenes') containerDeletedAt = Date.now();
}
/** True if this tab deleted the scene, its novel, or (in the last 30 s) a chapter/act/novel that may have held it. */
export function wasDeletedHere(sceneId: string, novelId: string): boolean {
  return deletedHere.has(sceneId) || deletedHere.has(novelId) || Date.now() - containerDeletedAt < 30_000;
}

async function request<T>(method: string, url: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal,
  });
  if (!res.ok) {
    let msg = res.statusText;
    try {
      const j = await res.json();
      msg = j.error ?? msg;
    } catch {
      /* kein JSON */
    }
    throw new ApiError(msg, res.status);
  }
  const ct = res.headers.get('content-type') ?? '';
  if (ct.includes('application/json')) return (await res.json()) as T;
  return (await res.text()) as unknown as T;
}

export const api = {
  get: <T>(url: string) => request<T>('GET', url),
  post: <T>(url: string, body: unknown = {}, signal?: AbortSignal) => request<T>('POST', url, body, signal),
  patch: <T>(url: string, body: unknown) => request<T>('PATCH', url, body),
  put: <T>(url: string, body: unknown) => request<T>('PUT', url, body),
  del: async <T = { ok: boolean }>(url: string) => {
    const r = await request<T>('DELETE', url);
    noteDeleted(url);
    return r;
  },
};

export interface SseHandlers {
  onEvent: (event: string, data: any) => void;
}

/** POST mit Server-Sent-Events-Antwort. Abbruch über signal. */
export async function streamSSE(url: string, body: unknown, handlers: SseHandlers, signal?: AbortSignal): Promise<void> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok || !res.body) {
    let msg = res.statusText;
    try {
      msg = (await res.json()).error ?? msg;
    } catch {
      /* */
    }
    throw new ApiError(msg, res.status);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      let event = 'message';
      let data = '';
      for (const line of block.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data += line.slice(5).trim();
      }
      if (!data) continue;
      try {
        handlers.onEvent(event, JSON.parse(data));
      } catch (e) {
        console.error(e);
      }
    }
  }
}

export async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
}

/** Formatiert kopieren (Überschriften, kursiv … bleiben z. B. in Word erhalten), mit Klartext für andere Ziele. */
export async function copyRich(html: string, text: string) {
  try {
    if (typeof ClipboardItem === 'undefined') throw new Error('ClipboardItem fehlt');
    await navigator.clipboard.write([
      new ClipboardItem({
        'text/html': new Blob([`<html><head><meta charset="utf-8"></head><body>${html}</body></html>`], { type: 'text/html' }),
        'text/plain': new Blob([text], { type: 'text/plain' }),
      }),
    ]);
  } catch {
    // Ausweichweg: unsichtbar einfügen, markieren, kopieren
    const div = document.createElement('div');
    div.innerHTML = html;
    div.contentEditable = 'true';
    Object.assign(div.style, { position: 'fixed', left: '-10000px', top: '0' });
    document.body.appendChild(div);
    const range = document.createRange();
    range.selectNodeContents(div);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    const ok = document.execCommand('copy');
    sel?.removeAllRanges();
    div.remove();
    if (!ok) await copyText(text);
  }
}

export function download(url: string) {
  const a = document.createElement('a');
  a.href = url;
  a.download = '';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

export function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1] ?? '');
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
}
