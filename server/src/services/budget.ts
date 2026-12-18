// Fitting a prompt into the model's context window. The parts that grow with the novel are trimmed,
// least important first; the codex, the text being written or checked and the instructions are never
// touched (the idea of LoneWriter's token budget: the compendium is never cut).
// Ported from omugno's fork (a422be2) without its semantic-search part: only the story so far is trimmed,
// keeping the most recent part.
// Room is left for the answer: max_tokens if set, otherwise DEFAULT_ANSWER_RESERVE.
import {
  DEFAULT_ANSWER_RESERVE,
  estimateMessagesTokens,
  estimateTokens,
  renderPrompt,
  t,
  type GenerateRequest,
  type ModelRef,
  type RefValue,
} from '@novelmaker/shared';
import type { DB } from '../db';
import { findModel } from '../repo/llm';
import { prepareRender, type Prepared } from './promptdata';

type Req = GenerateRequest & { chapterId?: string | null; context?: RefValue[] };

/** Tokens the prompt may use with this model, or null when the model's context size is unknown. */
export function promptLimit(db: DB, model: ModelRef | undefined, params: Record<string, unknown>): number | null {
  if (!model?.providerId || !model.modelId) return null;
  const ctx = findModel(db, model.providerId, model.modelId)?.contextLength;
  if (!ctx) return null;
  const maxTokens = Number(params.max_tokens);
  const reserve = Number.isFinite(maxTokens) && maxTokens > 0 ? maxTokens : DEFAULT_ANSWER_RESERVE;
  return Math.max(1024, ctx - reserve);
}

/** How many tokens the story so far takes in this prompt's data. */
function storyTokens(prep: Prepared): number {
  const r = renderPrompt({ type: prep.prompt.type, messages: [{ type: 'user', text: '{storySoFar}', format: 'aic2' }], inputs: [] }, prep.data);
  return estimateTokens(r.messages[0]?.content ?? '');
}

export interface FitResult {
  prep: Prepared;
  storyTrimmed: boolean;
  limit: number | null;
  tokens: number;
}

/** Trims the story so far until the prompt fits `limit`. `first` is the untrimmed render (reused when it fits). */
export function fitPrompt(db: DB, body: Req, first: Prepared, limit: number | null): FitResult {
  const firstTokens = estimateMessagesTokens(first.result.messages);
  if (limit == null || firstTokens <= limit) return { prep: first, storyTrimmed: false, limit, tokens: firstTokens };
  const withoutStory = renderPrompt(first.prompt, { ...first.data, storySoFarMaxTokens: 0 });
  const minTokens = estimateMessagesTokens(withoutStory.messages);
  const usedByStory = firstTokens - minTokens;
  if (usedByStory <= 0) return { prep: first, storyTrimmed: false, limit, tokens: firstTokens };
  const raw = storyTokens(first);
  const room = limit > minTokens + 50 ? Math.floor(((limit - minTokens - 50) * raw) / Math.max(raw, usedByStory)) : 0;
  let story = Math.max(0, room);
  let prep = prepareRender(db, { ...body, storySoFarMaxTokens: story } as Req);
  let tokens = estimateMessagesTokens(prep.result.messages);
  if (tokens > limit && story > 0) {
    story = limit > minTokens + 50 ? Math.max(0, Math.floor((story * (limit - minTokens - 50)) / Math.max(1, tokens - minTokens))) : 0;
    prep = prepareRender(db, { ...body, storySoFarMaxTokens: story } as Req);
    tokens = estimateMessagesTokens(prep.result.messages);
  }
  return { prep, storyTrimmed: tokens < firstTokens, limit, tokens };
}

/** Info lines for the warnings list: what was trimmed, or that it still does not fit. */
export function fitNotes(f: FitResult): { level: 'info' | 'warning'; message: string }[] {
  const out: { level: 'info' | 'warning'; message: string }[] = [];
  if (f.storyTrimmed) out.push({ level: 'info', message: t('To fit the context window, the story so far keeps only the most recent part.') });
  if (f.limit != null && f.tokens > f.limit)
    out.push({ level: 'warning', message: t('Even after trimming, the prompt (≈{tokens} tokens) is larger than the room the model has ({limit}).', { tokens: f.tokens, limit: f.limit }) });
  return out;
}
