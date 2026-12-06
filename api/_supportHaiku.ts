const MODEL = 'claude-haiku-5-5';
const COOLDOWN_MS = 5 * 60_000;
let retryAt = 0;

interface ClaudeResponse {
  content?: Array<{ type: string; text?: string }>;
  stop_reason?: string;
}

export async function callSupportHaiku(
  system: string,
  user: string,
  fallback: () => Promise<string>,
): Promise<string> {
  const key = (process.env.ANTHROPIC_SUPPORT_API_KEY || process.env.ANTHROPIC_API_KEY)?.trim();
  if (!key || Date.now() < retryAt) return fallback();

  try {
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'anthropic-version': '2023-06-01',
        'x-api-key': key,
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 2048,
        thinking: { type: 'disabled' },
        system,
        messages: [{ role: 'user', content: user }],
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) {
      const status = response.status;
      const insufficientCredit = status === 400 && /credit balance is too low/i.test(await response.text());
      if (insufficientCredit || [401, 402, 403, 429].includes(status) || status >= 500) {
        retryAt = Date.now() + COOLDOWN_MS;
      }
      console.warn('[supportHaiku] Anthropic HTTP', status);
    } else {
      const result = await response.json() as ClaudeResponse;
      if (result.stop_reason === 'end_turn') {
        const reply = result.content?.filter((block) => block.type === 'text')
          .map((block) => block.text).join('').trim();
        if (reply) return reply;
      }
    }
  } catch {
    retryAt = Date.now() + COOLDOWN_MS;
    console.warn('[supportHaiku] Anthropic indisponível');
  }

  return fallback();
}
