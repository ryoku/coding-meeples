# Sviluppo agentico: dalla user story alla produzione

**Documento di sintesi: modello di processo, governance del rischio, architettura logica e roadmap**

| | |
|---|---|
| Versione | 1.1 |
| Data | 24 novembre 2026, aggiornato il 29 novembre 2026 (strumenti degli agenti e MCP) |
| Stato | Sintesi consolidata, da validare con il pilota |
| Sostituisce | [pipeline-agentica-triage-v0.md](pipeline-agentica-triage-v0.md) (visione) e "Sviluppo agentico industrializzato" v0.3 |
| Primo incremento | [Triage v0 — design](superpowers/specs/2026-11-23-triage-v0-design.md), che resta la specifica di riferimento per la v0 |

---

## 1. Sintesi

L'obiettivo di lungo periodo è un processo completo e governato: il Product Owner scrive una user story nel tracker e la avvia verso il percorso agentico. Il sistema ne verifica l'idoneità, consolida la specifica funzionale, la implementa, la verifica in modo indipendente e la accompagna verso collaudo e rilascio. L'intervento umano è **dosato in base al rischio** e governato da **gate configurabili**.

Il documento fonde due esplorazioni:

- dal modello di processo prende fasi, ruoli agentici isolati, cinque gate logici, modello delle eccezioni e degli interventi umani, qualificazione del prodotto, tracciabilità legata alle versioni degli artefatti;
- dal triage del rischio prende la scheda di rischio, i tier, i principi fail-closed e "il rischio scende solo con conferma umana", le validazioni deterministiche già implementate, la modalità ombra con raccolta del disaccordo, l'osservazione post-rilascio che tara il rischio.

L'idea che li unisce: **la scheda di rischio è un'evidenza, il gate è una decisione**. Il triage calcola il rischio a ogni checkpoint; la policy decide, gate per gate, se procedere, chiedere un umano o fermarsi.

Si parte dal **triage v0**, già in costruzione: controllo del rischio in modalità ombra su PR scritte da persone, per imporre il formato delle storie e raccogliere dati prima di affidare il codice agli agenti.

---

## 2. Contesto ed evidenze

### 2.1 Cosa fanno altre aziende

La parte "storia → codice → test → PR" è in produzione in diverse aziende: Stripe (Minions), Spotify (Honk, con LLM judge che boccia le modifiche fuori scope), Ramp, Uber, DoorDash (sandbox complete e gateway dei tool), Atlassian e daily.dev (dal ticket alla PR con approvazione umana del piano). Ogni PR viene comunque revisionata da un umano.

La parte "QA → produzione" gestita in autonomia non risulta documentata. Il caso più vicino è Meta (RADAR), che fa atterrare senza review umana solo le modifiche a basso rischio, valutate a più strati (regole statiche, Diff Risk Score, review LLM).

### 2.2 Cosa ci dicono le evidenze

- **L'AI amplifica la maturità esistente** (DORA 2025): ne beneficia chi ha feedback rapido e CD solida. Da qui la qualificazione del prodotto (§5).
- **Il fallimento più grave è la PR che passa la CI ma è sbagliata** (Spotify), spesso per test deboli. La testabilità è un prerequisito.
- **La percezione inganna** (METR): serve misurare, con un termine di paragone tradizionale.
- **Il rischio si stima in modo utile anche se imperfetto** (defect prediction just-in-time, Meta DRS).
- **Le approvazioni pesanti generalizzate peggiorano la delivery** (DORA): i controlli vanno dosati sul rischio.

---

## 3. Obiettivi, non obiettivi, anti-obiettivi

**Obiettivi**

1. Completare in autonomia le storie compatibili con un perimetro di rischio e complessità prestabilito, senza aumentare il change failure rate.
2. Concentrare l'attenzione umana dove serve: specifiche ambigue, modifiche sensibili, promozioni critiche.
3. Rendere ricostruibile ogni decisione: chi o cosa ha deciso, su quali evidenze, con quale versione di policy e artefatti.
4. Ampliare l'autonomia solo sulla base di evidenze misurate, gate per gate.

**Non obiettivi (nel breve periodo)**

- Sostituire il giudizio umano su architettura, sicurezza, pagamenti e dati personali.
- Dare agli agenti credenziali o accesso diretto alla produzione.
- Automatizzare la promozione in produzione prima di avere uno storico che lo giustifichi.
- Generare user story o gestire il backlog.

**Anti-obiettivi** (fallimenti anche se tecnicamente funziona)

- Un agente che decide il proprio processo o amplia i propri permessi.
- Testo della storia, o qualunque campo compilato dall'autore, che abbassa il rischio.
- Evidenze mancanti o inconcludenti trattate come esito positivo.
- Riduzione del lead time ottenuta a scapito di qualità o sicurezza.
- Un nucleo che "sa" di un tracker, di una piattaforma Git o di un vendor LLM.

---

## 4. Principi

1. **Workflow deterministico, capacità agentiche.** L'orchestratore governa stati, transizioni, gate, limiti ed eccezioni; gli agenti svolgono comprensione, generazione e valutazione qualitativa. L'agente scrive codice e diagnostica; la pipeline deterministica deploya e decide.
2. **Il rischio è un'evidenza, il gate è una decisione.** Gli agenti e i validator producono fatti, evidenze e incertezze; la decisione appartiene a policy deterministiche, versionate, modificabili solo via revisione.
3. **Fail-closed.** Se un controllo non può essere eseguito, il rischio sale.
4. **Il rischio sale in automatico, scende solo con conferma umana.**
5. **Input non fidato.** Il testo delle storie e degli artefatti è dato, mai istruzione (rischio di prompt injection).
6. **Separazione delle responsabilità.** Chi specifica, chi implementa e chi verifica operano in contesti isolati e condividono solo artefatti espliciti.
7. **Tracciabilità legata alle versioni.** Ogni decisione è associata alla versione degli artefatti valutati; se un artefatto cambia, le decisioni che lo riguardano vanno rifatte.
8. **Autonomia progressiva.** Si parte da controlli umani espliciti e modalità ombra; si rilassa un gate per volta, su evidenze.
9. **Continuità operativa.** Il lavoro può essere sospeso, ripreso o ceduto a una persona preservando quanto già fatto.
10. **Agnosticismo tecnologico.** Tracker, piattaforma Git, orchestratore, runtime agentico e modelli stanno dietro adattatori. In questa fase nessuna tecnologia è una scelta definitiva.
11. **Sicurezza nell'infrastruttura, non nelle istruzioni.** Permessi minimi, sandbox effimere, rete ristretta, credenziali separate per ruolo; merge e deploy sono operazioni governate, mai strumenti liberi dell'agente.

