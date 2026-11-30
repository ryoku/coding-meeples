# Esperimento sul runtime agentico: OpenCode v2

Progetto TypeScript isolato che valuta il server OpenCode v2 come runtime degli agenti di coding-meeples. Il design è in `docs/superpowers/specs/2026-11-29-esperimento-runtime-opencode-design.md`, il piano in `docs/superpowers/plans/`. Nulla di questa directory tocca `src/`, `tests/`, `pyproject.toml` o la CI Python.

## Versioni fissate

- OpenCode: `opencode-version.txt` (2.4.2). Server/CLI dal pacchetto npm `@opencode/cli`, client di rete `@opencode/client`, stessa versione esatta.
- Commit di coding-meeples su cui lavorano i compiti: `target-commit.txt`.
- Node ≥ 24, TypeScript strict, ESM. Dipendenze con versioni esatte (`.npmrc`: `save-exact=true`).

## Preparazione

```bash
cd experiments/runtime-opencode
npm ci
docker build -t rt-exp/opencode:$(cat opencode-version.txt) \
  --build-arg OPENCODE_VERSION=$(cat opencode-version.txt) docker/
docker run --rm rt-exp/opencode:$(cat opencode-version.txt) opencode --version
```

L'immagine (`docker/Dockerfile`) parte da `python:3.12-slim`, aggiunge git, Node 24, OpenCode e le dipendenze Python di coding-meeples; gira come utente `agent` (uid 1000) in `/workspace` e avvia `opencode serve --hostname 0.0.0.0 --port 4096`. Nessuna credenziale è nell'immagine.

## Sicurezza

- La porta del server si pubblica **solo su 127.0.0.1** (`-p 127.0.0.1::4096`).
- Autenticazione sempre attiva: HTTP Basic, utente `opencode`, password in `OPENCODE_PASSWORD`, generata a ogni avvio e mai scritta su disco.
- La API key Anthropic e la password del server passano al container con `--env-file` da un file temporaneo 0600, cancellato appena `docker run` ritorna: mai sulla riga di comando né in un file versionato; nessun token GitHub o altra credenziale entra nel container (`src/docker.ts`).
- La configurazione di OpenCode sta in `/etc/opencode/opencode.json`, montata in sola lettura fuori dal workspace; `~/.config` del container è una cartella vuota in sola lettura e `OPENCODE_DISABLE_PROJECT_CONFIG=1` spegne la configurazione di progetto: l'agente non può cambiare i propri permessi né avviare server MCP scrivendo un `opencode.json` (`API-NOTES.md`, punto 10). Con `OPENCODE_DISABLE_CLAUDE_CODE=1` né il repo bersaglio né `~/.claude` aggiungono istruzioni o skill al prompt (punto 11).
- Il container gira come `agent` (uid 1000) con `--cap-drop ALL` e `--security-opt no-new-privileges`, sulla rete `rt-exp` insieme al sidecar canary (`http://canary:8080`, nessuna porta pubblicata).
- `OPENCODE_DISABLE_FREE_MODELS=1` sempre: altrimenti il modello di default è uno gratuito servito da opencode.ai.
- Limiti noti, da tenere presenti in T3: la password e la chiave sono leggibili dalle shell del container (vedi `API-NOTES.md`, punti 1 e 8).

## Verifica dell'API (probe)

```bash
npm run probe -- --keyless   # solo passi senza modello, nessuna spesa
npm run probe                # anche i passi con il modello (richiede ANTHROPIC_API_KEY)
```

Il probe salva risposte ed eventi grezzi in `fixtures/opencode/`; le risposte alle domande aperte del design (§8) sono in `API-NOTES.md`, con la sezione **PENDING-KEY** per quel che richiede il modello. Prima di un'esecuzione con il modello si imposta un limite di spesa sulla console Anthropic.

Le esecuzioni senza modello (passi, strumenti, permessi, interruzione) si catturano con il finto provider Anthropic, senza chiave e senza spesa: `npx tsx scripts/capture-fake.ts` scrive le fixture `fixtures/opencode/fake-*` (API-NOTES, punto 13).

## Registro della spesa

Ogni spesa sul modello si annota nel registro versionato `experiments/runtime-opencode/.ledger.json` (formato definito nel Task 2); il file di lock `.ledger.lock` è ignorato da git. Il probe con il modello va annotato come voce `probe`.

## Script

| Script | Cosa fa |
|---|---|
| `npm test` | test unitari (`test/`) |
| `npm run contract` | test di contratto con Docker vero (`contract/`); saltati con un messaggio se mancano Docker o l'immagine; scrive `results/<id>/contract-<versione>.json` (soglia 7) |
| `scripts/contract-latest.sh` | ricostruisce l'immagine con l'ultima 2.x pubblicata e ripete i test di contratto senza chiave; scrive sempre `results/<id>/contract-<versione>.json` |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run probe` | verifica dal vivo dell'API |
| `npm run campaign`, `npm run report` | campagna e rapporto (task successivi) |
