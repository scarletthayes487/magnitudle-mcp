// Magnitudle MCP connector: daily estimation game tools for Claude.
// Remote MCP server (Streamable HTTP, stateless JSON-RPC). All tools are
// read-only computations over the public daily question feed.
const FEED = "https://www.magnitudle.net/api/app/today";

const TOOLS = [
  {
    name: "get_daily_question",
    title: "Get today's Magnitudle question",
    description: "Returns today's Magnitudle estimation rounds: the objects to estimate (name and variant) and the round count. Answers are not included; use score_guess after the user guesses.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { title: "Get today's Magnitudle question", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }
  },
  {
    name: "score_guess",
    title: "Score a size guess",
    description: "Scores a user's size guess for one of today's rounds. Input: round_index (0-based) and guess_meters (the guessed size in meters, a positive number). Returns the true size, the ratio between guess and truth, and a band: spot on, close, warm, or far. Use after the user makes a guess for that round.",
    inputSchema: {
      type: "object",
      properties: {
        round_index: { type: "integer", minimum: 0, description: "0-based index of today's round" },
        guess_meters: { type: "number", exclusiveMinimum: 0, description: "The guessed size in meters" }
      },
      required: ["round_index", "guess_meters"],
      additionalProperties: false
    },
    annotations: { title: "Score a size guess", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }
  },
  {
    name: "get_scale_hint",
    title: "Get a scale hint",
    description: "Returns a scale hint for one of today's rounds without revealing the answer: the order of magnitude to think in and a familiar comparison object. Input: round_index (0-based). Use when the user asks for help before guessing.",
    inputSchema: {
      type: "object",
      properties: {
        round_index: { type: "integer", minimum: 0, description: "0-based index of today's round" }
      },
      required: ["round_index"],
      additionalProperties: false
    },
    annotations: { title: "Get a scale hint", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }
  }
];

async function loadRounds() {
  const res = await fetch(FEED, { headers: { "user-agent": "MagnitudleMCP/1.0 (+https://www.magnitudle.net/)" } });
  if (!res.ok) throw new Error("Daily question feed unavailable (HTTP " + res.status + ")");
  const data = await res.json();
  const rounds = (((data || {}).sizeItUp || {}).regular || {}).rounds || [];
  return { date: data.gameToday || null, rounds };
}

function bandFor(ratio) {
  const r = Math.max(ratio, 1 / ratio);
  if (r <= 1.25) return "spot on";
  if (r <= 2) return "close";
  if (r <= 5) return "warm";
  return "far";
}

function magnitudeHint(m) {
  if (m < 0.01) return { scale: "millimeters", compare: "about the width of a grain of rice" };
  if (m < 0.1) return { scale: "centimeters", compare: "about the length of a paperclip" };
  if (m < 1) return { scale: "tens of centimeters", compare: "about the height of a house cat" };
  if (m < 10) return { scale: "meters", compare: "about the height of a room or a small tree" };
  if (m < 100) return { scale: "tens of meters", compare: "about the length of a city block" };
  if (m < 1000) return { scale: "hundreds of meters", compare: "about the height of a skyscraper" };
  if (m < 10000) return { scale: "kilometers", compare: "about the height of a tall mountain" };
  return { scale: "tens of kilometers or more", compare: "about the width of a city" };
}

async function callTool(name, args) {
  const { date, rounds } = await loadRounds();
  if (!rounds.length) throw new Error("No rounds available for today yet. Try again later.");
  if (name === "get_daily_question") {
    return {
      date,
      round_count: rounds.length,
      rounds: rounds.map((r, i) => ({ round_index: i, name: r.target.name, variant: r.target.sub || null })),
      how_to_play: "Guess each object's size in meters, then call score_guess with the round_index and your guess. One guess per round per day is the house rule at magnitudle.net."
    };
  }
  const idx = args && args.round_index;
  if (!Number.isInteger(idx) || idx < 0 || idx >= rounds.length) throw new Error("round_index must be between 0 and " + (rounds.length - 1));
  const target = rounds[idx].target;
  if (name === "get_scale_hint") {
    const h = magnitudeHint(target.realM);
    return { round_index: idx, name: target.name, variant: target.sub || null, scale: h.scale, comparison: h.compare };
  }
  if (name === "score_guess") {
    const guess = args && args.guess_meters;
    if (typeof guess !== "number" || !(guess > 0)) throw new Error("guess_meters must be a positive number");
    const ratio = guess / target.realM;
    return {
      round_index: idx,
      name: target.name,
      variant: target.sub || null,
      guess_meters: guess,
      true_meters: target.realM,
      ratio: Math.round(ratio * 1000) / 1000,
      band: bandFor(ratio),
      message: "The true size is " + target.realM + " m. Your guess was " + (ratio >= 1 ? "over" : "under") + " by a factor of " + (Math.round(Math.max(ratio, 1 / ratio) * 100) / 100) + "."
    };
  }
  throw new Error("Unknown tool: " + name);
}

function rpcResult(id, result) { return { jsonrpc: "2.0", id, result }; }
function rpcError(id, code, message) { return { jsonrpc: "2.0", id, error: { code, message } }; }

async function handleRpc(msg) {
  const { id, method, params } = msg || {};
  if (method === "initialize") {
    return rpcResult(id, {
      protocolVersion: (params && params.protocolVersion) || "2025-03-26",
      capabilities: { tools: {} },
      serverInfo: { name: "magnitudle", title: "Magnitudle", version: "1.0.0" },
      instructions: "Magnitudle is a free daily estimation game. Call get_daily_question to start today's rounds, let the user guess each object's size in meters, then score each guess with score_guess. Offer get_scale_hint when the user wants help. Keep one guess per round."
    });
  }
  if (method === "notifications/initialized") return null;
  if (method === "ping") return rpcResult(id, {});
  if (method === "tools/list") return rpcResult(id, { tools: TOOLS });
  if (method === "tools/call") {
    try {
      const out = await callTool(params && params.name, (params && params.arguments) || {});
      return rpcResult(id, { content: [{ type: "text", text: JSON.stringify(out, null, 2) }], structuredContent: out, isError: false });
    } catch (e) {
      return rpcResult(id, { content: [{ type: "text", text: String(e && e.message || e) }], isError: true });
    }
  }
  return rpcError(id, -32601, "Method not found: " + method);
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
      return new Response(JSON.stringify({ name: "Magnitudle MCP", version: "1.0.0", mcp: "/mcp", website: "https://www.magnitudle.net/" }), { headers: { "content-type": "application/json" } });
    }
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
    let body;
    try { body = await request.json(); } catch { return Response.json(rpcError(null, -32700, "Parse error"), { status: 400 }); }
    const messages = Array.isArray(body) ? body : [body];
    const replies = [];
    for (const m of messages) {
      const r = await handleRpc(m);
      if (r) replies.push(r);
    }
    if (!replies.length) return new Response(null, { status: 202 });
    return Response.json(Array.isArray(body) ? replies : replies[0], { headers: { "content-type": "application/json" } });
  }
};