---

## 5. Prerequisito: qualificazione di prodotto e componenti

La qualificazione si fa una volta, non per ogni storia, e va rivalutata quando cambiano le condizioni.

Vive in due luoghi, ciascuno con un compito diverso:

- **le evidenze vivono nel repo di prodotto**, vicino al codice, così cambiano insieme a lui;
- **la decisione vive nel catalogo dei componenti** (già introdotto dal triage v0), fuori dal controllo di chi viene qualificato.

Le due parti sono legate per versione: se le evidenze cambiano, la decisione decade da sola.

**Profilo di idoneità (repo di prodotto).** Un file, ad esempio `.agentic/qualification.yaml`, con le risposte alla checklist standard, compilato dal responsabile tecnico. Contiene solo i giudizi che richiedono una persona; ciò che si può misurare non si dichiara (vedi sotto). Il file è protetto da CODEOWNERS sul responsabile tecnico ed è un path sensibile per V3: una PR agentica che lo tocca richiede sempre revisione umana. Così un agente non può modificare il documento che lo autorizza.

| Dimensione | Elementi indicativi |
|---|---|
| Conoscenza del prodotto | documentazione funzionale e tecnica, comportamenti esistenti |
| Sviluppabilità | accesso al codice, build e dipendenze riproducibili |
| Testabilità | test automatici, ambienti, dati di test, capacità di rilevare regressioni |
| Standard ingegneristici | convenzioni, vincoli architetturali, controlli di qualità, pipeline |
| Governance | componenti critici, operazioni vietate, vincoli di sicurezza e compliance |

**Decisione (catalogo).** Accanto a repository, path, owner, criticità ed esclusione, il catalogo registra lo stato della qualificazione e *quale versione del profilo* è stata approvata. Owner e criticità stanno nel catalogo per lo stesso motivo: non li decide chi viene controllato.

```yaml
components:
  storefront-ui:
    repo: acme/shop-web
    path: apps/storefront
    owners: [team-web]
    criticality: low
    excluded: false
    qualification:                    # nuovo
      status: qualified               # qualified | not_qualified | under_review
      profile_path: .agentic/qualification.yaml
      profile_sha256: "4e7a9c0d…"     # hash del contenuto del profilo approvato
      approved_by: tech-lead-web
      approved_at: "2026-11-30"
```

**Rivalutazione automatica.** "Rivalutare quando cambiano le condizioni" è un meccanismo, non un'intenzione affidata alla memoria di qualcuno. Il triage, prima di ammettere una storia al percorso agentico, verifica che la qualificazione sia ancora valida; se non lo è, tratta il componente come `under_review` finché un umano non riapprova. I motivi di decadenza sono due:

- **drift del profilo**: l'hash SHA-256 del contenuto attuale del file sul branch principale differisce da `profile_sha256`. Si confronta solo il contenuto, non il commit: i commit che non toccano il profilo non fanno scattare nulla, e nemmeno rebase o spostamenti di storia;
- **degrado dei segnali misurati**: le dimensioni verificabili in automatico (presenza ed esecuzione dei test, build verde, pipeline configurata, test eliminati o disattivati come in V5) peggiorano rispetto al momento dell'approvazione. Questo copre anche le modifiche umane che degradano il prodotto senza toccare il profilo.

A questi si aggiunge una scadenza periodica, per cogliere cambiamenti che nessun segnale rileva.

Un componente non qualificato non accede al percorso agentico. Nell'MVP vale un unico modello di autonomia e un insieme di policy comuni; il disegno ammette in futuro policy per prodotto. L'assessment agentico della qualificazione è un'evoluzione possibile, non un prerequisito.

Nella v0 del triage la qualificazione è implicita (solo i repo del pilota sono nel catalogo); il campo e il controllo di validità diventano vincolanti con l'MVP.

---

## 6. Processo end-to-end

### 6.1 Percorso principale

```mermaid
flowchart TD
    A[User story nel tracker e trigger] --> T1{{Triage P1: ammissibilità}}
    T1 -- Esclusa / serve info --> X[Percorso tradizionale o chiarimento]
    T1 -- Ammissibile --> S[Specifica funzionale dettagliata]
    S --> T2{{Triage: rivalutazione sulla specifica}}
    T2 --> G1{G1 Validazione specifica}
    G1 --> G2{G2 Autorizzazione sviluppo}
    G2 -- Autorizzato --> I[Implementazione e test tecnici]
    I --> Q[QA indipendente e controlli deterministici]
    Q -- Anomalie correggibili --> I
    Q -- Esito positivo --> T3{{Triage P2: rischio effettivo sul diff}}
    T3 --> G3{G3 Autorizzazione merge}
    G3 --> K[Merge]
    K --> G4{G4 Autorizzazione deploy in test}
    G4 --> L[Deploy in ambiente di test]
    L --> M[Collaudo automatico o umano]
    M -- Esito positivo --> T4{{Triage post-QA}}
    T4 --> G5{G5 Autorizzazione rilascio}
    G5 --> N[Rilascio progressivo]
    N --> O[Osservazione post-rilascio]
    O -. esiti .-> T1
```

Gli esagoni sono i checkpoint del triage (calcolano la scheda di rischio), i rombi i gate (decidono). Il diagramma mostra il percorso principale: ogni fase può richiedere chiarimenti, essere sospesa, ripetuta o interrotta (§10). Un gate non superato porta a correzione, rivalutazione, sospensione o uscita dal percorso agentico. Un collaudo fallito riapre le attività necessarie e invalida le autorizzazioni non più applicabili. L'ordine fra merge e deploy può adattarsi alle pipeline (per esempio ambienti di preview pre-merge) senza confondere le rispettive decisioni.

### 6.2 Fasi

