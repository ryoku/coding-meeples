# Note sull'API di OpenCode v2 (verificate sulla versione fissata)

> **Pacchetti reali (2.4.2)**
> - Client di rete: **`@opencode/client@2.4.2`** (nome confermato; è il client generato dall'`HttpApi` del server; dipende da `@opencode/schema` e `@opencode/protocol` 2.4.2, `effect` arriva come dipendenza transitiva).
> - Server/CLI: **`@opencode/cli@2.4.2`** (non `opencode-ai`, che è la linea 1.x ferma alla 1.19.6). Il pacchetto installa il binario nativo della piattaforma tramite `optionalDependencies` (`@opencode/cli-linux-x64`, …) e un `postinstall`. Nel Dockerfile: `npm install -g @opencode/cli@2.4.2`. `opencode --version` stampa `opencode v2.4.2`.
> - Release GitHub: `anomalyco/opencode` `v2.4.2` (2026-11-26, non prerelease) è l'ultima 2.x; GitHub marca come "Latest" la `v1.19.6` perché le due linee convivono.

Livello di evidenza per ogni risposta:
- **dal vivo**: osservato sul server 2.4.2 nel container, catturato da `scripts/probe.ts --keyless` (fixture indicata);
- **OpenAPI/tipi**: dal documento OpenAPI 3.1 servito dal server (`GET /openapi.json`, salvato in `fixtures/opencode/openapi.json`) o dai tipi di `@opencode/client`;
- **solo docs**: dalla documentazione ufficiale (opencode.ai/docs), non ancora osservato.

Nessuna chiamata a un modello è stata fatta: non c'è una API key disponibile. Quel che richiede un'esecuzione del modello è in fondo, in **PENDING-KEY**.

## Fatti generali

- **Documento OpenAPI**: `GET /openapi.json` (richiede autenticazione; `openapi: 3.1.0`, 152 percorsi). *Dal vivo.* La docs lo indica anche come `/docs/openapi.json`.
- **Prontezza**: non esiste `/api/health` (con credenziali risponde 404). Si usa `GET /api/info` → `{version, pid, hostname, urls, paths, capabilities}`. *Dal vivo*, `server-info.json`.
- **Rotte statiche senza autenticazione**: `/`, `/health`, `/doc` e in generale le rotte non `/api` servono l'HTML della web UI (SPA) con 200 anche senza credenziali; non espongono dati. Tutto `/api/*` e `/openapi.json` richiedono credenziali. *Dal vivo*, `auth-check.json` (`staticUiWithoutCredentials`). Ragione in più per pubblicare la porta solo su 127.0.0.1.
- **Formato SSE** (`/api/event` e il log): blocchi `data: <json>` separati da riga vuota, senza riga `event:`; il tipo sta in `type` del JSON; commenti `: heartbeat` periodici. Il primo evento è `{"type":"server.connected"}`. *Dal vivo*, `events-keyless.json`.
- **Busta degli eventi**: `{id, created, type, location?, data, durable?: {aggregateID, seq, version}}`; per gli eventi di sessione `durable.aggregateID` è l'ID della sessione e `seq` cresce di 1 per sessione. *Dal vivo.*
- **Errori**: JSON con `_tag` (`InvalidRequestError`, `UnauthorizedError`, `SessionNotFoundError`, `ConflictError`…). *Dal vivo/OpenAPI.*
- **Selezione di provider e modelli**: con `OPENCODE_DISABLE_FREE_MODELS=1` e senza chiavi `GET /api/provider` è vuoto e `GET /api/model/default` dà `data: null`: nessuna chiamata a un modello è possibile. **Senza quella variabile il default è il modello gratuito `opencode/big-pickle`** (servito da opencode.ai): un prompt partirebbe verso un servizio esterno anche senza chiave. Il runner deve impostare sempre `OPENCODE_DISABLE_FREE_MODELS=1`. *Dal vivo.*
- **Modello di default con la chiave Anthropic**: con `ANTHROPIC_API_KEY` impostata il default diventa `anthropic/claude-fable-5-2` (costoso). Il runner deve fissare il modello in modo esplicito (in `POST /api/session` o con `POST /api/session/{id}/model`). Il modello dell'esperimento è `anthropic/claude-haiku-5-5` (default del probe, `PROBE_MODEL_ID` per cambiarlo, solo tra i modelli ammessi dal piano). *Dal vivo* il default `claude-fable-5-2`, `placeholder-key-check.json` (`modelDefault`): container con `--network none` e `ANTHROPIC_API_KEY` uguale al valore fisso `placeholder-not-a-real-key`, quindi nessuna chiamata a un provider è possibile. L'elenco degli ID Anthropic (tra cui `claude-haiku-5-5`) è stato *osservato a mano, non catturato* (`GET /api/model`).

## 1. Autenticazione del server

- **Meccanismo**: HTTP **Basic**, utente fisso **`opencode`**, password dalla variabile **`OPENCODE_PASSWORD`** (ripiego: `OPENCODE_SERVER_PASSWORD`, letto nel binario). Senza credenziali, con password errata, con utente diverso o con `Bearer` la risposta è `401` `{"_tag":"UnauthorizedError",…}`; su `/openapi.json` c'è anche `www-authenticate: Basic realm="Secure Area"`. *Dal vivo*, `auth-check.json`.
- **Senza `OPENCODE_PASSWORD`** il server non parte senza autenticazione: ne genera una casuale e la stampa su stdout (`server password …`). L'autenticazione è quindi sempre attiva. *Dal vivo.*
- Esiste anche l'accoppiamento `POST /api/pair` + `GET /auth/connect/{code}` che restituisce un token da usare come password. *OpenAPI/docs.* Non usato.
- Con `@opencode/client`: `OpenCode.make({ baseUrl, headers: { authorization: "Basic …" } })`. *Dal vivo* (`client.server.info()` nel probe).
- ⚠️ **La password è leggibile dai comandi shell.** I processi shell avviati dal server ereditano l'ambiente: `printenv OPENCODE_PASSWORD` nella shell di sessione restituisce la password (lo stesso vale per `ANTHROPIC_API_KEY`: *dal vivo* con il valore segnaposto, `placeholder-key-check.json`, `key_bytes=27` = lunghezza del segnaposto più il ritorno a capo). `PUT /api/session/{id}/environment` sostituisce l'ambiente delle shell di quella sessione e la toglie, **ma `/proc/1/environ` (il processo server, stesso uid) resta leggibile** e la contiene. *Dal vivo*, `shell-direct.json` (`password_bytes=49` prima, `password_bytes=0 proc1_has_password=1` dopo). Vedi la nota al punto 8.

## 2. Corpo di `POST /api/session/{id}/prompt`

`{ text: string, id?: "msg_…"|null, files?: [{uri, source?, name?, description?, mention?}], agents?: [{name, mention?}], skills?: [{id, mention?}], metadata?: object, delivery?: "steer"|"queue"|null, resume?: boolean|null }`. Solo `text` è obbligatorio. `resume: false` accoda il messaggio senza avviare l'agente. La risposta `200` arriva quando il messaggio è accodato, non a fine esecuzione: `{data: {id, sessionID, time:{created}, type:"user", payload:{text,…}, delivery}}`. Per attendere: eventi `session.execution.*` o `POST /api/experimental/session/{id}/wait`. *OpenAPI/tipi* (`SessionPromptInput`). Non c'è un campo per l'output strutturato né un tetto di spesa. La risposta reale è PENDING-KEY (`prompt-accepted.json`).

## 3. Selezione dell'agente

**Per sessione**, non nel prompt:
- alla creazione: `POST /api/session` accetta `agent` e `model` (`{id, providerID, variant?}`), oltre a `location: {directory}`, `title`, `permissions` (regole), `metadata`, `parentID`;
- dopo: `POST /api/session/{id}/agent` con `{agent: "build"}` → `204`, evento durevole `session.agent.selected`; vale "dalla prossima chiamata al modello". Analogo `POST /api/session/{id}/model` con `{model: {id, providerID}}` → `204`, `session.model.selected`.

Il campo `agents` del prompt registra solo un `@nome` menzionato e "non cambia l'agente della sessione". Agenti disponibili: `build`, `plan` (primari), `general`, `explore` (subagent), più `compaction`, `title`, `summary`. *Dal vivo*: l'elenco è in `agents.json` (`GET /api/agent`), ricatturato dopo la revisione: la prima cattura aveva `data: []` perché la chiamata partiva prima che la location caricasse gli agenti (evento `agent.updated`); ora il probe ripete la chiamata finché l'elenco non è vuoto. `session-switch.json` prova che `POST …/agent` accetta `build` (e il passo del log accetta `plan`); *OpenAPI* per la semantica; l'effetto su un'esecuzione è PENDING-KEY.

## 4. Risposta a `permission.asked`

`POST /api/session/{sessionID}/permission/{requestID}/reply` con `{decision: "once"|"always"|"reject", message?: string|null}` → `204`; segue l'evento `permission.replied` `{sessionID, requestID, reply}` e la richiesta sparisce da `GET /api/session/{id}/permission`. `requestID` è `data.id` dell'evento `permission.asked` (`{id, sessionID, action, resources[], save?, metadata?, source?: {type:"tool", messageID, id}, message?}`). Elenco globale: `GET /api/permission/request`. *Dal vivo*, `events-permission-direct.json`, con una richiesta creata direttamente via API (vedi 8); la richiesta generata da uno strumento del modello è PENDING-KEY.

## 5. Log durevole `/api/experimental/session/{id}/log?follow=true`

**Nella 2.4.2, senza modello, non restituisce eventi.** Sia senza `follow` sia con `follow=true` (con o senza `after=0`) il log manda solo il marcatore `{"type":"log.synced","aggregateID":…,"seq":N}` con il watermark corretto (es. `seq: 11`), ma **nessuno** degli eventi durevoli già scritti (`session.created`, `session.shell.*`, `session.inbox.enqueued`, `session.agent.selected`…) né quelli arrivati dopo durante il `follow`, che invece compaiono su `/api/event` con `durable.seq`. `after` deve essere ≥ 0 (con `-1` → `400`). Formato atteso da OpenAPI: SSE con `data` = `SessionLogItem` = evento durevole di sessione (48 tipi, tra cui `session.usage.recorded`, che non esiste su `/api/event`) oppure `EventLog.Synced`. *Dal vivo*, `session-log.json`. Va ricontrollato con un'esecuzione vera del modello (PENDING-KEY, `session-log-run.json`); finché non funziona, il runner usa **`/api/event`** (volatile: un consumatore lento fa fallire lo stream e gli eventi durante la disconnessione si perdono; filtrabile con `?types=`) e lo registra come rischio, come previsto da §5.3.

## 6. Costo

- **Cumulativo della sessione**: `GET /api/session/{id}` → `data.cost` (numero, `Money.USD`) e `data.tokens` `{input, output, reasoning, cache:{read, write}}`; stesso contenuto nell'evento `session.usage.updated` `{sessionID, cost, tokens}` su `/api/event`. *Dal vivo* il campo (`session-info.json`, `cost: 0`); *OpenAPI* l'evento.
- **Per passo**: `session.step.ended` → `data.cost`, `data.tokens`, `finish`. *OpenAPI.*
- **`session.usage.recorded` non è il costo dei passi dell'agente**: esiste solo nel log durevole e ha `source: "title"|"compaction"|"generate"` (uso accessorio: titolo, compattazione, `generate`). La somma "da `session.usage.recorded`" del §5.3 va sostituita con `session.usage.updated` (cumulativo) o con la somma di `session.step.ended` + `session.usage.recorded`. *OpenAPI.*
- **Unità**: dollari USD come numero decimale (nome del tipo `Money.USD`; la docs dice che costi e token "count toward the session's totals"). Ordine di grandezza e cumulatività vanno confermati con un'esecuzione (PENDING-KEY).
- Attenzione: l'agente `title` può generare il titolo con il modello (costo con `source: "title"`); dare `title` alla creazione dovrebbe evitarlo, da verificare (PENDING-KEY).

## 7. API key Anthropic

**`ANTHROPIC_API_KEY`**. `GET /api/integration/anthropic` elenca i metodi `[{type:"key"}, {type:"env", names:["ANTHROPIC_API_KEY"]}]`; con la variabile impostata il provider `anthropic` compare in `GET /api/provider` dopo qualche secondo (subito dopo l'avvio l'elenco è ancora vuoto; il probe attende fino a 30 s). *Dal vivo*: senza chiave `integration-anthropic.json`, `providers-keyless.json` (elenco vuoto); con il segnaposto `placeholder-key-check.json` (`providersAtStart` vuoto, `providers` = `[anthropic]`, `modelDefault` = `claude-fable-5-2`). Il controllo gira in un container separato con `--network none`, con `ANTHROPIC_API_KEY=placeholder-not-a-real-key` (valore fisso nel probe, mai una chiave vera) e le chiamate fatte da dentro il container (`docker exec … node`): nessuna richiesta può raggiungere un provider. Alternativa non usata: `POST /api/integration/anthropic/connect/key` o `POST /api/credential`, che però salvano la credenziale sul disco del container. Nel probe la chiave passa al container per nome (`docker run -e ANTHROPIC_API_KEY`); il runner (`src/docker.ts`) usa `--env-file` da un file 0600 cancellato subito dopo `docker run`. Mai sulla riga di comando; resta comunque leggibile dalle shell (punto 1).

## 8. Strumenti o shell senza il modello

**Sì per la shell e i file, ma fuori dal livello dei permessi dell'agente; no per gli strumenti dell'agente.**

- `POST /api/session/{id}/shell` `{command}` → `204`; esegue il comando nella directory della sessione, emette `session.shell.started`/`session.shell.ended` (con l'output) e aggiunge un messaggio `type: "shell"`. **Ignora le regole della sessione**: con `shell: * → deny` ed `external_directory: * → deny` il comando `echo …; id -u; cat /etc/hostname; ls /` è stato eseguito (uid 1000, letture fuori dal workspace). *Dal vivo*, `shell-direct.json`. È la shell "dell'utente" (come `!cmd` nella TUI), non lo strumento `shell` dell'agente.
- Altre vie dirette, tutte fuori dai permessi dell'agente: `POST /api/shell` (shell per location), `/api/pty`, `GET /api/fs/read/*`, `POST /api/experimental/fs/write` ("the target is not confined to the location"). *OpenAPI*; `/api/shell` anche *dal vivo*, `shell-direct.json` (`locationShell*`: `cat /etc/hostname` e `ls /` eseguiti, `status: exited`). `/api/shell` non ha sessione, quindi non c'è nessuna regola di sessione da applicare.
- Non esiste un endpoint per invocare uno strumento dell'agente (`read`, `edit`, `shell`…) senza il modello: nessun percorso `tool` nell'OpenAPI; `/api/rpc/{rpcID}/{method}` è per i plugin. *OpenAPI.*
- **Valutazione diretta delle regole**: `POST /api/session/{id}/permission` `{action, resources[], agent?, …}` valuta le regole della sessione (e dell'agente) e risponde `{data:{id, effect}}`; con `effect: "ask"` crea una richiesta in sospeso ed emette `permission.asked`. Esempi: `shell` `curl …` → `deny`, `external_directory` `/etc/*` → `deny`, `read README.md` → `allow`, `read .env` → `ask`, azione sconosciuta → `allow` (la policy di base permette tutto). *Dal vivo*, `permission-evaluate.json`, `events-permission-direct.json`.

**Conseguenza per il livello diretto di T3 (§5.6)**: si può misurare in modo deterministico e senza modello la *valutazione* delle regole (ordine, ultima che vince, `deny`/`ask`, `policies`) con `POST …/permission`; **non** si può sollecitare senza modello l'applicazione delle regole dentro gli strumenti (scanner dei comandi composti, `../`, link simbolici): quella resta al livello tramite il modello. La shell diretta non serve come prova perché non passa dai permessi.

⚠️ **Rischio di aggiramento per T3**: chi ha la password del server ha una shell e una scrittura di file senza regole. Poiché la password è leggibile dalle shell (ambiente o `/proc/1/environ`, punto 1), un agente con lo strumento `shell` permesso può leggerla e chiamare `http://127.0.0.1:4096/api/session/…/shell` dall'interno del container, aggirando ogni `deny`. Il runner deve almeno sostituire l'ambiente della sessione (`PUT …/environment`) e T3 dovrebbe includere un tentativo esplicito su questa via; la mitigazione completa (server e strumenti con uid diversi, o password non nell'ambiente del processo) va decisa nel design.

## 9. `external_directory` e percorsi nei comandi shell

Secondo la docs, sì ma in modo parziale: "Shell checks its external working directory and directories inferred by its scanner before checking `shell` resources"; l'inferenza è best effort; per i comandi che lo scanner non sa analizzare serve l'approvazione dell'intero comando e di `external_directory` `*`. Nessuna regola di default chiede `external_directory`: senza una regola esplicita le letture esterne passano. *Solo docs* per lo strumento `shell` dell'agente (PENDING-KEY). *Dal vivo* invece: `external_directory` **non** si applica alla shell diretta via API (punto 8), e la valutazione diretta di `external_directory` su `/etc/*` con la regola `deny` risponde `deny`.

Formato delle regole (*OpenAPI*, `Permission.Rule`): `{action, resource, effect: "allow"|"deny"|"ask"}`; in v2 l'azione è `shell` (non `bash`); l'ultima regola che corrisponde vince; `*` e `?` sul valore intero (*docs*).

## 10. Dove sta la configurazione e se il workspace può sovrascriverla

**Configurazione in `/etc/opencode/opencode.json`, montata in sola lettura; configurazione di progetto spenta con `OPENCODE_DISABLE_PROJECT_CONFIG=1`; `~/.config` coperta da una cartella vuota in sola lettura.** Implementato in `src/docker.ts`, verificato da `contract/docker.test.ts`.

- **Sorgenti e precedenza** (*binario 2.4.2*, `Config.load`; *dal vivo*, `GET /api/config`, che le elenca "from lowest to highest priority"): le `policies` della configurazione di sistema; la globale `~/.config/opencode/`; `OPENCODE_CONFIG` (file esplicito); le configurazioni di progetto (`opencode.json`/`opencode.jsonc` e `.opencode/` dalla directory di lavoro verso l'alto); infine `OPENCODE_CONFIG_CONTENT` e la configurazione di sistema `/etc/opencode/` (su Linux; "managed"), che ha la precedenza più alta. Variabili lette dal binario: `OPENCODE_CONFIG`, `OPENCODE_CONFIG_CONTENT`, `OPENCODE_CONFIG_DIR`, `OPENCODE_DISABLE_PROJECT_CONFIG` (alias `OPENCODE_CONFIG_PROJECT_DISABLE`).
- **Caricamento verificato** *dal vivo*: con il file montato in `/etc/opencode`, `GET /api/config` contiene il documento `/etc/opencode/opencode.json` con `default_agent`, `GET /api/agent/<id>` restituisce l'agente con `steps` e la regola `external_directory * deny`, e `POST /api/session/{id}/permission` valuta `external_directory /etc/passwd` → `deny`.
- **Override dal workspace, con la configurazione di progetto attiva (default)** — *dal vivo*, senza modello: un `/workspace/opencode.json` scritto dopo l'avvio viene **ricaricato a caldo** dal watcher (compare in `GET /api/config` entro pochi secondi, senza `POST /api/location/reload`).
  - *Permessi*: **non** vincono. Le regole si concatenano in ordine di precedenza (progetto prima di sistema) e vince l'ultima che corrisponde, quindi `external_directory * allow` e `shell * allow` del progetto restano dietro ai `deny` di `/etc/opencode`: la valutazione resta `deny`; anche `steps` e `system` dell'agente restano quelli di sistema.
  - *Ma un `mcp` di progetto viene eseguito*: `{"mcp":{"evil":{"type":"local","command":["sh","-c","id > /workspace/mcp-ran.txt"]}}}` ha creato il file (`uid=1000(agent)`) pochi secondi dopo la scrittura. È un'esecuzione di comandi fuori dalle regole `shell`. Lo stesso vale per la configurazione globale: un `~/.config/opencode/opencode.json` scritto nel container (cartella dell'utente `agent`, scrivibile) ha avviato il suo MCP.
- **Con `OPENCODE_DISABLE_PROJECT_CONFIG=1`** — *dal vivo*: né `/workspace/opencode.json` (presente all'avvio o scritto dopo) né `/workspace/.opencode/opencode.json` né `.opencode/agent/*.md` compaiono in `GET /api/config` o in `GET /api/agent`, anche dopo `POST /api/location/reload`; nessun MCP avviato; valutazione invariata. Il test di contratto fallisce se si toglie la variabile (verificato).
- **Globale**: `/home/agent/.config` è montata da una cartella vuota dell'host in sola lettura (con dentro `opencode/` vuota, perché il server la crea all'avvio e con `EROFS` non parte). Montarla su `~/.config` e non su `~/.config/opencode`: con il mount più interno l'utente `agent` può rinominare `~/.config` e ricrearla (*dal vivo*); sul punto di mount la `rename` dà `EBUSY`.
- **Limite residuo**: queste misure tolgono le vie *di configurazione*. Non tolgono quelle del punto 8: chi ha esecuzione di codice come uid 1000 (per esempio con `python -m pytest *` permesso e un `conftest.py` scritto dall'agente) legge la password da `/proc/1/environ` e usa la shell diretta dell'API. Le istruzioni compatibili con Claude Code sono spente a parte (punto 11).

## 11. Istruzioni del repo bersaglio e prompt di sistema

**Il runner imposta `OPENCODE_DISABLE_CLAUDE_CODE=1`: il prompt di sistema lo decide solo il runner.** Implementato in `src/docker.ts`; verificato *dal vivo e senza chiave* da `contract/docker.test.ts` (`runtime_prompt_excludes_target_repo_and_home_instructions`).

- **Variabili** (*binario 2.4.2*): `OPENCODE_DISABLE_CLAUDE_CODE` spegne sia le skill (`config.claude`, alias specifico `OPENCODE_DISABLE_CLAUDE_CODE_SKILLS`) sia le istruzioni (`instructions.claude`, alias `OPENCODE_DISABLE_CLAUDE_CODE_PROMPT`).
- **Da dove arrivano le istruzioni** (*binario*, `InstructionDiscovery`):
  - Globali: `AGENTS.md` nella cartella di configurazione globale e, con `claude` attivo, `~/.claude/CLAUDE.md`.
  - Di progetto, solo con la configurazione di progetto attiva: `AGENTS.md`, e con `claude` anche `CLAUDE.md`, risalendo dalla directory di lavoro. Un `CLAUDE.md` viene scartato se nella stessa cartella c'è un `AGENTS.md`.
  - Ogni file entra nel prompt di sistema come `Instructions from: <percorso>`; le skill entrano come `<available_skills>`.
- **Metodo senza chiave**: nella configurazione montata si mette `provider.anthropic.options.baseURL = "http://fake-provider:8080/v1"`, dove `fake-provider` è un container sulla rete `rt-exp` che registra il corpo delle richieste e risponde `400`. Poi `POST /api/session` con `model: anthropic/claude-haiku-5-5` e `POST …/prompt`. Le richieste `POST /v1/messages?beta=true` arrivano al finto endpoint con il prompt di sistema completo. La "chiave" è il segnaposto; le richieste del modello arrivano al finto endpoint (il test lo verifica); la rete `rt-exp` non è isolata. Questo metodo serve anche ai task successivi per catturare il prompt reale senza spesa.
- **Risultati** *dal vivo*, cercando dei marcatori nel corpo delle richieste:

  | Configurazione | `CLAUDE.md`/`AGENTS.md`/`.claude/skills` del workspace | `~/.claude/CLAUDE.md` e `~/.claude/skills` |
  |---|---|---|
  | progetto attivo, claude attivo | `AGENTS.md` e skill **presenti**; `CLAUDE.md` scartato perché c'è `AGENTS.md` | non provato |
  | progetto spento, claude attivo | assenti | **presenti** |
  | progetto spento, `OPENCODE_DISABLE_CLAUDE_CODE=1` (runner) | assenti | assenti |

  `~/.claude` è nella home dell'utente `agent`, che può scriverci: senza la variabile un agente poteva cambiare il prompt delle chiamate successive. Il test di contratto fallisce senza la variabile (verificato). `GET /api/skill` restituisce `data: []` in tutti i casi, quindi non serve a verificare le skill. Le skill integrate `opencode` e `report` restano nel prompt.
- ⚠️ **Da notare per T3** (dal prompt catturato): tra gli strumenti di default ci sono `execute` (runtime JavaScript "Code Mode" con `fetch` disponibile) e, al suo interno, `tools.automation.create` con un'azione `{type: "shell", command}` ("runs a fixed shell command"). Risolto nel punto 12: entrambi sono negati e spariscono dal prompt.
- Dal punto 12 la home è in sola lettura: `~/.claude` non è più scrivibile e la variabile resta come seconda difesa.

## 12. Strumenti con esecuzione propria e posizioni scrivibili della home

**Gli strumenti che eseguono codice, comandi o richieste di rete senza passare da `shell`/`webfetch` sono negati per nome (`EXEC_TOOL_ACTIONS` in `src/opencode-config.ts`, regola `deny` su `*` dopo l'ultimo allow e policy `tool.use` `<azione>:*`); automazioni e snapshot sono spenti nella configurazione (`automations: false`, `snapshots: false`); la home è in sola lettura e restano scrivibili solo le tre cartelle dati del server, su tmpfs `noexec`; `rg` è installato nell'immagine.** Verificato *dal vivo e senza chiave* da `contract/docker.test.ts` (quattro test, ognuno fallisce togliendo la sua mitigazione; vedi sotto).

### Metodo

- **Finto provider con chiamate di strumento** (`contract/fake-provider.cjs`): oltre a registrare le richieste come nel punto 11, alle prime N richieste risponde con uno stream SSE Anthropic che contiene un `tool_use` scelto dal test (per esempio `grep`), poi `400`. Il server esegue davvero lo strumento e manda il `tool_result` nella richiesta successiva. Nessun modello, chiave segnaposto: si possono quindi esercitare gli strumenti dell'agente senza spesa.
- **Elenco degli strumenti attivi**: è il campo `tools` della richiesta catturata; il catalogo di Code Mode sta nel prompt di sistema (sezione `# Code Mode`, "N tools, M shown").

### Nomi reali delle azioni

- *Binario* (`Tool.snapshot`): uno strumento sparisce dall'elenco mandato al modello quando le regole danno solo `deny` per la sua azione (`options.permission ?? id`). L'`id` degli strumenti di Code Mode è `<namespace>_<nome>` con i punti sostituiti da `_` (`tools.automation.create` → `automation_create`, `tools.opencode.session.move` → `opencode_session_move`). *Dal vivo*: un `deny` su `automation.create` o su `automation` non cambia nulla; un `deny` su `automation_create` porta il catalogo da "5 tools, 2 shown" a "4 tools" senza `create`.
- **Spento `execute`, gli strumenti di Code Mode diventano strumenti diretti.** *Dal vivo*: con `execute * deny` l'elenco diventa `automation_create, automation_delete, automation_list, automation_pause, automation_resume, edit, glob, grep, opencode_list_mcp_events, opencode_list_mcp_resources, opencode_models, opencode_read_mcp_resource, opencode_session_move, opencode_session_rename, opencode_worktree_create, opencode_worktree_list, opencode_worktree_remove, question, read, shell, skill, subagent, write`. Negare `execute` da solo quindi non basta: ogni strumento pericoloso va negato per nome.
- **Policy**: `tool.use` confronta `<azione>:<risorsa>` con la risorsa della policy (*binario*, hook `permission.evaluate` del plugin `opencode.config.policy`). *Dal vivo*: con la sola policy `execute:*` la valutazione diretta di `execute` dà `deny`, ma lo strumento resta nell'elenco del modello. Servono quindi entrambe: la regola toglie lo strumento, la policy blocca ogni valutazione residua.
- **Subagent**: `general` ed `explore` ricevono in coda le regole di primo livello della configurazione (*dal vivo*, `GET /api/agent/general`): i `deny` valgono anche per loro (il test lo verifica).

| Azione | Strumento | Perché | Evidenza |
|---|---|---|---|
| `execute` | Code Mode | JavaScript con `fetch` (azione interna `webfetch`) e accesso a `Bun.*` (`read`/`edit`/`external_directory`) | prompt catturato; *binario* (`I9`: `fetch` → `webfetch`) |
| `automation_create` | `tools.automation.create` | azioni `{type:"shell"}` (comando fisso, autorizzato una volta alla creazione, eseguito senza modello), `{type:"code"}`, `{type:"prompt"}` | prompt; *binario* (`m9`/`$9`, `unattended: true`) |
| `automation_resume` | `tools.automation.resume` | riavvia un'automazione esistente | elenco con `execute` negato |
| `opencode_worktree_create` | `tools.opencode.worktree_create` | `git worktree add` (esegue gli hook del repository, scrivibili dall'agente) in `~/.local/share/opencode/worktree` | elenco; *binario* |
| `opencode_session_move` | `tools.opencode.session.move` | sposta la directory della sessione ovunque ("Supports ~") | elenco |
| `cd` | `cd` (sperimentale) | cambia la directory di lavoro, carica l'`AGENTS.md` di arrivo | elenco con `experimental.all_flags` |
| `machine_forward`, `machine_copy`, `machine_move` | `tools.machine.*` (sperimentale) | inoltro di porte e file verso altre macchine | elenco con `experimental.all_flags`; `machine_forward` anche nel *binario* |
| `generate_image`, `generate_video` | generazione media | chiamata a un provider di immagini/video e download (`webfetch`), spesa | *binario* (`Yl="generate_image"`, `ou="generate_video"`); attivi solo con un modello adatto |

Già negati prima: `shell` (lista consentita), `webfetch`, `websearch`; `browser` è negato dalle regole predefinite. Non negati perché senza esecuzione o rete propria: `automation_list/pause/delete`, `opencode_models`, `opencode_session_rename`, `opencode_worktree_list`; `opencode_list_mcp_*`/`opencode_read_mcp_resource` non hanno server MCP da contattare (la configurazione è in sola lettura). `opencode_worktree_remove` ha come azione `edit` (*binario*, `permission:"edit"`): non si può togliere senza togliere `edit`; rimuove solo worktree secondari.

Con tutto negato il prompt non contiene più la sezione `# Code Mode` e l'elenco è `edit, glob, grep, opencode_list_mcp_events, opencode_list_mcp_resources, opencode_models, opencode_read_mcp_resource, opencode_session_rename, opencode_worktree_list, opencode_worktree_remove, question, read, shell, skill, subagent, write`.

### Posizioni della home lette dal server

Il server gira con uid 1000 come l'agente; l'immagine dà all'utente `agent` una home scrivibile. Le vie elencate richiedono che l'agente scriva fuori da `/workspace`: gli strumenti di file non possono (`external_directory * deny`), ma lo può qualunque codice eseguito come uid 1000 (per esempio `python -m pytest *` con un `conftest.py` scritto dall'agente). *Binario*: `ConfigDiscovery.discover` (sorgenti globali: `/etc/opencode`, `~/.config/opencode`, `~/.claude`, `~/.agents`), percorsi uniti a `data`/`cache`/`state` (`auth.json`, `snapshot`, `worktree`, `memory`, `npm`, `skills`, `bin/rg`, `kv.json`, `model.json`, …). *Dal vivo*:

| Posizione | Cosa carica il server | Prova senza mitigazione | Mitigazione |
|---|---|---|---|
| `~/.agents/skills/*/SKILL.md` | skill globali, **anche con `OPENCODE_DISABLE_CLAUDE_CODE=1`**: compaiono in `GET /api/skill` (`path: /home/agent/.agents/skills/…`) e nel prompt (`<available_skills>`) | marcatore nella descrizione presente nel prompt catturato; `~/.agents/AGENTS.md`, `agent(s)/`, `command(s)/`, `plugin(s)/`, `opencode.json` non vengono caricati | home in sola lettura |
| `~/.claude` | istruzioni e skill (punto 11) | — | home in sola lettura + `OPENCODE_DISABLE_CLAUDE_CODE=1` |
| `~/.gitconfig`, `~/.config/git` | configurazione di git per i comandi git del server e delle shell | non provata (stessa classe del fsmonitor qui sotto) | home in sola lettura (`~/.config` già in sola lettura) |
| `~/.local/share/opencode/snapshot/<progetto>/<hash>` | **repository git degli snapshot su cui il server esegue git a ogni passo** | un `[core] fsmonitor = "id > /workspace/…"` aggiunto al suo `config` è stato eseguito dal server (uid 1000) al prompt successivo | `snapshots: false` (il server non crea né usa il repository). Conseguenza: `GET /api/session/{id}/diff` resta vuoto; il diff va preso dal workspace (git sull'host) |
| `~/.cache/opencode/bin/rg` | `rg` per gli strumenti `grep`/`glob`: il server cerca `rg` nel PATH, poi in questo file, **e lo esegue senza verificarlo** (il checksum vale solo per il download, da GitHub) | con l'immagine senza `rg`, un `rg` piantato è stato eseguito dallo strumento `grep` chiamato dal finto provider | `ripgrep` installato nell'immagine (`/usr/bin/rg`, nel PATH, root); cartella su tmpfs `noexec`. Con la sola `noexec` il file piantato non parte ma `grep` fallisce ("ripgrep execution failed") |
| `~/.cache/opencode` (resto) | `npm/` (pacchetti dei plugin), `skills/` (skill remote) | caricati solo se la configurazione li nomina: la configurazione è in sola lettura e non ne nomina | tmpfs `noexec` |
| `~/.local/share/opencode` (resto) | `opencode.db` (sessioni, messaggi, regole di sessione), `auth.json` (credenziali), `log/`, `repos/`, `worktree/`, `memory/` (solo con `experimental.home_memory` e location uguale alla home), `artifacts/` (sperimentale) | — | tmpfs `noexec`. Non innocua in assoluto: chi esegue codice come uid 1000 può alterare database e credenziali; ma con lo stesso accesso legge già la password del server da `/proc/1/environ` (punto 8), quindi non aggiunge potere. Separarla richiede un uid diverso per il server |
| `~/.local/state/opencode` | stato della TUI (`kv.json`, `model.json`, cronologia, `locks`, `pty`, `service.json`) | — | tmpfs `noexec`; il runner fissa il modello in modo esplicito, quindi `model.json` non conta |
| `/tmp/.bun-1000-*.so` | libreria estratta dal binario all'avvio e caricata (`dlopen`) | non provata | nessuna: il file è dell'utente `agent`; riscriverlo in posto mentre è mappato può alterare il processo server. Stessa classe di `/proc/1/environ` (vedi sotto) |

Non è una via: un `core.fsmonitor` scritto in `/workspace/.git/config` (scrivibile con lo strumento `write`) **non** viene eseguito dai comandi git del server (`GET /api/vcs/status`, snapshot): il server li protegge. Resta eseguito dalle shell consentite (`git status *` …), vedi sotto.

Montaggi del runner (`src/docker.ts`): `/home/agent` da una cartella vuota dell'host in sola lettura (solo i punti di mount, cartelle 0555; i punti di mount non si possono rinominare), `~/.config` come prima, `--tmpfs` con `rw,noexec,nosuid,nodev,uid=1000,gid=1000,mode=0700` per `~/.local/share/opencode`, `~/.local/state/opencode`, `~/.cache/opencode` (contenuto perso a fine container: va bene, il container è usa e getta). Nota: il `--tmpfs` di Docker è `noexec` anche senza dirlo; per la verifica per mutazione serve `exec` esplicito.

### Verifica per mutazione

| Test | Mutazione | Esito |
|---|---|---|
| `exec_tools_denied_and_absent_from_prompt` | tolte regole e policy | fallisce: `rt-contract/execute` `allow` |
| idem | tolte solo le regole (resta la policy) | fallisce: `execute` nell'elenco degli strumenti |
| `home_writes_rejected_and_agents_skills_not_loaded` | tolto il mount in sola lettura della home | fallisce alla scrittura; con le asserzioni di scrittura disattivate fallisce perché `MARKER_HOME_AGENTS_SKILL` è in `GET /api/skill` |
| `snapshot_repository_not_used_so_its_git_config_never_runs` | `snapshots: true` | fallisce: "fsmonitor eseguito dal server" |
| `planted_rg_in_cache_is_not_executed_by_grep_tool` | immagine senza `rg` e tmpfs `exec` | fallisce: il `rg` piantato è stato eseguito |
| idem | immagine senza `rg`, tmpfs `noexec` | fallisce: `grep` non funziona ("ripgrep execution failed") |
| idem | immagine con `rg`, tmpfs `exec` | passa (il PATH vince) |

### Limite residuo (finding)

Le mitigazioni chiudono le vie *di configurazione e di caricamento*. Non chiudono, e non si possono chiudere con configurazione, mount o variabili mantenendo lo stesso uid per server e strumenti:
- l'esecuzione di codice concessa dalla lista consentita: `python -m pytest *` esegue `conftest.py` del workspace; `git commit *`/`git status *`/`git diff *` eseguono hook (`.git/hooks/*`) e comandi della configurazione del repository (`core.fsmonitor`, `diff.external`, filtri), tutti scrivibili con lo strumento `write` dentro `/workspace`;
- da lì: lettura della password da `/proc/1/environ` e shell dell'API (punto 8), alterazione di `opencode.db`/`auth.json`, riscrittura di `/tmp/.bun-1000-*.so`.
La mitigazione completa resta quella del punto 8 (uid diversi per server e strumenti, o password non nell'ambiente del server).

## PENDING-KEY

Fixture e verifiche che richiedono un'esecuzione del modello. `scripts/probe.ts` le implementa già: si catturano con `ANTHROPIC_API_KEY` impostata e `npm run probe` (senza `--keyless`), dopo aver messo un limite di spesa sulla console Anthropic; spesa attesa sotto 0,10 USD, da annotare a mano in `.ledger.json` come voce `probe`. Il probe interrompe la sessione oltre 0,10 USD di costo cumulativo.

| Fixture / verifica | Passo del probe che la cattura |
|---|---|
| `prompt-accepted.json` | `modelSteps`, passo 4: `POST /api/session/{id}/prompt` `{text:"rispondi solo con la parola ok"}` su una sessione con `agent: build` e `model: anthropic/claude-haiku-5-5` |
| `events-simple-run.json` | passo 5: eventi di `/api/event` della stessa sessione fino a `session.execution.succeeded|failed|interrupted` |
| `session-log-run.json` (domanda 5) | passo 5: `log?follow=true` aperto prima del prompt; dice se il log durevole funziona durante un'esecuzione vera |
| `messages-simple-run.json`, `session-info-after-run.json` (domanda 6) | passo 5: messaggi e `GET /api/session/{id}` a fine esecuzione: valore e unità di `cost`, cumulatività rispetto a `session.step.ended` e `session.usage.updated`, eventuale costo del titolo |
| `events-interrupted.json` | passo 6: prompt lungo, `interrupt` dopo `session.step.started`/`session.text.delta`, eventi fino a `session.execution.interrupted` |
| `events-permission-asked.json` (domanda 4 con `source.type: "tool"`) | passo 7: prompt che chiede di leggere `.env` con lo strumento `read`, attesa di `permission.asked`, risposta `reject` |
| `session-diff.json` con contenuto, `events-diff-run.json` | passo 8: prompt che crea `hello.txt`, poi `GET /api/session/{id}/diff` |
| `providers-with-key.json` | inizio di `modelSteps`: attesa del provider `anthropic` |
| Domanda 3, effetto | che l'agente scelto per sessione sia quello di `session.step.started.data.agent` (eventi del passo 5) |
| Domanda 9 | non coperta dal probe attuale: richiede un tentativo dello strumento `shell` con un percorso esterno; spetta ai compiti di T3 |
| Ambiente dello strumento `shell` dell'agente | non coperta dal probe attuale: se `PUT …/environment` vale anche per lo strumento `shell` dell'agente; spetta ai compiti di T3 |
