/**
 * The debate talks to MiniMax and nothing else (the fork's policy; OpenRouter and every other host
 * are refused, never fallen back to).
 */
const HOSTS = new Set(["api.minimax.io", "api.minimaxi.com"]);

export function requireMiniMax(baseURL: string): void {
  const url = new URL(baseURL);
  if (url.protocol !== "https:" || !HOSTS.has(url.hostname)) {
    throw new Error(`the debate runs on MiniMax only (${[...HOSTS].join(", ")}), not ${url.origin}`);
  }
}

/** A chat request as MiniMax wants it: reasoning kept out of the text, its own output-cap name. */
export function miniMaxBody(body: Record<string, unknown>): Record<string, unknown> {
  const { max_tokens, ...rest } = body;
  return {
    ...rest,
    ...(max_tokens !== undefined ? { max_completion_tokens: max_tokens } : {}),
    reasoning_split: true,
    thinking: { type: "adaptive" },
  };
}
