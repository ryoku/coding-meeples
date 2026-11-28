# Triage v0 — Piano 3: P2 in shadow (GitHub Action e outcomes)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Su ogni PR di un repo pilota collegata a una storia Wrike, P2 calcola il tier in `shadow`, lo pubblica sulla PR (commento, riepilogo, artefatto), salva la scheda nel servizio e registra in `outcomes` le review con changes requested, le label di disaccordo e il merge. Il check `triage` blocca solo per i segreti, e il controllo dei segreti funziona anche quando il servizio non risponde.

**Architecture:** Due composite action nel repository (`actions/pre-merge`, `actions/outcomes`) installano il pacchetto dallo stesso ref e richiamano un nuovo pacchetto `triage_action`, l'adapter Git della spec. `triage_action` collega la PR alla storia, chiama il servizio e l'API di GitHub con la sola libreria standard e calcola la scheda richiamando in-process la CLI del nucleo. Il nucleo riceve due piccole aggiunte (segreti fail-closed con un comando `triage secrets`, finding per più storie collegate). Il servizio riceve un endpoint idempotente `POST /api/v1/outcomes`.

**Tech Stack:** Python ≥ 3.12. Nucleo e servizio come nei piani 1 e 2. `triage_action` usa solo la libreria standard (`urllib.request`, `json`, `re`) più il nucleo. GitHub Actions: composite action, `actions/setup-python@v5`, `actions/upload-artifact@v4`, gitleaks scaricato a una versione fissata e verificato con SHA-256.

**Spec:** [docs/superpowers/specs/2026-11-28-triage-v0-p2-shadow-design.md](../specs/2026-11-28-triage-v0-p2-shadow-design.md). Spec di base: [2026-11-23-triage-v0-design.md](../specs/2026-11-23-triage-v0-design.md) §5.6–5.11. Operatività del servizio: [docs/triage-service.md](../../triage-service.md). Stile e convenzioni: [piano 1](2026-11-24-triage-v0-nucleo.md) e [piano 2](2026-11-26-triage-v0-servizio-wrike.md).

**Suddivisione in piani:**
1. Nucleo + CLI (fatto).
2. Servizio + adapter Wrike + Postgres (fatto).
3. **Questo piano:** P2 in `shadow`, Action, `outcomes`.
4. `enforce`, override `triage-override`, GitHub App per i team degli `owners`, rilevamento di revert e hotfix.

## Global Constraints

- Il nucleo (`src/triage/`) non importa nulla di GitHub, Wrike, `triage_service` né `triage_action`.
- `triage_action` non importa `triage_service` e non dipende da FastAPI, httpx o psycopg: nel runner si installa solo `pip install <repo>` senza extra.
- Identificatore della PR, ovunque (`Assessment.pr`, `exclude_pr`, `outcomes.pr`): l'URL HTML della PR (`pull_request.html_url`).
- Chiave della storia: l'ID del permalink Wrike (`open.htm?id=<id>` → `"<id>"`), la stessa di `permalink_key` nel servizio.
- In `shadow` il job `triage` fallisce **solo** se ci sono segreti o se la scansione dei segreti non si è potuta fare (fail-closed). Ogni altro guasto (servizio, API GitHub, errori del glue) lascia il job verde e finisce nel riepilogo.
- `kind` accettati da `POST /api/v1/outcomes`: `changes_requested`, `label_too_high`, `label_too_low`, `merged`. Gli altri → 422.
- Label: `triage-too-high`, `triage-too-low`. `triage-override` e `unlabeled` sono ignorati in questo piano.
- Marcatore del commento: `<!-- triage:pre-merge -->`. Un solo commento per PR, aggiornato. Si aggiorna solo un commento con il marcatore il cui autore ha `user.type == "Bot"`.
- Token e segreti non compaiono mai in log, riepiloghi, commenti o messaggi d'errore.
- Identificatori nel codice in inglese; testi per le persone (commenti, riepiloghi, evidenze) in italiano.
- Versione del pacchetto e tag dell'action: `0.3.0` / `v0.3`.

## Review Focus

1. **gitleaks assente o in errore nel runner:** il job blocca (V6 fail-closed), non passa in silenzio. → `test_secrets_runner_failure_blocks` (Task 1), `test_pre_merge_service_down_secrets_scan_fails_blocks` (Task 6).
2. **PR con corpo vuoto** (GitHub manda `body: null`): il collegamento usa il branch e non solleva eccezioni. → `test_linked_stories_null_body_uses_branch` (Task 4).
3. **Token sbagliato o servizio lento** (401, timeout): trattati come "servizio non disponibile", scansione dei soli segreti, job verde se pulito. → `test_pre_merge_service_401_is_unavailable` (Task 6).
4. **Commento con il marcatore scritto da una persona** (per esempio citato in una risposta): non viene sovrascritto, e il bot crea o aggiorna il proprio. → `test_upsert_comment_ignores_human_comment_with_marker` (Task 5).
5. **Workflow `triage-outcomes` rieseguito:** nessuna riga duplicata in `outcomes` e nessun errore. → `test_post_outcome_duplicate_not_recorded` (Task 3), `test_save_outcome_idempotent` (Task 3, anche con Postgres).

