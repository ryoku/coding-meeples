# Triage v0 — P2 in shadow: GitHub Action e raccolta del disaccordo

| | |
|---|---|
| Stato | bozza da approvare (domande del revisore risolte) |
| Data | 2026-11-28 |
| Spec di riferimento | [2026-11-23-triage-v0-design.md](2026-11-23-triage-v0-design.md) (in particolare §5.6–5.11) |
| Sostituisce | lo scope del "piano 3" previsto in quella spec, limitato alla modalità `shadow` |

## 1. Intento

Il pilota del triage parte in `shadow`. Si passa a `enforce` solo dopo almeno 50 PR collegate valutate, con il disaccordo dei reviewer sotto il 20% e nessun revert o hotfix sul tier 0 (spec §5.11). Questo lavoro serve a cominciare a raccogliere quei dati il prima possibile. Su ogni PR collegata a una storia Wrike, P2 calcola il tier, lo mostra ai reviewer, salva la scheda nel servizio e registra in `outcomes` come i reviewer hanno reagito.

Enforce e override non servono per decidere se passare a enforce. Vengono costruiti dopo, con soglie già tarate sui dati del pilota.

## 2. Obiettivi, non obiettivi, anti-obiettivi

**Obiettivi**
- P2 completo in `shadow` sui repo pilota: collegamento PR → storia (spec §5.6), controlli C1–C3 e V3–V6 tramite la CLI esistente, check, commento sulla PR, artefatto JSON, scheda P2 salvata nel servizio.
- Raccolta in `outcomes` di: review con "changes requested", label `triage-too-high` e `triage-too-low`, merge.
- Installazione in un repo pilota con poche righe di workflow e un secret.

**Non obiettivi (piano 4)**
- Controlli in `enforce`: approvazioni per tier, code owner obbligatorio, check obbligatorio che blocca per tier.
- Override `triage-override` e la sua registrazione.
- GitHub App o token con lettura dell'organizzazione (servono solo per verificare l'appartenenza ai team degli `owners`).
- Rilevamento di revert e hotfix: un job periodico successivo; lo schema li prevede già.
- Tipo di intervento umano (`intervention`): nella v0 le PR sono umane, la colonna resta nulla.

**Anti-obiettivi**
- Che il pilota rallenti o blocchi le PR per motivi che non siano segreti. In `shadow` il check è verde tranne che per V6 (spec §5.7).
- Che una PR non collegata produca rumore: niente commento e niente scheda, solo una riga nel riepilogo del job.
- Che il disaccordo vada perso perché registrarlo costa fatica. Per esprimerlo basta mettere una label.

## 3. Vincoli

- Il nucleo (`src/triage/`) resta privo di dipendenze da GitHub e Wrike.
- La CLI `triage pre-merge` esiste già e fa il calcolo. L'Action la orchestra e non duplica le regole.
- L'Action si autentica al servizio con il token per repo già previsto (`TRIAGE_API_TOKENS_FILE`, docs/triage-service.md §4).
- Dati solo su piattaforme del cliente (spec §5.10): commenti, check e artefatti su GitHub sono ammessi.
- Le PR del pilota sono aperte da branch dello stesso repo, non da fork. Con un fork i secret non sono disponibili. *(Presupposto: se non vale, l'approccio va rivisto.)*
- I repo pilota usano runner ospitati da GitHub (`ubuntu-latest`, accesso a internet) e il servizio è esposto su internet in HTTPS: niente runner propri né mirror per Python e gitleaks. *(Deciso.)*
- I repo pilota usano action del repository `coding-meeples`, che è pubblico: nessuna configurazione di accesso. Di conseguenza tutto ciò che è nel repo (codice, spec, piani, esempi di configurazione) è pubblico: niente nomi, URL o token del cliente.

## 4. Approcci considerati

**Perimetro.** Erano due opzioni: A) shadow, enforce e override insieme, come nella spec originale; B) solo shadow, con enforce e override in un piano 4. **Scelta B.** Enforce richiede una GitHub App per leggere i team, la branch protection e la logica delle approvazioni, e tutto questo resterebbe spento per settimane. Con B i dati arrivano prima.

