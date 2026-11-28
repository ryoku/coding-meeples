# Servizio del triage: installazione e operatività

Il servizio `triage-service` esegue P1 (intake) quando una task Wrike passa allo stato di trigger, salva schede e istantanee delle request in Postgres, scrive l'esito su Wrike ed espone l'API che la GitHub Action usa per P2. Contratti e regole sono nella [spec v0](superpowers/specs/2026-11-23-triage-v0-design.md), in particolare §5.2b (Wrike), §5.9 (archivio) e §5.10 (API).

## 1. Prerequisiti in Wrike

Sulla cartella o sullo spazio dei progetti pilota (spec §5.2b):

| Elemento | Tipo | Valori |
|---|---|---|
| Campo **Componente** | dropdown, scelta singola | le chiavi del catalogo |
| Campo **Stima** | numero | |
| Campo **Tipo** | dropdown, scelta singola | feature, bugfix, refactor, test, docs, chore, security |
| Campo **Etichette** | dropdown, scelta multipla | definiti dal cliente (es. security, compliance) |
| Campo **Tier triage** | numero | 0–2, scritto da P1 |
| Stati del workflow | stati custom | **Pronto per l'agente**, **Idonea**, **Serve info**, **Esclusa** |
| Blueprint **Storia per l'agente** | blueprint di task | descrizione precompilata (spec §5.2c) |

I nomi sono quelli di `tracker.yaml` e si possono cambiare lì. Se lo stesso nome di stato compare in più workflow, impostare `workflow:` in `tracker.yaml`, altrimenti il servizio rifiuta la mappatura come ambigua.

Serve un **token permanente** Wrike di un utente di servizio, con accesso in lettura e scrittura alle cartelle del pilota.

## 2. Repository di configurazione

Il servizio legge tre file da un checkout Git (radice del repository):

| File | Contenuto | Esempio |
|---|---|---|
| `catalog.yaml` | componenti, repo, owner, criticità, qualificazione | [config/catalog.example.yaml](../config/catalog.example.yaml) |
| `policy.yaml` | modalità `shadow`/`enforce`, soglie, path sensibili | [config/policy.example.yaml](../config/policy.example.yaml) |
| `tracker.yaml` | nomi di campi, stati e sezioni in Wrike | [config/tracker.example.yaml](../config/tracker.example.yaml) |

La versione registrata in ogni scheda è `config@<primi 12 caratteri dello SHA>` del commit corrente. Il servizio controlla il commit a ogni richiesta e ricarica i file quando cambia. **Con modifiche non committate** a uno dei tre file rifiuta di valutare e `/healthz` risponde 503.

Per aggiornare la configurazione: commit e push sul repository, poi `git pull` (o `git fetch && git reset --hard origin/main`) nel checkout montato, per esempio da un cron o da un job di deploy. Non modificare mai i file direttamente nel checkout.

## 3. Variabili d'ambiente

| Variabile | Obbligatoria | Contenuto |
|---|---|---|
| `TRIAGE_CONFIG_DIR` | sì | path del checkout di configurazione |
| `TRIAGE_DATABASE_URL` | sì | DSN Postgres, es. `postgresql://utente:password@host:5432/triage` |
| `TRIAGE_API_TOKENS_FILE` | sì | path del file dei token dell'Action (§4) |
| `WRIKE_TOKEN` | sì | token permanente Wrike |
| `WRIKE_WEBHOOK_SECRET` | sì | segreto condiviso con il webhook Wrike (stringa casuale lunga) |
| `WRIKE_API_BASE` | no | default `https://www.wrike.com/api/v4`; cambiarla per data center diversi (es. `https://app-eu.wrike.com/api/v4`) |

Se manca una variabile obbligatoria il comando termina con codice 2 ed elenca i nomi mancanti (mai i valori). Con Docker Compose le variabili segrete stanno in un file `.env` non versionato accanto a `docker-compose.yml`.

## 4. Token dell'Action, uno per repository

Ogni repository GitHub che usa l'Action ha un token suo. Il servizio conserva solo l'hash SHA-256:

