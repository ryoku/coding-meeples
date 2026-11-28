# Test end-to-end: Wrike reale, repo GitHub reale, servizio sulla workstation

Questa guida verifica P1 e P2 (modalità `shadow`) dal vivo:

- una task in uno spazio Wrike reale;
- una PR in un repo GitHub reale di prova;
- il servizio `triage-service` in esecuzione su questa workstation con Docker Compose, esposto su internet con un tunnel `cloudflared`.

I riferimenti sono [triage-service.md](triage-service.md) (servizio), [actions/README.md](../actions/README.md) (action) e la [spec di P2](superpowers/specs/2026-11-28-triage-v0-p2-shadow-design.md).

Durata indicativa: un'ora la prima volta.

```mermaid
flowchart LR
    W["Wrike"] -- "webhook" --> T["tunnel cloudflared<br/>https://….trycloudflare.com"]
    GH["GitHub Actions<br/>(runner ospitati)"] -- "API /api/v1/*" --> T
    T --> APP["triage-service<br/>localhost:8080"]
    APP --> DB[("Postgres<br/>localhost:5433")]
    APP -- "commento, stato, Tier triage" --> W
    GH -- "commento, artefatto" --> PR["PR nel repo di prova"]
```

## 0. Cosa serve

- Docker con Compose, `cloudflared` (pacchetto `.deb` dalle release di Cloudflare o repository apt `pkg.cloudflare.com`), `gh` autenticato con un account che può creare repo di prova, `curl`, `jq`.
- Il setup Wrike di P1 già fatto: campi, stati, blueprint e token di servizio (triage-service.md §1). Il file `.env` in questa cartella contiene `WRIKE_TOKEN`, `WRIKE_WEBHOOK_SECRET`, `WRIKE_API_BASE` e `TRIAGE_DATABASE_URL`. Il DSN deve puntare all'host interno di Compose (`db:5432`), non a `localhost:5433`: la porta pubblicata serve solo per collegarsi dalla workstation.
- Il checkout di configurazione in `./config-repo`, che è un repository Git, e il file dei token in `./secrets/api-tokens.yaml`.
- Il branch `triage-v0-p2-shadow` pushato su GitHub. Il repo di prova userà le action da quel ref.

Negli esempi il repo di prova si chiama `ryoku/triage-e2e`, il componente `e2e-demo`, e `<TUNNEL>` è l'URL del tunnel senza `/` finale.

## 1. Avviare il servizio con il codice del branch

```bash
cd ~/repos/coding-meeples
git switch triage-v0-p2-shadow && git pull
docker compose build app
docker compose up -d db
docker compose run --rm app triage-service migrate     # applica anche 002_outcomes_unique.sql
docker compose up -d app
curl -s localhost:8080/healthz                          # {"status":"ok","config_version":"config@…"}
```

## 2. Esporre il servizio

In un terminale dedicato, da lasciare aperto:

```bash
cloudflared tunnel --url http://localhost:8080
```

Annotare l'URL `https://<nomi-casuali>.trycloudflare.com` che stampa: è `<TUNNEL>`. Poi verificare:

```bash
curl -s <TUNNEL>/healthz
```

**L'URL di un tunnel rapido cambia a ogni riavvio di `cloudflared`.** In quel caso vanno rifatti il §4.3 (webhook Wrike) e aggiornato `service-url` nei due workflow del §5.3. Per prove ripetute conviene un tunnel con nome e un dominio proprio (`cloudflared tunnel create …`).

## 3. Configurazione: componente e token del repo di prova

### 3.1 Componente nel catalogo

Aggiungere in `config-repo/catalog.yaml`:

```yaml
  e2e-demo:
    repo: ryoku/triage-e2e
    owners: [ryoku]
    criticality: low
    excluded: false
```

Poi committare. Il servizio valuta solo con file committati:

