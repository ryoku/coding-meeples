# Triage v0 — Piano 2 di 3: servizio, adapter Wrike, Postgres

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** P1 end-to-end: una task Wrike che passa a "Pronto per l'agente" viene valutata dal servizio, la scheda e l'istantanea della request finiscono in Postgres e l'esito torna su Wrike; il servizio espone l'API che l'Action del piano 3 userà per P2. Il piano recepisce anche le ricadute del §14 della sintesi sul nucleo (versione della request, qualificazione nel catalogo).

**Architecture:** Un nuovo pacchetto `triage_service`, separato dal nucleo `triage`, che non viene toccato se non per le ricadute del §14. Il servizio dipende da tre astrazioni iniettate: `ConfigSource` (catalogo, policy e `tracker.yaml` da un checkout Git, versione uguale al commit), `Store` (Postgres, con un'implementazione in memoria per i test) e `TrackerAdapter` (Wrike nella v0). Il caso d'uso `run_intake` usa il nucleo così com'è (`assess` con `intake_validators()`); l'app HTTP fa solo da trasporto.

**Tech Stack:** Python ≥ 3.12, nucleo del piano 1 (pydantic v2, PyYAML, pathspec). Per il servizio: FastAPI + uvicorn, httpx (client Wrike e test), psycopg 3 con SQL semplice e migrazioni in file `.sql` (nessun ORM), Postgres 17 via Docker Compose per sviluppo e test. Sono scelte interne al servizio: stanno dietro le tre astrazioni e si possono sostituire senza toccare nucleo né contratti.

**Spec:** [docs/superpowers/specs/2026-11-23-triage-v0-design.md](../specs/2026-11-23-triage-v0-design.md) (in particolare §5.1, §5.2, §5.3, §5.5, §5.7 punto 2, §5.8, §5.9, §5.10). Contesto: [docs/sviluppo-agentico.md](../../sviluppo-agentico.md) §5, §7.5, §14. Stile e convenzioni: [piano 1](2026-11-24-triage-v0-nucleo.md). Chi esegue legge spec e piano 1.

**Suddivisione in piani:**
1. Nucleo + CLI (fatto).
2. **Questo piano:** servizio + adapter Wrike + Postgres, più le ricadute del §14 sul nucleo.
3. GitHub Action + adapter GitHub (P2 end-to-end, collegamento PR → storia, controlli `enforce`, override, scrittura di `outcomes`).

## Global Constraints

- Il nucleo (`src/triage/`) non importa nulla di `triage_service`, di Wrike né di GitHub. Wrike compare solo in `src/triage_service/wrike/`.
- Solo validazioni deterministiche: nessun LLM, nessun modello statistico.
- Fail-closed: un campo illeggibile produce un errore nella scheda (P1 → `needs_info`), un controllo non verificabile alza il tier a 2.
- Nessun campo compilato dall'autore della storia può abbassare il tier.
- `schema_version` della scheda: `"0.2"`. I campi aggiunti sono facoltativi.
- Hash della request: `"sha256:" + hex`, calcolato dal nucleo sulla request canonica **escluso** il blocco `source`.
- `policy_version` e `catalog_version` = `"config@" + i primi 12 caratteri dello SHA` del commit del repository di configurazione; il servizio non usa mai una configurazione con modifiche non committate.
- In `shadow` P1 scrive comunque esito, tier e stato su Wrike (spec §5.5).
- Il campo Wrike "Tier triage" riceve `tier_floor`, non `tier` (spec §5.5, passo 6).
- Il testo della request è dato, mai istruzione; tutto il testo dinamico scritto nei commenti Wrike viene sottoposto a escape HTML.
- Token e segreti non compaiono mai in log, messaggi d'errore o risposte.
- Identificatori nel codice in inglese; messaggi di evidenza e commenti in italiano.

## Review Focus

1. **Webhook duplicati in parallelo** (Wrike consegna lo stesso evento due volte, quasi in contemporanea): una sola valutazione. → `test_claim_event_concurrent` (Task 5).
2. **HTML nella storia** (componente o testo con `<img src=x onerror=…>` che finisce nell'evidenza): il commento Wrike lo mostra come testo. → `test_comment_escapes_html` (Task 9).
3. **Repository di configurazione con modifiche non committate:** il servizio rifiuta di valutare invece di registrare uno SHA che non corrisponde ai file usati. → `test_config_source_refuses_dirty_tree` (Task 4).
4. **Descrizioni Wrike reali** (righe separate da `<br>`, titoli in grassetto con due punti finali, maiuscole o `&nbsp;`, grassetto dentro una frase): le sezioni vengono riconosciute come da spec §5.2b, senza falsi titoli. → test di Task 6.
5. **Wrike irraggiungibile quando l'Action chiede la scheda P1:** risposta 502, mai un hash vecchio o assente spacciato per valido. → `test_get_intake_tracker_down_502` (Task 11).

---

## File Structure

| File | Responsabilità |
|---|---|
| `src/triage/models.py` | + `request_hash`, `Assessment.artifact_versions`, `schema_version` `"0.2"` |
| `src/triage/engine.py` | + `Context.current_request_hash`, `assess(findings=…)`, compilazione di `artifact_versions` |
| `src/triage/validators/pre_merge.py` | C1 con versione della request |
| `src/triage/cli.py` | + `--current-request-hash` |
| `src/triage/config.py` | + `Qualification`, `Component.qualification` |
| `config/*.example.yaml` | + `qualification` d'esempio, profilo come path `tier_1`, `tracker.example.yaml` |
| `src/triage_service/settings.py` | `Settings.from_env` |
| `src/triage_service/tracker_config.py` | modello e caricamento di `tracker.yaml` |
| `src/triage_service/config_source.py` | `ConfigSource`, `LoadedConfig`: configurazione versionata dal checkout Git |
| `src/triage_service/store/` | `Store` (protocollo), `MemoryStore`, `PostgresStore`, migrazioni SQL |
| `src/triage_service/tracker.py` | contratti generici: `MappingResult`, `TriggerEvent`, `WebhookResult`, `InvalidWebhook`, `TrackerAdapter` |
| `src/triage_service/wrike/description.py` | parsing della descrizione HTML in sezioni |
| `src/triage_service/wrike/client.py` | client HTTP Wrike, `WrikeMeta`, `resolve_meta` |
| `src/triage_service/wrike/mapping.py` | task Wrike → `Request` |
| `src/triage_service/wrike/adapter.py` | `WrikeAdapter`: webhook, fetch, publish, commento |
| `src/triage_service/intake.py` | casi d'uso `run_intake`, `handle_trigger`, `current_intake` |
| `src/triage_service/app.py`, `auth.py` | app HTTP e autenticazione dell'Action |
| `src/triage_service/cli.py` | `triage-service serve | migrate | register-webhook` |
| `Dockerfile`, `docker-compose.yml`, `docs/triage-service.md` | packaging e istruzioni operative |
| `tests/service/…` | un file di test per modulo; `tests/service/conftest.py` con `config_dir`, `store`, fake tracker |

---

### Task 1: Versione della request nella scheda

**Files:**
- Modify: `src/triage/models.py`, `src/triage/engine.py`
- Test: `tests/test_models.py`, `tests/test_engine.py`

**Interfaces:**
- Consumes: `Request`, `Assessment`, `Context`, `assess` del piano 1.
- Produces:
  - `triage.models.request_hash(request: Request) -> str`: SHA-256 di `json.dumps(request.model_dump(mode="json", exclude={"source"}), sort_keys=True, separators=(",", ":"), ensure_ascii=False)` codificato UTF-8, nella forma `"sha256:<64 hex>"`.
  - `Assessment.schema_version` default `"0.2"`; `Assessment.artifact_versions: dict[str, str]` (default vuoto).
  - `Context.current_request_hash: str | None = None`.
  - `assess(ctx, validators, *, policy_version, catalog_version, now=None, errors=None, findings=None)`: `findings` sono finding già noti prima dei validator (per esempio dal parsing della descrizione) e contano per idoneità, tier e `status` come quelli dei validator.
  - `artifact_versions`: in `intake`, se c'è la request, `{"request": request_hash(ctx.request)}`; in `pre_merge`, `"request": ctx.current_request_hash` se valorizzato e `"commit": ctx.head` se valorizzato.

- [ ] **Step 1: Scrivi i test che falliscono**

```python
# tests/test_models.py
def test_request_hash_ignores_source():
    a = good_request()
    b = good_request(source=SourceRef(tracker="wrike", task_id="X", url="altro",
                                      fetched_at=NOW + timedelta(hours=1)))
    assert request_hash(a) == request_hash(b)
    assert request_hash(a).startswith("sha256:") and len(request_hash(a)) == 71

@pytest.mark.parametrize("over", [dict(title="x"), dict(acceptance_criteria=["a"]),
                                  dict(labels=["security"]), dict(estimate=3), dict(context="altro")])
def test_request_hash_changes_with_story_fields(over):
    assert request_hash(good_request(**over)) != request_hash(good_request())

# tests/test_engine.py
def test_intake_records_request_version(ctx_for):
    r = good_request()
    a = assess(ctx_for(r), intake_validators(), policy_version="p", catalog_version="c")
    assert a.artifact_versions == {"request": request_hash(r)}
    assert a.schema_version == "0.2"

def test_preexisting_findings_count(ctx_for):
    dup = Finding(rule="V1.section.duplicate", eligible=False, evidence=["sezione duplicata: Contesto"])
    a = assess(ctx_for(good_request()), intake_validators(), findings=[dup],
               policy_version="p", catalog_version="c")
    assert a.status == "needs_info" and not a.eligible and a.tier == 2
    assert "V1.section.duplicate" in rules(a)

def test_pre_merge_records_request_and_commit(pre_ctx):
    ctx = pre_ctx(cs(fc("apps/storefront/a.ts")))
    ctx.current_request_hash, ctx.head = "sha256:" + "0" * 64, "abc"
    assert run_pm(ctx).artifact_versions == {"request": "sha256:" + "0" * 64, "commit": "abc"}
```

Aggiorna `test_assessment_roundtrips_json`: `schema_version == "0.2"`.

- [ ] **Step 2: Verifica che falliscano**

Run: `.venv/bin/pytest tests/test_models.py tests/test_engine.py -v`
Expected: FAIL (ImportError su `request_hash`).

- [ ] **Step 3: Implementa** `request_hash` e i campi in `models.py`; `current_request_hash`, il parametro `findings` e `artifact_versions` in `engine.py`.

- [ ] **Step 4: Verifica che passino, insieme alla suite**

Run: `.venv/bin/pytest -q`
Expected: tutti verdi (C1 non è ancora cambiato, quindi i test di pre-merge esistenti non cambiano esito).

- [ ] **Step 5: Commit**

```bash
git add src/triage/models.py src/triage/engine.py tests/test_models.py tests/test_engine.py
git commit -m "feat(triage): versione della request nella scheda, schema 0.2"
```

---

### Task 2: C1 verifica la versione della request

**Files:**
- Modify: `src/triage/validators/pre_merge.py`, `src/triage/cli.py`, `tests/conftest.py`
- Test: `tests/test_pre_merge_context.py`, `tests/test_cli.py`

**Interfaces:**
- Consumes: `Assessment.artifact_versions`, `Context.current_request_hash` (Task 1).
- Produces:
  - C1, dopo i due controlli esistenti (scheda assente, scheda non idonea):
    - `Finding(rule="C1.request_version", tier=2, evidence=["versione della request non verificabile"])` se `ctx.intake.artifact_versions.get("request")` o `ctx.current_request_hash` mancano;
    - `Finding(rule="C1.request_changed", tier=2, evidence=["storia modificata dopo la valutazione di intake: rieseguire P1"])` se i due valori differiscono.
  - CLI `triage pre-merge --current-request-hash <sha256:…>` (facoltativo) → `Context.current_request_hash`.
  - Fixture `pre_ctx(..., request_hash="sha256:" + "a" * 64, current_request_hash="sha256:" + "a" * 64)`: la scheda di intake ha `artifact_versions={"request": request_hash}` se `request_hash` non è `None`.

- [ ] **Step 1: Aggiorna la fixture `pre_ctx`** con i due parametri sopra (i default coincidono, quindi i test esistenti non cambiano esito).

- [ ] **Step 2: Scrivi i test che falliscono** in `tests/test_pre_merge_context.py`

```python
def test_c1_same_version_no_finding(pre_ctx):
    assert not any(r.startswith("C1") for r in rules(run_pm(pre_ctx(cs(fc("apps/storefront/a.ts"))))))

def test_c1_request_changed(pre_ctx):
    a = run_pm(pre_ctx(cs(fc("apps/storefront/a.ts")), current_request_hash="sha256:" + "b" * 64))
    assert finding(a, "C1.request_changed").tier == 2 and a.tier == 2

def test_c1_current_hash_missing(pre_ctx):
    a = run_pm(pre_ctx(cs(fc("apps/storefront/a.ts")), current_request_hash=None))
    assert finding(a, "C1.request_version").tier == 2

def test_c1_intake_without_version(pre_ctx):
    a = run_pm(pre_ctx(cs(fc("apps/storefront/a.ts")), request_hash=None))
    assert "C1.request_version" in rules(a)
```

In `tests/test_cli.py`: `_pre_merge_args` accetta `current_request_hash=None` e aggiunge l'opzione se valorizzato; `test_pre_merge_end_to_end` lo legge da `artifact_versions["request"]` della scheda di intake prodotta da `_intake_json` e continua ad aspettarsi tier 0. Nuovo test:

```python
def test_pre_merge_without_request_hash_is_tier_2(capsys, git_repo, catalog_path, policy_path, tmp_path, monkeypatch):
    # come test_pre_merge_end_to_end, ma senza --current-request-hash
    ...
    assert out["tier"] == 2 and "C1.request_version" in {f["rule"] for f in out["findings"]}
```

- [ ] **Step 3: Verifica che falliscano**

Run: `.venv/bin/pytest tests/test_pre_merge_context.py tests/test_cli.py -v`
Expected: FAIL sui nuovi test.

- [ ] **Step 4: Implementa** la regola in `IntakeLinkValidator` e l'opzione CLI.

- [ ] **Step 5: Verifica**

Run: `.venv/bin/pytest -q`
Expected: tutti verdi.

- [ ] **Step 6: Commit**

```bash
git add src/triage tests
git commit -m "feat(triage): C1 verifica che P1 sia sulla versione attuale della request"
```

---

### Task 3: Qualificazione nel catalogo

**Files:**
- Modify: `src/triage/config.py`, `config/catalog.example.yaml`, `config/policy.example.yaml`
- Test: `tests/test_config.py`, `tests/test_pre_merge_context.py`, `tests/test_intake.py`

**Interfaces:**
- Produces:
  - `Qualification(_Strict)`: `status: Literal["qualified", "not_qualified", "under_review"]`, `profile_path: str`, `profile_sha256: str` (pattern `^[0-9a-f]{64}$`), `approved_by: str`, `approved_at: date`.
  - `Component.qualification: Qualification | None = None`.
  - `catalog.example.yaml`: `storefront-ui` con il blocco d'esempio della spec §5.3 (`status: qualified`, `profile_path: .agentic/qualification.yaml`, `profile_sha256: "4a6055c702f582ef5250504ed9a64d69a8bb20cc0cccba506d7b4f40d84d2a86"`, `approved_by: tech-lead-web`, `approved_at: "2026-11-30"`).
  - `policy.example.yaml`: `".agentic/qualification.yaml"` in coda a `pre_merge.paths.tier_1`.

- [ ] **Step 1: Scrivi i test che falliscono**

```python
# tests/test_config.py
def test_catalog_qualification_loads(catalog):
    q = catalog.components["storefront-ui"].qualification
    assert q.status == "qualified" and q.approved_at == date(2026, 11, 30)
    assert catalog.components["checkout-api"].qualification is None

@pytest.mark.parametrize("bad", [{"status": "ok"}, {"extra": 1},
                                 {"profile_sha256": "3f9c2e1"}, {"profile_sha256": "A" * 64}])
def test_catalog_qualification_rejects_invalid(tmp_path, bad):
    # scrive un catalogo con qualification = blocco valido aggiornato con `bad`
    with pytest.raises(ConfigError):
        load_catalog(path)

# tests/test_pre_merge_context.py
def test_v3_qualification_profile_is_tier_1(pre_ctx):
    a = run_pm(pre_ctx(cs(fc(".agentic/qualification.yaml"))))
    assert ".agentic/qualification.yaml" in finding(a, "V3.tier_1").evidence

# tests/test_intake.py
def test_qualification_not_binding_in_v0(ctx_for, catalog):
    catalog.components["storefront-ui"].qualification.status = "not_qualified"
    a = assess(ctx_for(good_request()), intake_validators(), policy_version="p", catalog_version="c")
    assert a.eligible and a.status == "eligible"
```

- [ ] **Step 2: Verifica che falliscano**

Run: `.venv/bin/pytest tests/test_config.py tests/test_pre_merge_context.py tests/test_intake.py -v`
Expected: FAIL (`extra_forbidden` sul catalogo d'esempio, V3 senza il path).

- [ ] **Step 3: Implementa** il modello e aggiorna i due file d'esempio.

- [ ] **Step 4: Verifica**

Run: `.venv/bin/pytest -q`
Expected: tutti verdi. `test_v3_qualification_profile_is_tier_1` produce anche C3 (file fuori dal path del componente): è atteso, il test controlla solo V3.

- [ ] **Step 5: Commit**

```bash
git add src/triage/config.py config tests
git commit -m "feat(triage): blocco qualification nel catalogo, profilo come path tier_1"
```

---

### Task 4: Pacchetto del servizio e configurazione versionata

**Files:**
- Modify: `pyproject.toml`
- Create: `src/triage_service/__init__.py`, `settings.py`, `tracker_config.py`, `config_source.py`, `config/tracker.example.yaml`, `tests/service/__init__.py`, `tests/service/conftest.py`, `tests/service/test_config_source.py`

**Interfaces:**
- Consumes: `load_catalog`, `load_policy`, `ConfigError`, `Catalog`, `Policy` del nucleo.
- Produces:
  - `pyproject.toml`: extra `service = ["fastapi>=0.115", "uvicorn>=0.30", "httpx>=0.27", "psycopg[binary]>=3.2"]`; `dev = ["pytest>=8", "triage[service]"]`; marker `postgres: richiede TRIAGE_TEST_DATABASE_URL`.
  - `TrackerConfig` (pydantic, `extra="forbid"`): `tracker: str`, `workflow: str | None = None`, `fields: TrackerFields(component, estimate, type, labels, tier: str)`, `statuses: TrackerStatuses(trigger, eligible, needs_info, excluded: str)`, `sections: TrackerSections(context, expected_behavior, acceptance_criteria, out_of_scope, references: str)`. `load_tracker_config(path: Path) -> TrackerConfig` solleva `ConfigError`. `config/tracker.example.yaml` = blocco YAML della spec §5.2b.
  - `LoadedConfig` (dataclass frozen): `version: str`, `catalog: Catalog`, `policy: Policy`, `tracker: TrackerConfig`, `catalog_raw: dict`, `policy_raw: dict`.
  - `ConfigSource(directory: Path)` con `current() -> LoadedConfig`. Legge `catalog.yaml`, `policy.yaml`, `tracker.yaml` dalla directory, che deve essere un checkout Git. A ogni chiamata esegue `git -C <dir> rev-parse HEAD` e ricarica solo se lo SHA è cambiato. Se `git status --porcelain -- catalog.yaml policy.yaml tracker.yaml` non è vuoto solleva `ConfigError("configurazione con modifiche non committate")`. `version = "config@" + sha[:12]`.
  - `Settings` (dataclass frozen): `config_dir: Path`, `database_url: str`, `api_tokens_file: Path`, `wrike_token: str`, `wrike_webhook_secret: str`, `wrike_api_base: str = "https://www.wrike.com/api/v4"`. `Settings.from_env(env: Mapping[str, str]) -> Settings` legge `TRIAGE_CONFIG_DIR`, `TRIAGE_DATABASE_URL`, `TRIAGE_API_TOKENS_FILE`, `WRIKE_TOKEN`, `WRIKE_WEBHOOK_SECRET`, `WRIKE_API_BASE`; se mancano variabili obbligatorie solleva `ConfigError` con tutti i nomi mancanti (mai i valori).
  - Fixture `config_dir` in `tests/service/conftest.py`: un `GitRepo` (fixture `git_repo` del piano 1) con i tre file d'esempio copiati come `catalog.yaml`, `policy.yaml`, `tracker.yaml`, committati; restituisce il `GitRepo`.

- [ ] **Step 1: Aggiorna `pyproject.toml` e reinstalla**

Run: `.venv/bin/pip install -e '.[dev]'`
Expected: installazione senza errori, `import fastapi, httpx, psycopg` riesce.

- [ ] **Step 2: Scrivi i test che falliscono**

```python
def test_config_source_version_is_commit(config_dir):
    sha = config_dir._run("rev-parse", "HEAD")
    cfg = ConfigSource(config_dir.root).current()
    assert cfg.version == "config@" + sha[:12]
    assert "storefront-ui" in cfg.catalog.components and cfg.tracker.statuses.trigger == "Pronto per l'agente"

def test_config_source_reloads_on_new_commit(config_dir):
    src = ConfigSource(config_dir.root)
    first = src.current()
    config_dir.write("policy.yaml", (config_dir.root / "policy.yaml").read_text().replace("max_story_points: 3", "max_story_points: 5"))
    config_dir.commit("soglia")
    second = src.current()
    assert second.version != first.version and second.policy.intake.max_story_points == 5

def test_config_source_refuses_dirty_tree(config_dir):
    config_dir.write("catalog.yaml", "version: 0.1\ncomponents: {}\n")
    with pytest.raises(ConfigError, match="non committate"):
        ConfigSource(config_dir.root).current()

def test_config_source_invalid_tracker_yaml(config_dir):
    config_dir.write("tracker.yaml", "tracker: wrike\n")
    config_dir.commit("rotto")
    with pytest.raises(ConfigError):
        ConfigSource(config_dir.root).current()

def test_settings_reports_missing_vars():
    with pytest.raises(ConfigError) as e:
        Settings.from_env({"WRIKE_TOKEN": "segreto"})
    assert "TRIAGE_DATABASE_URL" in str(e.value) and "segreto" not in str(e.value)
```

- [ ] **Step 3: Verifica che falliscano**

Run: `.venv/bin/pytest tests/service/test_config_source.py -v`
Expected: FAIL (ImportError).

- [ ] **Step 4: Implementa** i tre moduli e il file d'esempio. Per Git usa `subprocess.run([...], check=True, capture_output=True)` con la directory passata via `-C`; un errore di Git diventa `ConfigError`.

- [ ] **Step 5: Verifica**

Run: `.venv/bin/pytest -q`
Expected: tutti verdi.

- [ ] **Step 6: Commit**

```bash
git add pyproject.toml src/triage_service config/tracker.example.yaml tests/service
git commit -m "feat(service): pacchetto del servizio e configurazione versionata da Git"
```

---

### Task 5: Archivio delle schede (Postgres e memoria)

**Files:**
- Create: `src/triage_service/store/__init__.py`, `store/memory.py`, `store/postgres.py`, `store/migrations/001_init.sql`, `docker-compose.yml`, `tests/service/test_store.py`
- Modify: `tests/service/conftest.py`

**Interfaces:**
- Consumes: `Assessment`, `Request`, `SizeStats`, `request_hash`.
- Produces (`triage_service.store`):

```python
class Store(Protocol):
    def save_intake(self, request: Request, assessment: Assessment) -> None: ...
    def latest_intake(self, story_key: str) -> tuple[Assessment, Request] | None: ...
    def save_pre_merge(self, assessment: Assessment) -> None: ...
    def size_history(self, story_key: str, *, exclude_pr: str | None = None) -> list[SizeStats]: ...
    def claim_event(self, key: str, *, tracker: str, task_id: str) -> bool: ...
    def complete_event(self, key: str) -> None: ...
    def fail_event(self, key: str, error: str) -> None: ...
```

  - `save_intake` e `save_pre_merge` sollevano `ValueError` se `assessment.checkpoint` non è quello atteso.
  - `latest_intake`: la scheda di intake più recente per `created_at` della storia, con la sua istantanea della request.
  - `size_history`: per ogni PR della storia, la `size` dell'ultima scheda P2 che ne ha una; esclusa la PR `exclude_pr`.
  - `claim_event`: `True` se l'evento è nuovo, se è `failed` o se è `processing` da più di 10 minuti (crash a metà); `False` se è `processed` o `processing` recente. Atomico: con chiamate concorrenti sulla stessa chiave, una sola riceve `True`.
  - `MemoryStore()` (thread-safe con un lock) e `PostgresStore(dsn: str)` con `apply_migrations() -> None` (tabella `schema_migrations`, applica in ordine i file `store/migrations/*.sql` non ancora applicati, ciascuno in una transazione).
  - Schema `001_init.sql` (spec §5.9):
    - `requests(id bigserial pk, assessment_id text unique not null, story_key text not null, tracker text not null, task_id text not null, request_hash text not null, snapshot jsonb not null, created_at timestamptz not null)`
    - `assessments(assessment_id text pk, story_key text not null, checkpoint text not null, pr text, repo text, tier int not null, eligible bool not null, status text, policy_version text not null, catalog_version text not null, created_at timestamptz not null, document jsonb not null)`, indice su `(story_key, checkpoint, created_at desc)`
    - `outcomes(id bigserial pk, repo text not null, pr text not null, story_key text, kind text not null check (kind in ('changes_requested','label_too_high','label_too_low','override','merged','revert','hotfix')), actor text, reason text, intervention text check (intervention in ('support','operational','takeover')), details jsonb, occurred_at timestamptz not null)`: solo lo schema; la scrittura arriva con il piano 3.
    - `webhook_events(key text pk, tracker text not null, task_id text not null, status text not null check (status in ('processing','processed','failed')), attempts int not null default 1, error text, received_at timestamptz not null, updated_at timestamptz not null)`
  - `docker-compose.yml`: servizio `db` (`postgres:17`, utente/password/db `triage`, porta `5433:5432`).
  - Fixture `store` in `tests/service/conftest.py`, parametrizzata su `memory` e `postgres`; il ramo `postgres` è marcato `postgres`, salta se `TRIAGE_TEST_DATABASE_URL` non è definita, applica le migrazioni e svuota le tabelle prima di ogni test.

- [ ] **Step 1: Avvia il database di test**

Run: `docker compose up -d db`
Expected: container `db` in esecuzione.

- [ ] **Step 2: Scrivi i test che falliscono** in `tests/service/test_store.py`

```python
def test_latest_intake_returns_most_recent(store):
    r1, r2 = good_request(title="prima"), good_request(title="dopo")
    store.save_intake(r1, intake_assessment(created_at=NOW))
    store.save_intake(r2, intake_assessment(created_at=NOW + timedelta(minutes=1)))
    a, r = store.latest_intake("123")
    assert r == r2 and a.created_at == NOW + timedelta(minutes=1)

def test_latest_intake_none_for_unknown(store):
    assert store.latest_intake("999") is None

def test_size_history_latest_per_pr_excluding_current(store):
    store.save_pre_merge(pm_assessment(pr="pr/1", lines=10, created_at=NOW))
    store.save_pre_merge(pm_assessment(pr="pr/1", lines=30, created_at=NOW + timedelta(minutes=1)))
    store.save_pre_merge(pm_assessment(pr="pr/2", lines=5, created_at=NOW))
    assert [s.lines for s in store.size_history("123", exclude_pr="pr/2")] == [30]

def test_save_rejects_wrong_checkpoint(store):
    with pytest.raises(ValueError):
        store.save_pre_merge(intake_assessment(created_at=NOW))

def test_claim_event_lifecycle(store):
    assert store.claim_event("k", tracker="wrike", task_id="T") is True
    assert store.claim_event("k", tracker="wrike", task_id="T") is False
    store.fail_event("k", "boom")
    assert store.claim_event("k", tracker="wrike", task_id="T") is True
    store.complete_event("k")
    assert store.claim_event("k", tracker="wrike", task_id="T") is False

def test_claim_event_concurrent(store):
    with ThreadPoolExecutor(10) as ex:
        results = list(ex.map(lambda _: store.claim_event("c", tracker="wrike", task_id="T"), range(10)))
    assert results.count(True) == 1

@pytest.mark.postgres
def test_outcomes_intervention_constraint(pg_store):
    with pytest.raises(psycopg.errors.CheckViolation):
        pg_store.execute("insert into outcomes (repo, pr, kind, intervention, occurred_at) values ('r','p','merged','altro', now())")
```

Helper in `tests/helpers.py`, riusati dai task successivi: `intake_assessment(**over) -> Assessment` (scheda di intake valida, story_key `"123"`, `created_at=NOW`, `status="eligible"`, campi sovrascrivibili) e `pm_assessment(*, pr: str, lines: int, created_at: datetime, **over) -> Assessment` (scheda P2 con `size=SizeStats(lines=lines, files=1, top_dirs=["apps"])`, repo `acme/shop-web`). Fixture in `tests/service/conftest.py`: `store` (parametrizzata), `memory_store` (sempre `MemoryStore`, usata dai task 10 e 11) e `pg_store` (ramo Postgres, con un metodo di test `execute(sql)`).

- [ ] **Step 3: Verifica che falliscano**

Run: `TRIAGE_TEST_DATABASE_URL=postgresql://triage:triage@localhost:5433/triage .venv/bin/pytest tests/service/test_store.py -v`
Expected: FAIL (ImportError).

- [ ] **Step 4: Implementa** protocollo, `MemoryStore`, migrazione e `PostgresStore`. In Postgres, `claim_event` è un'unica istruzione `INSERT … ON CONFLICT (key) DO UPDATE … WHERE webhook_events.status = 'failed' OR (status = 'processing' AND updated_at < now() - interval '10 minutes') RETURNING key`: `True` se restituisce una riga.

- [ ] **Step 5: Verifica, con e senza database**

Run: `TRIAGE_TEST_DATABASE_URL=postgresql://triage:triage@localhost:5433/triage .venv/bin/pytest tests/service/test_store.py -v` poi `.venv/bin/pytest -q`
Expected: tutti verdi; senza variabile i test `postgres` risultano saltati.

- [ ] **Step 6: Commit**

```bash
git add src/triage_service/store docker-compose.yml tests
git commit -m "feat(service): archivio di schede, request ed eventi su Postgres"
```

---

### Task 6: Parsing della descrizione Wrike

**Files:**
- Create: `src/triage_service/wrike/__init__.py`, `wrike/description.py`, `tests/service/test_wrike_description.py`

**Interfaces:**
- Produces:

```python
@dataclass(frozen=True)
class Block:
    kind: Literal["line", "item"]     # riga di testo o elemento di lista
    text: str

@dataclass(frozen=True)
class Section:
    blocks: tuple[Block, ...]
    def text(self) -> str: ...        # testi di tutti i blocchi, uniti da "\n"
    def items(self) -> list[str]: ... # solo i blocchi "item"

@dataclass
class ParsedDescription:
    sections: dict[str, Section]      # chiave = chiave di TrackerSections (es. "context")
    duplicates: list[str]             # chiavi comparse più di una volta

def parse_description(html: str, titles: Mapping[str, str]) -> ParsedDescription: ...
```

Regole (spec §5.2b), da implementare con `html.parser` della libreria standard:
- il documento si divide in blocchi: righe (separate da `<br>` e dai confini di `p`, `div`, `h1`–`h6`, `ul`, `ol`) ed elementi `li`; blocchi vuoti dopo `strip()` scartati;
- un blocco "line" è un **titolo** se sta in `h1`–`h6` oppure se tutto il suo testo non bianco sta dentro `b`/`strong`;
- confronto con i titoli attesi: `casefold`, spazi (incluso `&nbsp;`) compressi, due punti finali e spazi intorno rimossi;
- un titolo non previsto apre una sezione ignorata; il testo prima del primo titolo è ignorato;
- una sezione comparsa due volte finisce in `duplicates`; vale la prima occorrenza;
- i link diventano `testo (href)` se `href` c'è ed è diverso dal testo; entità HTML decodificate.

- [ ] **Step 1: Scrivi i test che falliscono** (`T` = i titoli di `config/tracker.example.yaml`)

```python
def test_headings_and_paragraphs():
    p = parse_description("<h2>Contesto</h2><p>Perché serve</p><h2>Criteri di accettazione</h2><ul><li>A</li><li>B</li></ul>", T)
    assert p.sections["context"].text() == "Perché serve"
    assert p.sections["acceptance_criteria"].items() == ["A", "B"]

def test_bold_lines_with_br_colon_and_case():
    p = parse_description("<b>Contesto:</b><br>Perché serve<br><strong>CRITERI DI ACCETTAZIONE</strong><ol><li>X</li></ol>", T)
    assert p.sections["context"].text() == "Perché serve"
    assert p.sections["acceptance_criteria"].items() == ["X"]

def test_nbsp_in_title():
    p = parse_description("<p><strong>Comportamento&nbsp;atteso :</strong></p><p>Compare</p>", T)
    assert p.sections["expected_behavior"].text() == "Compare"

def test_free_paragraph_is_not_a_criterion():
    p = parse_description("<p><b>Criteri di accettazione</b></p><p>testo libero</p><ul><li>X</li></ul>", T)
    assert p.sections["acceptance_criteria"].items() == ["X"]

def test_bold_inside_sentence_is_not_a_title():
    p = parse_description("<b>Contesto</b><br>Questo è <b>Fuori scope</b> davvero", T)
    assert p.sections["context"].text() == "Questo è Fuori scope davvero" and "out_of_scope" not in p.sections

def test_unknown_title_ends_section():
    p = parse_description("<b>Contesto</b><br>a<br><b>Note</b><br>b", T)
    assert p.sections["context"].text() == "a"

def test_duplicate_section():
    p = parse_description("<b>Contesto</b><br>a<br><b>Contesto</b><br>b", T)
    assert p.duplicates == ["context"] and p.sections["context"].text() == "a"

def test_links_in_references():
    p = parse_description('<b>Riferimenti</b><br><a href="https://c/x">Delivery API</a><br><a href="https://c/y">https://c/y</a>', T)
    assert p.sections["references"].text().splitlines() == ["Delivery API (https://c/x)", "https://c/y"]
```

- [ ] **Step 2: Verifica che falliscano**

Run: `.venv/bin/pytest tests/service/test_wrike_description.py -v`
Expected: FAIL (ImportError).

- [ ] **Step 3: Implementa `parse_description`.**

- [ ] **Step 4: Verifica**

Run: `.venv/bin/pytest tests/service/test_wrike_description.py -v`
Expected: 8 passed.

- [ ] **Step 5: Commit**

```bash
git add src/triage_service/wrike tests/service/test_wrike_description.py
git commit -m "feat(wrike): parsing delle sezioni della descrizione"
```

---

### Task 7: Client Wrike e risoluzione di campi e stati

**Files:**
- Create: `src/triage_service/wrike/client.py`, `tests/service/test_wrike_client.py`

**Interfaces:**
- Consumes: `TrackerConfig` (Task 4).
- Produces:

```python
class WrikeError(RuntimeError): ...

class WrikeClient:
    def __init__(self, token: str, base_url: str, *, transport: httpx.BaseTransport | None = None,
                 timeout: float = 10.0): ...
    def get_task(self, task_id: str) -> dict: ...          # GET /tasks/{id} → data[0]
    def custom_fields(self) -> list[dict]: ...              # GET /customfields → data
    def workflows(self) -> list[dict]: ...                  # GET /workflows → data
    def add_comment(self, task_id: str, html: str) -> None: ...  # POST /tasks/{id}/comments, form: text
    def update_task(self, task_id: str, *, custom_status_id: str,
                    custom_fields: dict[str, str]) -> None: ...  # PUT /tasks/{id}, form: customStatus, customFields (JSON [{"id","value"}])
    def create_webhook(self, folder_id: str, hook_url: str, secret: str) -> str: ...  # POST /folders/{id}/webhooks, form: hookUrl, secret → id

@dataclass(frozen=True)
class WrikeMeta:
    field_ids: dict[str, str]    # chiave di TrackerFields → id del campo custom
    status_ids: dict[str, str]   # chiave di TrackerStatuses → id dello stato custom

def resolve_meta(client: WrikeClient, cfg: TrackerConfig) -> WrikeMeta: ...
```

- Header `Authorization: bearer <token>`. Risposta non 2xx, errore di rete o JSON non valido → `WrikeError` con metodo, path e codice HTTP; mai il token.
- `resolve_meta`: campi per `title` esatto; stati per `name` esatto fra i `customStatuses` dei workflow, solo nel workflow `cfg.workflow` se impostato. Nomi mancanti → `ConfigError` con l'elenco completo; nome di stato presente in più workflow senza `cfg.workflow` → `ConfigError` ("stato ambiguo").

- [ ] **Step 1: Verifica i dettagli dell'API** nella documentazione Wrike v4 corrente: forma della risposta di `GET /tasks/{id}` (presenza di `description`, `permalink`, `customFields` senza parametri `fields`), parametri di `PUT /tasks/{id}` e `POST /folders/{id}/webhooks`, formato del valore dei campi dropdown a scelta multipla. Se qualcosa differisce da questo piano, adegua le interfacce e annotalo nel messaggio di commit.

- [ ] **Step 2: Scrivi i test che falliscono** con `httpx.MockTransport`

```python
def test_get_task_returns_first_item_and_sends_bearer():
    seen = {}
    def handler(req):
        seen["auth"] = req.headers["authorization"]
        return httpx.Response(200, json={"data": [{"id": "IEA1", "title": "t"}]})
    c = WrikeClient("tok", "https://w/api/v4", transport=httpx.MockTransport(handler))
    assert c.get_task("IEA1")["id"] == "IEA1" and seen["auth"] == "bearer tok"

def test_http_error_hides_token():
    c = WrikeClient("tok-segreto", "https://w/api/v4", transport=httpx.MockTransport(lambda r: httpx.Response(403, text="no")))
    with pytest.raises(WrikeError) as e:
        c.get_task("IEA1")
    assert "403" in str(e.value) and "tok-segreto" not in str(e.value)

def test_update_task_payload():
    # handler che registra il form: customStatus == "ST1", json.loads(customFields) == [{"id": "CF5", "value": "1"}]

def test_resolve_meta_missing_names_listed():
    # custom_fields senza "Stima" e "Tier triage" → ConfigError che contiene entrambi i nomi

def test_resolve_meta_ambiguous_status():
    # due workflow con lo stato "Idonea", cfg.workflow None → ConfigError "ambiguo"; con cfg.workflow impostato → id del workflow scelto
```

- [ ] **Step 3: Verifica che falliscano**

Run: `.venv/bin/pytest tests/service/test_wrike_client.py -v`
Expected: FAIL (ImportError).

- [ ] **Step 4: Implementa** client e `resolve_meta`.

- [ ] **Step 5: Verifica**

Run: `.venv/bin/pytest tests/service/test_wrike_client.py -v`
Expected: 5 passed.

- [ ] **Step 6: Commit**

```bash
git add src/triage_service/wrike/client.py tests/service/test_wrike_client.py
git commit -m "feat(wrike): client API e risoluzione di campi e stati"
```

---

### Task 8: Da task Wrike a request canonica

**Files:**
- Create: `src/triage_service/tracker.py`, `src/triage_service/wrike/mapping.py`, `tests/service/fixtures/wrike_task.json`, `tests/service/test_wrike_mapping.py`

**Interfaces:**
- Consumes: `parse_description` (Task 6), `WrikeMeta` (Task 7), `TrackerConfig` (Task 4), `Request`, `SourceRef`, `Finding`.
- Produces:
  - `triage_service.tracker.MappingResult` (dataclass): `request: Request`, `findings: list[Finding]`, `errors: list[str]`.
  - `triage_service.tracker.TrackerError(RuntimeError)`: errore generico del tracker (irraggiungibile, risposta non valida). Gli adapter lo usano per non far trapelare tipi specifici al servizio.
  - `permalink_key(permalink: str) -> str`: valore del parametro `id` della query (`https://www.wrike.com/open.htm?id=123456` → `"123456"`); `ValueError` se manca.
  - `task_to_request(task: dict, cfg: TrackerConfig, meta: WrikeMeta, *, fetched_at: datetime) -> MappingResult`:
    - `key = permalink_key(task["permalink"])` (un permalink illeggibile solleva: non c'è una storia da valutare); `title = task["title"]`;
    - campi custom per id da `meta.field_ids`; valore assente o vuoto → `None`;
    - `estimate`: accetta `"2"`, `"2.5"`, `"2,5"`; altrimenti `estimate=None` ed errore `"Stima: valore illeggibile '<valore>'"` (in `errors`, quindi P1 → `needs_info` fail-closed);
    - `labels`: valore che inizia con `[` → lista JSON; altrimenti un solo elemento; vuoto → `[]`;
    - sezioni: `context`, `expected_behavior`, `out_of_scope` = `text()` o `None` se vuoto; `acceptance_criteria = items()`; `references` = una voce per blocco;
    - sezione duplicata fra `context`, `expected_behavior`, `acceptance_criteria` → `Finding(rule="V1.section.duplicate", eligible=False, evidence=[f"sezione duplicata: {titolo}"])`; le duplicate facoltative si ignorano;
    - `source = SourceRef(tracker="wrike", task_id=task["id"], url=task["permalink"], fetched_at=fetched_at)`.
  - Fixture `wrike_task.json`: la task dell'esempio compilato della spec §5.2c (descrizione HTML con le cinque sezioni, campi custom con gli id di un `WrikeMeta` di test).

- [ ] **Step 1: Scrivi i test che falliscono**

```python
def test_maps_example_task(meta, tracker_cfg):
    m = task_to_request(load_fixture("wrike_task.json"), tracker_cfg, meta, fetched_at=NOW)
    r = m.request
    assert (r.key, r.component, r.estimate, r.type) == ("123456", "storefront-ui", 2.0, "feature")
    assert len(r.acceptance_criteria) == 3 and r.out_of_scope.startswith("Modifiche al calcolo")
    assert r.source.task_id == "IEAAAAAQKQ" and m.findings == [] and m.errors == []

def test_estimate_comma_decimal(...):      # "2,5" → 2.5
def test_estimate_unreadable_is_error(...): # "due" → estimate None, errors == ["Stima: valore illeggibile 'due'"]
def test_labels_json_array(...):           # '["security","ui"]' → ["security", "ui"]
def test_missing_custom_field_is_none(...): # campo Componente assente → component None, nessun errore (lo rileva V1)
def test_duplicate_required_section_finding(...):  # due "Contesto" → finding V1.section.duplicate
def test_permalink_key():
    assert permalink_key("https://www.wrike.com/open.htm?id=123456") == "123456"
    with pytest.raises(ValueError):
        permalink_key("https://www.wrike.com/open.htm")
```

`meta` e `tracker_cfg` sono fixture di `tests/service/conftest.py` (configurazione da `config/tracker.example.yaml`, id fittizi coerenti con il file della task).

- [ ] **Step 2: Verifica che falliscano**

Run: `.venv/bin/pytest tests/service/test_wrike_mapping.py -v`
Expected: FAIL (ImportError).

- [ ] **Step 3: Implementa** `tracker.py` (per ora solo `MappingResult`) e `mapping.py`.

- [ ] **Step 4: Verifica**

Run: `.venv/bin/pytest tests/service/test_wrike_mapping.py -v`
Expected: 7 passed.

- [ ] **Step 5: Commit**

```bash
git add src/triage_service/tracker.py src/triage_service/wrike/mapping.py tests/service
git commit -m "feat(wrike): conversione della task in request canonica"
```

---

### Task 9: Adapter Wrike (webhook, lettura, scrittura dell'esito)

**Files:**
- Modify: `src/triage_service/tracker.py`
- Create: `src/triage_service/wrike/adapter.py`, `tests/service/test_wrike_adapter.py`

**Interfaces:**
- Consumes: `WrikeClient`, `resolve_meta` (Task 7), `task_to_request` (Task 8), `Assessment`.
- Produces in `triage_service.tracker`:

```python
@dataclass(frozen=True)
class TriggerEvent:
    key: str        # chiave di deduplica
    task_id: str    # id API della task

@dataclass
class WebhookResult:
    events: list[TriggerEvent]
    response_headers: dict[str, str] = field(default_factory=dict)

class InvalidWebhook(Exception): ...

class TrackerAdapter(Protocol):
    name: str
    def handle_webhook(self, headers: Mapping[str, str], body: bytes) -> WebhookResult: ...
    def fetch(self, task_id: str, *, now: datetime | None = None) -> MappingResult: ...
    def publish(self, task_id: str, assessment: Assessment) -> None: ...
```

- `WrikeAdapter(client: WrikeClient, tracker_config: Callable[[], TrackerConfig], secret: str)`, `name = "wrike"`. Risolve `WrikeMeta` alla prima necessità e lo tiene in cache finché `tracker_config()` restituisce lo stesso oggetto (una nuova configurazione caricata → nuova risoluzione).
- `handle_webhook` (header cercati senza distinzione di maiuscole):
  - **handshake:** corpo JSON con `requestType == "WebHook secret verification"` → `response_headers={"X-Hook-Secret": hmac_sha256_hex(secret, valore dell'header X-Hook-Secret ricevuto)}`, nessun evento;
  - **notifica:** `X-Hook-Secret` deve valere `hmac_sha256_hex(secret, body)` (confronto con `hmac.compare_digest`), altrimenti `InvalidWebhook`; il corpo è una lista di eventi; tiene solo `eventType == "TaskStatusChanged"` con `customStatusId == meta.status_ids["trigger"]`; `key = f"wrike:{taskId}:{customStatusId}:{lastUpdatedDate}"`.
- `fetch(task_id)` → `task_to_request(client.get_task(task_id), cfg, meta, fetched_at=now or adesso UTC)`.
- `fetch` e `publish` convertono `WrikeError` in `TrackerError` (con il messaggio, mai il token).
- `publish(task_id, assessment)`: `update_task(custom_status_id=<stato per assessment.status>, custom_fields={field_ids["tier"]: str(assessment.tier_floor)})`, poi `add_comment(render_comment(assessment, cfg))`.
- `render_comment(assessment: Assessment, cfg: TrackerConfig) -> str` (HTML): esito con il nome dello stato configurato, `Tier triage: <tier_floor>`, elenco delle evidenze dei finding (prima quelli con `eligible=False`), elenco degli errori, riga finale `valutazione <assessment_id> · <policy_version> · modalità <mode>`. Ogni testo dinamico passa da `html.escape`.

- [ ] **Step 1: Verifica i dettagli del webhook** nella documentazione Wrike corrente (handshake con secret, header, campi dell'evento `TaskStatusChanged`). Se differiscono, adegua e annota nel commit.

- [ ] **Step 2: Scrivi i test che falliscono** con un `FakeWrikeClient` che registra le chiamate e restituisce campi, workflow e task di test

```python
def test_handshake_returns_hmac_of_challenge(adapter):
    r = adapter.handle_webhook({"X-Hook-Secret": "sfida"}, b'{"requestType": "WebHook secret verification"}')
    assert r.events == [] and r.response_headers["X-Hook-Secret"] == hmac_hex("segreto", b"sfida")

def test_rejects_bad_signature(adapter):
    with pytest.raises(InvalidWebhook):
        adapter.handle_webhook({"x-hook-secret": "falso"}, event_body("ST_TRIGGER"))

def test_trigger_event_extracted_with_stable_key(adapter):
    body = event_body("ST_TRIGGER")
    r = adapter.handle_webhook({"X-Hook-Secret": hmac_hex("segreto", body)}, body)
    assert r.events == [TriggerEvent(key="wrike:IEA1:ST_TRIGGER:2026-11-26T10:00:00Z", task_id="IEA1")]

def test_own_status_writes_are_ignored(adapter):
    body = event_body("ST_ELIGIBLE")       # lo stato che P1 stesso scrive
    assert adapter.handle_webhook({"X-Hook-Secret": hmac_hex("segreto", body)}, body).events == []

def test_fetch_wraps_wrike_error(adapter, client):
    client.fail_next = WrikeError("GET /tasks/IEA1: 503")
    with pytest.raises(TrackerError):
        adapter.fetch("IEA1")

def test_publish_needs_info(adapter, client):
    adapter.publish("IEA1", intake_assessment(status="needs_info", tier_floor=1))
    assert client.updates == [("IEA1", "ST_NEEDS_INFO", {"CF_TIER": "1"})] and len(client.comments) == 1

def test_comment_escapes_html(tracker_cfg):
    a = intake_assessment(findings=[Finding(rule="V1.component.unknown", eligible=False,
                                            evidence=["componente non presente nel catalogo: <img src=x onerror=alert(1)>"])])
    html = render_comment(a, tracker_cfg)
    assert "<img" not in html and "&lt;img" in html

def test_meta_resolved_once(adapter, client):
    adapter.fetch("IEA1"); adapter.fetch("IEA1")
    assert client.calls.count("custom_fields") == 1
```

- [ ] **Step 3: Verifica che falliscano**

Run: `.venv/bin/pytest tests/service/test_wrike_adapter.py -v`
Expected: FAIL (ImportError).

- [ ] **Step 4: Implementa** i contratti in `tracker.py` e `WrikeAdapter` con `render_comment`.

- [ ] **Step 5: Verifica**

Run: `.venv/bin/pytest tests/service/test_wrike_adapter.py -v`
Expected: 8 passed.

- [ ] **Step 6: Commit**

```bash
git add src/triage_service tests/service
git commit -m "feat(wrike): adapter con webhook firmato, lettura e scrittura dell'esito"
```

---

### Task 10: Caso d'uso P1

**Files:**
- Create: `src/triage_service/intake.py`, `tests/service/test_intake_flow.py`
- Modify: `tests/service/conftest.py` (fixture `fake_tracker`)

**Interfaces:**
- Consumes: `ConfigSource` (Task 4), `Store` (Task 5), `TrackerAdapter`, `TriggerEvent` (Task 9), `assess`, `intake_validators`, `tier_floor_for`, `request_hash` del nucleo.
- Produces:

```python
def run_intake(task_id: str, *, tracker: TrackerAdapter, config: ConfigSource, store: Store,
               now: datetime | None = None) -> Assessment: ...
def handle_trigger(event: TriggerEvent, *, tracker: TrackerAdapter, config: ConfigSource,
                   store: Store) -> Assessment | None: ...

@dataclass
class IntakeView:
    assessment: Assessment | None
    current_request_hash: str | None

def current_intake(story_key: str, *, tracker: TrackerAdapter, store: Store) -> IntakeView: ...
```

- `run_intake`: `cfg = config.current()`; `m = tracker.fetch(task_id)`; `Context(checkpoint="intake", request=m.request, tier_floor=tier_floor_for(...))`; `assess(..., findings=m.findings, errors=m.errors, policy_version=cfg.version, catalog_version=cfg.version, now=now)`; `store.save_intake(m.request, a)`; `tracker.publish(task_id, a)`. Un'eccezione di configurazione o di lettura si propaga: senza task non c'è nulla da scrivere su Wrike.
- `handle_trigger`: `claim_event` falso → `None`; altrimenti `run_intake`, poi `complete_event`; su eccezione `fail_event(key, f"{type(e).__name__}: {e}")` e rilancia.
- `current_intake`: nessuna scheda → `IntakeView(None, None)`; altrimenti rilegge la task (`tracker.fetch(request.source.task_id)`) e restituisce la scheda con `request_hash` della request appena letta. Gli errori del tracker si propagano.
- `FakeTracker` (in conftest): `fetch` restituisce `MappingResult` da una coda configurabile (default `good_request(key="123")`), può sollevare `TrackerError` a comando, `publish` registra `(task_id, assessment)`.

- [ ] **Step 1: Scrivi i test che falliscono**

```python
def test_eligible_story_saved_and_published(fake_tracker, config_dir, memory_store):
    a = run_intake("IEA1", tracker=fake_tracker, config=ConfigSource(config_dir.root), store=memory_store)
    assert a.status == "eligible" and fake_tracker.published == [("IEA1", a)]
    saved, req = memory_store.latest_intake("123")
    assert saved == a and a.artifact_versions["request"] == request_hash(req)
    assert a.policy_version == ConfigSource(config_dir.root).current().version

def test_mapping_errors_still_published(...):
    # fetch con errors=["Stima: valore illeggibile 'due'"] → status needs_info, tier 2, pubblicata

def test_duplicate_event_processed_once(...):
    ev = TriggerEvent(key="k1", task_id="IEA1")
    assert handle_trigger(ev, ...) is not None and handle_trigger(ev, ...) is None
    assert len(fake_tracker.published) == 1

def test_failed_fetch_allows_retry(...):
    # primo fetch solleva TrackerError → handle_trigger rilancia, nulla pubblicato; secondo tentativo con lo stesso evento → valutato

def test_current_intake_detects_edit(...):
    # run_intake con request A; fake_tracker poi restituisce A con titolo cambiato
    view = current_intake("123", tracker=fake_tracker, store=memory_store)
    assert view.current_request_hash != view.assessment.artifact_versions["request"]

def test_current_intake_none_without_p1(...):
    assert current_intake("999", ...) == IntakeView(None, None)
```

- [ ] **Step 2: Verifica che falliscano**

Run: `.venv/bin/pytest tests/service/test_intake_flow.py -v`
Expected: FAIL (ImportError).

- [ ] **Step 3: Implementa** `intake.py`.

- [ ] **Step 4: Verifica**

Run: `.venv/bin/pytest tests/service/test_intake_flow.py -v`
Expected: 6 passed.

- [ ] **Step 5: Commit**

```bash
git add src/triage_service/intake.py tests/service
git commit -m "feat(service): caso d'uso P1 con deduplica degli eventi"
```

---

### Task 11: App HTTP e API per l'Action

**Files:**
- Create: `src/triage_service/app.py`, `src/triage_service/auth.py`, `tests/service/test_app.py`

**Interfaces:**
- Consumes: casi d'uso di Task 10, `Store`, `ConfigSource`, `TrackerAdapter`, `InvalidWebhook`, `TrackerError`.
- Produces:
  - `auth.load_api_tokens(path: Path) -> dict[str, str]`: YAML `{repo: sha256 esadecimale del token}`; `ConfigError` se malformato.
  - `create_app(*, config: ConfigSource, store: Store, tracker: TrackerAdapter, api_tokens: Mapping[str, str]) -> FastAPI`.
  - Autenticazione dell'Action: `Authorization: Bearer <token>`; si confronta `sha256(token)` con ogni valore via `hmac.compare_digest`; sconosciuto o assente → 401. Il repo associato al token è il "repo chiamante".
  - Rotte:

| Metodo e path | Auth | Comportamento |
|---|---|---|
| `POST /webhooks/tracker` | firma del tracker | `tracker.handle_webhook` (→ 401 su `InvalidWebhook`, nulla salvato); `handle_trigger` per ogni evento; 200 `{"processed": n}` con gli header di `WebhookResult`; 500 se un evento fallisce (gli altri vengono comunque processati) |
| `GET /healthz` | no | 200 `{"status": "ok", "config_version": …}`; 503 se `config.current()` solleva |
| `GET /api/v1/config` | token | `{"version", "catalog": catalog_raw, "policy": policy_raw}` |
| `GET /api/v1/stories/{story_key}/intake` | token | `{"assessment": … | null, "current_request_hash": … | null}` da `current_intake`; `TrackerError` → 502 `{"error": "tracker non raggiungibile"}` |
| `GET /api/v1/stories/{story_key}/size-history?exclude_pr=` | token | lista di `SizeStats` |
| `POST /api/v1/assessments` | token | corpo `Assessment`; `checkpoint != "pre_merge"` → 422; `repo` diverso dal repo chiamante o assente da ogni componente del catalogo → 403; altrimenti `save_pre_merge` e 201 |

- [ ] **Step 1: Scrivi i test che falliscono** con `fastapi.testclient.TestClient`, `MemoryStore`, `FakeTracker` (esteso con `handle_webhook` configurabile) e `config_dir`; token di test `"tok-web"` per `acme/shop-web`

```python
def test_webhook_invalid_signature_401_nothing_stored(client, fake_tracker, memory_store):
    fake_tracker.webhook_raises = InvalidWebhook()
    assert client.post("/webhooks/tracker", content=b"[]").status_code == 401
    assert memory_store.latest_intake("123") is None

def test_webhook_trigger_runs_intake(client, fake_tracker, memory_store):
    fake_tracker.webhook_events = [TriggerEvent("k1", "IEA1")]
    r = client.post("/webhooks/tracker", content=b"[]")
    assert r.status_code == 200 and r.json() == {"processed": 1}
    assert memory_store.latest_intake("123") is not None

def test_webhook_handshake_headers(...):   # response_headers del fake tornano nella risposta
def test_webhook_failure_returns_500(...): # fetch solleva → 500, evento in stato failed

def test_api_requires_token(client):
    assert client.get("/api/v1/config").status_code == 401
    assert client.get("/api/v1/config", headers=bearer("sbagliato")).status_code == 401

def test_get_config_returns_version(client, config_dir):
    body = client.get("/api/v1/config", headers=bearer("tok-web")).json()
    assert body["version"].startswith("config@") and "storefront-ui" in body["catalog"]["components"]

def test_get_intake_null_when_missing(...):
def test_get_intake_tracker_down_502(client, fake_tracker, memory_store):
    # P1 eseguito, poi fetch solleva TrackerError
    r = client.get("/api/v1/stories/123/intake", headers=bearer("tok-web"))
    assert r.status_code == 502 and "current_request_hash" not in r.json()

def test_post_assessment_wrong_repo_403(...):     # scheda con repo acme/shop-backend e token di acme/shop-web
def test_post_assessment_intake_checkpoint_422(...):
def test_post_then_size_history(...):             # 201, poi size-history con exclude_pr diverso restituisce la size
def test_healthz_ok_and_503_on_dirty_config(...):
```

- [ ] **Step 2: Verifica che falliscano**

Run: `.venv/bin/pytest tests/service/test_app.py -v`
Expected: FAIL (ImportError).

- [ ] **Step 3: Implementa** `auth.py` e `app.py` (endpoint sincroni `def`: client Wrike e Postgres sono bloccanti).

- [ ] **Step 4: Verifica**

Run: `.venv/bin/pytest -q`
Expected: tutti verdi.

- [ ] **Step 5: Commit**

```bash
git add src/triage_service/app.py src/triage_service/auth.py tests/service/test_app.py
git commit -m "feat(service): webhook del tracker e API delle schede per l'Action"
```

---

### Task 12: Avvio, container e istruzioni operative

**Files:**
- Create: `src/triage_service/cli.py`, `Dockerfile`, `docs/triage-service.md`, `tests/service/test_service_cli.py`
- Modify: `pyproject.toml` (script), `docker-compose.yml` (servizio `app`)

**Interfaces:**
- Consumes: tutto quanto sopra.
- Produces:
  - `build_app(settings: Settings) -> FastAPI`: `PostgresStore(settings.database_url)`, `ConfigSource(settings.config_dir)`, `WrikeAdapter(WrikeClient(settings.wrike_token, settings.wrike_api_base), lambda: config.current().tracker, settings.wrike_webhook_secret)`, `load_api_tokens(settings.api_tokens_file)`. Non applica le migrazioni.
  - Script `triage-service = "triage_service.cli:main"` con i comandi:
    - `serve [--host 0.0.0.0] [--port 8080]`: `Settings.from_env(os.environ)`, `build_app`, uvicorn;
    - `migrate`: `PostgresStore(...).apply_migrations()`;
    - `register-webhook --folder-id ID --url URL`: `WrikeClient.create_webhook(folder_id, url, settings.wrike_webhook_secret)`, stampa l'id.
    Errori di configurazione → messaggio su stderr, codice 2.
  - `Dockerfile`: immagine Python 3.12 slim con `git` installato (serve a `ConfigSource`), `pip install '.[service]'`, utente non root, `CMD ["triage-service", "serve"]`.
  - `docker-compose.yml`: servizio `app` costruito dal `Dockerfile`, dipende da `db`, variabili da file `.env` (non versionato), directory di configurazione montata in sola lettura.
  - `docs/triage-service.md`: prerequisiti Wrike (campi, stati, blueprint della spec §5.2b), file del repository di configurazione e aggiornamento del checkout, variabili d'ambiente, generazione dei token per repo (`sha256` del token nel file, token nei secret del repo GitHub), migrazioni, registrazione del webhook, verifica con `/healthz`.

- [ ] **Step 1: Scrivi i test che falliscono**

```python
def test_cli_missing_env_exits_2(capsys, monkeypatch):
    for k in ("TRIAGE_CONFIG_DIR", "TRIAGE_DATABASE_URL", "WRIKE_TOKEN"):
        monkeypatch.delenv(k, raising=False)
    assert main(["migrate"]) == 2 and "TRIAGE_DATABASE_URL" in capsys.readouterr().err

@pytest.mark.postgres
def test_build_app_healthz(config_dir, tmp_path, monkeypatch):
    # env completo con TRIAGE_DATABASE_URL = TRIAGE_TEST_DATABASE_URL, file token in tmp_path
    main(["migrate"])
    r = TestClient(build_app(Settings.from_env(os.environ))).get("/healthz")
    assert r.status_code == 200 and r.json()["config_version"].startswith("config@")
```

- [ ] **Step 2: Verifica che falliscano**

Run: `TRIAGE_TEST_DATABASE_URL=postgresql://triage:triage@localhost:5433/triage .venv/bin/pytest tests/service/test_service_cli.py -v`
Expected: FAIL (ImportError).

- [ ] **Step 3: Implementa** `cli.py`, `build_app`, script, `Dockerfile`, servizio `app` e `docs/triage-service.md`.

- [ ] **Step 4: Verifica la suite completa**

Run: `TRIAGE_TEST_DATABASE_URL=postgresql://triage:triage@localhost:5433/triage .venv/bin/pytest -q`
Expected: tutti verdi, nessun test saltato tranne quelli che richiedono `gitleaks` se assente.

- [ ] **Step 5: Verifica il container**

Run: `docker compose build app && docker compose run --rm app triage-service migrate && docker compose up -d app && curl -s localhost:8080/healthz`
Expected: `{"status":"ok","config_version":"config@…"}` (con una directory di configurazione d'esempio committata montata e un `.env` di prova).

- [ ] **Step 6: Commit**

```bash
git add src/triage_service/cli.py Dockerfile docker-compose.yml docs/triage-service.md pyproject.toml tests/service/test_service_cli.py
git commit -m "feat(service): avvio, container e istruzioni operative"
```

- [ ] **Step 7: Prova manuale con Wrike** (da annotare nella PR, non automatizzata): in uno spazio Wrike di prova configurato come da `docs/triage-service.md`, registrare il webhook verso un endpoint pubblico del servizio, portare una task compilata dal template a "Pronto per l'agente" e verificare stato "Idonea", campo "Tier triage" e commento; ripetere con una task senza criteri di accettazione ("Serve info") e con il tipo `security` ("Esclusa"); modificare la task idonea e verificare che `GET /api/v1/stories/<id>/intake` restituisca un `current_request_hash` diverso da quello della scheda.