**Forma dell'Action.**
1. **Composite action richiamata da un job con `needs:` nella CI del repo pilota** (scelta). Il "dopo CI verde" lo garantisce `needs`. Il check è il job stesso. La CLI si installa dal path dell'action, allo stesso ref, quindi non serve un registry. Costo: ogni repo pilota modifica il proprio workflow di CI.
2. Workflow separato su `workflow_run`. Non tocca la CI, ma gira nel contesto del branch di default. Deve ricavare la PR dal payload, creare il check sullo SHA di head tramite la Checks API e gestire le CI che corrispondono a più PR o a nessuna. Scartato: troppe parti mobili per evitare una modifica di poche righe.
3. GitHub App lato servizio che riceve i webhook. Scartata: contraddice l'architettura della spec (Action + CLI) e anticipa la App del piano 4.

## 5. Design

### 5.1 Pezzi

```mermaid
flowchart LR
    subgraph PILOT["Repo pilota"]
        CI["job CI (test)"]
        J1["job triage<br/>uses: actions/pre-merge"]
        W2["workflow triage-outcomes<br/>uses: actions/outcomes"]
    end
    subgraph CM["coding-meeples"]
        A1["actions/pre-merge/action.yml"]
        A2["actions/outcomes/action.yml"]
        PKG["src/triage_action/ (glue GitHub)"]
        CLI["triage pre-merge (CLI esistente)"]
    end
    SVC["Servizio triage"]

    CI --> J1
    J1 --> A1 --> PKG --> CLI
    W2 --> A2 --> PKG
    PKG -- "config, intake, size-history, POST assessments, POST outcomes" --> SVC
    PKG -- "commento, riepilogo, artefatto" --> PILOT
```

- **`actions/pre-merge/action.yml`**: composite action. Prepara Python 3.12, installa il pacchetto da `github.action_path` (senza gli extra del servizio), installa `gitleaks` a una versione fissata con verifica del checksum, esegue `triage-action pre-merge` e carica la scheda JSON come artefatto.
- **`actions/outcomes/action.yml`**: composite action leggera, senza checkout del codice e senza gitleaks. Esegue `triage-action outcome`.
- **`src/triage_action/`**: nuovo pacchetto, l'adapter Git della spec §5.1. Legge l'evento da `GITHUB_EVENT_PATH`, collega la PR alla storia, parla con il servizio e con l'API di GitHub e richiama la CLI. Usa solo la libreria standard per l'HTTP, così l'installazione nel runner resta leggera. *(Mia scelta.)*
- **Servizio**: nuovo endpoint `POST /api/v1/outcomes` e una migrazione per l'idempotenza (§5.5).

### 5.2 Installazione in un repo pilota

```yaml
# nel workflow di CI esistente, che deve girare su pull_request
  triage:
    needs: [test]                      # i job che rendono "verde" la CI
    if: ${{ always() }}                # mai "skipped": un job saltato conterebbe come check superato
    runs-on: ubuntu-latest
    permissions: { contents: read, pull-requests: write }
    steps:
      - uses: actions/checkout@v4
        with: { fetch-depth: 0, ref: "${{ github.event.pull_request.head.sha }}" }
      - uses: <org>/coding-meeples/actions/pre-merge@v0.3
        with:
          service-url: https://triage.example.com
          token: ${{ secrets.TRIAGE_API_TOKEN }}
```

```yaml
# .github/workflows/triage-outcomes.yml
on:
  pull_request: { types: [labeled, closed] }
  pull_request_review: { types: [submitted] }
permissions: { pull-requests: read }
jobs:
  outcome:
    runs-on: ubuntu-latest
    steps:
      - uses: <org>/coding-meeples/actions/outcomes@v0.3
        with:
          service-url: https://triage.example.com
          token: ${{ secrets.TRIAGE_API_TOKEN }}
```

Il job `triage` gira solo sugli eventi `pull_request` della CI. Su un push diretto al branch, senza PR, termina subito in modo neutro.

**Il check `triage` è obbligatorio nella branch protection anche in `shadow`.** È l'unico modo perché V6 blocchi davvero. Per questo il job non deve mai poter fallire per motivi diversi dai segreti (§5.4), e grazie a `if: always()` non risulta mai saltato. *(Deciso.)* La guida all'installazione spiega come configurarlo.

### 5.3 Collegamento PR → storia

Come in spec §5.6. Dal corpo si estraggono gli ID dai link `open.htm?id=<id>` di Wrike e dalle forme `Wrike: <id>`. Dal branch si estraggono le forme `wrike-<id>`. La chiave della storia è l'ID del permalink, la stessa che produce `permalink_key` nel servizio. Il corpo ha la precedenza sul branch: se il corpo contiene almeno un ID, il branch viene ignorato.