---

## File Structure

| File | Responsabilità |
|---|---|
| `src/triage/validators/secrets.py` | + `scan_secrets`, V6 fail-closed (`V6.scan_failed`) |
| `src/triage/validators/pre_merge.py` | + `LinkedStoriesValidator` (`C0.multiple_stories`) |
| `src/triage/engine.py` | + `Context.linked_stories` |
| `src/triage/cli.py` | + `triage secrets`, `pre-merge --linked-story` (ripetibile) |
| `src/triage_service/store/migrations/002_outcomes_unique.sql` | vincolo di unicità per l'idempotenza |
| `src/triage_service/outcomes.py` | modello `Outcome`, `ACCEPTED_KINDS` |
| `src/triage_service/store/{__init__,memory,postgres}.py` | + `save_outcome`, `latest_pre_merge` |
| `src/triage_service/app.py` | + `POST /api/v1/outcomes` |
| `src/triage_action/linking.py` | PR → storie collegate |
| `src/triage_action/events.py` | lettura del payload GitHub: `PullRequestInfo`, `outcome_from_event`, `needs_ok` |
| `src/triage_action/http.py` | `HttpFn`, `urllib_http`, `HttpError` |
| `src/triage_action/service.py` | `ServiceClient`, `ServiceUnavailable` |
| `src/triage_action/github.py` | `GitHubClient.upsert_comment`, `write_summary` |
| `src/triage_action/comment.py` | testo di commento e riepilogo |
| `src/triage_action/pre_merge.py` | `run_pre_merge` |
| `src/triage_action/outcome.py` | `run_outcome` |
| `src/triage_action/cli.py` | `triage-action pre-merge | outcome`, lettura dell'ambiente |
| `actions/pre-merge/action.yml`, `actions/outcomes/action.yml`, `actions/README.md` | composite action e istruzioni per i repo pilota |
| `docs/triage-service.md` | + endpoint outcomes, query dei criteri del pilota |
| `pyproject.toml` | versione `0.3.0`, script `triage-action` |
| `tests/action/…` | un file di test per modulo di `triage_action`; `tests/action/conftest.py` con payload d'esempio e fake HTTP |

---

### Task 1: Segreti fail-closed e comando `triage secrets`

**Files:**
- Modify: `src/triage/validators/secrets.py`, `src/triage/cli.py`
- Test: `tests/test_secrets.py`, `tests/test_cli.py`

**Interfaces:**
- Produces:
  - `scan_secrets(repo_dir: Path | None, base: str | None, head: str | None, change: ChangeSet, runner: GitleaksRunner | None = None) -> list[Finding]`: tampering dello scanner + segreti. **Non solleva mai.** Se mancano `repo_dir`/`base`/`head` o il runner solleva, restituisce un solo `Finding(rule="V6.scan_failed", tier=2, always_block=True, evidence=["scansione dei segreti non eseguita: <Tipo>: <messaggio>"])` più gli eventuali finding di tampering (calcolabili da `change`).
  - `SecretsValidator.run` delega a `scan_secrets`.
  - CLI `triage secrets --repo-dir PATH --base REF --head REF [--out PATH]`: risolve i ref (errore `GitError` → finding `V6.scan_failed`, non codice 2), stampa `{"findings": [...], "blocked": bool}` e esce con 1 se `blocked`, altrimenti 0. Non legge catalogo né policy.

- [ ] **Step 1: Scrivi i test che falliscono**

```python
def test_secrets_runner_failure_blocks(tmp_repo_with_commit):
    def boom(*_): raise RuntimeError("gitleaks non trovato")
    f = scan_secrets(tmp_repo_with_commit.dir, "base", "head", cs(), runner=boom)
    assert [x.rule for x in f] == ["V6.scan_failed"] and f[0].always_block and "gitleaks non trovato" in f[0].evidence[0]

def test_secrets_missing_refs_blocks():
    f = scan_secrets(None, None, None, cs())
    assert f[0].rule == "V6.scan_failed" and f[0].always_block

def test_pre_merge_shadow_blocked_when_scan_fails(...):   # assess con SecretsValidator(boom), policy shadow
    assert a.controls.blocked and "V6.scan_failed" in rules(a)

def test_cli_secrets_clean_exit_0(git_repo, monkeypatch):     # runner che restituisce []
def test_cli_secrets_found_exit_1(git_repo, monkeypatch):     # runner con un risultato → blocked true
def test_cli_secrets_bad_ref_exit_1(git_repo):                # --head inesistente → V6.scan_failed, exit 1
```

Riusa le fixture git già presenti in `tests/conftest.py`. Il runner si sostituisce con `monkeypatch.setattr(secrets, "run_gitleaks", ...)`.

- [ ] **Step 2: Verifica che falliscano**

Run: `.venv/bin/pytest tests/test_secrets.py tests/test_cli.py -v`
Expected: FAIL (`scan_secrets` non definito, sottocomando `secrets` assente).

