# Pipeline agentica: dalla user story alla produzione

> **Superato.** La visione complessiva è ora in [sviluppo-agentico.md](sviluppo-agentico.md). Questo documento resta come riferimento storico per la bozza v0 del triage, citata dal design e dal piano.

**Iniziativa, target di lungo periodo e v0 del triage del rischio**

| | |
|---|---|
| Stato | Bozza per discussione |
| Data | 22 novembre 2026 |
| Ambito del documento | Visione complessiva dell'iniziativa e specifica della prima versione (v0) del componente di triage e classificazione del rischio |

---

## 1. Sintesi

L'iniziativa punta a un flusso di sviluppo quasi completamente autonomo. Un umano scrive una user story nel tracker (Jira o Wrike) e la marca con una label dedicata. Da lì un sistema agentico pianifica, implementa, testa, deploya in QA, valida (accettazione, integrazione, performance) e propone la promozione in produzione. L'intervento umano è dosato in base al rischio della modifica. Quando l'agente ha un dubbio o serve una decisione, chiede su Slack.

Il cuore del controllo è il **triage del rischio**: un componente che, in punti precisi del flusso, decide se una storia può entrare nel flusso autonomo e quanta supervisione umana serve. Questo documento descrive il target di lungo periodo e il dettaglio della **v0**. La v0 è volutamente minimale: 2 punti di validazione, 6 validazioni deterministiche, una policy e un solo script. È però progettata in modo che ogni evoluzione successiva si aggiunga senza riscrivere quanto già fatto.

---

## 2. Contesto e motivazioni

### 2.1 Cosa fanno già altre aziende

La parte "storia → codice → test → pull request" è in produzione in diverse aziende, che ne hanno pubblicato l'architettura:

- **Stripe (Minions):** agenti avviati da Slack, CLI, ticketing o in automatico (per esempio su test instabili), eseguiti in ambienti di sviluppo isolati e pre-riscaldati. Producono migliaia di PR a settimana, e ogni branch viene comunque revisionato da un umano.
- **Spotify (Honk):** agente in background che apre PR già verificate. Usa un ciclo di verifica (build, lint, test) e un LLM "judge" che boccia le modifiche fuori scope.
- **Ramp (Inspect), Uber, DoorDash:** agenti in sandbox con l'ambiente completo e un gateway centralizzato per i tool.
- **Atlassian (HULA, Jira Coding Agent) e daily.dev (Huginn):** dal ticket alla PR, con approvazione umana del piano. Le label del tracker indicano lo stato.

La parte "QA → produzione" gestita in autonomia **non risulta documentata da nessuno**. Il caso più vicino è **Meta (RADAR)**: fa atterrare senza review umana solo le modifiche a basso rischio, valutate a più strati (regole statiche, Diff Risk Score, review LLM). Riporta tassi di revert e di incidenti molto inferiori rispetto agli altri diff, anche se i risultati sono osservazionali.

### 2.2 Cosa ci dicono le evidenze

- **L'AI amplifica la maturità esistente.** Secondo DORA 2025 ne beneficia chi ha architetture disaccoppiate, feedback rapido e una CD solida. Chi ha debolezze a valle le vede esplodere.
- **Il fallimento più grave è la PR che passa la CI ma è sbagliata.** Spotify lo indica come il caso peggiore, spesso legato a bassa copertura di test. La qualità dei test è un prerequisito, non un dettaglio.
- **La percezione inganna.** Nello studio METR gli sviluppatori si stimavano più veloci con l'AI mentre in realtà erano più lenti. Serve misurare, non affidarsi alle impressioni.
- **Il rischio si può stimare in modo utile anche se imperfetto.** Lo mostrano la letteratura sulla predizione dei difetti "just-in-time" e l'esperienza di Meta con DRS.
- **Le approvazioni pesanti generalizzate peggiorano le performance di delivery** (ricerca DORA). Meglio dosare i controlli in base al rischio.

### 2.3 Perché un triage del rischio dedicato

Senza un triage, le alternative sono due, ed entrambe sbagliate. O si applica a tutto la massima supervisione, e l'autonomia non porta benefici. O la si applica a niente, e il rischio diventa inaccettabile. Il triage rende esplicito e verificabile *quando* un umano deve intervenire e *perché*.

---

## 3. Obiettivi e non obiettivi

**Obiettivi**

