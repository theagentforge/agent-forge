import { env } from "cloudflare:workers";

// ADR 0160: DeepSeek V4 Pro, the ranked heavyweight these tests script, moved from Workers AI to OpenRouter. Tests that
// script their models through a mocked `env.AI.run` pass this fetcher to processQueue, so an OpenRouter chat call is
// answered by the same mock (called with the OpenRouter model string) and returned in OpenRouter's shape.

/** processQueue's env with a test OpenRouter key, so OpenRouter routes play. */
export const withOpenRouterKey = (e: Env = env) => ({ ...e, OPENROUTER_API_KEY: "test-key" }) as Env & { OPENROUTER_API_KEY: string };

/** A fetcher for processQueue: OpenRouter's key API, and chat calls answered by the mocked `env.AI.run`. */
export const openRouterBridge = (async (url: string | URL | Request, init?: RequestInit) => {
  const u = String(url);
  if (u.endsWith("/api/v1/key")) return Response.json({ data: { limit: null, limit_remaining: null, usage: 1, byok_usage_monthly: 0 } });
  if (!u.endsWith("/api/v1/chat/completions")) return new Response("not mocked", { status: 404 });
  const body = JSON.parse(String(init?.body ?? "{}")) as { model: string; messages: unknown[]; tools?: unknown[] };
  const reply = (await (env.AI.run as unknown as (m: string, i: unknown) => Promise<{ choices: unknown[]; usage?: Record<string, number> }>)(body.model, { messages: body.messages, tools: body.tools })) ?? { choices: [] };
  return Response.json({ ...reply, usage: { prompt_tokens: 0, completion_tokens: 0, ...reply.usage, cost: 0.001, is_byok: false }, provider: "DeepInfra", model: body.model });
}) as unknown as typeof fetch;