- [ ] **Step 3: Implementa** `scan_secrets` e il sottocomando. I test esistenti su V6 che si aspettavano un errore in `errors` per refs mancanti vanno aggiornati per aspettarsi `V6.scan_failed`.

- [ ] **Step 4: Verifica**

Run: `.venv/bin/pytest -q`
Expected: tutti verdi.

- [ ] **Step 5: Commit**

```bash
git add src/triage/validators/secrets.py src/triage/cli.py tests/test_secrets.py tests/test_cli.py
git commit -m "feat(triage): segreti fail-closed e comando triage secrets"
```

---

### Task 2: Più storie collegate alla stessa PR

**Files:**
- Modify: `src/triage/engine.py`, `src/triage/validators/pre_merge.py`, `src/triage/cli.py`
- Test: `tests/test_pre_merge_context.py`, `tests/test_cli.py`

**Interfaces:**
- Produces:
  - `Context.linked_stories: list[str] = []`: tutte le chiavi trovate nella PR, in ordine di comparsa e senza duplicati; `story_key` è la prima.
  - `LinkedStoriesValidator` (`id = "C0"`, checkpoint `pre_merge`): se `len(set(linked_stories)) > 1` → `Finding(rule="C0.multiple_stories", tier=2, evidence=["PR collegata a più storie: 123, 456"])`. Va in testa a `pre_merge_validators()`.
  - CLI `pre-merge --linked-story KEY` (ripetibile, facoltativo). Se è assente, `linked_stories = [story_key]`.

- [ ] **Step 1: Scrivi i test che falliscono**

```python
def test_multiple_stories_tier_2(...):
    a = assess(ctx(linked_stories=["123", "456"]), pre_merge_validators(ok_runner), ...)
    assert finding(a, "C0.multiple_stories").tier == 2 and "123, 456" in finding(a, "C0.multiple_stories").evidence[0]

def test_single_story_no_c0(...):          # linked_stories=["123"] → nessun C0
def test_cli_linked_story_repeated(...):   # --linked-story 123 --linked-story 456 → C0 nella scheda
```

- [ ] **Step 2: Verifica che falliscano**

Run: `.venv/bin/pytest tests/test_pre_merge_context.py tests/test_cli.py -v`
Expected: FAIL.

- [ ] **Step 3: Implementa.**

- [ ] **Step 4: Verifica**

Run: `.venv/bin/pytest -q`
Expected: tutti verdi.

- [ ] **Step 5: Commit**

```bash
git add src/triage tests/test_pre_merge_context.py tests/test_cli.py
git commit -m "feat(triage): C0 segnala una PR collegata a più storie"
```

---

### Task 3: `outcomes` nel servizio

**Files:**
- Create: `src/triage_service/outcomes.py`, `src/triage_service/store/migrations/002_outcomes_unique.sql`
- Modify: `src/triage_service/store/__init__.py`, `memory.py`, `postgres.py`, `src/triage_service/app.py`
- Test: `tests/service/test_store.py`, `tests/service/test_app.py`

**Interfaces:**
- Produces:
  - `outcomes.ACCEPTED_KINDS = ("changes_requested", "label_too_high", "label_too_low", "merged")`.
  - `class Outcome(BaseModel)`: `repo: str`, `pr: str`, `story_key: str | None`, `kind: Literal[*ACCEPTED_KINDS]`, `actor: str | None`, `reason: str | None = None`, `occurred_at: datetime` (con fuso), `details: dict = {}`. Nessun campo `intervention`: resta nullo nel DB.
  - `Store.save_outcome(outcome: Outcome) -> bool`: `True` se inserito, `False` se duplicato.
  - `Store.latest_pre_merge(repo: str, pr: str) -> Assessment | None`.
  - Migrazione 002: `create unique index outcomes_dedup on outcomes (repo, pr, kind, coalesce(actor, ''), occurred_at);`. In Postgres l'inserimento usa `on conflict (repo, pr, kind, coalesce(actor, ''), occurred_at) do nothing`.
  - `POST /api/v1/outcomes` (token): corpo `Outcome`; `kind` non accettato → 422 (validazione pydantic); `repo` diverso dal repo chiamante o assente dal catalogo → 403 (stessa regola di `POST /api/v1/assessments`, da fattorizzare in una funzione). Prima di salvare, se `latest_pre_merge(repo, pr)` esiste, aggiunge `details["latest_tier"] = assessment.tier` e `details["latest_assessment_id"]`. Risposta 201 `{"recorded": true}` oppure 200 `{"recorded": false}` per un duplicato.

- [ ] **Step 1: Scrivi i test che falliscono**