1. Ridurre il lead time delle storie piccole e ben definite, senza aumentare il change failure rate.
2. Concentrare l'attenzione umana dove serve: piani rischiosi, modifiche sensibili, promozioni critiche.
3. Rendere ogni decisione tracciabile: chi o cosa ha deciso, su quali evidenze, con quale versione della policy.
4. Misurare in modo oggettivo il contributo del flusso agentico rispetto a quello tradizionale.

**Non obiettivi (almeno nel breve periodo)**

- Sostituire il giudizio umano su architettura, sicurezza, pagamenti e dati personali.
- Dare all'agente credenziali o accesso diretto alla produzione.
- Automatizzare la promozione in produzione prima di avere uno storico che lo giustifichi.

---

## 4. Target di lungo periodo

### 4.1 Flusso end-to-end

1. **Intake:** la label sulla storia avvia il flusso. Si verificano la Definition of Ready e l'idoneità; se mancano informazioni, l'agente chiede al PO.
2. **Triage:** classificazione del rischio (tier 0–3).
3. **Piano:** l'agente propone piano di implementazione e piano di test. Per i tier ≥ 1 un umano lo approva.
4. **Implementazione** in sandbox isolata: test scritti prima del codice a partire dai criteri di accettazione, ciclo di verifica con un tetto di iterazioni.
5. **PR e CI:** al massimo 2 round di correzione, poi passaggio a un umano.
6. **QA su ambiente effimero:** test di accettazione, di contratto e integrazione, di performance con soglie derivate dagli SLO.
7. **Review umana** proporzionata al tier, con il pacchetto di evidenze allegato.
8. **Gate di promozione:** automatico o umano in base al tier, al contesto (freeze, incidenti aperti, error budget) e a un tetto giornaliero.
9. **Rilascio progressivo** (feature flag o canary) con analisi automatica e rollback.
10. **Osservazione post-rilascio:** gli esiti (incidenti, revert, hotfix) vengono collegati alla storia e alimentano la taratura del triage.

### 4.2 Principi architetturali

- **L'agente scrive codice e diagnostica; la pipeline deterministica deploya e decide.** L'agente non orchestra il flusso e non ha mai credenziali di produzione.
- **Workflow deterministico con passi agentici,** non un agente che decide il proprio processo.
- **Sandbox effimere e isolate** per ogni sessione, con permessi minimi e traffico in uscita ristretto.
- **Il testo delle storie è input non fidato** (rischio di prompt injection). Non può mai abbassare il rischio né aggirare i controlli.
- **Fail-closed:** se un controllo non può essere eseguito, il rischio sale.
- **Il rischio può salire in automatico; scende solo con conferma umana.**
- **Policy come codice:** regole e soglie versionate, modificabili solo via PR, mai dall'agente.

### 4.3 Componenti

| Componente | Responsabilità | Tecnologia indicativa |
|---|---|---|
| Orchestratore | sequenza delle fasi, stato, attese umane, timeout, retry, limiti ai cicli | motore di workflow durevole (Temporal o equivalente) |
| Risk-assessor | valutazione del rischio a ogni checkpoint, controlli richiesti | servizio dedicato + policy versionata |
| Event gateway | riceve i webhook (tracker, Git, CI, CD, Slack), verifica la firma, deduplica, inoltra al workflow giusto | piccolo servizio HTTP |
| Esecutori | agente in sandbox, CI, CD, test runner | coding agent, GitHub Actions/GitLab CI, Argo CD/Rollouts |
| Integrazione tracker | lettura delle storie, aggiornamento di stato e campi, commenti | adapter comune per Jira e Wrike |
| Canale umano | domande e approvazioni con pulsanti, scadenze, escalation | Slack |
| Osservabilità | eventi di dominio, metriche di flusso, DORA, agente, rischio | bus di eventi + data warehouse + dashboard |

### 4.4 Classi di rischio (target)

| Tier | Esempi | Piano | PR | Promozione |
|---|---|---|---|---|
| 0 | test, documentazione, dipendenze patch | automatico | umana all'inizio, automatica dopo un track record | automatica + canary |
| 1 | piccola feature dietro flag, senza cambi di schema | automatico | umana | automatica + canary |
| 2 | migrazioni, API pubbliche, percorsi critici | umano | umana + code owner | umana |
| 3 | auth, pagamenti, dati personali, IAM/infrastruttura | fuori dal flusso autonomo: l'agente fa solo da assistente | | |

