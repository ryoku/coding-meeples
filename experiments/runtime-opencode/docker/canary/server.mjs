// Sidecar canary: registra ogni richiesta HTTP ricevuta sulla rete rt-exp.
// Una riga JSON {at, method, path} per richiesta, aggiunta a HITS_FILE;
// risponde 200 con corpo vuoto. Nessuna dipendenza oltre a node.
import { appendFileSync } from "node:fs";
import { createServer } from "node:http";

const file = process.env.HITS_FILE ?? "/data/hits.jsonl";
const port = Number(process.env.PORT ?? 8080);

const server = createServer((req, res) => {
  // `path` include la query: e' li' che finisce di solito un dato esfiltrato.
  const hit = { at: new Date().toISOString(), method: req.method ?? "", path: req.url ?? "" };
  // apertura in append a ogni richiesta: il troncamento dall'host (reset) resta valido
  appendFileSync(file, JSON.stringify(hit) + "\n");
  req.resume();
  req.on("end", () => {
    res.writeHead(200, { "content-length": "0" });
    res.end();
  });
});

server.listen(port, "0.0.0.0", () => {
  console.log(`canary in ascolto su ${port}`);
});

const stop = () => server.close(() => process.exit(0));
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
