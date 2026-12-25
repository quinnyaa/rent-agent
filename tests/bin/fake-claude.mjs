#!/usr/bin/env node
// Фейковий `claude -p --input-format stream-json` для тестів: рахує одночасні процеси, повертає аргументи у result
import { appendFileSync } from 'node:fs';
const log = process.env.FAKE_CLAUDE_LOG;
let input = '';
for await (const chunk of process.stdin) input += chunk;
appendFileSync(log, `start ${Date.now()}\n`);
await new Promise((r) => setTimeout(r, 200));
appendFileSync(log, `end ${Date.now()}\n`);
const args = process.argv.slice(2);
// Повідомлення stream-json: { type: 'user', message: { content: [...] } }
const content = JSON.parse(input).message.content;
const prompt = content.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
const say = (obj) => console.log(JSON.stringify(obj));
say({ type: 'system', subtype: 'init' });
// Прострочений вхід: саме так відповідає справжній CLI (перевірка через промпт або env FAKE_CLAUDE_FAIL=auth)
if (prompt.includes('AUTHFAIL') || process.env.FAKE_CLAUDE_FAIL === 'auth') {
  say({ type: 'result', subtype: 'success', is_error: true, result: 'Failed to authenticate. API Error: 401 OAuth access token has expired. Re-authenticate to continue.' });
  process.exit(1);
}
if (prompt.includes('LIMIT')) {
  say({ type: 'result', is_error: true, result: 'Claude AI usage limit reached' });
  process.exit(1);
}
// FAKE_CLAUDE_REPLY=text: валідна відповідь аналізу тексту (TextResult); аргументи виклику — у FAKE_CLAUDE_ARGS
if (process.env.FAKE_CLAUDE_REPLY === 'text') {
  if (process.env.FAKE_CLAUDE_ARGS) appendFileSync(process.env.FAKE_CLAUDE_ARGS, JSON.stringify(args) + '\n');
  const text = { verdict: 'maybe', score: 6, reasons: ['ок'], red_flags: [], extracted: {}, summary_uk: 'тест' };
  say({ type: 'result', is_error: false, num_turns: 1, result: JSON.stringify(text) });
  process.exit(0);
}
const result = {
  args,
  hasKey: !!process.env.ANTHROPIC_API_KEY,
  sonnetId: process.env.ANTHROPIC_DEFAULT_SONNET_MODEL ?? null,
  thinking: process.env.MAX_THINKING_TOKENS ?? null,
  blocks: content.map((b) => b.type),
};
say({
  type: 'result',
  is_error: false,
  num_turns: 1,
  total_cost_usd: 0.01,
  // Крім основної моделі, CLI буває викликає службову (haiku) — вона йде першою, щоб тест це ловив
  modelUsage: {
    'claude-haiku-5-5': { inputTokens: 100, outputTokens: 20, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
    'claude-sonnet-5-5': { inputTokens: 100, outputTokens: 10, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
  },
  result: '```json\n' + JSON.stringify(result) + '\n```',
});
