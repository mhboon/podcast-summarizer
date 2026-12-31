import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { UserError } from './errors';
import { claudeCliLlm } from './llm';
import { runPipeline } from './pipeline';
import { FasterWhisperEngine } from './transcribe/faster-whisper';

const USAGE = `Usage: npm run summarize -- <mp3-or-rss-url> [options]
  --episode <latest|title|YYYY-MM-DD>   episode of an RSS feed (default latest)
  --prompt <text> | --prompt-file <f>   what to focus on
  --language <code>                     e.g. nl (default: auto-detect)
  --glossary <file.json>                names: corrections + initial prompt (see trial/)
  --initial-prompt-file <file>          names given to the transcription engine
  --qa                                  add a section with the key questions asked and their answers
  --qa-guest <name>                     add a Q&A section with this guest
  --out <dir>                           output directory (default runs/<date>)
  --cache <dir>                         cache directory (default cache)`;

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      episode: { type: 'string' },
      prompt: { type: 'string' },
      'prompt-file': { type: 'string' },
      language: { type: 'string' },
      glossary: { type: 'string' },
      'initial-prompt-file': { type: 'string' },
      'qa-guest': { type: 'string' },
      qa: { type: 'boolean' },
      out: { type: 'string' },
      cache: { type: 'string' },
    },
  });
  if (positionals.length !== 1) throw new UserError(USAGE);
  const prompt = values['prompt-file'] ? await readFile(values['prompt-file'], 'utf8') : values.prompt;
  const glossary = values.glossary ? JSON.parse(await readFile(values.glossary, 'utf8')) : undefined;
  const t = Date.now();
  const res = await runPipeline(
    {
      sourceUrl: positionals[0],
      episode: values.episode,
      prompt,
      language: values.language,
      qa: values.qa,
      qaGuest: values['qa-guest'],
      initialPromptFile: values['initial-prompt-file'],
      glossary,
    },
    {
      engine: new FasterWhisperEngine(),
      llm: claudeCliLlm(),
      outDir: values.out ?? `runs/${new Date().toISOString().slice(0, 10)}`,
      cacheDir: values.cache ?? 'cache',
      onProgress: (s, d) => console.error(`[${Math.round((Date.now() - t) / 1000)}s] ${s}${d ? ` ${d}` : ''}`),
    },
  );
  console.error(JSON.stringify({ timings: res.timings, findings: res.findings.length, unclear: res.unclear.length }));
}

main().catch((e) => {
  console.error(e instanceof UserError ? e.message : e);
  process.exit(1);
});