```bash
git -C config-repo commit -am "catalog: componente e2e-demo per il test end-to-end"
curl -s localhost:8080/healthz      # config_version cambia nello SHA del nuovo commit
```

Verificare che `config-repo/policy.yaml` abbia `mode: shadow`.

### 3.2 Token dell'Action

```bash
token=$(openssl rand -hex 32)
echo "ryoku/triage-e2e: $(printf %s "$token" | sha256sum | cut -d' ' -f1)" >> secrets/api-tokens.yaml
docker compose restart app           # i token si leggono solo all'avvio
```

Tenere `$token` in questo terminale: serve al §5.2, poi si può chiudere.

### 3.3 Valore del campo Componente in Wrike

Nel campo dropdown **Componente** aggiungere l'opzione `e2e-demo`.

## 4. Wrike

### 4.1 Variabili per le chiamate API

```bash
set -a; . ./.env; set +a
W="${WRIKE_API_BASE:-https://www.wrike.com/api/v4}"
auth=(-H "Authorization: bearer $WRIKE_TOKEN")
```

### 4.2 Cartella di prova

Creare in Wrike una cartella `Triage E2E` nello spazio del pilota, con il workflow configurato in `tracker.yaml`. Ricavarne l'ID API dal permalink, cioè il link "Copia link" della cartella:

```bash
FOLDER=$(curl -s "${auth[@]}" "$W/folders?permalink=<permalink della cartella>" | jq -r '.data[0].id')
echo "$FOLDER"
```

### 4.3 Webhook

Togliere prima eventuali webhook vecchi che puntano a tunnel non più attivi:

```bash
curl -s "${auth[@]}" "$W/webhooks" | jq -r '.data[] | "\(.id) \(.status) \(.hookUrl)"'
curl -s -X DELETE "${auth[@]}" "$W/webhooks/<id vecchio>"       # per ciascuno da eliminare
```

Poi registrare il nuovo webhook. Il servizio deve essere già raggiungibile, perché risponde lui all'handshake:

```bash
docker compose run --rm app triage-service register-webhook --folder-id "$FOLDER" --url "<TUNNEL>/webhooks/tracker"
```

### 4.4 Storia di prova (P1)

Nella cartella, creare una task dal blueprint **Storia per l'agente**. Il blueprint precompila la descrizione con le sezioni Contesto, Comportamento atteso e Criteri di accettazione: compilarle tutte, con almeno due criteri. Poi impostare i campi:

| Campo | Valore |
|---|---|
| Componente | `e2e-demo` |
| Stima | 2 |
| Tipo | feature |

Portare la task a **Pronto per l'agente**. Entro qualche secondo:
- lo stato diventa **Idonea**;
- **Tier triage** vale `0`;
- compare un commento con l'esito.

Annotare l'ID della storia, cioè il numero `id=` del permalink della task (`https://www.wrike.com/open.htm?id=<ID>`): è `<STORIA>`.

Se non succede nulla, controllare:
- i log con `docker compose logs app --tail 50`;
- gli eventi falliti con la query del triage-service.md §7;
- lo stato del webhook (§4.3).

## 5. Repo GitHub di prova

### 5.1 Repo

`coding-meeples` è pubblico: le sue action sono usabili da qualsiasi repo, pubblico o privato, di qualsiasi proprietario, senza impostazioni di accesso. Il repo di prova può essere privato (consigliato: contiene la CI e i secret di test) e anche di un altro account.

```bash
gh repo create ryoku/triage-e2e --private --clone && cd triage-e2e
```

Verifica che l'action sia raggiungibile senza credenziali: `curl -sfI https://raw.githubusercontent.com/ryoku/coding-meeples/triage-v0-p2-shadow/actions/pre-merge/action.yml | head -1` deve dare `200`.

### 5.2 Secret e label

```bash
gh secret set TRIAGE_API_TOKEN -R ryoku/triage-e2e --body "$token"
gh label create triage-too-high -R ryoku/triage-e2e --color d73a4a
gh label create triage-too-low  -R ryoku/triage-e2e --color 0e8a16
```

