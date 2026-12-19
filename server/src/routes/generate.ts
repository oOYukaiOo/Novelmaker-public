import type { FastifyInstance } from 'fastify';
import { estimateMessagesTokens, t, type EstimateResult, type GenerateRequest, type PreviewResult, type RefValue } from '@novelmaker/shared';
import type { AppContext } from '../app';
import { HttpError } from '../db';
import { listMessages } from '../repo/chat';
import { getProvider } from '../repo/llm';
import { INCOMPLETE } from '../llm/client';
import { buildParams, estimateGeneration, runGeneration, SseWriter } from '../services/generate';
import { prepareRender, type Prepared } from '../services/promptdata';
import { fitNotes, fitPrompt, promptLimit } from '../services/budget';

type Req = GenerateRequest & { chapterId?: string | null; context?: RefValue[] };

function withChatHistory(ctx: AppContext, req: Req): Req {
  if (req.chatThreadId && !req.chatHistory) {
    const history = listMessages(ctx.db, req.chatThreadId).map((m) => ({ role: m.role, content: m.content }));
    return { ...req, chatHistory: history };
  }
  return req;
}

export function registerGenerateRoutes(app: FastifyInstance, ctx: AppContext) {
  const { db } = ctx;

  /** Renders the prompt and fits it into the model's context window (services/budget.ts); trims become info warnings. */
  const preparePrompt = (body: Req): Prepared => {
    const first = prepareRender(db, body);
    if (!body.model) return first;
    // a copy: buildParams may add warnings, which the routes' own buildParams call adds again
    const limit = promptLimit(db, body.model, buildParams(db, body.model, { ...first, result: { ...first.result, warnings: [] } }, body.params).params);
    const fit = fitPrompt(db, body, first, limit);
    fit.prep.result.warnings.push(...fitNotes(fit));
    return fit.prep;
  };

  /** Fertig gerenderte Nachrichten, Warnungen, Token-Zahl und Kodex-Auswahl – ohne KI-Aufruf. */
  app.post<{ Body: Req }>('/api/preview', async (req): Promise<PreviewResult & { params?: Record<string, unknown> }> => {
    const body = withChatHistory(ctx, req.body);
    const prep = preparePrompt(body);
    const params = body.model ? buildParams(db, body.model, prep, body.params).params : undefined;
    return {
      messages: prep.result.messages,
      warnings: prep.result.warnings,
      tokens: estimateMessagesTokens(prep.result.messages),
      codex: prep.result.codex,
      params,
      estimate: params ? estimateGeneration(db, body, prep, params) : undefined,
    };
  });

  /** Nur Tokens/Kosten schätzen (leichter als die Vorschau, für die Anzeige neben „Generieren“). */
  app.post<{ Body: Req }>('/api/estimate', async (req): Promise<EstimateResult> => {
    const body = withChatHistory(ctx, req.body);
    const prep = preparePrompt(body);
    const params = body.model ? buildParams(db, body.model, prep, body.params).params : {};
    return { ...estimateGeneration(db, body, prep, params), warnings: prep.result.warnings };
  });

  /** Generierung mit Streaming (SSE). Abbruch: Verbindung schließen. */
  app.post<{ Body: Req }>('/api/generate', async (req, reply) => {
    const body = withChatHistory(ctx, req.body);
    if (!body.model?.providerId || !body.model.modelId) throw new HttpError(400, t('No model selected.'));
    const provider = getProvider(db, body.model.providerId);
    const prep = preparePrompt(body);
    if (!prep.result.messages.length) throw new HttpError(400, t('The prompt doesn’t produce any messages.'));
    const { params, outputLimit } = buildParams(db, body.model, prep, body.params);

    reply.hijack();
    const sse = new SseWriter(reply.raw);
    sse.send('meta', { warnings: prep.result.warnings, promptTokens: estimateMessagesTokens(prep.result.messages), params });
    const result = await runGeneration({
      db,
      provider,
      modelId: body.model.modelId,
      messages: prep.result.messages,
      params,
      outputLimit,
      log: { novelId: body.novelId, promptId: prep.prompt.id, promptName: prep.prompt.name, kind: body.kind },
      signal: sse.abort.signal,
      onEvent: (ev) => {
        if (ev.type === 'delta') sse.send('delta', { text: ev.text });
        else if (ev.type === 'reasoning') sse.send('reasoning', { text: ev.text });
      },
    });
    // Unvollständiger Stream mit Teiltext: als done mit finish='incomplete' senden, damit der Text im Editor bleibt (FinishNote warnt)
    if (result.status === 'error' && !(result.finish === INCOMPLETE && result.text))
      sse.send('error', { message: result.error, logId: result.logId });
    else
      sse.send('done', {
        logId: result.logId,
        promptTokens: result.promptTokens,
        completionTokens: result.completionTokens,
        cost: result.cost,
        finish: result.finish,
        durationMs: result.durationMs,
        status: result.status,
        // an der Wortgrenze aufs letzte Satzende gekürzt: ersetzt den gestreamten Text
        ...(result.finish === 'length-words' ? { text: result.text } : {}),
      });
    sse.end();
  });
}