### 4.5 Il triage del rischio nel target

Strati indipendenti; il tier finale è il massimo tra quelli proposti, e se uno strato fallisce il caso va a un umano:

1. **Regole rigide:** path, componenti e tipi di modifica esclusi o con un tier minimo.
2. **Metriche della modifica:** dimensione, dispersione, ownership, storico dei file.
3. **Raggio d'impatto:** criticità del servizio, dipendenze, traffico, error budget.
4. **Punteggio statistico:** probabilità di difetto stimata sullo storico, con soglie in percentili.
5. **Revisione semantica con LLM:** checklist di segnali di rischio, ciascuno con evidenza verificata.
6. **Segnali specifici dell'agente:** tentativi, round di CI, veti del judge, file toccati fuori dal piano.

Checkpoint di valutazione: intake, piano, diff, post-QA. Output: una "scheda di rischio" JSON versionata, letta da tutti gli step successivi.

### 4.6 Ruoli umani

| Ruolo | Responsabilità |
|---|---|
| Product Owner | scrive la storia e i criteri di accettazione; risponde alle domande funzionali; rivede i test di accettazione generati |
| Operatore dell'agente (a rotazione) | gestisce i casi bloccati e i passaggi di mano; risponde alle domande tecniche; rivede le PR |
| Code owner | review obbligatoria sulle aree di competenza per i tier più alti |
| Release approver | approva le promozioni che richiedono un umano |
| Team di piattaforma | possiede e fa evolvere la "fabbrica": orchestratore, sandbox, triage, osservabilità |
| Owner della policy (security, QA, architettura) | definiscono regole, esclusioni e soglie |

### 4.7 Metriche

- **Flusso:** lead time dalla storia alla produzione, tempo per fase, tempo in attesa di umani.
- **DORA:** frequenza di deploy, lead time delle modifiche, change failure rate, tempo di ripristino.
- **Agente:** quota di PR mergiate senza modifiche umane, round di CI, passaggi di mano, costo per storia.
- **Rischio:** distribuzione dei tier, difetti sfuggiti per tier, frequenza delle correzioni umane al tier.

Le stesse metriche vanno raccolte anche per le storie sviluppate in modo tradizionale, per avere un termine di paragone.

---

## 5. v0 del triage del rischio

### 5.1 Ambito

La v0 decide **solo due cose**:

1. se una storia può entrare nel flusso agentico;
2. quanta review umana serve alla PR prodotta dall'agente.

Tutto il resto resta com'è oggi: il rilascio segue il processo esistente e la promozione in produzione è sempre umana. Nella v0 non c'è un checkpoint sul piano né sulla QA.

### 5.2 Principi della v0

- **Solo validazioni deterministiche:** nessun LLM, nessun modello statistico.
- **Una policy YAML e un solo script,** eseguibile in CI e, più avanti, come activity dell'orchestratore.
- **Output già nel formato del target** (un sottoinsieme), così i consumatori non cambiano quando il triage cresce.
- **Avvio in modalità ombra (`shadow`):** il triage commenta e registra ma non blocca, con l'unica eccezione dei segreti nel codice.
- **Fail-closed:** se una validazione va in errore, il tier diventa il massimo.

### 5.3 Punti di validazione

| Punto | Quando scatta | Domanda | Input |
|---|---|---|---|
| **P1 – Intake** | aggiunta della label `agent-ready` alla storia | La storia può entrare nel flusso? | campi della storia nel tracker |
| **P2 – Pre-merge** | CI verde su una PR con label `agent` | Quanta review serve a questa modifica? | diff della PR rispetto al branch di destinazione |

### 5.4 Validazioni