### 5.3 Contenuto iniziale e workflow

Sostituire `<TUNNEL>` nei due file.

`app/hello.py`:

```python
def hello() -> str:
    return "ciao"
```

`tests/test_hello.py`:

```python
from app.hello import hello

def test_hello():
    assert hello() == "ciao"
```

`.github/workflows/ci.yml`:

```yaml
name: ci
on:
  pull_request:
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-python@v5
        with: { python-version: "3.12" }
      - run: pip install pytest && touch app/__init__.py && python -m pytest -q
  triage:
    needs: [test]
    if: ${{ always() }}
    runs-on: ubuntu-latest
    permissions: { contents: read, pull-requests: write }
    steps:
      - uses: actions/checkout@v4
        with: { fetch-depth: 0, ref: "${{ github.event.pull_request.head.sha }}" }
      - uses: ryoku/coding-meeples/actions/pre-merge@triage-v0-p2-shadow
        with:
          service-url: <TUNNEL>
          token: ${{ secrets.TRIAGE_API_TOKEN }}
          needs: ${{ toJSON(needs) }}
```

`.github/workflows/triage-outcomes.yml`:

```yaml
name: triage-outcomes
on:
  pull_request: { types: [labeled, closed] }
  pull_request_review: { types: [submitted] }
permissions: { pull-requests: read }
jobs:
  outcome:
    runs-on: ubuntu-latest
    steps:
      - uses: ryoku/coding-meeples/actions/outcomes@triage-v0-p2-shadow
        with:
          service-url: <TUNNEL>
          token: ${{ secrets.TRIAGE_API_TOKEN }}
```

```bash
git add . && git commit -m "init: app, test e workflow del triage" && git push -u origin main
```

Per il pilota vero si userà il tag `@v0.3` (actions/README.md §7). Per questo test si usa il branch, così ogni push su `triage-v0-p2-shadow` arriva subito al repo di prova.

### 5.4 Branch protection (facoltativa)

Su un repo privato di un account personale, la protezione dei branch richiede GitHub Pro (su un repo pubblico è gratuita). Se è disponibile, rendere obbligatorio il check `triage` (actions/README.md §4). Altrimenti basta guardare l'esito del job `triage` nella PR: il test verifica quello.

## 6. Casi di prova

Per ogni caso: branch nuovo da `main`, modifica, push, PR. **Il link alla storia va nel corpo già all'apertura.**

```bash
gh pr create --fill --body "Wrike: https://www.wrike.com/open.htm?id=<STORIA>"
```

Le query di controllo usano:

```bash
psql_t() { docker compose -f ~/repos/coding-meeples/docker-compose.yml exec -T db psql -U triage -d triage -c "$1"; }
```

### Caso 1: PR collegata a una storia idonea

```bash
git switch -c wrike-<STORIA>-saluto
sed -i 's/"ciao"/"ciao!"/' app/hello.py && sed -i 's/"ciao"/"ciao!"/' tests/test_hello.py
git commit -am "saluto con punto esclamativo" && git push -u origin HEAD
gh pr create --fill --body "Wrike: https://www.wrike.com/open.htm?id=<STORIA>"
```

Atteso:
- `test` verde, poi `triage` verde;
- nella PR un solo commento "Triage pre-merge (shadow): tier 0 · storia <STORIA> · config@…";
- nel job l'artefatto `triage-assessment`.

```bash
psql_t "select story_key, pr, tier, created_at from assessments where checkpoint='pre_merge' order by created_at desc limit 3"
```

Fare un secondo push sulla stessa PR. Il commento viene **aggiornato**, non duplicato, e in `assessments` compare una seconda riga.

### Caso 2: disaccordo e merge

Sulla PR del caso 1: aggiungere la label `triage-too-high` e poi fare il merge.

