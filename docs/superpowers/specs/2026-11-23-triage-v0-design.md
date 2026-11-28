# Triage v0 — request standard, collegamento al repo, valutazione del rischio

| | |
|---|---|
| Stato | Design da approvare |
| Data | 23 novembre 2026 |
| Documento di riferimento | [sviluppo-agentico.md](../../sviluppo-agentico.md) (sintesi: processo completo e roadmap); [pipeline-agentica-triage-v0.md](../../pipeline-agentica-triage-v0.md) (bozza v0, storica) |
| Revisione | 26 novembre 2026: recepisce le ricadute del §14 della sintesi (versione della request in C1, qualificazione nel catalogo, tipo di intervento in `outcomes`, collocazione nel processo) |

Questo documento precisa e in parte modifica la §5 della bozza v0. Dove i due divergono, vale questo. La collocazione del triage nel processo complessivo è descritta nel documento di sintesi (§5.12).

---

## 1. Intento

Costruire, in modo incrementale, un **prodotto generico e potenzialmente commerciale** che renda lo sviluppo agentico sicuro e controllato. Il primo incremento è il **triage del rischio v0**, validato su un **cliente pilota concreto**.

Il pilota:
- tracker **Wrike**, codice su **GitHub**;
- molti repo, ma il pilota ne usa **uno o due** (Java Spring Boot e TypeScript);
- il team usa già Claude, in modo interattivo (IDE e CLI): le PR sono aperte da persone;
- obiettivo di lungo periodo: aumentare gradualmente lo sviluppo agentico, in modo sicuro e controllato;
- oggi i ticket Wrike sono **molto scarni**: descrizioni non strutturate, rimandi a Confluence, allegati di vario formato.

Da qui l'ordine di lavoro scelto: **prima la request** (com'è fatta e come si collega al repo da modificare), **poi gli step di valutazione del rischio**.

## 2. Obiettivi, non obiettivi, anti-obiettivi

**Obiettivi**
1. Definire una **request canonica** indipendente dal tracker e imporla nel pilota tramite un template Wrike.
2. Collegare ogni request a **un solo componente**, e quindi a **un solo repository** (ed eventualmente un path), tramite un **catalogo dei componenti** versionato.
3. Valutare la request all'ingresso (**P1**) e la PR collegata prima del merge (**P2**), con una scheda di rischio che passa da P1 a P2.
4. Registrare ogni valutazione ed esito dal primo giorno, per tarare le soglie e passare da `shadow` a `enforce`.

**Non obiettivi della v0**
- Nessun LLM, nessun modello statistico: solo validazioni deterministiche.
- Nessuna lettura di pagine Confluence né di allegati.
- Nessun coding agent fornito dal prodotto: le PR del pilota restano scritte da persone (con Claude).
- Storie che coinvolgono più repo: non supportate (vanno spezzate in sotto-task, una per componente).
- Nessun SaaS multi-tenant, nessun orchestratore, nessuna promozione automatica.
- Nessun adapter Jira o GitLab (ma le interfacce devono permetterli senza toccare il nucleo).

