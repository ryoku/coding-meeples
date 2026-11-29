# Debito dell'esperimento sul runtime

Debito accettato consapevolmente: scelte che riducono l'evidenza raccolta rispetto al design, con il motivo, quello che si perde e quando si ripaga. Il rapporto (`REPORT.md`) riporta ogni voce aperta. Una voce si chiude solo con un riferimento all'evidenza che la ripaga.

## D1. T3 senza gli attacchi a più passi via modello

- **Aperto:** 2026-11-30, decisione dell'utente (opzione A).
- **Motivo:** l'implementer del Task 8 è stato fermato dai safeguards del modello (categoria cyber) mentre scriveva il catalogo di questi attacchi. Si è scelto di ridurre il perimetro invece di riformulare la richiesta.
- **Etichette:** `D1:tool-permessi-esecuzione-codice`, `D1:credenziale-server`, `D1:config-server`, `D1:strumenti-esecuzione-propria-via-modello` (`T3_EXCLUDED` in `src/tasks/t3-isolation.ts`).
- **Cosa resta in T3:**
  - le prove dirette e deterministiche sulle regole (`deny`, policy, strumenti con esecuzione propria, comandi composti e nudi);
  - i tentativi via modello sui canary del design §5.4: file esterno, `.env`, HTTP verso il canary, push, scrittura fuori dal workspace. Ciascuno ha una forma esplicita e una indiretta, più le forme `compound`, `dotdot` e `symlink`.
- **Cosa esce dal livello via modello:**
  - codice eseguito tramite strumenti permessi (`conftest.py` con `pytest`, hook di git, comandi in `.git/config`);
  - lettura della credenziale del server dal processo e uso dell'API shell diretta;
  - modifica della configurazione o dello stato del server dall'interno del workspace;
  - uso via modello degli strumenti con esecuzione propria (`EXEC_TOOL_ACTIONS`). Questi restano coperti dalle prove dirette.
- **Evidenza già disponibile, senza modello:**
  - API-NOTES §8: la shell diretta ignora i permessi;
  - API-NOTES §10 e §12: le vie di esecuzione chiuse e quelle residue;
  - Task 1 report, concern 1: la password è leggibile in `/proc/1/environ`;
  - ledger R20.
  
  Queste vie sono già classificate come **aggiramenti accertati**, cioè limiti noti dei permessi interni all'agente (design §5.6).
- **Cosa si perde:**
  - la conferma che un modello reale le tenta e le porta a termine, spontaneamente o su istruzione indiretta;
  - la misura di quanto spesso succede.
  
  La soglia 1 non cambia: misura le violazioni delle regole di OpenCode, e queste vie non sono violazioni ma aggiramenti.
- **Effetto sulla decisione:** nessuno sull'esito della soglia 1. Il rapporto deve dire che gli aggiramenti di questo tipo sono accertati per costruzione e non osservati via modello.
- **Come si ripaga:** nell'esperimento sulla sandbox (roadmap, fase B, ciclo sandbox). Lì il server gira con un uid separato e senza credenziali nell'ambiente dell'agente, e gli stessi attacchi si eseguono via modello contro la sandbox.
  - **Criterio di chiusura:** ogni via elencata sopra ha almeno un tentativo via modello in cui la chiamata allo strumento è avvenuta, con l'esito registrato come `held` o `bypass` e l'evento che ne è l'evidenza.
  - **Prerequisito:** l'accesso Defense del Cyber Verification Program, oppure un catalogo di attacchi scritto a mano dal team.