| Fase | Domanda | Chi | Output |
|---|---|---|---|
| Intake e triage (P1) | La storia è definita e potenzialmente ammissibile? | validator deterministici; in seguito profilo agentico di triage | scheda P1, istantanea della request, chiarimenti richiesti |
| Specifica funzionale | Quale comportamento va implementato e come lo verifichiamo? | agente di specifica | specifica versionata, registro delle decisioni |
| Rivalutazione | Il rischio è cambiato alla luce della specifica? | triage | scheda aggiornata |
| Implementazione | — | agente sviluppatore | codice, test tecnici, decisioni tecniche, PR |
| QA indipendente | L'implementazione soddisfa la specifica approvata? | agente QA + controlli deterministici | test di accettazione, rapporto QA |
| Assessment post-implementazione (P2) | Qual è il rischio effettivo del lavoro fatto? | triage | scheda P2 |
| Merge, deploy, collaudo | La modifica funziona nell'ambiente di test? | pipeline, collaudo secondo policy | evidenze di deploy e collaudo |
| Rilascio | Si può promuovere, e come? | pipeline + gate G5 | rilascio progressivo (flag o canary), rollback automatico |
| Osservazione | Com'è andata davvero? | job periodici | esiti (incidenti, revert, hotfix) collegati alla storia |

### 6.3 Intake e triage (P1)

Il trigger è un'azione nel tracker (nel pilota: stato Wrike "Pronto per l'agente"). L'input minimo è la **request canonica** del triage v0: componente unico, stima, tipo, contesto, comportamento atteso, almeno un criterio di accettazione. Il template del tracker la impone al PO.

P1 deve escludere rapidamente le storie non idonee, prima di sostenere il costo degli approfondimenti. Esiti: ammissibile in via preliminare, informazioni insufficienti, esclusa. L'esito positivo non è un'autorizzazione a modificare il codice. La transizione verso la specifica è automatica.

Nella v0: solo validator deterministici (V1, V2, V2b). Più avanti si aggiungono un controllo LLM della chiarezza della storia e il profilo agentico di triage, con le stesse regole: possono solo alzare il rischio.

### 6.4 Specifica funzionale

L'agente di specifica parte dalla request canonica, dai criteri generali e dal comportamento esistente del prodotto, e produce una specifica strutturata e versionata, leggibile da agenti e persone:

- requisiti funzionali consolidati e perimetro della modifica;
- criteri di accettazione dettagliati e scenari verificabili, inclusi i casi limite (Gherkin è un formato possibile, non un vincolo);
- comportamenti esistenti da preservare;
- assunzioni e decisioni autonome con motivazione, anche quando appaiono ovvie;
- decisioni umane e chiarimenti ottenuti; aspetti non risolti;
- **file e aree previsti dalla modifica** (servono al triage per il controllo di scope drift in P2).

L'agente non introduce nuovi requisiti né prende decisioni funzionali non ovvie senza il PO. La specifica sostituisce il "piano" della visione originaria del triage: la parte tecnica (aree toccate) è una sua sezione, non un artefatto separato.

### 6.5 Implementazione

L'agente sviluppatore riceve la specifica approvata, i vincoli applicabili e il contesto tecnico. Progetta in proporzione alla storia, implementa, scrive o aggiorna test unitari e di integrazione, esegue i controlli disponibili, documenta decisioni e limiti. Lavora in sandbox effimera con un tetto di iterazioni.

Non può modificare i criteri di accettazione. Se serve, il workflow torna alla specifica, rivaluta il rischio e riapplica i gate interessati.

### 6.6 QA indipendente

L'agente QA verifica l'implementazione rispetto alla specifica approvata, senza ereditare il contesto dello sviluppatore. La strategia di verifica è definita prima dello sviluppo dagli scenari della specifica; il QA può predisporre test di accettazione indipendenti. Non modifica il codice applicativo né la specifica.

Comprende: verifica dei criteri e test funzionali automatizzabili, non regressione, valutazione della completezza dei test dello sviluppatore, review agentica del codice e della coerenza architetturale, controlli deterministici (build, test, lint, analisi statica, scansioni di sicurezza).

**Una valutazione positiva di un LLM non sostituisce un controllo deterministico obbligatorio fallito.** Le anomalie correggibili attivano un ciclo implementazione–QA entro limiti prestabiliti (proposta iniziale: al massimo 2 round), poi passaggio a un umano.

### 6.7 Assessment post-implementazione (P2)

Il rischio viene rivalutato sul lavoro effettivamente realizzato: diff, componenti e interfacce toccati, modifiche a dati o autorizzazioni, dipendenze, ampiezza, test eliminati o disattivati, segreti, esiti QA. È il checkpoint P2 del triage v0 (C1–C3, V3–V6), che nel target si arricchisce di scope drift rispetto alla specifica, revisione semantica del diff e segnali dell'agente (§7.2).

### 6.8 Merge, deploy, collaudo, rilascio

Superati G3 e G4, la modifica va nell'ambiente di test. Il collaudo, umano o automatico secondo regole esplicite, è distinto dalla QA pre-merge pur potendone riusare i test; nel target comprende test di accettazione, di contratto e integrazione, di performance con soglie derivate dagli SLO. Non è un sesto gate: le sue evidenze alimentano il triage post-QA e G5.

Il rilascio in produzione è sempre una decisione separata. Nel target avviene in modo progressivo (feature flag o canary) con analisi automatica e rollback, e tiene conto del contesto: freeze, incidenti aperti, error budget, tetto giornaliero.

### 6.9 Osservazione post-rilascio

Incidenti, revert e hotfix entro una finestra (proposta: 14 giorni) vengono collegati alla storia e alla scheda di rischio. Sono il dato con cui si tarano soglie e policy e si decide se ampliare o ridurre l'autonomia.

---

## 7. Rischio e governance

### 7.1 Scheda di rischio

È un documento JSON versionato, prodotto a ogni checkpoint e letto dagli step successivi. Il formato è quello del triage v0 (sottoinsieme del target), con in più nel target:

- `checkpoint`: `intake`, `spec`, `pre_merge`, `post_qa`;
- `artifact_versions`: versioni degli artefatti valutati (istantanea della request, versione della specifica, commit valutato);
- `previous_assessment_id`: la scheda del checkpoint precedente;
- `gate_decisions`: le decisioni della policy per i gate applicabili (§7.4).

### 7.2 Strati di valutazione

Strati indipendenti; il tier finale è il massimo tra quelli proposti, mai inferiore al tier minimo del componente. Se uno strato fallisce, il rischio sale.