```bash
token=$(openssl rand -hex 32)
echo "acme/shop-web: $(printf %s "$token" | sha256sum | cut -d' ' -f1)" >> api-tokens.yaml
# il valore di $token va nel secret del repository GitHub (es. TRIAGE_API_TOKEN), e solo lì
```

Il token autorizza solo il proprio repository: una scheda P2 con un `repo` diverso, o assente dal catalogo, viene rifiutata con 403. Per revocare un token basta togliere la riga e riavviare il servizio.

## 5. Database e migrazioni

```bash
triage-service migrate
```

Applica in ordine i file `src/triage_service/store/migrations/*.sql` non ancora applicati, tracciati nella tabella `schema_migrations`. Va eseguito a ogni rilascio, prima di avviare la nuova versione. `serve` non applica le migrazioni.

## 6. Avvio

Con Docker Compose (Postgres incluso, per sviluppo e pilota):

```bash
# .env con TRIAGE_DATABASE_URL=postgresql://triage:<password>@db:5432/triage, WRIKE_TOKEN, WRIKE_WEBHOOK_SECRET
# checkout di configurazione in ./config-repo (o TRIAGE_CONFIG_HOST_DIR), api-tokens.yaml in ./secrets (o TRIAGE_SECRETS_HOST_DIR)
docker compose build app
docker compose run --rm app triage-service migrate
docker compose up -d app
```

Il checkout di configurazione e la directory dei token sono montati in sola lettura. Senza Docker: `pip install '.[service]'`, poi `triage-service serve --host 0.0.0.0 --port 8080`.

Il servizio deve essere raggiungibile da Wrike su HTTPS per il webhook: va esposto dietro un reverse proxy o un ingress con TLS. Le rotte `/api/v1/*` servono solo all'Action e si possono limitare per rete.

## 7. Registrazione del webhook

```bash
triage-service register-webhook --folder-id <ID API della cartella> --url https://triage.example.com/webhooks/tracker
```

Stampa l'id del webhook. Durante la registrazione Wrike invia un handshake firmato col segreto, a cui il servizio risponde da solo: deve quindi essere già in esecuzione e raggiungibile. Ogni notifica successiva è firmata (`X-Hook-Signature`). Una notifica con firma non valida riceve 401 e non produce effetti.

Gli eventi duplicati (stessa task, stesso stato, stesso istante) vengono valutati una volta sola. Un evento fallito, per esempio con Wrike irraggiungibile, risponde 500 e resta in stato `failed`: se Wrike lo riconsegna viene rivalutato.

**Che Wrike riconsegni dopo un 500, e se sospenda il webhook dopo errori ripetuti, non è ancora verificato.** Finché non lo è, controllare gli eventi falliti:

```sql
select key, task_id, attempts, error, updated_at from webhook_events
where status = 'failed' order by updated_at desc;
```

Per rivalutare una storia a mano basta spostare la task fuori da **Pronto per l'agente** e poi riportarla lì: nasce un evento nuovo. Se non arriva più nessun evento, verificare in Wrike che il webhook sia ancora attivo (`GET /webhooks`) e, se serve, registrarlo di nuovo.

## 8. Cambi di `tracker.yaml`

Il servizio rilegge la task con la mappatura corrente anche quando l'Action chiede la scheda P1. Se cambiano nomi di sezioni o campi mentre ci sono storie già valutate e non ancora unite, quelle storie risultano modificate (`C1.request_changed`, tier 2) e P1 va rieseguito. Conviene cambiare la mappatura quando non ci sono PR aperte del pilota.

## 9. Verifica

```bash
curl -s https://triage.example.com/healthz
# {"status":"ok","config_version":"config@…"}
```

Poi, in uno spazio Wrike di prova: portare una task compilata dal blueprint a **Pronto per l'agente** e controllare stato **Idonea**, campo **Tier triage** e commento con l'esito. Ripetere con una task senza criteri di accettazione (attesa **Serve info**) e con tipo `security` (attesa **Esclusa**).
