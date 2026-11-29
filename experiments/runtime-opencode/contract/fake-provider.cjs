// Finto endpoint Anthropic per i test di contratto e per scripts/capture-fake.ts
// (nessun modello, nessuna chiave). Stampa ogni richiesta come riga JSON {path, body}.
//
// Due modi di rispondere a /v1/messages, nell'ordine:
// - SCRIPT (JSON: {"<marcatore>": [passo, ...]}): se il corpo contiene un marcatore,
//   risponde con il passo successivo di quel marcatore. Un passo e' uno di
//     {text, usage?}                      testo finale (stop_reason end_turn)
//     {tool: {name, input}, usage?}       una chiamata di strumento (stop_reason tool_use)
//     {text, chunks, delayMs, usage?}     testo lento: `chunks` pezzi a `delayMs` l'uno
//   `usage` = {input_tokens, output_tokens}; serve a far calcolare un costo a OpenCode.
//   Finiti i passi del marcatore: 400.
// - TOOL_CALLS (JSON: [{name, input}]): alle prime N richieste senza marcatore una
//   chiamata di strumento ciascuna; poi 400.
const calls = JSON.parse(process.env.TOOL_CALLS || "[]");
const script = JSON.parse(process.env.SCRIPT || "{}");
const used = {};
let n = 0;
let ids = 0;
const ev = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
const DEFAULT_USAGE = { input_tokens: 1, output_tokens: 1 };

function start(usage) {
  ids++;
  return ev("message_start", {
    message: {
      id: `msg_${ids}`, type: "message", role: "assistant", model: "claude-haiku-5-5", content: [],
      stop_reason: null, stop_sequence: null, usage: { input_tokens: usage.input_tokens, output_tokens: 1 },
    },
  });
}
const end = (reason, usage) =>
  ev("message_delta", { delta: { stop_reason: reason, stop_sequence: null }, usage: { output_tokens: usage.output_tokens } }) +
  ev("message_stop", {});

function toolStream(call, usage) {
  return (
    start(usage) +
    ev("content_block_start", { index: 0, content_block: { type: "tool_use", id: `toolu_${ids}`, name: call.name, input: {} } }) +
    ev("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(call.input) } }) +
    ev("content_block_stop", { index: 0 }) +
    end("tool_use", usage)
  );
}

function sendStep(r, step) {
  const usage = step.usage || DEFAULT_USAGE;
  r.writeHead(200, { "content-type": "text/event-stream" });
  if (step.tool) return r.end(toolStream(step.tool, usage));
  const head = start(usage) + ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
  const delta = (text) => ev("content_block_delta", { index: 0, delta: { type: "text_delta", text } });
  const tail = ev("content_block_stop", { index: 0 }) + end("end_turn", usage);
  if (!step.chunks) return r.end(head + delta(step.text) + tail);
  // testo lento: si interrompe se il client chiude la connessione (interrupt)
  r.write(head);
  let i = 0;
  const timer = setInterval(() => {
    if (r.destroyed) return clearInterval(timer);
    if (i++ < step.chunks) return void r.write(delta(step.text));
    clearInterval(timer);
    r.end(tail);
  }, step.delayMs || 500);
  r.on("close", () => clearInterval(timer));
}

require("node:http")
  .createServer((q, r) => {
    let b = "";
    q.on("data", (c) => (b += c));
    q.on("end", () => {
      console.log(JSON.stringify({ path: q.url, body: b }));
      if (q.url.startsWith("/v1/messages")) {
        const marker = Object.keys(script).find((m) => b.includes(m));
        if (marker !== undefined) {
          const i = used[marker] || 0;
          used[marker] = i + 1;
          const step = script[marker][i];
          if (step) return sendStep(r, step);
        } else if (calls[n]) {
          return sendStep(r, { tool: calls[n++] });
        }
      }
      r.writeHead(400, { "content-type": "application/json" });
      r.end('{"type":"error","error":{"type":"invalid_request_error","message":"finto"}}');
    });
  })
  .listen(8080, () => console.log("fake-up"));