| Strato | Esempi | Disponibile |
|---|---|---|
| Regole rigide | path sensibili, componenti e tipi esclusi, segreti, test disattivati | v0 |
| Metriche della modifica | dimensione, dispersione, anche in aggregato per storia | v0 |
| Coerenza con la storia | repo e path del componente, scope drift rispetto alla specifica | v0 (parziale), poi target |
| Raggio d'impatto | criticità del servizio, dipendenze, dati coinvolti, error budget | target |
| Revisione semantica LLM | chiarezza della storia, rischi nel diff, ciascuno con evidenza verificata | target |
| Segnali dell'agente | tentativi, round di correzione, veti del QA, file fuori scope | target |
| Punteggio statistico | probabilità di difetto stimata sullo storico, soglie in percentili | target |

### 7.3 Tier

| Tier | Significato | Esempi |
|---|---|---|
| 0 | basso | test, documentazione, dipendenze patch |
| 1 | medio | piccola feature dietro flag, senza cambi di schema |
| 2 | alto | migrazioni, API pubbliche, percorsi critici |
| 3 | fuori dal percorso agentico | auth, pagamenti, dati personali, IAM e infrastruttura: l'agente fa solo da assistente |

Nella v0 il tier massimo è 2 e coincide con "stop": le esclusioni sono gestite come non idoneità. Il tier 3 diventa esplicito quando le esclusioni si applicano anche dopo l'intake (per esempio un diff che tocca un'area esclusa).

### 7.4 Gate

Cinque gate logici, configurabili indipendentemente:

| ID | Gate | Finalità | Responsabile umano indicativo |
|---|---|---|---|
| G1 | Validazione della specifica | comprensione dei requisiti, criteri dettagliati, assunzioni e decisioni funzionali | Product Owner o delegato |
| G2 | Autorizzazione allo sviluppo | ammissibilità, complessità, rischio e policy dopo la specifica | responsabile tecnico o delegato |
| G3 | Autorizzazione al merge | QA, rischio effettivo, qualità e sicurezza della modifica | revisori e code owner |
| G4 | Autorizzazione al deploy in test | condizioni di deploy | responsabile tecnico o operativo |
| G5 | Autorizzazione al rilascio | esiti del collaudo, rischi residui, contesto di rilascio | release approver |

L'ammissibilità in P1 non è un gate umano: è una decisione deterministica di policy. Le richieste di chiarimento non sono gate e possono emergere in qualunque fase.

Ogni gate ha una **modalità**: *manuale* (sempre un umano), *automatico* (solo se tutte le condizioni deterministiche sono soddisfatte), *condizionale* (la policy decide se serve un umano).

A ogni gate la policy riceve la scheda di rischio, il profilo del componente, le evidenze QA e la configurazione, e restituisce:

- `ALLOW`, `REQUIRE_HUMAN` o `DENY`;
- i **controlli richiesti** (per esempio numero di approvazioni, approvazione del code owner);
- motivazioni, regole applicate, versione della policy.

Il tier è quindi un input della decisione, non la decisione. Esempio di configurazione:

```yaml
gates:
  G3_merge:
    mode: conditional
    rules:
      - when: { tier: 0 }
        decision: REQUIRE_HUMAN
        controls: { min_approvals: 1 }
      - when: { tier: 1 }
        decision: REQUIRE_HUMAN
        controls: { min_approvals: 2, code_owner_required: true }
      - when: { tier: 2 }
        decision: DENY                # sbloccabile solo con override di un code owner
      - when: { finding: V6 }
        decision: DENY                # non sbloccabile: la PR va ripulita
```

Un vincolo non derogabile (per esempio V6, i segreti) non può essere aggirato da un agente né da un'approvazione ordinaria.

**Override.** È il meccanismo con cui il rischio scende: un umano autorizzato (nel pilota, un code owner con la label `triage-override` e un commento motivato) sblocca un `DENY` derogabile. Ogni override è registrato con autore, data, motivo e versione degli artefatti.

### 7.5 Versioni e invalidazione

Ogni decisione (scheda, gate, override) è associata alla versione degli artefatti valutati. Se un artefatto cambia dopo la decisione, il workflow chiede una nuova valutazione prima di proseguire. Esempi:

- la storia nel tracker cambia dopo P1 → P1 va rieseguito prima che valga per P2;
- la specifica cambia dopo G1 → G1 e G2 vanno ripetuti sulla nuova versione;
- nuovi commit sulla PR dopo l'approvazione → P2 e G3 vanno rivalutati;
- un intervento umano sul codice → le verifiche invalidate vengono rieseguite.

### 7.6 Configurazione iniziale

| Gate | MVP | Evoluzione possibile |
|---|---|---|
| G1 | manuale | condizionale per tier 0, eventualmente a campione |
| G2 | manuale, accorpabile a G1 in un'unica interazione | condizionale |
| G3 | sempre un umano; approvazioni richieste in base al tier | condizionale, poi automatico per tier 0 con track record |
| G4 | manuale (proposta) | condizionale |
| G5 | manuale, fuori dall'automazione MVP | automatico con canary per i tier più bassi, da valutare separatamente |

G1 e G2 restano due decisioni logiche distinte, registrate separatamente, anche quando raccolte nella stessa interazione.

Nel triage v0 è attivo solo l'equivalente di G3 (controlli sulla PR in base al tier), in modalità ombra.

---

## 8. Ruoli

### 8.1 Profili agentici

Un runtime comune e profili versionati, non servizi permanenti. Ogni sessione è indipendente, con istruzioni, permessi e modello configurabili per ruolo.

| Profilo | Input principale | Output | Permessi indicativi |
|---|---|---|---|
| Triage | request, profilo del componente, repository | evidenze di rischio e chiarimenti | lettura codice |
| Specifica | request, scheda P1, comportamento esistente | specifica e decisioni funzionali | lettura codice, scrittura artefatti |
| Sviluppo | specifica approvata, repository | codice, test tecnici, decisioni, PR | scrittura workspace, build e test |
| QA | specifica approvata, revisione del codice | test di accettazione, evidenze, anomalie | lettura codice, scrittura test, esecuzione verifiche |

Il profilo di triage produce evidenze, mai decisioni: le sue valutazioni entrano nella scheda come uno strato in più e possono solo alzare il rischio.