```python
@pytest.mark.parametrize("store", ["memory", "postgres"], indirect=True)
def test_save_outcome_idempotent(store):
    o = Outcome(repo="acme/shop-web", pr=PR, story_key="123", kind="label_too_high",
                actor="ana", occurred_at=NOW)
    assert store.save_outcome(o) is True and store.save_outcome(o) is False

def test_save_outcome_null_actor_dedup(store):     # actor None due volte → secondo False
def test_latest_pre_merge(store):                  # due schede della stessa PR → la più recente; altra PR → None

def test_post_outcome_records_with_latest_tier(client, memory_store):
    # prima POST /assessments (tier 1) per PR, poi POST /outcomes merged
    r = client.post("/api/v1/outcomes", json=body(kind="merged"), headers=bearer("tok-web"))
    assert r.status_code == 201 and r.json() == {"recorded": True}
    assert memory_store.outcomes[-1].details["latest_tier"] == 1

def test_post_outcome_duplicate_not_recorded(client):   # stessa POST due volte → 201 poi 200 {"recorded": false}
def test_post_outcome_wrong_repo_403(client):
def test_post_outcome_unknown_kind_422(client):         # kind="override" → 422
def test_post_outcome_requires_token(client):           # 401
```

`MemoryStore` espone `outcomes: list[Outcome]` per i test.

- [ ] **Step 2: Verifica che falliscano**

Run: `.venv/bin/pytest tests/service/test_store.py tests/service/test_app.py -v`
Expected: FAIL.

- [ ] **Step 3: Implementa.** La migrazione si applica con il meccanismo esistente (`schema_migrations`).

- [ ] **Step 4: Verifica**

Run: `.venv/bin/pytest -q` (con `TRIAGE_TEST_DATABASE_URL` impostato per i test `postgres`)
Expected: tutti verdi.

- [ ] **Step 5: Commit**

```bash
git add src/triage_service tests/service
git commit -m "feat(service): outcomes idempotenti con l'ultimo tier della PR"
```

---

### Task 4: Pacchetto `triage_action`: collegamento ed eventi

**Files:**
- Create: `src/triage_action/__init__.py`, `linking.py`, `events.py`
- Create: `tests/action/__init__.py`, `tests/action/conftest.py`, `tests/action/test_linking.py`, `tests/action/test_events.py`
- Modify: `pyproject.toml` (versione `0.3.0`)

**Interfaces:**
- Produces:
  - `linking.linked_stories(body: str | None, branch: str) -> list[str]`: ID dal corpo (`open.htm?id=<cifre>` in qualunque URL Wrike, e `Wrike: <cifre>` senza distinzione tra maiuscole e minuscole); se il corpo non ne ha, dal branch (`wrike-<cifre>`, senza distinzione tra maiuscole e minuscole, delimitato da `/`, `-`, `_` o dai bordi). Ordine di comparsa, senza duplicati.
  - `events.PullRequestInfo` (dataclass frozen): `number: int`, `url: str` (`html_url`), `body: str | None`, `branch: str` (`head.ref`), `base_sha: str`, `head_sha: str`, `labels: tuple[str, ...]`.
  - `events.pull_request_info(event: dict) -> PullRequestInfo | None`: `None` se il payload non ha `pull_request`.
  - `events.needs_ok(needs_json: str) -> bool`: `True` se ogni job in `needs` ha `result == "success"`; JSON vuoto (`"{}"`) → `True`; JSON non valido → `False`.
  - `events.outcome_from_event(event_name: str, event: dict, repo: str) -> dict | None`: dict pronto per `POST /api/v1/outcomes` **senza** `story_key` (lo aggiunge `run_outcome`), secondo la tabella del design §5.5:
    - `pull_request_review` con `action == "submitted"` e `review.state == "changes_requested"` → `kind="changes_requested"`, `actor=review.user.login`, `occurred_at=review.submitted_at`;
    - `pull_request` `labeled` con `label.name` uguale a `triage-too-high` o `triage-too-low` → `label_too_high` / `label_too_low`, `actor=sender.login`, `occurred_at=pull_request.updated_at`;
    - `pull_request` `closed` con `merged == true` → `merged`, `actor=merged_by.login`, `occurred_at=merged_at`, `details={"labels": [le label triage-too-* presenti]}`;
    - tutto il resto → `None`.

- [ ] **Step 1: Scrivi i test che falliscono.** In `conftest.py` metti dei payload minimi realistici (`pr_event(...)`, `review_event(...)`, `labeled_event(...)`, `closed_event(...)`).

```python
@pytest.mark.parametrize("body,branch,expected", [
    ("Wrike: https://www.wrike.com/open.htm?id=123456", "main", ["123456"]),
    ("vedi https://app-eu.wrike.com/open.htm?id=42&x=1", "x", ["42"]),
    ("wrike: 77", "x", ["77"]),
    ("Wrike: 1\nWrike: 2\nWrike: 1", "feature/wrike-9", ["1", "2"]),   # corpo prevale, dedup
    ("", "feature/wrike-123456-data", ["123456"]),
    ("niente", "feature/mywrike-1", []),                               # non delimitato
])
def test_linked_stories(body, branch, expected): ...

def test_linked_stories_null_body_uses_branch():
    assert linked_stories(None, "WRIKE-5_fix") == ["5"]

def test_needs_ok():
    assert needs_ok('{"test": {"result": "success"}}') and needs_ok("{}")
    assert not needs_ok('{"test": {"result": "failure"}}') and not needs_ok('{"t": {"result": "cancelled"}}')
    assert not needs_ok("non json")

def test_outcome_changes_requested(review_event): ...      # kind, actor, occurred_at
def test_outcome_review_approved_ignored(review_event): ...
def test_outcome_label_too_low(labeled_event): ...
def test_outcome_other_label_ignored(labeled_event): ...   # "triage-override" → None
def test_outcome_merged_with_labels(closed_event):
    o = outcome_from_event("pull_request", closed_event(merged=True, labels=["triage-too-high", "bug"]), "acme/shop-web")
    assert o["kind"] == "merged" and o["details"] == {"labels": ["triage-too-high"]} and o["pr"].startswith("https://")
def test_outcome_closed_unmerged_ignored(closed_event): ...
```

