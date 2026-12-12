import Anthropic from '@anthropic-ai/sdk';
import { UserError } from './errors';

export interface Llm {
  complete(opts: { system: string; user: string; maxTokens?: number }): Promise<string>;
}

export const DEFAULT_MODEL = 'claude-sonnet-5-5';

/** Anthropic API. On AWS this is swapped for a Bedrock implementation of the same interface. */
export function anthropicLlm(model = process.env.PODCAST_MODEL ?? DEFAULT_MODEL): Llm {
  if (!process.env.ANTHROPIC_API_KEY) {
    throw new UserError('ANTHROPIC_API_KEY is not set. Export it in the environment (it is never stored in the repo).');
  }
  const client = new Anthropic();
  return {
    async complete({ system, user, maxTokens = 8000 }) {
      const res = await client.messages.create({ model, max_tokens: maxTokens, system, messages: [{ role: 'user', content: user }] });
      return res.content.map((b) => (b.type === 'text' ? b.text : '')).join('').trim();
    },
  };
}