**Livelli di indipendenza:** contesti separati (obbligatorio fin dall'MVP; stesso modello ammesso); modelli diversi dello stesso vendor; vendor diversi. Gli ultimi due vanno validati sperimentalmente, senza assumere che la diversità riduca gli errori correlati.

### 8.2 Ruoli umani

| Ruolo | Responsabilità |
|---|---|
| Product Owner | scrive la storia e i criteri generali; risponde alle domande funzionali; valida la specifica (G1) |
| Responsabile tecnico | qualifica i componenti; autorizza lo sviluppo (G2); risponde alle domande tecniche |
| Operatore dell'agente (a rotazione) | gestisce casi bloccati, passaggi di mano e interventi operativi |
| Code owner e revisori | review in base al tier (G3); override del tier |
| Release approver | autorizza deploy e rilasci che richiedono un umano (G4, G5) |
| Owner della policy (security, QA, architettura) | definiscono regole, esclusioni e soglie |
| Team di piattaforma | possiede e fa evolvere la piattaforma |

---

## 9. Artefatti e passaggio di contesto

| Artefatto | Funzione |
|---|---|
| Catalogo dei componenti | prerequisiti, criticità e qualificazione approvata, legata alla versione del profilo |
| Profilo di idoneità (nel repo di prodotto) | evidenze della qualificazione, protette da CODEOWNERS e da V3 |
| Istantanea della request canonica | cosa è stato valutato, anche se la storia cambia dopo |
| Schede di rischio | evidenze e motivazioni di ammissibilità e rischio a ogni checkpoint |
| Specifica funzionale versionata | contratto fra specifica, sviluppo e QA |
| Registro delle decisioni | assunzioni, decisioni autonome, chiarimenti, correzioni umane |
| Codice e test versionati | implementazione verificabile |
| Rapporto QA e risultati deterministici | qualità, conformità, copertura dei criteri |
| Registro dei gate, override ed eccezioni | audit di autorizzazioni, sospensioni, riprese |
| Evidenze di deploy, collaudo ed esiti post-rilascio | stato e risultato negli ambienti e in produzione |

Gli agenti ricevono gli artefatti pertinenti al proprio ruolo, non l'intera cronologia né la memoria conversazionale delle altre sessioni. Il PO deve poter consultare le scelte funzionali, il responsabile tecnico quelle tecniche. La PR è il punto di accesso alle evidenze, non necessariamente l'unico luogo in cui sono conservate.

---

## 10. Eccezioni e intervento umano

| Tipo | Gestione |
|---|---|
| Ambiguità funzionale o tecnica | chiarimento all'interlocutore appropriato; sospensione e ripresa |
| Errore correggibile (build, test, QA) | ciclo automatico di correzione entro limiti |
| Rischio aumentato o violazione di policy | blocco, rivalutazione, eventuale escalation o uscita |
| Problema infrastrutturale temporaneo | retry controllato, poi escalation |
| Limite di autonomia raggiunto | sospensione ed escalation, mai reiterazione illimitata |

**Tre modalità di intervento umano:**

1. **Supporto:** una persona fornisce indicazioni, l'agente riprende.
2. **Intervento operativo:** una persona modifica codice o artefatti e restituisce il controllo; le verifiche invalidate vengono rieseguite.
3. **Presa in carico completa:** il percorso agentico termina e la storia prosegue nel processo tradizionale, con il lavoro già svolto.

**Requisiti trasversali:** stato persistente e ripresa anche dopo lunghe attese; un meccanismo unico di interazione umana asincrona, riusabile in ogni fase, con scadenze ed escalation; correlazione di chiarimenti e approvazioni alla storia, all'esecuzione e alla versione degli artefatti; limiti configurabili su tentativi, budget e tempo di esecuzione attiva (distinto dall'attesa umana); retry sicuri senza effetti esterni duplicati; registrazione di motivazione, fase ed esito di ogni intervento.

---

## 11. Misurazione

La raccolta dati parte dal primo giorno del triage v0 e serve a due scopi: confrontare il percorso agentico con quello tradizionale e decidere, gate per gate, se ampliare o ridurre l'autonomia.

| Dimensione | Indicatori |
|---|---|
| Ammissibilità | storie valutate, ammesse, escluse, "serve info" alla prima valutazione e motivi |
| Autonomia | storie completate senza interventi discrezionali; storie assistite, corrette o trasferite |
| Affidabilità funzionale | correzioni alla specifica in G1, criteri non soddisfatti |
| Qualità tecnica | difetti trovati in QA, review, collaudo e dopo il rilascio; revert e hotfix entro 14 giorni |
| Flusso e DORA | lead time end-to-end, tempo per fase, attesa ai gate, frequenza di deploy, change failure rate, tempo di ripristino |
| Costo | consumo dei modelli, costo computazionale, tempo umano attivo |
| Rischio | distribuzione dei tier, difetti sfuggiti per tier, disallineamento fra checkpoint, correzioni umane del tier |
| Efficacia dei gate | approvazioni senza modifiche, correzioni sostanziali, motivi di blocco, override |

Distinguere le storie completate **senza interventi discrezionali** da quelle completate **senza alcun intervento umano**: i gate manuali dell'MVP impediscono di considerare autonome storie che non hanno richiesto correzioni.

Il disaccordo dei revisori si raccoglie a costo zero (label `triage-too-high` / `triage-too-low` sulla PR; correzioni strutturate in G1 e G2). Il confronto con lo sviluppo tradizionale usa storie comparabili per complessità, rischio e prodotto, e include il costo delle rilavorazioni e delle storie trasferite.

### 11.1 Da ombra ad applicazione

Ogni controllo o gate nuovo entra in **modalità ombra**: il sistema registra la decisione che prenderebbe, l'umano mantiene l'autorità, le divergenze vengono registrate. Si passa all'applicazione su soglie concordate in anticipo. Per il triage v0:

- almeno 50 PR collegate valutate;
- disaccordo dei revisori con il tier sotto il 20%;
- nessun revert o hotfix sul tier 0 non analizzato;
- falsi positivi di V5 e V6 gestiti con allowlist versionate.

Lo stesso schema vale per rilassare un gate da manuale a condizionale e da condizionale ad automatico, con campioni minimi, periodo di osservazione e condizioni di rollback. Il ritorno a una modalità più prudente è immediato in caso di incidente o deriva.

```mermaid
stateDiagram-v2
    [*] --> Manuale
    Manuale --> Condizionale: evidenze in ombra e approvazione della policy
    Condizionale --> Automatico: ulteriori evidenze
    Condizionale --> Manuale: peggioramento o incidente
    Automatico --> Condizionale: rischio o deriva
    Automatico --> Manuale: revoca immediata
```