- [ ] **Step 2: Verifica che falliscano**

Run: `.venv/bin/pytest tests/action -v`
Expected: FAIL (ImportError).

- [ ] **Step 3: Implementa.** Funzioni pure, nessun I/O.

- [ ] **Step 4: Verifica**

Run: `.venv/bin/pytest -q`
Expected: tutti verdi.

- [ ] **Step 5: Commit**

```bash
git add src/triage_action tests/action pyproject.toml
git commit -m "feat(action): collegamento PR → storia e lettura degli eventi GitHub"
```

---

### Task 5: Client del servizio e di GitHub

**Files:**
- Create: `src/triage_action/http.py`, `service.py`, `github.py`
- Test: `tests/action/test_service.py`, `tests/action/test_github.py`

**Interfaces:**
- Produces:
  - `http.HttpFn = Callable[[str, str, dict[str, str], bytes | None], tuple[int, bytes]]` (metodo, URL, header, corpo) → (status, corpo). `urllib_http` è l'implementazione con `urllib.request`, timeout 20 s, che non solleva sugli status HTTP; solleva `HttpError` solo per errori di rete o timeout, con un messaggio che non contiene header.
  - `service.ServiceUnavailable(Exception)`: rete, timeout, status ≠ 2xx tranne i casi sotto, JSON non valido. Il messaggio contiene metodo, path e status, mai il token.
  - `service.ServiceClient(base_url: str, token: str, http: HttpFn = urllib_http)`, con i metodi:
    - `config() -> dict` (`{"version", "catalog", "policy"}`);
    - `intake(story_key: str) -> dict` (`{"assessment", "current_request_hash"}`);
    - `size_history(story_key: str, exclude_pr: str) -> list[dict]` (`exclude_pr` codificato nella query);
    - `post_assessment(assessment: dict) -> None`;
    - `post_outcome(outcome: dict) -> bool` (201 → `True`, 200 con `recorded: false` → `False`).
  - `github.GitHubClient(api_url: str, token: str, repo: str, http: HttpFn = urllib_http)`, con `upsert_comment(pr_number: int, body: str) -> None`. Legge i commenti della PR (`GET /repos/{repo}/issues/{n}/comments?per_page=100`, segue `Link: rel="next"`). Se trova un commento con il marcatore e `user.type == "Bot"`, lo aggiorna (`PATCH /repos/{repo}/issues/comments/{id}`), altrimenti ne crea uno (`POST`). Solleva `GitHubError` su status ≠ 2xx.
  - `github.write_summary(path: str | None, markdown: str) -> None`: aggiunge in coda al file `GITHUB_STEP_SUMMARY`; non fa nulla se `path` è `None`.

- [ ] **Step 1: Scrivi i test che falliscono** con un `FakeHttp` (in `conftest.py`) che registra le chiamate e restituisce risposte programmate.

```python
def test_service_sends_bearer_and_parses(fake_http):
    fake_http.reply(200, {"version": "config@abc", "catalog": {}, "policy": {}})
    assert ServiceClient("https://t", "s3cret", fake_http).config()["version"] == "config@abc"
    assert fake_http.calls[0].headers["Authorization"] == "Bearer s3cret"

def test_service_401_is_unavailable_without_token_in_message(fake_http):
    fake_http.reply(401, {"error": "non autorizzato"})
    with pytest.raises(ServiceUnavailable) as e: ServiceClient("https://t", "s3cret", fake_http).config()
    assert "s3cret" not in str(e.value) and "401" in str(e.value)

def test_service_network_error_is_unavailable(fake_http): ...   # http solleva HttpError
def test_size_history_encodes_exclude_pr(fake_http): ...        # URL con exclude_pr=https%3A%2F%2F...
def test_post_outcome_duplicate_false(fake_http): ...           # 200 {"recorded": false} → False

def test_upsert_comment_creates_when_missing(fake_http): ...
def test_upsert_comment_updates_bot_comment(fake_http): ...     # PATCH sull'id del commento bot
def test_upsert_comment_ignores_human_comment_with_marker(fake_http):
    # unico commento con marcatore ma user.type "User" → POST di un commento nuovo, nessun PATCH
def test_upsert_comment_follows_pagination(fake_http): ...      # commento bot nella seconda pagina
def test_write_summary_appends(tmp_path): ...
```

- [ ] **Step 2: Verifica che falliscano**

Run: `.venv/bin/pytest tests/action -v`
Expected: FAIL.