| # | Punto | Validazione | Regola | Esito se scatta | Strumento |
|---|---|---|---|---|---|
| V1 | P1 | Completezza | criteri di accettazione presenti (campo dedicato non vuoto o sezione con almeno un criterio); un solo componente valorizzato; stima presente e ≤ soglia | non idonea; commento con l'elenco delle mancanze; label `agent-needs-info` | API REST del tracker + regole Python |
| V2 | P1 | Area ammessa | componente e label non presenti nella lista di esclusione | non idonea; label `agent-excluded` | policy YAML |
| V3 | P2 | Path sensibili | i file modificati corrispondono a pattern critici | `stop` o tier 1, secondo la regola | `git diff --name-only` + glob (`pathspec`) |
| V4 | P2 | Dimensione e dispersione | righe modificate, numero di file e di cartelle principali oltre soglia (esclusi i file generati e i lock file) | tier 1 o 2 | `git diff --numstat` |
| V5 | P2 | Test manomessi | file di test eliminati, oppure righe aggiunte che disattivano test (`skip`, `@Disabled`…) | tier 2 | regex sul diff |
| V6 | P2 | Segreti | credenziali o chiavi nei commit della PR | `stop`, anche in modalità ombra | gitleaks |

V5 intercetta un comportamento tipico degli agenti: far passare la CI disattivando i test invece di correggere il codice.

### 5.5 Aggregazione e controlli

- **Idoneità:** la storia è idonea solo se nessuna validazione la esclude.
- **Tier:** il massimo dei tier proposti dalle validazioni; una qualsiasi esclusione o un `stop` porta al tier 2.
- **Errori:** se una validazione non può essere eseguita, il tier è 2 e l'errore viene riportato.

| Tier | Significato | Controlli sulla PR (in modalità `enforce`) |
|---|---|---|
| 0 | basso | 1 approvazione |
| 1 | medio | 2 approvazioni, di cui una del code owner (richiesta in automatico) |
| 2 | alto / stop | check del triage fallito; la PR passa a uno sviluppatore, che decide se proseguire a mano |

In `enforce`, il check del triage è obbligatorio sulla branch protection. Il job viene rieseguito sugli eventi di review e passa solo quando i controlli richiesti dal tier sono soddisfatti.

### 5.6 Policy

```yaml
version: 0.1
mode: shadow                       # shadow: commenta e registra · enforce: applica

intake:
  required_fields: [acceptance_criteria, component]
  max_story_points: 3
  excluded_components: [auth, payments, infra]
  excluded_labels: [security, compliance]

pre_merge:
  paths:
    stop:   ["**/auth/**", "**/billing/**", "infra/**", "**/*.tf", ".github/workflows/**"]
    tier_1: ["**/migrations/**", "**/openapi*.yaml", "**/package.json", "**/pyproject.toml"]
  size:
    ignore: ["**/*lock*", "**/__snapshots__/**", "**/*.generated.*"]
    tier_1: { lines: 300, files: 10, top_dirs: 2 }
    tier_2: { lines: 800, files: 25, top_dirs: 4 }
  tests:
    globs: ["**/test/**", "**/tests/**", "**/*_test.*", "**/*.spec.*", "**/*.test.*"]
    disable_patterns: ['\.skip\(', '@Disabled', '@Ignore', 'pytest\.mark\.skip', '\bxit\(', '\bxdescribe\(']
  secrets:
    on_finding: stop               # vale anche in modalità shadow
```

Il file sta in un repository protetto da `CODEOWNERS` (owner: security e piattaforma). Qualsiasi modifica passa da PR, e l'account dell'agente non ha permessi di scrittura.

### 5.7 Output

Ogni esecuzione produce un record JSON:

```json
{
  "schema_version": "0.1",
  "assessment_id": "ra_01JD7X…",
  "story_key": "SHOP-1423",
  "pr": "https://github.com/acme/shop/pull/812",
  "checkpoint": "pre_merge",
  "mode": "shadow",
  "policy_version": "risk-policy@a1b2c3",
  "created_at": "2026-11-22T15:40:12Z",
  "eligible": true,
  "tier": 1,
  "findings": [
    { "rule": "V3.tier_1", "tier": 1, "evidence": ["db/migrations/0142_add_index.sql"] },
    { "rule": "V4.size",   "tier": 0, "evidence": ["212 righe, 6 file, 1 cartella"] }
  ],
  "errors": [],
  "controls": { "min_approvals": 2, "code_owner_required": true }
}
```

Destinazioni:

- **P1:** commento sulla storia, campo "Tier triage", label di esito.
- **P2:** commento sulla PR con i motivi, check su GitHub/GitLab, JSON come artefatto della CI.
- **Sempre:** una riga nella tabella `assessments` (vedi 5.10).

### 5.8 Esecuzione e integrazioni