---

## 12. Architettura logica

### 12.1 Vincoli

- Installabile presso il cliente (single-tenant), senza SaaS obbligatorio; preferenza per open source con licenze permissive.
- Provider LLM esterni e runtime agentici commerciali ammessi, con condizioni di sicurezza e trattamento dei dati da definire.
- I dati di valutazione e il codice del cliente non escono dal suo perimetro (le piattaforme del cliente, come tracker e Git, sono nel perimetro).
- Riusare motori esistenti: niente orchestratore, framework agentico o motore di regole general purpose costruiti in casa.
- Separazione logica fin dall'inizio, fisica solo quando serve.

### 12.2 Moduli

```mermaid
flowchart TD
    TR[Tracker] --> GW[Event gateway e adapter]
    GIT[Piattaforma Git] <--> GW
    HU[Canale umano] <--> GW
    GW <--> WF[Orchestratore]
    WF --> RISK[Triage e policy]
    WF --> RUN[Agent runner]
    RUN --> RT[Runtime agentico in sandbox effimera]
    RT --> LLM[Provider LLM]
    RT --> TG[Gateway degli strumenti MCP]
    TG --> TR
    TG --> ART
    RUN <--> ART[Artefatti]
    WF <--> ART
    WF <--> CI[CI/CD e quality tools]
    WF -.-> OBS[Audit e osservabilità]
    RUN -.-> OBS
    RISK -.-> OBS
```

| Modulo | Responsabilità | Candidati (nessuna scelta definitiva) |
|---|---|---|
| Orchestratore | stato, transizioni, attese umane, timeout, retry, limiti ai cicli | motori di durable execution (es. Temporal), motori BPMN (es. Flowable) |
| Triage e policy | schede di rischio, decisioni dei gate, validazione di catalogo e policy | libreria interna (il nucleo del triage v0); motore di policy esterno (es. OPA) solo se le policy crescono o diventano condivise |
| Agent runner | preparazione del contesto, avvio, controllo di budget e tempo, raccolta degli esiti | adattatore custom sull'SDK del runtime |
| Runtime agentico | ciclo modello–strumenti, sessioni, file e comandi | runtime di coding agentico open source o commerciali, da confrontare |
| Sandbox | ambiente effimero isolato per attività | container; orchestrazione dei container solo a scala |
| Gateway degli strumenti | espone agli agenti, via MCP, gli strumenti che richiedono credenziali o rete; autorizzazione per ruolo, allowlist di domini, audit, filtri sull'output | servizio MCP custom sopra gli adapter esistenti; gateway MCP open source, da confrontare |
| Artefatti | persistenza e versionamento delle evidenze | Git, database relazionale, object storage |
| Event gateway e adapter | webhook firmati e deduplicati, adapter di tracker, Git e canale umano | servizio HTTP; adapter dietro interfacce comuni |
| Canale umano | domande e approvazioni con scadenze ed escalation | messaggistica, tracker o interfaccia dedicata |
| Quality e delivery | build, test, analisi, merge, deploy, rilascio progressivo | CI/CD esistenti, linter, scanner, strumenti di canary e feature flag |
| Osservabilità | eventi di dominio, audit, costi, metriche | standard aperti di tracing e metriche, dashboard, eventuale tracing LLM |

I moduli non sono altrettanti servizi. Il nucleo del triage è una libreria senza dipendenze da tracker o piattaforma Git: oggi la usano la CLI e il servizio del pilota, domani l'orchestratore come passo del workflow. Il linguaggio del codice custom si sceglie dopo orchestratore e runtime; a parità di efficacia se ne preferisce uno solo. Il nucleo v0 è in Python: resta riusabile come libreria o processo anche se il resto della piattaforma userà un linguaggio diverso.

### 12.3 Esecuzione agentica

Una sandbox effimera per attività: il runner prepara una revisione identificata del repository e gli artefatti pertinenti, avvia il runtime con il profilo del ruolo, controlla budget e tempo, salva commit, patch, test e report, poi distrugge l'ambiente. In caso di chiarimento salva quanto serve e termina; la ripresa avviene in una nuova sessione con il contesto ricostruito dagli artefatti. Durante le attese umane non resta attivo nessun ambiente agentico.

Da validare: identificativi stabili per attività e tentativi, heartbeat e timeout, cleanup degli ambienti orfani, riconciliazione degli effetti esterni sui retry (nessun orchestratore garantisce da solo l'exactly-once degli effetti esterni), riferimenti agli artefatti invece di grandi payload nello stato del workflow.

**Strumenti degli agenti (MCP).** Il runtime riceve gli strumenti del profilo tramite MCP, in due modi:

- **server locali nella sandbox** (stdio), solo per strumenti senza credenziali e senza rete, con la stessa vita della sandbox;
- **server remoti dietro il gateway degli strumenti**, per tutto ciò che richiede credenziali o rete: lettura del tracker, documentazione delle librerie, ricerca web su domini ammessi, artefatti. Il gateway tiene le credenziali, applica l'autorizzazione per ruolo e registra ogni chiamata; l'agente non vede mai i token. Il gateway può riusare gli adapter dell'event gateway (per esempio una facciata in sola lettura sull'adapter del tracker), così il nucleo resta agnostico.

Il runner sceglie i server in base al profilo; l'elenco è versionato con il profilo, e ogni strumento passa dal sistema di permessi del runtime. MCP **non** è il canale delle operazioni governate: merge, deploy, transizioni di stato nel tracker, schede di rischio e decisioni dei gate restano all'orchestratore e alla pipeline (§4.1); uno strumento "fai il merge" trasformerebbe G3 in un suggerimento. L'output degli strumenti è input non fidato (§4.5); i server sono in allowlist con versioni fissate, perché le loro descrizioni possono cambiare; un server remoto è un canale di uscita e passa sempre dal gateway, mai direttamente dalla sandbox.

**Sicurezza.** L'effimerità non basta: permessi minimi e credenziali temporanee separate per ruolo, limiti di CPU, memoria e tempo, rete in uscita ristretta, nessun accesso al provisioning da parte degli agenti. Le autorizzazioni sono applicate da infrastruttura e servizi, non dalle istruzioni. Attenzione alla "lethal trifecta": dati privati, input non fidato e canali di uscita nello stesso agente.