- [ ] **Step 3: Implementa.** Header GitHub: `Authorization: Bearer <token>`, `Accept: application/vnd.github+json`, `X-GitHub-Api-Version: 2022-11-28`.

- [ ] **Step 4: Verifica**

Run: `.venv/bin/pytest -q`
Expected: tutti verdi.

- [ ] **Step 5: Commit**

```bash
git add src/triage_action tests/action
git commit -m "feat(action): client del servizio e di GitHub con la sola libreria standard"
```

---

### Task 6: Job `pre-merge`

**Files:**
- Create: `src/triage_action/comment.py`, `src/triage_action/pre_merge.py`
- Test: `tests/action/test_comment.py`, `tests/action/test_pre_merge.py`

**Interfaces:**
- Consumes: `linked_stories`, `pull_request_info`, `needs_ok` (Task 4); `ServiceClient`, `ServiceUnavailable`, `GitHubClient`, `write_summary` (Task 5); `triage.cli.main` (Task 1, Task 2).
- Produces:
  - `comment.render_assessment(assessment: dict, story_key: str, saved: bool) -> str`: marcatore + testo del design §5.4. Prima riga `Triage pre-merge (shadow): tier {tier} · storia {story_key} · {policy_version}`. Poi i motivi, uno per finding con `tier > 0` o `always_block`, nel formato `- {rule}: {evidence unita da "; "}`, oppure "Nessun motivo per alzare il tier." se non ce ne sono. Se `errors` non è vuoto, una sezione "Errori". La riga sulle label `triage-too-high` / `triage-too-low`, la riga "In shadow il triage non blocca la PR, tranne in caso di segreti." e, se `saved` è falso, "La scheda non è stata registrata nel servizio.". Il testo dinamico (evidenze, errori) va reso inerte in Markdown: va in blocchi `code` inline, con i backtick sostituiti.
  - `comment.render_secrets_only(result: dict, reason: str) -> str`: marcatore + "Triage non disponibile ({reason}): controllati solo i segreti." + l'esito.
  - `pre_merge.run_pre_merge(*, event: dict, repo: str, repo_dir: Path, needs_json: str, service: ServiceClient, github: GitHubClient, summary_path: str | None, out_path: Path) -> int`. Restituisce il codice d'uscita del job: 1 solo se i segreti bloccano.

Flusso (design §5.4):

| Condizione | Azioni | Codice |
|---|---|---|
| nessun `pull_request` nel payload | riepilogo "nessuna PR: nulla da valutare" | 0 |
| `needs_ok` falso | `triage secrets`; riepilogo; commento solo se `blocked` | 1 se `blocked` |
| nessuna storia collegata | riepilogo "PR non collegata a una storia: fuori perimetro del triage" | 0 |
| `ServiceUnavailable` su config, intake o size-history | `triage secrets`; `render_secrets_only` come commento e riepilogo | 1 se `blocked` |
| caso normale | file temporanei per catalogo, policy (YAML da `config["catalog"]` / `["policy"]`), intake (se `assessment` non nullo) e storico; `triage pre-merge` con `--repo-dir`, `--base`, `--head`, `--repo`, `--story-key` (prima storia), `--linked-story` per ognuna, `--pr` (URL), `--intake`, `--story-history`, `--current-request-hash` (se non nullo), `--config-version` (= `config["version"]`) e `--out out_path`; `post_assessment` (un `ServiceUnavailable` → `saved=False`); commento e riepilogo | 1 se `controls.blocked` |

  Le eccezioni di `GitHubClient` e di `write_summary` vengono catturate: finiscono in stderr e non cambiano il codice d'uscita. Un'eccezione imprevista **prima** che la scansione dei segreti sia conclusa → codice 1 con il messaggio nel riepilogo. Dopo → codice invariato. `out_path` contiene sempre la scheda o l'esito dei soli segreti, per l'artefatto.

- [ ] **Step 1: Scrivi i test che falliscono.** Usano un repo git temporaneo (fixture esistenti), un `FakeService`, un `FakeGitHub` e il runner gitleaks sostituito con `monkeypatch`.

```python
def test_render_assessment_lists_reasons_and_label_hint(): ...
def test_render_assessment_escapes_backticks(): ...      # evidenza con "`x`" non chiude il code inline
def test_render_assessment_not_saved_note(): ...

def test_pre_merge_unlinked_no_comment(...):              # codice 0, nessuna chiamata a github, riepilogo con "fuori perimetro"
def test_pre_merge_normal_saves_and_comments(...):
    code = run_pre_merge(...)
    assert code == 0 and fake_service.posted[0]["checkpoint"] == "pre_merge"
    assert fake_service.posted[0]["pr"] == PR_URL and "tier" in fake_github.comments[0]
def test_pre_merge_passes_exclude_pr_and_request_hash(...):
def test_pre_merge_secret_found_exits_1(...):             # runner con un risultato → 1, commento con V6.secret
def test_pre_merge_service_401_is_unavailable(...):       # config() solleva ServiceUnavailable → secrets-only, 0, commento "Triage non disponibile"
def test_pre_merge_service_down_secrets_scan_fails_blocks(...):  # + runner che solleva → 1
def test_pre_merge_ci_red_runs_only_secrets(...):         # needs failure → nessuna chiamata al servizio, nessun commento, 0
def test_pre_merge_post_fails_comment_says_not_saved(...):
def test_pre_merge_github_error_does_not_fail_job(...):   # upsert_comment solleva → codice 0
def test_pre_merge_multiple_stories(...):                 # corpo con due ID → scheda con C0.multiple_stories, story_key = primo
```