```bash
gh pr edit --add-label triage-too-high && gh pr merge --squash
psql_t "select kind, actor, story_key, details, occurred_at from outcomes order by id desc limit 3"
```

Atteso: una riga `label_too_high` e una `merged` con `details` che contiene `"labels": ["triage-too-high"]` e `latest_tier`.

Rieseguire il job di `triage-outcomes` dalla UI di Actions ("Re-run jobs"). Non deve comparire nessuna riga nuova. Il riepilogo del job dice "già registrato".

### Caso 3: servizio non disponibile

```bash
docker compose -f ~/repos/coding-meeples/docker-compose.yml stop app
```

Aprire una nuova PR collegata, con una modifica qualsiasi.

Atteso:
- `triage` **verde**;
- commento "Triage non disponibile (…): controllati solo i segreti";
- nessuna riga nuova in `assessments`.

Poi `docker compose … start app`.

### Caso 4: segreto nel commit

Con il servizio acceso e una nuova PR collegata, inserire un token finto con la forma di un token GitHub:

```bash
echo "TOKEN = \"ghp_$(openssl rand -hex 18)\"" > app/config.py
git add app/config.py && git commit -m "config" && git push -u origin HEAD
```

Se GitHub rifiuta il push per la protezione dei segreti, consentirlo dal link che stampa: è un valore finto.

Atteso:
- `triage` **rosso**;
- commento con `V6.secret` e il file `app/config.py`;
- scheda salvata con `"blocked": true` nei `controls`.

Ripetere con il servizio spento (`stop app`, poi un altro commit con un nuovo token finto). Atteso: `triage` **rosso** anche così, con il commento "controllati solo i segreti" e il segreto elencato.

### Caso 5: CI rossa

Su una nuova PR collegata, rompere il test:

```bash
sed -i 's/"ciao!"/"addio"/' tests/test_hello.py
```

Atteso:
- `test` rosso;
- `triage` **eseguito, non "skipped"**, e verde, con nel riepilogo "CI non verde";
- nessun commento e nessuna scheda nuova.

### Casi di contorno (facoltativi)

| Prova | Atteso |
|---|---|
| PR senza link né `wrike-<id>` nel branch | `triage` verde, riepilogo "fuori perimetro", nessun commento |
| Corpo con due storie (`Wrike: <A>` e `Wrike: <B>`) | tier 2 con `C0.multiple_stories` |
| Modificare la descrizione della task dopo P1, poi push sulla PR | tier 2 con `C1.request_changed`; rimettendo la task in "Pronto per l'agente" e facendo un nuovo push torna tier 0 |
| Task senza criteri di accettazione portata a "Pronto per l'agente" | stato **Serve info** (o il nome impostato in `tracker.yaml`); una PR collegata riceve tier 2 (`C1.intake`) |
| Review "Request changes" sulla PR | riga `changes_requested` in `outcomes` |

## 7. Dati del pilota

Le quattro query di triage-service.md §10 devono restituire valori coerenti con i casi eseguiti. Per esempio, il tasso di disaccordo vale 1 su 1 dopo il caso 2.

## 8. Pulizia

```bash
curl -s -X DELETE "${auth[@]}" "$W/webhooks/<id>"          # webhook del tunnel
# chiudere cloudflared (Ctrl-C)
sed -i '/^ryoku\/triage-e2e:/d' secrets/api-tokens.yaml && docker compose restart app
git -C config-repo revert --no-edit HEAD                    # se e2e-demo non serve più
gh repo delete ryoku/triage-e2e                             # chiede conferma
```

Le righe di prova in `assessments`, `requests` e `outcomes` restano nel database di sviluppo. Per ripartire da zero: `docker compose down -v`, che elimina anche il volume del DB.

## 9. Esito

Annotare nella PR del piano 3 quali casi sono passati, con il link alle PR del repo di prova. Annotare anche le differenze dall'atteso, in particolare per il comportamento di Wrike sui webhook falliti (triage-service.md §7, punto ancora non verificato).
