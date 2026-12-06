/**
 * Shared HTTP helper for the data scripts.
 *
 * Jolpica rejects some User-Agent strings with a 403 (a bare "Mozilla/5.0" is
 * refused, while a descriptive one is accepted) and answers rate limits with a
 * 403 as well. So every request is paced below the documented 4 req/s, a 403
 * first switches to another descriptive agent, and anything still failing is
 * retried with a growing pause instead of hammering the API.
 */
const AGENTS = [
  "F1Calendar/2.0 (+https://f1.tomsix.xyz)",
  "F1Calendar/2.0",
  "curl/8.0",
];

/** One request every 400 ms keeps the whole run under the API limit. */
const GAP_MS = 400;
let nextSlot = 0;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function pace() {
  const now = Date.now();
  const slot = Math.max(now, nextSlot);
  nextSlot = slot + GAP_MS;
  if (slot > now) await sleep(slot - now);
}

/**
 * Fetches JSON with pacing, User-Agent fallback and backoff.
 */
export async function getJson(url, options = {}) {
  const { attempt = 0, agent = 0, ...init } = options;
  const headers = {
    Accept: "application/json",
    "User-Agent": AGENTS[Math.min(agent, AGENTS.length - 1)],
    ...(init.headers || {}),
  };

  await pace();

  let response;
  try {
    response = await fetch(url, { ...init, headers });
  } catch (error) {
    if (attempt >= 5) throw error;
    await sleep(1500 * (attempt + 1));
    return getJson(url, { ...options, attempt: attempt + 1 });
  }

  if (response.ok) return response.json();

  const retryable = response.status === 403 || response.status === 429 || response.status >= 500;
  if (retryable && attempt < 6) {
    // A 403 can mean "wrong agent" or "slow down". Try the next agent once,
    // then back off properly — the limit is a few requests per second.
    const switchAgent = response.status === 403 && agent + 1 < AGENTS.length && attempt < 2;
    await sleep(switchAgent ? 500 : 2000 * (attempt + 1));
    return getJson(url, { ...options, attempt: attempt + 1, agent: switchAgent ? agent + 1 : agent });
  }

  throw new Error(url + " " + response.status + " (agent: " + headers["User-Agent"] + ")");
}

export { sleep };