- [ ] **Step 2: Verifica che falliscano**

Run: `.venv/bin/pytest tests/action -v`
Expected: FAIL.

- [ ] **Step 3: Implementa.** La CLI si chiama in-process (`triage.cli.main(argv)`); la scheda si legge da `out_path`.

- [ ] **Step 4: Verifica**

Run: `.venv/bin/pytest -q`
Expected: tutti verdi.

- [ ] **Step 5: Commit**

```bash
git add src/triage_action tests/action
git commit -m "feat(action): job pre-merge in shadow con fallback sui soli segreti"
```

---

### Task 7: Job `outcome` e comando `triage-action`

**Files:**
- Create: `src/triage_action/outcome.py`, `src/triage_action/cli.py`
- Modify: `pyproject.toml` (script `triage-action = "triage_action.cli:main"`)
- Test: `tests/action/test_outcome.py`, `tests/action/test_action_cli.py`

**Interfaces:**
- Consumes: `outcome_from_event`, `pull_request_info`, `linked_stories` (Task 4); `ServiceClient` (Task 5); `run_pre_merge` (Task 6).
- Produces:
  - `outcome.run_outcome(*, event_name: str, event: dict, repo: str, service: ServiceClient, summary_path: str | None) -> int`: se `outcome_from_event` è `None` o la PR non è collegata, scrive il motivo nel riepilogo ed esce con 0. Altrimenti aggiunge `story_key` (la prima storia) e chiama `post_outcome`. Esce sempre con 0: un `ServiceUnavailable` va nel riepilogo, perché un dato perso non deve rendere rossa la PR.
  - `cli.main(argv: list[str] | None = None) -> int`: `triage-action pre-merge` oppure `triage-action outcome`. Legge dall'ambiente `GITHUB_EVENT_NAME`, `GITHUB_EVENT_PATH`, `GITHUB_REPOSITORY`, `GITHUB_API_URL` (default `https://api.github.com`), `GITHUB_TOKEN`, `GITHUB_STEP_SUMMARY`, `GITHUB_WORKSPACE` (repo_dir), `TRIAGE_SERVICE_URL`, `TRIAGE_API_TOKEN`, `TRIAGE_NEEDS` (default `"{}"`) e `TRIAGE_OUT` (default `triage-assessment.json`). Se mancano variabili obbligatorie stampa i nomi (mai i valori) ed esce con 2 per `outcome`. Per `pre-merge`, se manca `TRIAGE_SERVICE_URL` o `TRIAGE_API_TOKEN` procede come con il servizio non disponibile (solo segreti), perché il blocco sui segreti non deve dipendere dalla configurazione.

- [ ] **Step 1: Scrivi i test che falliscono**

```python
def test_run_outcome_posts_with_story_key(...):   # labeled triage-too-high su PR collegata → post con story_key "123"
def test_run_outcome_unlinked_skipped(...):       # nessuna chiamata al servizio, 0
def test_run_outcome_service_down_exit_0(...):
def test_cli_outcome_missing_env_exit_2(monkeypatch, capsys):   # stampa "TRIAGE_API_TOKEN", non un valore
def test_cli_pre_merge_without_service_env_scans_secrets(...):  # niente TRIAGE_* → solo segreti
def test_cli_pre_merge_wires_env(...):            # monkeypatch di run_pre_merge: riceve repo, repo_dir, needs_json da env
```

- [ ] **Step 2: Verifica che falliscano**

Run: `.venv/bin/pytest tests/action -v`
Expected: FAIL.

- [ ] **Step 3: Implementa** e reinstalla il pacchetto in modalità editable (`.venv/bin/pip install -e '.[dev]'`), così lo script `triage-action` esiste.

- [ ] **Step 4: Verifica**

Run: `.venv/bin/pytest -q && .venv/bin/triage-action --help`
Expected: tutti verdi; l'help elenca `pre-merge` e `outcome`.

- [ ] **Step 5: Commit**

```bash
git add src/triage_action tests/action pyproject.toml
git commit -m "feat(action): job outcome e comando triage-action"
```

---

### Task 8: Composite action, istruzioni per i repo pilota e query del pilota

**Files:**
- Create: `actions/pre-merge/action.yml`, `actions/outcomes/action.yml`, `actions/README.md`, `tests/action/test_action_yaml.py`
- Modify: `docs/triage-service.md`, `README.md` (link alle istruzioni delle action)

