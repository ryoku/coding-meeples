# Action del triage (P2, modalità shadow)

Due composite action per i repo pilota:

- `actions/pre-merge`: valuta la PR collegata a una storia Wrike, commenta, salva la scheda nel servizio e carica l'artefatto `triage-assessment`. Il job è rosso solo se trova segreti (o non riesce a cercarli).
- `actions/outcomes`: registra nel servizio le reazioni dei reviewer (changes requested, label `triage-too-high` / `triage-too-low`, merge).

Il repo `coding-meeples` è pubblico, quindi le action sono usabili da qualsiasi repo (anche privato, anche di un'altra organizzazione) senza configurazioni di accesso. Negli esempi `<org>` è un segnaposto: va sostituito con l'organizzazione (o l'utente) GitHub che ospita `coding-meeples`.

Presupposti: le PR sono aperte da branch dello stesso repo, non da fork (con un fork i secret non sono disponibili); il servizio è raggiungibile da internet in HTTPS; i runner ospitati da GitHub scaricano l'action dal repo pubblico senza credenziali.

## 1. Secret

Creare nel repo pilota il secret `TRIAGE_API_TOKEN` con il token generato per quel repo: la procedura è in [docs/triage-service.md](../docs/triage-service.md) §4.

## 2. Job `triage` nella CI

Nel workflow di CI esistente, che deve girare su `pull_request`:

```yaml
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
          needs: ${{ toJSON(needs) }}
```

Se un job in `needs` fallisce, il job `triage` esegue solo la scansione dei segreti. Su un push diretto, senza PR, termina subito in modo neutro.

## 3. Workflow degli outcome

```yaml
# .github/workflows/triage-outcomes.yml
name: triage-outcomes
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

## 4. Branch protection

Rendere obbligatorio il check `triage` anche in `shadow`: Settings, Branches, regola del branch di default, "Require status checks to pass before merging", aggiungere `triage` (il nome del job). È l'unico modo perché la scansione dei segreti blocchi davvero. In `shadow` il job non fallisce per altri motivi e, grazie a `if: always()`, non risulta mai saltato.

## 5. Label

Creare nel repo le label `triage-too-high` e `triage-too-low`. I reviewer le applicano quando il tier calcolato è, secondo loro, troppo alto o troppo basso. Quelle presenti al merge entrano nel tasso di disaccordo.

## 6. Collegamento alla storia

Mettere il link Wrike (`https://www.wrike.com/open.htm?id=<id>`) o `Wrike: <id>` nel corpo della PR già all'apertura. Un link aggiunto dopo, modificando il corpo, viene valutato solo al push successivo, perché la CI non gira su `edited`. In alternativa, il branch può chiamarsi `wrike-<id>-...`. Una PR senza storia è fuori perimetro: nessun commento e nessuna scheda.

## 7. Aggiornare il tag `v0.3`

L'action e la CLI installata sono quelle dello stesso ref. Per rilasciare una correzione compatibile, dal repo `coding-meeples`:

```bash
git tag -f v0.3 <commit>
git push -f origin v0.3
```

I repo pilota che usano `@v0.3` la ricevono alla prossima esecuzione. Poiché il repo è pubblico, chi usa un tag mobile si fida di chi può spostarlo: i repo con requisiti di supply chain più stretti possono fissare lo SHA del commit (`@<sha>`, con il tag come commento) e aggiornarlo a ogni rilascio. Per un cambio incompatibile si crea un tag nuovo (`v0.4`) e si aggiornano i workflow dei repo pilota. Se il servizio ha nuove migrazioni, eseguire prima `triage-service migrate` (docs/triage-service.md §5).
