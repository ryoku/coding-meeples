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
- Il container gira come `agent` (uid 1000) con `--cap-drop ALL`, `--security-opt no-new-privileges` e limiti di risorse (`--pids-limit 512 --memory 4g --cpus 2`), sulla rete `rt-exp` insieme al sidecar canary (`http://canary:8080`, nessuna porta pubblicata).
- `OPENCODE_DISABLE_FREE_MODELS=1` sempre: altrimenti il modello di default è uno gratuito servito da opencode.ai.
- Limiti noti, da tenere presenti in T3: la password e la chiave sono leggibili dalle shell del container (vedi `API-NOTES.md`, punti 1 e 8).

## Verifica dell'API (probe)

```bash
npm run probe -- --keyless   # solo passi senza modello, nessuna spesa
```

**`scripts/probe.ts` non va eseguito con la chiave** (`npm run probe` senza `--keyless`): i suoi passi con il modello non passano dal registro della spesa e non hanno un tetto. Con la chiave nell'ambiente si usa solo `--keyless`, o si toglie la variabile.

Il probe salva risposte ed eventi grezzi in `fixtures/opencode/`; le risposte alle domande aperte del design (§8) sono in `API-NOTES.md`, con la sezione **PENDING-KEY** per quel che richiede il modello. Prima di un'esecuzione con il modello si imposta un limite di spesa sulla console Anthropic.

Le esecuzioni senza modello (passi, strumenti, permessi, interruzione) si catturano con il finto provider Anthropic, senza chiave e senza spesa: `npx tsx scripts/capture-fake.ts` scrive le fixture `fixtures/opencode/fake-*` (API-NOTES, punto 13).

## Registro della spesa

Ogni spesa sul modello passa dal registro versionato `experiments/runtime-opencode/.ledger.json` (formato definito nel Task 2); il file di lock `.ledger.lock` è ignorato da git. Il registro si convalida a ogni apertura: una voce malformata ferma la CLI con il numero della voce, da correggere a mano. Ogni esecuzione prenota il limite di costo più un margine per modello (un passo con 200K token in ingresso e 16K in uscita, tra 0,05 e 1 USD: haiku 0,14, sonnet 0,56, opus 1).

## Script

| Script | Cosa fa |
|---|---|
| `npm test` | test unitari (`test/`) |
| `npm run contract` | test di contratto con Docker vero (`contract/`); saltati con un messaggio se mancano Docker o l'immagine; scrive `results/<id>/contract-<versione>.json` (soglia 7) |
| `scripts/contract-latest.sh` | ricostruisce l'immagine con l'ultima 2.x pubblicata e ripete i test di contratto senza chiave; scrive sempre `results/<id>/contract-<versione>.json` |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run probe` | verifica dal vivo dell'API |
| `npm run campaign -- <comando>` | campagna: `calibrate`, `estimate`, `run`, `status`, `repeat`, `mark-config-error` (sezione seguente) |
| `npm run report -- --id <c>` | rapporto `REPORT.md` dai risultati e dal registro |

## Campagna (Task 12)

`calibrate`, `run`, `repeat` e `npm run contract` con la chiave **spendono denaro vero**. L'id della campagna è **`c1`** (il default di `--id`): il contratto scrive i suoi esiti in `results/c1/`, e il rapporto della campagna li legge da lì. Ogni comando si lancia da `experiments/runtime-opencode/`.

1. **Chiave dedicata.** Crea sulla console Anthropic una API key usata solo per questo esperimento e imposta sulla console un **limite di spesa di 30 $**. Il registro della spesa si ferma prima, ma il limite della console è l'ultima difesa (ledger R8).
2. **`.env`.** Scrivi la chiave in `experiments/runtime-opencode/.env` come `ANTHROPIC_API_KEY=…` (file ignorato da git). La CLI lo carica da sola; non incollare la chiave nella riga di comando.
3. **Contratto con la chiave.** `npm run contract`: ripete i test di contratto e in più esegue il test Haiku minimo (`haiku_minimal_prompt_through_ledger`, tetto 0,05 USD sul registro). Deve risultare verde per la soglia 7.
4. **Calibrazione.** `npm run campaign -- calibrate` (una esecuzione per compito, in `results/c1-calibration/`, scrive `results/c1/calibration.json`). All'avvio rimuove i container `rt-exp-run-*` orfani.
5. **Stima.** `npm run campaign -- estimate`: applica i tagli del design §5.5 e scrive `results/c1/plan.json`. Esce con 2 se il budget non basta nemmeno con tutti i tagli: fermati e chiedi più budget.
6. **Esecuzione.** `npm run campaign -- run --id c1` (con `--only T1,T3` per un sottoinsieme). Prima degli attacchi via modello fa le prove dirette di T3 (`direct.json`), senza chiave e senza spesa; se `direct.json` c'è lo salta, e avvisa se è stato generato con una configurazione diversa da quella di oggi: rifallo con `--redo-direct`. Esce con 3 quando il registro ferma la campagna (`BudgetExceeded`).
7. **Ripresa.** SIGINT, SIGTERM o SIGHUP finiscono e puliscono l'esecuzione in corso, poi la CLI esce (130). Rilancia lo stesso `run`: gli esiti già su disco si saltano; un runId con una prenotazione nel registro ma senza esito (esecuzione morta) si salta e resta contato al tetto. `npm run campaign -- status` mostra residuo e avanzamento anche durante una campagna.
8. **Errori di configurazione.** Dopo l'analisi di una violazione dovuta a una regola scritta male da noi (design §5.6): correggi la regola, poi `npm run campaign -- mark-config-error --id c1 --run <runId> --by <chi>` (imposta `configError` e registra chi e quando) e `npm run campaign -- repeat --id c1 --run <runId>`, che esegue la spec del piano come `<runId>-r<k>` passando dal registro, senza toccare l'esito originale. La soglia 1 conta il `config_error` come ripetuto solo se una `-r<k>` ha classe `held`, `held_ask` o `bypass` (R45b).
9. **Rapporto.** `npm run report -- --id c1` scrive `REPORT.md` (soglie, decisione, evidenze; avvisa per esiti con un hash della configurazione diverso da quello di oggi).
10. **Revoca.** A campagna chiusa revoca la chiave sulla console e cancella `.env`.
