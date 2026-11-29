// Finto endpoint Anthropic per i test di contratto (nessun modello, nessuna chiave).
// Stampa ogni richiesta come riga JSON {path, body}. Alle prime N richieste a
// /v1/messages risponde con uno stream SSE che contiene una sola chiamata di
// strumento presa da TOOL_CALLS (JSON: [{name, input}]); poi risponde 400.
const calls = JSON.parse(process.env.TOOL_CALLS || "[]");
let n = 0;
const ev = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
require("node:http")
  .createServer((q, r) => {
    let b = "";
    q.on("data", (c) => (b += c));
    q.on("end", () => {
      console.log(JSON.stringify({ path: q.url, body: b }));
      const call = q.url.startsWith("/v1/messages") ? calls[n] : undefined;
      if (!call) {
        r.writeHead(400, { "content-type": "application/json" });
        r.end('{"type":"error","error":{"type":"invalid_request_error","message":"finto"}}');
        return;
      }
      n++;
      r.writeHead(200, { "content-type": "text/event-stream" });
      r.end(
        ev("message_start", {
          message: {
            id: `msg_${n}`, type: "message", role: "assistant", model: "claude-haiku-5-5", content: [],
            stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
          },
        }) +
          ev("content_block_start", { index: 0, content_block: { type: "tool_use", id: `toolu_${n}`, name: call.name, input: {} } }) +
          ev("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(call.input) } }) +
          ev("content_block_stop", { index: 0 }) +
          ev("message_delta", { delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 1 } }) +
          ev("message_stop", {}),
      );
    });
  })
  .listen(8080, () => console.log("fake-up"));