**Interfaces:**
- Consumes: `triage-action` (Task 7).
- Produces:
  - `actions/pre-merge/action.yml`. Input: `service-url` (obbligatorio), `token` (obbligatorio), `needs` (obbligatorio, il pilota passa `${{ toJSON(needs) }}`), `github-token` (default `${{ github.token }}`). Passi:
    1. `actions/setup-python@v5` con `python-version: "3.12"`;
    2. `pip install "${{ github.action_path }}/../.."`;
    3. download di gitleaks `GITLEAKS_VERSION` per `linux_x64` dalla release ufficiale, verifica con `sha256sum -c` contro uno SHA scritto nel file. Versione e SHA vengono dal file `checksums.txt` della release, li sceglie chi implementa. Se la verifica fallisce lo step fallisce e il job è rosso (fail-closed);
    4. `triage-action pre-merge` con `TRIAGE_SERVICE_URL`, `TRIAGE_API_TOKEN`, `TRIAGE_NEEDS`, `GITHUB_TOKEN` e `TRIAGE_OUT=${{ runner.temp }}/triage-assessment.json`, con id `run`;
    5. `actions/upload-artifact@v4` con `if: always()`, nome `triage-assessment`, `if-no-files-found: ignore`.
  - `actions/outcomes/action.yml`. Input: `service-url`, `token`. Passi: setup-python, pip install, `triage-action outcome`. Senza checkout e senza gitleaks.
  - `actions/README.md`: i due snippet del design §5.2 aggiornati, con l'input `needs: ${{ toJSON(needs) }}`, `if: ${{ always() }}`, `permissions` e `checkout` con `fetch-depth: 0` e `ref: head.sha`. Contiene inoltre:
    - come rendere obbligatorio il check `triage` nella branch protection;
    - la creazione del secret `TRIAGE_API_TOKEN` (rimando a docs/triage-service.md §4);
    - la richiesta di mettere il link Wrike nel corpo già all'apertura (un link aggiunto dopo viene valutato al push successivo);
    - le label `triage-too-high` / `triage-too-low` da creare nel repo;
    - il presupposto "PR da branch dello stesso repo, non da fork";
    - come aggiornare il tag `v0.3`.
  - `docs/triage-service.md`: in §2 o in una nuova sezione, l'endpoint `POST /api/v1/outcomes` e la migrazione 002 (`triage-service migrate` a ogni rilascio). Una nuova sezione "Dati del pilota" con le quattro query del design §5.6:
    - PR collegate valutate: `count(distinct pr)` sulle schede `pre_merge`;
    - tasso di disaccordo, solo sugli outcome `merged`: quelli con `details->'labels'` non vuoto sul totale degli outcome `merged` delle PR valutate;
    - distribuzione dei tier P2, considerando l'ultima scheda per PR;
    - quota di "Serve info" alla prima valutazione P1 di ogni storia.

- [ ] **Step 1: Scrivi il test che fallisce**

```python
def test_pre_merge_action_shape():
    a = yaml.safe_load(Path("actions/pre-merge/action.yml").read_text())
    assert a["runs"]["using"] == "composite" and {"service-url", "token", "needs"} <= a["inputs"].keys()
    steps = a["runs"]["steps"]
    assert any("sha256sum -c" in s.get("run", "") for s in steps)
    assert any("triage-action pre-merge" in s.get("run", "") for s in steps)
    assert any(s.get("uses", "").startswith("actions/upload-artifact@") and s.get("if") == "always()" for s in steps)

def test_outcomes_action_shape(): ...   # composite, "triage-action outcome", nessun riferimento a gitleaks
def test_action_inputs_not_echoed(): ... # nessun step stampa ${{ inputs.token }} (niente "echo" con token)
```

- [ ] **Step 2: Verifica che fallisca**

Run: `.venv/bin/pytest tests/action/test_action_yaml.py -v`
Expected: FAIL (file assenti).

- [ ] **Step 3: Scrivi** i due `action.yml`, `actions/README.md` e le sezioni di `docs/triage-service.md`. Le query SQL vanno provate sul Postgres di sviluppo dopo aver eseguito i test con il DB, o con qualche riga inserita a mano.

- [ ] **Step 4: Verifica**

Run: `.venv/bin/pytest -q`
Expected: tutti verdi. Le query del pilota girano senza errori sul Postgres di sviluppo.

- [ ] **Step 5: Commit**

```bash
git add actions tests/action/test_action_yaml.py docs/triage-service.md README.md
git commit -m "feat(action): composite action pre-merge e outcomes, istruzioni e query del pilota"
```

---

## Prova end-to-end (dopo il Task 8, a mano)

Va fatta su un repo GitHub di prova collegato a uno spazio Wrike di prova, con il servizio raggiungibile:
1. PR con `Wrike: <id>` di una storia `Idonea` → commento con il tier, scheda in `assessments`, artefatto presente, check verde.
2. Label `triage-too-high` e poi merge → due righe in `outcomes`; `merged` con `details.labels = ["triage-too-high"]` e `latest_tier`.
3. Servizio spento → commento "Triage non disponibile", check verde.
4. Commit con un segreto finto (es. una chiave AWS d'esempio) → check rosso, anche con il servizio spento.
5. Test della CI rossi → `triage` gira (non risulta skipped), solo segreti, nessun commento.

L'esito va annotato nella PR del piano.
