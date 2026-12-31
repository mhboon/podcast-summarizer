import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { UserError } from './errors';

export interface Llm {
  complete(opts: { system: string; user: string; maxTokens?: number }): Promise<string>;
}

export const DEFAULT_MODEL = 'claude-sonnet-5-5';

/**
 * The `claude` CLI (Claude Code) in print mode, which uses the person's own Claude login,
 * so no API key is needed. Tools are disabled and it runs outside the repo, so it only completes text.
 * Not for the server, which runs no LLM.
 */
export function claudeCliLlm(model = process.env.PODCAST_MODEL ?? DEFAULT_MODEL): Llm {
  return {
    complete({ system, user }) {
      return new Promise((res, rej) => {
        const p = spawn('claude', ['-p', '--model', model, '--system-prompt', system, '--tools', '', '--no-session-persistence', '--output-format', 'text'], {
          cwd: tmpdir(),
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        let out = '';
        let err = '';
        p.stdout.on('data', (d: Buffer) => (out += d));
        p.stderr.on('data', (d: Buffer) => (err += d));
        p.on('error', (e) => rej(new UserError(`Could not run the claude CLI: ${e.message}. Install Claude Code and log in.`)));
        p.on('close', (code) => (code === 0 ? res(out.trim()) : rej(new Error(`claude CLI exited with ${code}: ${(err || out).slice(-500)}`))));
        p.stdin.end(user);
      });
    },
  };
}