- **Nessuna storia:** il job termina con successo e scrive "PR non collegata a una storia: fuori perimetro del triage" nel riepilogo. Nessun commento, nessuna scheda.
- **Link aggiunto dopo l'apertura, modificando il corpo:** la valutazione arriva al push successivo. Ai repo pilota **non** si chiede di aggiungere `edited` ai trigger della CI, perché rifarebbe girare tutti i test a ogni modifica del testo. Il README delle action chiede di mettere il link già all'apertura. *(Mia scelta.)*
- **Più storie distinte:** la scheda viene calcolata e salvata sulla prima storia in ordine di comparsa e contiene un finding a tier 2 che elenca tutte le storie trovate. *(Mia scelta: una scheda salvata vale più di nessuna. Il finding nasce nel nucleo da un nuovo campo del contesto, così la regola resta nel nucleo e viene testata lì.)*

### 5.4 Flusso del job `triage`

0. Se un job in `needs` è fallito o è stato annullato, la CI non è verde: il job esegue **solo la scansione dei segreti** (sotto), senza chiamare il servizio e senza salvare schede.
1. Collegamento (§5.3); se non c'è una storia, termina.
2. Dal servizio: `GET /api/v1/config`, `GET /api/v1/stories/{key}/intake` e `GET /api/v1/stories/{key}/size-history?exclude_pr=<pr>`. Catalogo, policy, scheda P1 e storico vengono scritti in file temporanei.
3. `triage pre-merge`, con `--base` uguale allo SHA di base della PR, `--head` uguale allo SHA di head (non il merge commit), `--repo`, `--story-key`, `--pr` (URL della PR), `--intake`, `--story-history`, `--current-request-hash` e `--config-version` uguale alla `version` restituita dal servizio.
4. `POST /api/v1/assessments` con la scheda.
5. Commento sulla PR, artefatto JSON e riepilogo del job.
6. Esito del job: successo, tranne quando la scheda ha un finding `always_block` (V6). È il comportamento di `shadow` della spec §5.7. L'Action calcola il codice d'uscita dai soli finding `always_block` della scheda, indipendentemente da `policy.mode` e dal codice d'uscita della CLI (che in `enforce` sarebbe 1 anche per il tier 2): il blocco per tier spetta al piano 4. Se la scansione dei segreti non si può fare (gitleaks assente o in errore, SHA non risolti), V6 produce un finding `always_block` invece di un semplice errore, così il job blocca anche in shadow. Oggi il nucleo registra solo un errore, che alza il tier ma non blocca: va corretto. *(Mia scelta, emersa scrivendo il piano.)*

**Errori.**
- **Servizio irraggiungibile o con errori allo step 2.** Senza config non si può fare la valutazione completa, ma i segreti vengono controllati lo stesso: il job esegue la **scansione dei soli segreti**. È verde se non trova nulla, rosso se trova segreti. Il commento dice "triage non disponibile, controllati solo i segreti", e per quella PR non viene salvata nessuna scheda. *(Deciso.)*
- **Scansione dei soli segreti.** È un nuovo comando della CLI (es. `triage secrets --repo-dir --base --head`) che esegue V6 senza catalogo né policy e restituisce 1 se trova segreti, oppure se gitleaks non è disponibile o fallisce (fail-closed). Usa lo stesso validatore di V6 e rispetta le allowlist e le regole sui file dello scanner già presenti nel nucleo. *(Deciso nella sostanza; la forma del comando è del builder.)*
- **Errori imprevisti dell'Action** (bug nel glue, API GitHub che non risponde mentre si pubblica il commento). Se la scansione dei segreti è già terminata pulita, il job resta verde e l'errore va nel riepilogo. Diventa rosso solo se la scansione non si è conclusa.
- **Errori dopo la config** (scheda P1 assente, storico non leggibile). La CLI li tratta già: C1 → tier 2, `errors` nella scheda.
- **Salvataggio della scheda fallito allo step 4.** Il commento viene pubblicato lo stesso e segnala che la scheda non è stata registrata. Anche in questo caso il job resta verde.

**Commento.** Uno solo per PR, riconosciuto da un marcatore HTML nascosto, aggiornato a ogni esecuzione invece di aggiungerne di nuovi. *(Mia scelta.)* Contenuto:

```
Triage pre-merge (shadow): tier 1 · storia 123456 · config@a1b2c3d4e5f6
Motivi:
- V4.size: 412 righe su 11 file (soglia tier 1: 300 righe / 10 file)
- C3.outside_path: 2 file fuori da services/checkout
Siete in disaccordo? Mettete la label `triage-too-high` o `triage-too-low`.
In shadow il triage non blocca la PR, tranne in caso di segreti.
```

Il commento usa i termini della spec §5.12: checkpoint `pre_merge`, antenato di G3.

### 5.5 `outcomes`

Il workflow `triage-outcomes` registra:

| Evento GitHub | `kind` | `actor` |
|---|---|---|
| `pull_request_review` submitted con stato `changes_requested` | `changes_requested` | chi ha fatto la review |
| `pull_request` labeled `triage-too-high` | `label_too_high` | chi ha messo la label |
| `pull_request` labeled `triage-too-low` | `label_too_low` | chi ha messo la label |
| `pull_request` closed con `merged: true` | `merged` | chi ha fatto il merge; `details.labels` = label `triage-too-*` presenti al merge |

Altri eventi o label (compreso `unlabeled`): il job termina senza fare nulla. Una label tolta per errore non conta, perché la metrica legge le label presenti al merge (§5.6). *(Mia scelta.)* In `shadow`, `triage-override` viene ignorata. La `story_key` è quella ricavata dal collegamento (§5.3), nulla se la PR non è collegata. Gli eventi di una PR non collegata **non** vengono registrati, perché sono fuori perimetro. `occurred_at` è l'istante dell'evento letto dal payload (`submitted_at`, `updated_at` o `merged_at`). `details` contiene il tier dell'ultima scheda P2 della PR, se il servizio lo conosce, così il disaccordo si legge senza join. *(Mia scelta.)*

**Endpoint** `POST /api/v1/outcomes`: stessa autenticazione per repo di `POST /api/v1/assessments`. Rifiuta con 403 un `repo` diverso dal token o assente dal catalogo. Accetta solo i quattro `kind` qui sopra; gli altri risultano a 422 finché non arrivano il piano 4 e il job dei revert. È **idempotente**: una migrazione `002` aggiunge un vincolo di unicità su `(repo, pr, kind, actor, occurred_at)`, così un job rieseguito non duplica la riga.

Il servizio restituisce l'ultimo tier P2 della PR con `GET /api/v1/prs/{repo}/{pr}/latest` oppure come effetto del `POST`: la scelta è del builder.

### 5.6 Lettura dei dati del pilota

`docs/triage-service.md` riceve una sezione con le query SQL per i criteri della spec §5.11:
- PR collegate valutate (distinte);
- tasso di disaccordo: PR mergiate e valutate che **al merge** hanno `triage-too-high` o `triage-too-low` (`details.labels` dell'outcome `merged`), sul totale delle PR mergiate e valutate. `changes_requested` viene registrato ma non entra nella metrica, perché chiedere modifiche non vuol dire contestare il tier. *(Mia scelta.)*
- distribuzione dei tier P2;
- quota di "Serve info" alla prima valutazione P1.

Un cruscotto non rientra in questo lavoro.

### 5.7 Versionamento

L'Action è richiamata con un tag del repository `coding-meeples` (es. `v0.3`), e la CLI installata è quella dello stesso ref. Il README delle action spiega come aggiornare il tag nei repo pilota. Il token API del repo resta un secret del repo pilota (docs/triage-service.md §4).

## 6. Lasciato al builder

- Struttura interna di `triage_action` ed eventuale ritocco degli argomenti della CLI (per esempio la lettura della config da stdin invece che da file).
- Versione di `gitleaks` e modo di installarla, purché fissata e verificata.
- Espressioni esatte per estrarre l'ID da corpo e branch, nel rispetto di §5.3.
- Forma dell'endpoint per l'ultimo tier della PR (§5.5).
- Testo esatto di commento e riepilogo, nel rispetto dei contenuti di §5.4.

## 7. Decisioni prese durante la revisione

- **Servizio irraggiungibile e check obbligatorio** (erano D1 e D2): check obbligatorio anche in `shadow`, job con `if: always()`, scansione dei soli segreti quando il servizio non risponde o la CI non è verde (§5.2, §5.4).
- **Runner e rete:** runner di GitHub, servizio esposto su internet (§3).