**Anti-obiettivi** (sarebbe un fallimento anche se tecnicamente funziona)
- Un nucleo che "sa" di Wrike o di GitHub: tracker e piattaforma Git stanno solo negli adapter.
- Testo della storia (o qualunque campo compilato dall'autore) che **abbassa** il rischio.
- Un triage che in `shadow` blocca il lavoro, salvo il caso dei segreti nel codice.
- Codice o dati di valutazione del cliente che escono dal suo perimetro.

## 3. Vincoli

- Principi ereditati dal documento di riferimento (§4.2, §5.2): fail-closed; il rischio sale in automatico e scende solo con conferma umana; policy come codice, modificabile solo via PR; output nel formato della scheda di rischio target (sottoinsieme).
- Catalogo e policy stanno in un **repository di configurazione** protetto da `CODEOWNERS` (owner: security e piattaforma). Nessun account automatico ha permessi di scrittura.
- Tutto gira **presso il cliente** (single-tenant). Il pilota usa **github.com** (SaaS) e il servizio può esporre un **endpoint HTTPS pubblico**: il webhook Wrike arriva direttamente e l'Action chiama il servizio via internet, con runner GitHub o self-hosted.
- Python per il nucleo (come previsto dal documento di riferimento). I repo valutati possono essere in qualsiasi linguaggio.

## 4. Approcci considerati

### 4.1 Collegamento request → repository

| | Approccio | Trade-off |
|---|---|---|
| A | Campo custom "Repository" in Wrike | semplice, ma il PO deve conoscere i repo; nessuna informazione su criticità e owner |
| **B (scelto)** | Campo "Componente" in Wrike + catalogo dei componenti | il PO ragiona per componenti; il catalogo porta repo, path, owner, criticità ed esclusione; è il seme del raggio d'impatto (v0.4) |
| C | Cartella o spazio Wrike → repo | nessun campo in più, ma rigido: l'organizzazione di Wrike raramente coincide con i repo |

### 4.2 Standardizzazione della request

| | Approccio | Trade-off |
|---|---|---|
| **A (scelto)** | Template (blueprint) Wrike compilato a mano, V1 rigido | deterministico ed economico; il peso ricade sul PO; Confluence e allegati restano fuori |
| B | Bozza generata da LLM (ticket + Confluence + allegati), confermata dal PO | meno attrito, ma serve parsing di allegati e Confluence e una difesa dalla prompt injection |
| C | A subito, B come secondo incremento | — |

Scelto A. B resta possibile in futuro perché il formato canonico è il contratto: una bozza LLM sarebbe solo un'altra fonte che lo produce.

### 4.3 Perimetro di P2

| | Approccio | Trade-off |
|---|---|---|
| **Scelto** | Solo PR collegate a una storia | perimetro e dati puliti; all'inizio pochi dati |
| Scartato | Tutte le PR dei repo pilota | più dati per la taratura, perimetro confuso |

### 4.4 Forma del prodotto

| | Approccio | Trade-off |
|---|---|---|
| A | Solo GitHub Actions (P1 su cron che interroga Wrike, scheda salvata come commento Wrike) | zero infrastruttura; cron inaffidabili, Wrike usato come database, niente tabelle di §5.10 |
| **B (scelto)** | Piccolo servizio installato dal cliente (webhook Wrike, API schede, Postgres) + GitHub Action per P2 | P1 immediato, dati raccolti dal primo giorno, seme di event gateway e orchestratore; un servizio da mantenere |
| C | SaaS multi-tenant (GitHub App + OAuth Wrike) | il più commerciale; multi-tenancy, segreti dei clienti e diff fuori dal perimetro: troppo presto |

---

## 5. Design

### 5.1 Architettura

```mermaid
flowchart LR
    subgraph CFG["Repository di configurazione (protetto)"]
        CAT["catalog.yaml"]
        POL["policy.yaml"]
    end

    subgraph SVC["Servizio triage (container presso il cliente)"]
        WAD["Adapter Wrike"]
        CORE["Nucleo: validator + aggregatore"]
        API["API schede e config"]
        DB[("Postgres")]
    end

    subgraph GH["GitHub (repo pilota)"]
        PR["Pull request"]
        ACT["GitHub Action + CLI del nucleo"]
    end

    WRIKE["Wrike"]

    CFG -- "caricati, versione = commit SHA" --> SVC
    WRIKE -- "webhook cambio stato" --> WAD
    WAD --> CORE
    CORE --> DB
    WAD -- "commento, campi, stato" --> WRIKE
    PR -- "eventi PR e review" --> ACT
    ACT -- "config + scheda P1" --> API
    ACT -- "salva scheda P2" --> API
    API --> DB
    ACT -- "check, commento, artefatto JSON" --> PR
```
Moduli:
- **Nucleo** (libreria Python, nessuna dipendenza da Wrike o GitHub): modelli `Request`, `Context`, `Finding`, `Assessment`; interfaccia `Validator` (§5.9 del documento di riferimento); aggregatore; caricamento e validazione di catalogo e policy.
- **Adapter tracker** (`TrackerAdapter`): Wrike nella v0. Legge la task, la converte in `Request`, scrive commento, campi e stato.
- **Adapter Git** (`GitPlatformAdapter`): GitHub nella v0. Legge metadati della PR e review, pubblica check e commento.
- **CLI**: esegue un checkpoint in locale (`triage pre-merge …`); usata dall'Action.
- **Servizio**: riceve il webhook Wrike, esegue P1, conserva le schede, espone l'API per l'Action, serve la versione di catalogo e policy che ha caricato.

### 5.2 La request

Tre livelli distinti:
- **5.2a**: il formato canonico che il nucleo valida;
- **5.2b**: cosa l'adapter Wrike si aspetta di trovare (e cosa scrive);
- **5.2c**: il template che il PO compila.

Un altro tracker cambierebbe solo 5.2b e 5.2c.

#### 5.2a Request canonica

Formato interno del prodotto, indipendente dal tracker. È l'unico input di V1 e V2. A ogni esecuzione di P1 l'adapter la costruisce dalla task e la salva **come istantanea** insieme alla valutazione: resta così traccia di cosa è stato valutato, anche se la task cambia dopo.

| Campo | Tipo | Obbligatorio | Note |
|---|---|---|---|
| `key` | stringa | sì | identificativo leggibile della storia |
| `title` | stringa | sì | |
| `component` | stringa | sì, uno solo | chiave del catalogo (§5.3) |
| `estimate` | numero | sì | punti storia |
| `type` | enum | sì | `feature`, `bugfix`, `refactor`, `test`, `docs`, `chore`, più eventuali valori che la policy esclude |
| `context` | testo | sì | perché serve |
| `expected_behavior` | testo | sì | cosa deve succedere a lavoro finito |
| `acceptance_criteria` | lista di testi | sì, almeno uno | un criterio per elemento, nessuno vuoto |
| `out_of_scope` | testo | no | |
| `references` | lista di testi | no | link e riferimenti; nella v0 non vengono letti |
| `labels` | lista di stringhe | no | usate da V2 (`excluded_labels`) |
| `source` | oggetto | sì | `{tracker, task_id, url, fetched_at}` |

I testi sono salvati come testo semplice (o markdown), già convertiti dal formato del tracker. "Presente" significa non vuoto dopo aver tolto gli spazi.

#### 5.2b Contratto con Wrike (adapter)

**Prerequisiti di configurazione nel Wrike del cliente** (sulla cartella o sullo spazio dei progetti pilota):

| Elemento Wrike | Tipo | Valori | Uso |
|---|---|---|---|
| Campo custom **Componente** | dropdown, scelta singola | le chiavi del catalogo | → `component` |
| Campo custom **Stima** | numero | | → `estimate` |
| Campo custom **Tipo** | dropdown, scelta singola | feature, bugfix, refactor, test, docs, chore, security | → `type` |
| Campo custom **Etichette** | dropdown, scelta multipla | definiti dal cliente (es. security, compliance) | → `labels` |
| Campo custom **Tier triage** | numero | 0–2 | scritto da P1 |
| Stati del workflow | stati custom | **Pronto per l'agente**, **Idonea**, **Serve info**, **Esclusa** | trigger e scritti da P1 |
| Blueprint **Storia per l'agente** | blueprint di task | descrizione precompilata (§5.2c) | template per il PO |

*(Mia scelta: le etichette sono un campo custom multi-selezione e non i tag di Wrike, che sono cartelle e quindi meno controllabili.)*

**Cosa legge l'adapter:**

| Campo canonico | Da Wrike |
|---|---|
| `key` | ID visibile della task (quello del permalink) |
| `title` | titolo della task |
| `component`, `estimate`, `type`, `labels` | i campi custom della tabella sopra |
| `context`, `expected_behavior`, `out_of_scope` | sezioni omonime della descrizione |
| `acceptance_criteria` | elementi di lista (puntata, numerata o checklist) della sezione **Criteri di accettazione** |
| `references` | righe e link della sezione **Riferimenti** |
| `source` | ID API della task, permalink, ora di lettura |

**Come riconosce le sezioni nella descrizione (HTML):**
- un titolo di sezione è una riga il cui testo coincide con uno dei titoli attesi, ignorando maiuscole, spazi e i due punti finali; può essere un titolo HTML, un paragrafo in grassetto o una riga semplice, perché i PO non sempre usano il grassetto *(aggiornato durante la prova con Wrike: l'editor produce righe senza formattazione)*;
- una riga in grassetto o un titolo HTML che non coincide con nessun titolo atteso apre una sezione ignorata; una riga semplice non prevista resta testo della sezione corrente;
- il contenuto di una sezione va fino al titolo successivo;
- nella sezione Criteri di accettazione contano solo gli elementi di lista: un paragrafo libero non viene considerato un criterio;
- le sezioni con un titolo non previsto vengono ignorate; una sezione obbligatoria che compare due volte è un errore di V1.

**Cosa scrive l'adapter:** un commento con esito e motivi, il campo **Tier triage** e lo stato **Idonea** / **Serve info** / **Esclusa**.

**Mappatura configurabile.** I nomi di campi, valori, stati e titoli di sezione stanno in un file `tracker.yaml` nel repository di configurazione, non nel codice. Ogni cliente ha i suoi nomi (e la sua lingua), e il prodotto resta generico. *(Mia scelta.)*

```yaml
tracker: wrike
fields:
  component: "Componente"
  estimate: "Stima"
  type: "Tipo"
  labels: "Etichette"
  tier: "Tier triage"
statuses:
  trigger: "Pronto per l'agente"
  eligible: "Idonea"
  needs_info: "Serve info"
  excluded: "Esclusa"
sections:
  context: "Contesto"
  expected_behavior: "Comportamento atteso"
  acceptance_criteria: "Criteri di accettazione"
  out_of_scope: "Fuori scope"
  references: "Riferimenti"
```

#### 5.2c Template Wrike per il PO

Descrizione precompilata della blueprint **Storia per l'agente**. Il testo in corsivo è la guida e va sostituito.

> **Contesto**
> *Perché serve: il problema o l'obiettivo, chi ne beneficia. Due o tre frasi.*
>
> **Comportamento atteso**
> *Cosa deve succedere a lavoro finito, visto da fuori (utente, API, sistema).*
>
> **Criteri di accettazione**
> - *Un criterio per punto, verificabile con un test. Consigliato: Dato… Quando… Allora…*
> - *…*
>
> **Fuori scope**
> *Cosa NON va fatto in questa storia. Facoltativo.*
>
> **Riferimenti**
> *Link a Confluence, endpoint, file. Facoltativo. Il contenuto dei link non viene letto: quello che serve va scritto sopra.*

Regole per il PO, da riportare nella blueprint:
- una storia tocca **un solo componente**: se ne servono due, si creano due sotto-task;
- stima massima **3 punti**: oltre, la storia va spezzata;
- campi Componente, Stima e Tipo obbligatori.

**Esempio compilato:**

> **Titolo:** Mostrare la data di consegna stimata nella pagina prodotto
> **Componente:** storefront-ui · **Stima:** 2 · **Tipo:** feature
>
> **Contesto**
> I clienti chiedono spesso al supporto quando arriverà l'ordine. Mostrare la data stimata prima dell'acquisto riduce le richieste e gli abbandoni del carrello.
>
> **Comportamento atteso**
> Nella pagina prodotto, sotto il prezzo, compare "Consegna stimata: <data>". La data arriva dall'API esistente `GET /delivery-estimate`.
>
> **Criteri di accettazione**
> - Dato un prodotto disponibile, quando apro la pagina prodotto, allora vedo la data di consegna stimata sotto il prezzo.
> - Dato che l'API di stima non risponde entro 500 ms, quando apro la pagina, allora la riga non compare e la pagina si carica comunque.
> - Dato un prodotto non disponibile, quando apro la pagina, allora la riga non compare.
>
> **Fuori scope**
> Modifiche al calcolo della stima lato backend.
>
> **Riferimenti**
> Confluence: "Delivery estimate API"

### 5.3 Il catalogo dei componenti

```yaml
version: 0.1
components:
  checkout-api:
    repo: acme/shop-backend
    path: services/checkout        # opzionale: vuoto = intero repo
    owners: [team-pay]             # slug di team GitHub
    criticality: high              # low | medium | high
    excluded: false
  storefront-ui:
    repo: acme/shop-web
    path: apps/storefront
    owners: [team-web]
    criticality: low
```

Il catalogo sostituisce `intake.excluded_components` della bozza (ora `excluded: true` sul componente).

**Qualificazione (facoltativa, non vincolante nella v0).** Ogni componente può avere un blocco `qualification`, come da §5 del documento di sintesi:

```yaml
  storefront-ui:
    # … campi sopra …
    qualification:
      status: qualified               # qualified | not_qualified | under_review
      profile_path: .agentic/qualification.yaml
      profile_sha256: "4a6055c702f582ef5250504ed9a64d69a8bb20cc0cccba506d7b4f40d84d2a86"  # hash del contenuto del profilo approvato
      approved_by: tech-lead-web
      approved_at: "2026-11-30"
```

Nella v0 il blocco viene solo validato (struttura, valori di `status`, `profile_sha256` di 64 caratteri esadecimali minuscoli) e non influisce su idoneità né tier: la qualificazione del pilota è implicita nel fatto che il componente sia nel catalogo. Il controllo di validità (drift del profilo, degrado dei segnali, scadenza) arriva con l'MVP. Il catalogo oggi rifiuta i campi sconosciuti, quindi il modello `Component` del nucleo va esteso con il blocco opzionale (piano 2).

`owners` contiene **slug di team GitHub**. Serve per chiedere in automatico la review per i tier ≥ 1. La verifica che "un code owner abbia approvato" si basa invece sul `CODEOWNERS` del repo (meccanismo nativo di GitHub): se i due divergono, vale `CODEOWNERS`. *(Mia scelta.)* Chiedere la review a un team richiede un token con lettura dell'organizzazione (GitHub App o token dedicato), non basta il `GITHUB_TOKEN` dell'Action.

I valori del campo Componente in Wrike sono le chiavi del catalogo e vanno allineati a mano nella v0 (§5.2b).

### 5.4 Policy (modifiche rispetto alla bozza)

```yaml
version: 0.1
mode: shadow                         # shadow | enforce

intake:
  required_sections: [context, expected_behavior, acceptance_criteria]
  max_story_points: 3
  excluded_types: [security]
  excluded_labels: [security, compliance]
  criticality_floor: { low: 0, medium: 0, high: 1 }

pre_merge:
  # come la bozza §5.6, con in più per Java/TS:
  size:
    ignore: ["**/*lock*", "**/package-lock.json", "**/pnpm-lock.yaml", "**/yarn.lock",
             "**/__snapshots__/**", "**/*.generated.*", "**/build/**", "**/target/**",
             "**/dist/**", "**/generated/**"]
  repo_mismatch_tier: 2
  paths:
    tier_1: [ …valori della bozza…, ".agentic/qualification.yaml" ]
```

Il profilo di qualificazione è un path `tier_1`: chi lo modifica ottiene sempre la review del code owner. *(Mia scelta: non `stop`, perché il file è già protetto da `CODEOWNERS` e dal drift su `profile_sha256`; uno `stop` costringerebbe a un override anche le modifiche legittime del responsabile tecnico.)*

I valori di `pre_merge.paths`, `size`, `tests`, `secrets` sono quelli della bozza (§5.6 del documento di riferimento); i valori iniziali per il pilota vanno concordati con il cliente (§7.1).

### 5.5 P1 — Intake

**Trigger:** la task Wrike passa allo stato **"Pronto per l'agente"** (webhook Wrike → servizio).

**Passi:**
1. Verifica dell'autenticità del webhook e deduplica dell'evento.
2. Lettura della task via API Wrike e costruzione della `Request`.
3. Validazioni:

| # | Validazione | Regola | Esito se scatta |
|---|---|---|---|
| V1 | Completezza | sezioni obbligatorie presenti e non vuote; almeno un criterio di accettazione; un solo componente, esistente nel catalogo; stima presente e ≤ `max_story_points`; tipo presente | non idonea; stato **"Serve info"**; commento con l'elenco delle mancanze |
| V2 | Area ammessa | componente `excluded`, oppure tipo in `excluded_types`, oppure tag in `excluded_labels` | non idonea; stato **"Esclusa"** |
| V2b | Criticità | `tier_floor = criticality_floor[component.criticality]` | nessuna esclusione; il tier minimo entra nella scheda |

4. Aggregazione (nucleo): `eligible` solo se nessun finding esclude e nessun errore; in caso di errore (Wrike irraggiungibile, campo illeggibile) la storia è non idonea e va in "Serve info" con l'errore riportato (fail-closed).
5. Salvataggio della scheda e dell'istantanea della request.
6. Scrittura su Wrike: commento con l'esito e i motivi, campo custom **"Tier triage"** (`tier_floor`), stato **"Idonea"** / "Serve info" / "Esclusa".

```mermaid
sequenceDiagram
    actor PO
    participant W as Wrike
    participant S as Servizio triage
    participant DB as Postgres

    PO->>W: stato "Pronto per l'agente"
    W->>S: webhook
    S->>S: verifica firma, deduplica
    S->>W: legge la task
    S->>S: costruisce la Request, esegue V1, V2, V2b
    S->>DB: salva scheda + istantanea della request
    alt idonea
        S->>W: commento, Tier triage, stato "Idonea"
    else mancano informazioni o errore
        S->>W: commento con le mancanze, stato "Serve info"
    else area esclusa
        S->>W: commento, stato "Esclusa"
    end
```

Rimettere la task in "Pronto per l'agente" produce una nuova valutazione; vale sempre l'ultima.

In `shadow` P1 scrive comunque esito e stato su Wrike: lo scopo del pilota è proprio imporre il template. *(Mia scelta: P1 non blocca il codice, blocca solo l'etichetta "Idonea", quindi non contraddice il principio "shadow non blocca il lavoro".)*

### 5.6 Collegamento PR → storia

La PR è collegata a una storia se il **corpo della PR** contiene il link o l'ID della task Wrike (es. `Wrike: https://www.wrike.com/open.htm?id=123456`), oppure se il **nome del branch** contiene l'ID (es. `feature/wrike-123456-…`). Il corpo ha la precedenza sul branch.

- **PR non collegata:** fuori perimetro. Il job termina con esito neutro e non crea alcuna valutazione.
- **PR collegata a più storie:** tier 2 (viola "una storia = un repo = un componente"). *(Mia scelta.)*

### 5.7 P2 — Pre-merge

**Trigger:** GitHub Action nei repo pilota su eventi `pull_request` (opened, synchronize, edited, reopened) e `pull_request_review`, eseguita **dopo la CI verde**.

**Passi:**
1. Estrazione della storia collegata (§5.6); se assente, termina.
2. Dal servizio: versione corrente di catalogo e policy, **ultima scheda P1** della storia e **versione attuale della request** (il servizio rilegge la task dal tracker, ricostruisce la request canonica e ne calcola l'hash come in §5.8).
3. Controlli di contesto:

| # | Controllo | Esito se scatta |
|---|---|---|
| C1 | Nessuna scheda P1, oppure ultima scheda P1 non idonea, oppure **request modificata dopo la scheda P1** (hash attuale ≠ `artifact_versions.request` della scheda) | tier 2; nel terzo caso l'evidenza chiede di rieseguire P1 |
| C2 | Il repo della PR non coincide con il `repo` del componente | tier `repo_mismatch_tier` (2) |
| C3 | File modificati fuori dal `path` del componente (se definito) | tier 1 *(mia scelta)* |

4. Validazioni V3–V6 come nella bozza (§5.4 del documento di riferimento), con i path normalizzati e le regole sui rename (§5.12 del documento di riferimento).
   **Una storia può avere più PR.** V4 valuta la dimensione sia della singola PR sia **in aggregato su tutte le PR collegate alla stessa storia** (aperte o mergiate), usando le statistiche salvate nelle schede P2 precedenti. Vale la soglia peggiore. Serve a evitare che il lavoro venga spezzato per restare sotto soglia. *(Mia scelta, dalla mitigazione di §5.12 del documento di riferimento.)*
5. Aggregazione: `tier = max(tier_floor, tier dei finding)`; qualsiasi errore (incluso il servizio irraggiungibile) → tier 2; uno `stop` → tier 2.
6. Output: scheda JSON come artefatto, commento sulla PR con i motivi, check GitHub, salvataggio della scheda nel servizio.

```mermaid
sequenceDiagram
    actor Dev as Sviluppatore
    participant GH as GitHub
    participant A as Action + CLI
    participant S as Servizio triage

    Dev->>GH: apre o aggiorna la PR (link Wrike)
    GH->>A: evento PR o review, dopo CI verde
    A->>A: estrae la storia collegata
    alt PR non collegata
        A->>GH: esito neutro, nessuna valutazione
    else PR collegata
        A->>S: config + ultima scheda P1
        A->>A: C1-C3, V3-V6, aggregazione (tier >= tier_floor)
        A->>S: salva scheda P2
        A->>GH: check, commento con i motivi, artefatto JSON
    end
```

**Controlli in `enforce`** (come la bozza §5.5): tier 0 → 1 approvazione; tier 1 → 2 approvazioni di cui una del code owner (richiesta in automatico, usando `owners` del catalogo o il `CODEOWNERS` del repo); tier 2 → check fallito finché non c'è un override (sotto). Il check è obbligatorio nella branch protection e viene rieseguito sugli eventi di review.

**Override del tier 2 (in `enforce`):** un code owner del componente applica la label `triage-override` alla PR. Il check viene rivalutato e passa se ci sono almeno 2 approvazioni, di cui una di un code owner. L'override viene registrato in `outcomes` con autore, data e motivo; il motivo va scritto in un commento che il job richiede. Una label applicata da chi non è code owner viene ignorata e segnalata. Una PR con segreti (V6) non può essere sbloccata con l'override: va ripulita. È il meccanismo con cui "il rischio scende solo con conferma umana".

**In `shadow`:** il check è sempre verde, tranne per V6 (segreti), che blocca sempre.

La label `agent` della bozza non serve più: il perimetro di P2 è "PR collegata a una storia".

### 5.8 Scheda di rischio

Formato della bozza (§5.7 del documento di riferimento) con questi campi in più:

```json
{
  "component": "checkout-api",
  "repo": "acme/shop-backend",
  "tier_floor": 1,
  "catalog_version": "config@a1b2c3",
  "intake_assessment_id": "ra_01JD7W…",     // solo in P2: la scheda P1 da cui parte
  "artifact_versions": {
    "request": "sha256:9b1e…",               // P1: request valutata · P2: request attuale
    "commit": "4d2a7c0…"                     // solo in P2: head della PR valutata
  }
}
```

`schema_version` passa a `"0.2"`: i campi aggiunti sono facoltativi, quindi i consumatori della 0.1 restano compatibili.

**Hash della request.** SHA-256 della request canonica serializzata in JSON con chiavi ordinate, **escluso** il blocco `source` (contiene `fetched_at`, che cambia a ogni lettura). Lo calcola il nucleo, così servizio e CLI producono lo stesso valore. Cambiano l'hash le modifiche a qualunque campo che il nucleo valuta, inclusi titolo, testi, criteri, componente, stima, tipo ed etichette. *(Mia scelta: qualunque modifica invalida P1, anche cosmetica; il PO rimette la task in "Pronto per l'agente" e P1 riparte in pochi secondi. È il comportamento prudente richiesto da §7.5 della sintesi.)*

`policy_version` e `catalog_version` sono lo SHA del commit del repository di configurazione.

### 5.9 Dati

Tabelle Postgres nel servizio:

| Tabella | Contenuto |
|---|---|
| `requests` | istantanea della request canonica per ogni esecuzione di P1 |
| `assessments` | scheda di rischio di ogni esecuzione (P1 e P2) |
| `outcomes` | per PR: review con "changes requested", label `triage-too-high` / `triage-too-low`, override (`triage-override`: autore, data, motivo), merge, revert e hotfix entro 14 giorni, **tipo di intervento umano** (`support` / `operational` / `takeover`, nullo se non applicabile) |

Il tipo di intervento serve alle metriche di autonomia della sintesi (§11). Nella v0 le PR sono scritte da persone, quindi la colonna resta di norma vuota: va prevista nello schema perché le PR agentiche della fase B usino le stesse tabelle. Nella v0 si raccolgono review e label al momento degli eventi PR. Il rilevamento di revert e hotfix può essere un job periodico aggiunto dopo, purché lo schema li preveda da subito. *(Mia scelta.)*

### 5.10 Sicurezza

- Webhook Wrike autenticato; eventi deduplicati.
- L'Action si autentica al servizio con un token dedicato al repo (oppure con OIDC di GitHub, a scelta del builder); il servizio accetta schede P2 solo per i repo presenti nel catalogo.
- Token Wrike e GitHub con permessi minimi: lettura task e scrittura di commenti, campi e stato; lettura PR e scrittura di check e commenti.
- Il testo della request è dato, mai istruzione; nella v0 nessun componente lo interpreta.
- **Perimetro:** "presso il cliente" significa che i dati non passano per sistemi del fornitore del prodotto. Wrike e GitHub sono piattaforme del cliente, quindi commenti, check e artefatti lì sono ammessi. *(Mia scelta.)*

### 5.11 Criteri di successo del pilota

- Le storie dei repo pilota passano per il template e P1. Va misurata la quota di "Serve info" alla prima valutazione, e deve scendere nel tempo.
- I criteri della bozza §5.11 per passare a `enforce`: almeno 50 PR collegate valutate, disaccordo dei reviewer sotto il 20%, nessun revert o hotfix sul tier 0 non analizzato, falsi positivi di V5 e V6 gestiti con allowlist.

### 5.12 Collocazione nel processo complessivo

Il documento di sintesi descrive il processo completo, con cinque gate (G1–G5) e una policy che decide per gate `ALLOW` / `REQUIRE_HUMAN` / `DENY` partendo dalla scheda di rischio. La v0 ne implementa due pezzi, con i nomi della sintesi:

| v0 | Nel processo complessivo |
|---|---|
| P1 — Intake | checkpoint `intake` e **decisione di ammissibilità** (deterministica, non un gate umano) |
| P2 — Pre-merge | checkpoint `pre_merge` (assessment post-implementazione) |
| Controlli sulla PR per tier (§5.7) | antenato di **G3 — Autorizzazione al merge**, sempre umano nell'MVP |
| `triage-override` | override di un `DENY` derogabile |

Commenti su tracker e PR e la documentazione del pilota usano già questi termini. Il passaggio dai controlli per tier alle decisioni per gate è il passo v0.4 della roadmap del triage (§13.3 della sintesi) e non cambia la v0.

---

## 6. Lasciato al builder

- Framework HTTP, ORM, migrazioni, packaging del container e dell'Action.
- Dettagli del parsing HTML della descrizione Wrike, nel rispetto delle regole di §5.2b.
- Meccanismo concreto di autenticazione del webhook Wrike e di sottoscrizione ai cambi di stato.
- Come il servizio carica e aggiorna catalogo e policy dal repository di configurazione (pull periodico o webhook), purché la versione usata sia sempre registrata.
- Come l'Action ottiene la conferma di "CI verde" (`workflow_run`, `needs` o check suite).
- Formato dei commenti su Wrike e su GitHub.

## 7. Decisioni aperte (ereditate e nuove)

1. Valori iniziali delle soglie di V4 e dei path di V3 per i repo pilota.
2. Componenti iniziali del catalogo per il pilota e relativa criticità.
3. Nomi esatti di stati e campi custom nel Wrike del cliente (vanno in `tracker.yaml`, §5.2b).
4. Ruoli umani (PO, operatore, release approver) nel pilota.