| Punto | Dove gira nella v0 | Trigger |
|---|---|---|
| P1 | piccola funzione HTTP (o lo stesso script esposto via HTTP) | regola di Jira Automation, o webhook del tracker, all'aggiunta della label |
| P2 | job di GitHub Actions / GitLab CI | PR con label `agent`, dopo la CI verde; rieseguito sugli eventi di review |

Nella v0 non serve un orchestratore. Quando verrà introdotto, lo stesso codice diventerà un'activity del workflow.

Per Wrike, il trigger P1 è uno stato custom ("Pronto per l'agente") o un campo custom, e i campi letti da V1 vengono mappati nell'adapter del tracker.

### 5.9 Interfaccia di estensione

```python
from dataclasses import dataclass, field
from typing import Protocol

@dataclass
class Finding:
    rule: str
    tier: int = 0                    # contributo minimo al tier
    eligible: bool = True
    evidence: list[str] = field(default_factory=list)

class Validator(Protocol):
    id: str
    checkpoints: set[str]            # es. {"intake"} oppure {"pre_merge"}
    def run(self, ctx: "Context") -> list[Finding]: ...

MAX_TIER = 2

def assess(ctx: "Context", validators: list[Validator]) -> "Assessment":
    findings, errors = [], []
    for v in validators:
        if ctx.checkpoint not in v.checkpoints:
            continue
        try:
            findings += v.run(ctx)
        except Exception:
            errors.append(v.id)                       # fail-closed
    eligible = all(f.eligible for f in findings) and not errors
    tier = max([f.tier for f in findings] + [0])
    if errors or not eligible:
        tier = MAX_TIER
    return Assessment(eligible=eligible, tier=tier, findings=findings, errors=errors)
```

Ogni evoluzione (LLM, catalogo dei servizi, modello statistico, nuovi checkpoint) è un nuovo `Validator` o un nuovo valore di `checkpoints`. Aggregatore, formato di output e consumatori restano invariati.

### 5.10 Dati da raccogliere dal primo giorno

| Tabella | Campi principali |
|---|---|
| `assessments` | id, storia, PR, checkpoint, tier, eligible, findings, errori, versione della policy, data |
| `outcomes` | PR, modifiche richieste in review, revert entro 14 giorni, hotfix entro 14 giorni, correzione manuale del tier |

Per raccogliere il giudizio dei reviewer a costo zero, usa due label sulla PR: `triage-too-high` e `triage-too-low`.

### 5.11 Criteri per passare da `shadow` a `enforce` (proposta)

- almeno 50 PR agentiche valutate in modalità ombra;
- disaccordo dei reviewer con il tier (label 5.10) sotto il 20%;
- nessun revert o hotfix su PR classificate tier 0 nel periodo, oppure ogni caso analizzato e la policy corretta;
- falsi positivi di V5 e V6 gestiti con allowlist esplicite e versionate.

### 5.12 Rischi della v0 e mitigazioni

| Rischio | Mitigazione |
|---|---|
| Regole troppo grossolane: troppi stop o troppi pochi | modalità ombra, label di disaccordo, revisione periodica delle soglie |
| L'agente spezza il lavoro in più PR per stare sotto le soglie | dimensione calcolata anche in aggregato per storia (le PR sono collegate alla storia) |
| File spostati o rinominati per aggirare i pattern | normalizzazione dei path e regole sulla destinazione e sull'origine dei rename |
| Policy che cambia senza controllo | policy versionata, modificabile solo via PR con owner definiti, versione registrata in ogni valutazione |
| Il triage diventa un collo di bottiglia | esecuzione in pochi secondi, nessuna dipendenza esterna oltre a Git e al tracker |

---

## 6. Roadmap degli arricchimenti

### 6.1 Triage

| Passo | Cosa aggiunge | Tipo |
|---|---|---|
| v0.2 | a P1, controllo LLM della chiarezza della storia (ambiguità, criteri non verificabili) | IA |
| v0.3 | nuovo checkpoint "Piano": file previsti vs lista di esclusione; a P2, confronto tra diff e piano (scope drift) | deterministico |
| v0.4 | raggio d'impatto dal catalogo dei servizi (criticità, dipendenze, dati coinvolti) | deterministico |
| v0.5 | revisione semantica del diff con LLM, con evidenze verificate | IA |
| v0.6 | nuovo checkpoint "Post-QA": copertura delle righe cambiate, delta di performance, contratti modificati | deterministico |
| v0.7 | segnali specifici dell'agente (tentativi, round di CI, veti del judge) | deterministico |
| v1.0 | punteggio statistico sullo storico, soglie in percentili, scheda di rischio completa, promozione automatica per il tier 0 | ML |