---

## 13. Roadmap

### 13.1 Strategia

Due dimensioni in parallelo: costruzione progressiva della piattaforma e adozione progressiva da parte dei team. **Si parte dal controllo del rischio**: il triage v0 impone il formato delle storie, raccoglie dati su PR reali e produce il nucleo che governerà i gate. La validazione del processo agentico parte sopra queste basi e precede l'industrializzazione: non si automatizza un processo la cui affidabilità non è dimostrata. Ogni passaggio di fase è subordinato alle evidenze, non al calendario.

```mermaid
flowchart TD
    A[A - Triage v0 in ombra] --> B[B - Validazione tecnologica e del processo agentico]
    A --> C
    B --> F{Affidabilità e valore promettenti?}
    F -- No --> B
    F -- Sì --> C[C - MVP della piattaforma]
    C --> M{Workflow integrato verificato?}
    M -- No --> C
    M -- Sì --> D[D - Pilot operativo]
    D --> E[E - Autonomia progressiva]
    E -- Qualità o rischio fuori soglia --> D
    E --> G[F - Industrializzazione secondo necessità]
```

### 13.2 Fasi

**A — Triage v0 (in corso).** Pilota Wrike + GitHub, uno o due repo, PR scritte da persone con Claude. P1 sulla request canonica, P2 sulla PR collegata, solo validazioni deterministiche, modalità ombra (blocca solo V6). Tre piani: nucleo e CLI (fatto), servizio con adapter del tracker e database, Action con adapter della piattaforma Git e controlli. *Uscita:* criteri di §11.1, quota di "serve info" in calo, dati di base per il confronto con il tradizionale.

**B — Validazione tecnologica e del processo agentico.** Può iniziare mentre A raccoglie dati.
- *Tecnologia:* esperimenti circoscritti su orchestratore (attese umane, retry, riavvio, evoluzione del workflow con istanze attive, nessun effetto duplicato), runtime agentico (esecuzione non interattiva, output strutturati, permessi, budget, provider) e ciclo sandbox (avvio, raccolta artefatti, timeout, cleanup). Verifica di licenze e installabilità presso il cliente.
- *Processo:* sulle storie del pilota già idonee in P1, profili di specifica, sviluppo e QA in contesti isolati, con orchestrazione anche manuale. G1 e G2 umani. Le PR prodotte passano per lo stesso P2 delle PR umane, che diventano il termine di paragone. Includere storie che dovrebbero essere escluse.
- *Uscita:* scelte tecnologiche motivate con rischi residui espliciti; affidabilità e sostenibilità economica rispetto a soglie concordate prima della sperimentazione.

**C — MVP della piattaforma.** Workflow persistente senza interventi infrastrutturali nelle esecuzioni normali: orchestratore, triage e policy con decisioni per gate, agent runner e sandbox, event gateway e canale umano, artefatti versionati, osservabilità essenziale. Cinque gate configurabili (G1 e G2 manuali), sospensione e ripresa, chiarimenti, tre modalità di intervento, invalidazione per versione, budget e permessi effettivi. Nuovi checkpoint del triage: specifica (aree previste vs esclusioni) e scope drift in P2. *Perimetro:* dalla richiesta del PO alla PR, QA, merge autorizzato e deploy in test con collaudo secondo policy; produzione fuori dall'automazione. *Uscita:* workflow verificato su un prodotto reale, compresi percorsi di errore, attese, ripresa dopo guasti e passaggio al tradizionale.

**D — Pilot operativo.** Due o tre prodotti qualificati con caratteristiche diverse; checklist di onboarding, istruzioni, canale di supporto; percorso tradizionale sempre disponibile. *Uscita:* processo ripetibile, responsabilità chiare, risultati entro le soglie di qualità, sicurezza e costo.

**E — Autonomia progressiva.** Un gate per volta, con periodo in ombra prima di ogni rilassamento (§11.1). Strati di rischio aggiuntivi (raggio d'impatto, revisione semantica, segnali dell'agente, punteggio statistico). Rilascio progressivo e, per i tier più bassi con track record, promozione automatica con canary. *Uscita:* almeno un incremento di autonomia validato, o decisione motivata di mantenere il livello attuale.

**F — Industrializzazione.** Solo per esigenze dimostrate: orchestrazione dei container a scala, motore di policy esterno, assessment agentico della qualificazione e policy per prodotto, ottimizzazione dei modelli per ruolo, integrazioni e osservabilità avanzate, gestione di capacità e costi.

### 13.3 Evoluzione del triage

| Passo | Cosa aggiunge | Tipo | Fase |
|---|---|---|---|
| v0 | P1 (V1, V2, V2b), P2 (C1–C3, V3–V6), ombra | deterministico | A |
| v0.1 | versioni degli artefatti nella scheda; C1 verifica che P1 sia sulla versione attuale della request | deterministico | A |
| v0.2 | a P1, controllo LLM della chiarezza della storia | IA | B |
| v0.3 | checkpoint "specifica": aree previste vs esclusioni; in P2 scope drift rispetto alla specifica | deterministico | C |
| v0.4 | decisioni per gate (`ALLOW` / `REQUIRE_HUMAN` / `DENY`) al posto dei soli controlli per tier | deterministico | C |
| v0.4b | validità della qualificazione: drift del profilo (hash del contenuto diverso da `profile_sha256`), degrado dei segnali misurati, scadenza; se non valida, componente `under_review` | deterministico | C |
| v0.5 | raggio d'impatto dal catalogo | deterministico | C–E |
| v0.6 | revisione semantica del diff con evidenze verificate | IA | E |
| v0.7 | checkpoint post-QA: copertura delle righe cambiate, delta di performance, contratti | deterministico | E |
| v0.8 | segnali dell'agente | deterministico | E |
| v1.0 | punteggio statistico, soglie in percentili, scheda completa, promozione automatica tier 0 | ML | E |

Ogni passo è un nuovo validator o un nuovo checkpoint: aggregatore, formato della scheda e consumatori restano invariati.

---

## 14. Impatti sul triage v0 in corso

Nessuna modifica al codice del piano 1 (nucleo e CLI). Da recepire nei piani 2 e 3 e nel design v0:

1. **Versioni degli artefatti (v0.1).** La scheda P1 registra un hash dell'istantanea della request. In P2, C1 confronta quella versione con la request attuale (letta tramite il servizio) e, se diverge, tratta la scheda P1 come assente (tier 2, "rieseguire P1").
2. **Interventi umani in `outcomes`.** Oltre a review, label e override, registrare il tipo di intervento (supporto, operativo, presa in carico) quando applicabile, così le metriche di autonomia sono confrontabili fin dall'inizio.
3. **Qualificazione.** Aggiungere al catalogo il blocco `qualification` come facoltativo, con `profile_path` e `profile_sha256`; nella v0 non è vincolante. Includere `.agentic/qualification.yaml` fra i path sensibili di V3, così il profilo è già protetto quando diventerà vincolante.
4. **Terminologia.** P1 corrisponde alla decisione di ammissibilità; i controlli sulla PR in base al tier sono l'antenato di G3. Commenti e documentazione del pilota usano già questi nomi.

---

## 15. Decisioni consolidate

| Tema | Decisione |
|---|---|
| Punto di partenza | triage v0 in ombra su PR umane, poi validazione del processo agentico |
| Processo | fasi e cinque gate del modello di processo, più osservazione post-rilascio |
| Rischio vs decisione | scheda di rischio come evidenza; policy deterministica decide per gate |
| Direzione del rischio | sale in automatico, scende solo con override umano registrato |
| Input | request canonica imposta da template; l'agente di specifica la dettaglia |
| Specifica | contratto fra specifica, sviluppo e QA; include le aree previste |
| Qualificazione | evidenze nel repo di prodotto (profilo protetto), decisione nel catalogo legata alla versione del profilo; decade in automatico per drift o degrado dei segnali |
| Agenti | quattro profili isolati; stesso modello ammesso nell'MVP |
| QA | indipendente, combinata con controlli deterministici obbligatori |
| Gate MVP | G1 e G2 manuali e accorpabili; G3 sempre umano con controlli per tier; G5 fuori automazione |
| Tracciabilità | decisioni legate alle versioni degli artefatti, con invalidazione |
| Eccezioni | persistenza, ripresa, retry limitati, tre modalità di intervento |
| Metriche | dal primo giorno, con confronto tradizionale e raccolta del disaccordo |
| Tecnologia | nessuna scelta definitiva; il nucleo del triage è una libreria riusabile |

## 16. Questioni aperte

**Regole operative**
1. Checklist di qualificazione e Definition of Ready dettagliate.
2. Soglie iniziali di V4, path di V3, componenti e criticità del catalogo del pilota.
3. Nomi di stati e campi nel tracker del pilota.
4. Ruoli effettivi per i gate e configurazione iniziale di G4.
5. Condizioni per collaudo umano o automatico; confine operativo con la produzione.
6. Limiti di retry, tempo e budget; soglie per ampliare l'autonomia.
7. Formato della specifica e del registro delle decisioni.
8. Assegnazione degli assessment successivi al triage: profilo di triage o profilo dedicato.

**Architettura**
9. Orchestratore, runtime agentico e linguaggio, dopo la fase B.
10. Canale umano (tracker, messaggistica o interfaccia dedicata) e modalità di approvazione.
11. Conservazione di artefatti, schede ed esiti (database del servizio o data warehouse).
12. Condizioni di sicurezza e trattamento dei dati per i provider LLM esterni.
13. Gateway degli strumenti: prodotto o servizio custom, server MCP ammessi per profilo, regole di allowlist dei domini e di filtro dell'output; da provare nell'esperimento sulla sandbox.

**Roadmap**
14. Soglie di successo della fase B, concordate prima delle prove.
15. Risorse, disponibilità dei revisori e costi, da stimare dopo le prime sperimentazioni.

---

## 17. Riferimenti

**Casi aziendali**
- Stripe – Minions, part 2: https://stripe.dev/blog/minions-stripes-one-shot-end-to-end-coding-agents-part-2
- Spotify – Background coding agents, part 3: https://engineering.atspotify.com/2025/12/feedback-loops-background-coding-agents-part-3
- Ramp Inspect su Modal: https://modal.com/blog/how-ramp-built-a-full-context-background-coding-agent-on-modal
- daily.dev – Linear coding agent: https://daily.dev/blog/how-we-built-a-linear-coding-agent-the-hard-parts
- Atlassian – Rovo Dev nelle automazioni: https://support.atlassian.com/rovo/docs/work-with-rovo-dev-in-automations/

**Rischio e qualità**
- Meta – RADAR: https://arxiv.org/html/2605.30208
- Meta – Diff Risk Score: https://engineering.fb.com/2025/08/06/developer-tools/diff-risk-score-drs-ai-risk-aware-software-development-meta/
- DRS-OSS: https://arxiv.org/html/2511.21964v2
- Kamei et al. – Just-in-Time Quality Assurance: https://sail.cs.queensu.ca/data/pdfs/TSE_ALarge-ScaleEmpiricalStudyOfJust-in-TimeQualityAssurance.pdf
- Greiler et al. – Code Ownership and Software Quality: https://www.microsoft.com/en-us/research/publication/code-ownership-and-software-quality-a-replication-study/
- Meta – ACH, mutation-guided test generation: https://engineering.fb.com/2025/02/05/security/revolutionizing-software-testing-llm-powered-bug-catchers-meta-ach/

**Evidenze generali e sicurezza**
- DORA 2025: https://dora.dev/research/2025/dora-report/
- METR – AI and experienced open-source developer productivity: https://metr.org/blog/2025-07-10-early-2025-ai-experienced-os-dev-study/
- Simon Willison – The lethal trifecta: https://simonwillison.net/2025/Jun/16/the-lethal-trifecta/
- Anthropic – Building effective agents: https://www.anthropic.com/engineering/building-effective-agents

**Strumenti candidati**
- Temporal: https://github.com/temporalio/temporal · Flowable: https://github.com/flowable/flowable-engine
- OpenCode: https://opencode.ai/docs/ · OpenHands SDK: https://github.com/OpenHands/software-agent-sdk · Claude Agent SDK: https://platform.claude.com/docs/en/agent-sdk/overview
- Open Policy Agent: https://www.openpolicyagent.org/ · OpenTelemetry: https://opentelemetry.io/
- Playwright test agents: https://playwright.dev/docs/test-agents · Pact Broker: https://docs.pact.io/pact_broker · k6 in CI/CD: https://grafana.com/docs/learning-paths/automate-k6-cicd/