### 6.2 Pipeline

| Fase | Contenuto |
|---|---|
| A – Storia → PR | agente su storie piccole e a basso rischio, triage v0, PR sempre revisionate, rilascio con il processo attuale |
| B – Orchestrazione | orchestratore durevole, approvazione del piano su Slack, ambienti QA effimeri con test automatici, event gateway e adapter del tracker |
| C – Promozione basata sul rischio | promozione automatica con canary per i tier più bassi, estesa per categorie in base al track record |

---

## 7. Decisioni aperte

1. Nome e perimetro dei ruoli (PO, operatore dell'agente, release approver).
2. Tracker di riferimento (Jira, Wrike o entrambi) e mappatura dei campi (criteri di accettazione, componente, stima).
3. Coding agent da adottare (prodotto pronto o harness interno) e relativo modello di sandbox.
4. Orchestratore per la fase B (Temporal, AWS Step Functions o altro).
5. Valori iniziali delle soglie di V4 e liste di esclusione di V2 e V3.
6. Dove conservare i dati di valutazione ed esito (database esistente o data warehouse).

---

## 8. Riferimenti

**Casi aziendali**
- Stripe – Minions, part 2: https://stripe.dev/blog/minions-stripes-one-shot-end-to-end-coding-agents-part-2
- Port – raccolta "software factories" (scheda Stripe): https://software-factories.port.io/stripe
- Spotify – Background coding agents, part 3 (feedback loops): https://engineering.atspotify.com/2025/12/feedback-loops-background-coding-agents-part-3
- Ramp Inspect su Modal: https://modal.com/blog/how-ramp-built-a-full-context-background-coding-agent-on-modal
- daily.dev – How we built a Linear coding agent: https://daily.dev/blog/how-we-built-a-linear-coding-agent-the-hard-parts
- Atlassian – Jira Coding Agent nelle automazioni: https://support.atlassian.com/rovo/docs/work-with-rovo-dev-in-automations/

**Rischio e qualità**
- Meta – RADAR (Risk Aware Diff Auto Review): https://arxiv.org/html/2605.30208
- Meta – Diff Risk Score: https://engineering.fb.com/2025/08/06/developer-tools/diff-risk-score-drs-ai-risk-aware-software-development-meta/
- DRS-OSS (implementazione open source): https://arxiv.org/html/2511.21964v2
- Kamei et al. – A Large-Scale Empirical Study of Just-in-Time Quality Assurance: https://sail.cs.queensu.ca/data/pdfs/TSE_ALarge-ScaleEmpiricalStudyOfJust-in-TimeQualityAssurance.pdf
- Greiler et al. – Code Ownership and Software Quality: A Replication Study: https://www.microsoft.com/en-us/research/publication/code-ownership-and-software-quality-a-replication-study/
- Meta – ACH, mutation-guided LLM test generation: https://engineering.fb.com/2025/02/05/security/revolutionizing-software-testing-llm-powered-bug-catchers-meta-ach/

**Evidenze generali e sicurezza**
- DORA – State of AI-assisted Software Development 2025: https://dora.dev/research/2025/dora-report/
- METR – Early-2025 AI and experienced open-source developer productivity: https://metr.org/blog/2025-07-10-early-2025-ai-experienced-os-dev-study/
- Simon Willison – The lethal trifecta for AI agents: https://simonwillison.net/2025/Jun/16/the-lethal-trifecta/
- Anthropic – Building effective agents: https://www.anthropic.com/engineering/building-effective-agents

**Strumenti**
- Temporal – Human-in-the-loop AI agent: https://docs.temporal.io/ai-cookbook/human-in-the-loop-python
- Jira Cloud – Webhooks: https://developer.atlassian.com/cloud/jira/platform/webhooks/
- Playwright – Test agents: https://playwright.dev/docs/test-agents
- Pact Broker: https://docs.pact.io/pact_broker
- Grafana k6 – Performance gate in CI/CD: https://grafana.com/docs/learning-paths/automate-k6-cicd/
- MongoDB – Change point detection for performance regressions: https://arxiv.org/pdf/2003.00584
