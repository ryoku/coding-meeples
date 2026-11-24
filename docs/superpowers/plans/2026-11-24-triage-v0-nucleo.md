# Triage v0 — Piano 1 di 3: nucleo e CLI

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Una libreria Python con CLI che, dati catalogo, policy e una request canonica (P1) o un diff Git (P2), produce la scheda di rischio JSON del design, senza dipendere da Wrike, GitHub o da un database.

**Architecture:** Modelli pydantic per request, configurazione e scheda di rischio. Un motore (`assess`) esegue una lista di `Validator` per checkpoint con aggregazione fail-closed. I validator di intake (V1, V2, V2b) e di pre-merge (C1–C3, V3–V6) sono moduli separati. La CLI `triage` collega file di input, validator e output JSON; i piani 2 e 3 la riusano dal servizio e dall'Action.

**Tech Stack:** Python ≥ 3.12, pydantic v2, PyYAML, pathspec, pytest; `git` e `gitleaks` (≥ 8.19) come eseguibili esterni.

**Spec:** [docs/superpowers/specs/2026-11-23-triage-v0-design.md](../specs/2026-11-23-triage-v0-design.md) (riferimento: [docs/pipeline-agentica-triage-v0.md](../../pipeline-agentica-triage-v0.md)). Chi esegue legge entrambi.

**Suddivisione in piani** (ognuno produce software funzionante e testabile):
1. **Questo piano:** nucleo + CLI, eseguibile in locale su file e repo Git.
2. Servizio + adapter Wrike + Postgres (P1 end-to-end, `tracker.yaml`, API delle schede).
3. GitHub Action + adapter GitHub (P2 end-to-end, collegamento PR → storia, controlli `enforce`, override, `outcomes`).

## Global Constraints

- Il nucleo (`src/triage/`) non importa nulla di specifico di Wrike o GitHub.
- Solo validazioni deterministiche: nessun LLM, nessun modello statistico.
- `MAX_TIER = 2`. Tier ammessi: 0, 1, 2.
- Fail-closed: un validator che solleva un'eccezione produce un errore e porta il tier a 2 e `eligible` a `false`.
- Il tier finale non è mai inferiore a `tier_floor`.
- Nessun campo compilato dall'autore della storia può abbassare il tier.
- `schema_version` della scheda: `"0.1"`.
- `policy_version` e `catalog_version` sono la stringa passata dal chiamante (lo SHA del repository di configurazione); il nucleo non la calcola.
- In modalità `shadow` l'unica cosa che blocca è un finding di V6 (segreti).
- Identificatori nel codice in inglese; messaggi di evidenza in italiano.

## Review Focus

1. **Diff con file binari** (`git diff --numstat` restituisce `-` per righe aggiunte e rimosse): il file conta nel numero di file e zero righe; nessun crash.
2. **Rename che porta un file dentro o fuori da un path sensibile** (es. `src/x.ts` → `src/auth/x.ts`, o `src/auth/x.ts` → `src/x.ts`): V3 controlla sia origine sia destinazione.
3. **Criteri di accettazione composti solo da spazi** (`["  ", ""]`): vanno trattati come assenti e V1 scatta.
4. **Componente della request assente dal catalogo**: V1 scatta (non idonea), V2b non solleva eccezioni, `tier_floor` = 0, nessun errore di motore.
5. **Path con spazi o caratteri non ASCII** nel diff: il parsing con `-z` li conserva intatti e i glob li confrontano correttamente.

Ciascuno ha il suo test nel task che possiede il codice (Task 4, 5, 6).

---

## File Structure

| File | Responsabilità |
|---|---|
| `pyproject.toml` | pacchetto `triage`, dipendenze, entry point `triage`, config pytest |
| `src/triage/models.py` | `SourceRef`, `Request`, `Finding`, `SizeStats`, `Controls`, `Assessment` |
| `src/triage/config.py` | `Component`, `Catalog`, `Policy` (+ sottomodelli), `load_catalog`, `load_policy` |
| `src/triage/engine.py` | `Context`, `Validator`, `assess`, `controls_for`, `intake_status`, `MAX_TIER` |
| `src/triage/validators/intake.py` | V1, V2, V2b, `tier_floor_for`, `intake_validators()` |
| `src/triage/diff.py` | `FileChange`, `ChangeSet`, `read_changeset`, `normalize_path` |
| `src/triage/validators/pre_merge.py` | C1, C2, C3, V3, V4, V5, `size_stats`, `pre_merge_validators()` |
| `src/triage/validators/secrets.py` | V6, `run_gitleaks` |
| `src/triage/cli.py` | comandi `triage intake` e `triage pre-merge` |
| `config/catalog.example.yaml`, `config/policy.example.yaml` | configurazione d'esempio, usata anche dai test |
| `tests/…` | un file di test per modulo; `tests/conftest.py` con fixture comuni e il repo Git temporaneo |

---

### Task 1: Scaffolding e modelli

**Files:**
- Create: `pyproject.toml`, `src/triage/__init__.py`, `src/triage/models.py`, `src/triage/validators/__init__.py`, `tests/__init__.py`, `tests/test_models.py`, `.gitignore`

**Interfaces:**
- Produces (in `triage.models`, tutti `pydantic.BaseModel`):
  - `SourceRef(tracker: str, task_id: str, url: str, fetched_at: datetime)`
  - `Request(key: str, title: str, component: str | None = None, estimate: float | None = None, type: str | None = None, context: str | None = None, expected_behavior: str | None = None, acceptance_criteria: list[str] = [], out_of_scope: str | None = None, references: list[str] = [], labels: list[str] = [], source: SourceRef)`. I campi della storia sono opzionali: la loro assenza la rileva V1, non pydantic.
  - `Finding(rule: str, tier: int = 0, eligible: bool = True, always_block: bool = False, evidence: list[str] = [])` con `tier` vincolato a 0..2.
  - `SizeStats(lines: int, files: int, top_dirs: list[str])`
  - `Controls(min_approvals: int, code_owner_required: bool, blocked: bool, override_allowed: bool)`
  - `Assessment(schema_version: str = "0.1", assessment_id: str, story_key: str, pr: str | None = None, checkpoint: Literal["intake", "pre_merge"], mode: Literal["shadow", "enforce"], policy_version: str, catalog_version: str, created_at: datetime, eligible: bool, tier: int, tier_floor: int, status: Literal["eligible", "needs_info", "excluded"] | None = None, component: str | None = None, repo: str | None = None, intake_assessment_id: str | None = None, size: SizeStats | None = None, findings: list[Finding], errors: list[str], controls: Controls)`
  - `new_assessment_id() -> str`: `"ra_" + uuid4().hex`.

- [ ] **Step 1: Crea `pyproject.toml`** con `requires-python = ">=3.12"`, dipendenze `pydantic>=2.7`, `pyyaml>=6`, `pathspec>=0.12`, extra `dev = ["pytest>=8"]`, layout `src/`, script `triage = "triage.cli:main"`, `[tool.pytest.ini_options] testpaths = ["tests"]` e marker `gitleaks`. `.gitignore` con `.venv/`, `__pycache__/`, `*.egg-info/`.

- [ ] **Step 2: Installa in ambiente virtuale**

Run: `python3 -m venv .venv && .venv/bin/pip install -e '.[dev]'`
Expected: installazione completata senza errori.

- [ ] **Step 3: Scrivi i test che falliscono** in `tests/test_models.py`

```python
def test_finding_rejects_tier_out_of_range():
    with pytest.raises(ValidationError):
        Finding(rule="X", tier=3)

def test_assessment_roundtrips_json():
    a = make_assessment()          # helper locale: valori minimi validi, tier=1, tier_floor=1
    again = Assessment.model_validate_json(a.model_dump_json())
    assert again == a
    assert again.schema_version == "0.1"

def test_request_allows_missing_story_fields():
    r = Request(key="123", title="t", source=SourceRef(tracker="wrike", task_id="IEA", url="u", fetched_at=NOW))
    assert r.component is None and r.acceptance_criteria == []

def test_new_assessment_id_prefix():
    assert new_assessment_id().startswith("ra_")
```

- [ ] **Step 4: Verifica che falliscano**

Run: `.venv/bin/pytest tests/test_models.py -v`
Expected: FAIL (ImportError su `triage.models`).

- [ ] **Step 5: Implementa `src/triage/models.py`** con le interfacce sopra.

- [ ] **Step 6: Verifica che passino**

Run: `.venv/bin/pytest tests/test_models.py -v`
Expected: 4 passed.

- [ ] **Step 7: Commit**

```bash
git add pyproject.toml .gitignore src tests
git commit -m "feat(triage): scaffolding e modelli della scheda di rischio"
```

---

### Task 2: Catalogo e policy

**Files:**
- Create: `src/triage/config.py`, `config/catalog.example.yaml`, `config/policy.example.yaml`, `tests/conftest.py`, `tests/test_config.py`

**Interfaces:**
- Consumes: nulla.
- Produces (in `triage.config`):
  - `Component(repo: str, path: str = "", owners: list[str] = [], criticality: Literal["low", "medium", "high"], excluded: bool = False)`
  - `Catalog(version: str, components: dict[str, Component])`
  - `SizeThresholds(lines: int, files: int, top_dirs: int)`
  - `Policy(version: str, mode: Literal["shadow", "enforce"], intake: IntakePolicy, pre_merge: PreMergePolicy)` con
    - `IntakePolicy(required_sections: list[Literal["context", "expected_behavior", "acceptance_criteria"]], max_story_points: float, excluded_types: list[str], excluded_labels: list[str], criticality_floor: dict[Literal["low","medium","high"], int])`
    - `PreMergePolicy(paths: PathsPolicy, size: SizePolicy, tests: TestsPolicy, secrets: SecretsPolicy, repo_mismatch_tier: int)`
    - `PathsPolicy(stop: list[str], tier_1: list[str])`, `SizePolicy(ignore: list[str], tier_1: SizeThresholds, tier_2: SizeThresholds)`, `TestsPolicy(globs: list[str], disable_patterns: list[str])`, `SecretsPolicy(on_finding: Literal["stop"])`
  - Tutti i modelli con `extra="forbid"`: una chiave sconosciuta è un errore, non viene ignorata.
  - `load_catalog(path: Path) -> Catalog`, `load_policy(path: Path) -> Policy`; sollevano `ConfigError` (sottoclasse di `ValueError`) con il nome del file per YAML non valido o schema non rispettato. `version` nel YAML può essere numerico (`0.1`): convertilo in stringa.
- Fixture in `tests/conftest.py`: `catalog` e `policy` caricati dai file d'esempio; `catalog_path`, `policy_path`.

- [ ] **Step 1: Scrivi i file d'esempio** con i valori esatti dello spec.
  - `config/catalog.example.yaml`: i due componenti di §5.3 (`checkout-api` high, `storefront-ui` low), più `legacy-auth` (`repo: acme/shop-backend`, `path: services/auth`, `criticality: high`, `excluded: true`) per i test di V2.
  - `config/policy.example.yaml`: §5.4 dello spec per `mode` e `intake` (`required_sections: [context, expected_behavior, acceptance_criteria]`, `max_story_points: 3`, `excluded_types: [security]`, `excluded_labels: [security, compliance]`, `criticality_floor: {low: 0, medium: 0, high: 1}`), `repo_mismatch_tier: 2`, `size.ignore` dello spec §5.4. Il resto di `pre_merge` viene dalla bozza §5.6 del documento di riferimento:
    - `paths.stop: ["**/auth/**", "**/billing/**", "infra/**", "**/*.tf", ".github/workflows/**"]`
    - `paths.tier_1: ["**/migrations/**", "**/openapi*.yaml", "**/package.json", "**/pyproject.toml"]`
    - `size.tier_1: {lines: 300, files: 10, top_dirs: 2}`, `size.tier_2: {lines: 800, files: 25, top_dirs: 4}`
    - `tests.globs: ["**/test/**", "**/tests/**", "**/*_test.*", "**/*.spec.*", "**/*.test.*"]`
    - `tests.disable_patterns: ['\.skip\(', '@Disabled', '@Ignore', 'pytest\.mark\.skip', '\bxit\(', '\bxdescribe\(']`
    - `secrets.on_finding: stop`

- [ ] **Step 2: Scrivi i test che falliscono** in `tests/test_config.py`

```python
def test_example_catalog_loads(catalog):
    assert catalog.components["checkout-api"].repo == "acme/shop-backend"
    assert catalog.components["storefront-ui"].criticality == "low"
    assert catalog.components["legacy-auth"].excluded is True

def test_example_policy_loads(policy):
    assert policy.mode == "shadow"
    assert policy.intake.max_story_points == 3
    assert policy.intake.criticality_floor["high"] == 1
    assert policy.pre_merge.size.tier_2.lines == 800
    assert policy.pre_merge.repo_mismatch_tier == 2

def test_unknown_key_is_rejected(tmp_path):
    p = tmp_path / "policy.yaml"
    p.write_text(POLICY_EXAMPLE_TEXT.replace("mode: shadow", "mode: shadow\nmood: happy"))
    with pytest.raises(ConfigError, match="policy.yaml"):
        load_policy(p)

def test_invalid_yaml_is_config_error(tmp_path):
    p = tmp_path / "catalog.yaml"; p.write_text("components: [unclosed")
    with pytest.raises(ConfigError):
        load_catalog(p)

def test_component_requires_criticality(tmp_path):
    p = tmp_path / "catalog.yaml"
    p.write_text("version: 0.1\ncomponents:\n  x:\n    repo: a/b\n")
    with pytest.raises(ConfigError):
        load_catalog(p)
```

- [ ] **Step 3: Verifica che falliscano**

Run: `.venv/bin/pytest tests/test_config.py -v`
Expected: FAIL (ImportError su `triage.config`).

- [ ] **Step 4: Implementa `src/triage/config.py`** con le interfacce sopra (`yaml.safe_load` + `model_validate`).

- [ ] **Step 5: Verifica che passino**

Run: `.venv/bin/pytest tests/test_config.py -v`
Expected: 5 passed.

- [ ] **Step 6: Commit**

```bash
git add config src/triage/config.py tests/conftest.py tests/test_config.py
git commit -m "feat(triage): caricamento e validazione di catalogo e policy"
```

---

### Task 3: Motore di valutazione

**Files:**
- Create: `src/triage/engine.py`, `tests/test_engine.py`

**Interfaces:**
- Consumes: `triage.models.*`, `triage.config.Catalog`, `triage.config.Policy`.
- Produces (in `triage.engine`):
  - `MAX_TIER = 2`
  - `@dataclass Context(checkpoint: Literal["intake","pre_merge"], catalog: Catalog, policy: Policy, story_key: str, tier_floor: int = 0, request: Request | None = None, change: "ChangeSet | None" = None, repo: str | None = None, repo_dir: Path | None = None, base: str | None = None, head: str | None = None, pr: str | None = None, intake: Assessment | None = None, story_history: list[SizeStats] = field(default_factory=list))`. `ChangeSet` arriva nel Task 5: usa un import sotto `TYPE_CHECKING`.
  - `class Validator(Protocol): id: str; checkpoints: set[str]; def run(self, ctx: Context) -> list[Finding]: ...`
  - `assess(ctx: Context, validators: list[Validator], *, policy_version: str, catalog_version: str, now: datetime | None = None) -> Assessment`
  - `controls_for(tier: int, mode: str, findings: list[Finding]) -> Controls`
  - `intake_status(findings: list[Finding], errors: list[str]) -> Literal["eligible","needs_info","excluded"]`

Regole (dallo spec §5.5 e §5.7 e dal documento di riferimento §5.5 e §5.9):
- vengono eseguiti solo i validator con `ctx.checkpoint in v.checkpoints`;
- un'eccezione in un validator diventa l'errore `f"{v.id}: {type(e).__name__}: {e}"`; l'esecuzione continua con gli altri;
- `eligible = all(f.eligible) and not errors`;
- `tier = max([ctx.tier_floor] + [f.tier for f in findings])`, poi `tier = MAX_TIER` se ci sono errori o se `not eligible`;
- `controls_for`:
  - tier 0 → `min_approvals=1, code_owner_required=False`;
  - tier 1 e tier 2 → `2, True`;
  - `blocked = (mode == "enforce" and tier == 2) or any(f.always_block)`;
  - `override_allowed = tier == 2 and not any(f.always_block)`;
- `intake_status`, valutato solo quando `checkpoint == "intake"` (altrimenti `status=None`): errori → `needs_info`; un finding non idoneo con `rule` che inizia per `"V2."` → `excluded`; un finding non idoneo con `rule` che inizia per `"V1."` → `needs_info`; altrimenti `eligible`. `excluded` ha la precedenza su `needs_info`, perché completare la storia non la renderebbe idonea;
- `Assessment.component`: `ctx.request.component` all'intake e `ctx.intake.component` al pre-merge, ma solo se il componente è nel catalogo; `repo` dal catalogo (intake) oppure `ctx.repo` (pre-merge); `intake_assessment_id` da `ctx.intake`; `size` = `ctx.size`. Aggiungi a `Context` il campo `size: SizeStats | None = None`: lo scrive V4 (Task 7) e `assess` lo copia nella scheda.

- [ ] **Step 1: Scrivi i test che falliscono** in `tests/test_engine.py`. Usa validator finti definiti nel test (`StubValidator(id, checkpoints, findings | exception)`).

```python
def test_tier_is_max_of_findings_and_floor(ctx_intake):
    ctx_intake.tier_floor = 1
    a = assess(ctx_intake, [Stub("a", {"intake"}, [Finding(rule="X", tier=0)])], policy_version="p", catalog_version="c")
    assert a.tier == 1 and a.tier_floor == 1 and a.eligible

def test_validator_exception_is_fail_closed(ctx_intake):
    a = assess(ctx_intake, [Boom("v9", {"intake"})], policy_version="p", catalog_version="c")
    assert a.tier == 2 and a.eligible is False
    assert a.errors[0].startswith("v9: RuntimeError")
    assert a.status == "needs_info"

def test_other_checkpoint_validators_are_skipped(ctx_intake):
    a = assess(ctx_intake, [Boom("p", {"pre_merge"})], policy_version="p", catalog_version="c")
    assert a.errors == [] and a.tier == 0

def test_excluded_wins_over_needs_info():
    fs = [Finding(rule="V1.component", eligible=False), Finding(rule="V2.type", eligible=False)]
    assert intake_status(fs, []) == "excluded"

def test_controls_shadow_never_blocks_without_secrets():
    c = controls_for(2, "shadow", [Finding(rule="V3.stop", tier=2)])
    assert c.blocked is False and c.override_allowed is True

def test_controls_secrets_block_in_shadow_and_forbid_override():
    c = controls_for(2, "shadow", [Finding(rule="V6.secret", tier=2, always_block=True)])
    assert c.blocked is True and c.override_allowed is False

def test_controls_enforce_tiers():
    assert controls_for(0, "enforce", []) == Controls(min_approvals=1, code_owner_required=False, blocked=False, override_allowed=False)
    assert controls_for(1, "enforce", []).min_approvals == 2
    assert controls_for(2, "enforce", []).blocked is True
```

- [ ] **Step 2: Verifica che falliscano**

Run: `.venv/bin/pytest tests/test_engine.py -v`
Expected: FAIL (ImportError).

- [ ] **Step 3: Implementa `src/triage/engine.py`** con le regole sopra.

- [ ] **Step 4: Verifica che passino**

Run: `.venv/bin/pytest tests/test_engine.py -v`
Expected: 7 passed.

- [ ] **Step 5: Commit**

```bash
git add src/triage/engine.py tests/test_engine.py
git commit -m "feat(triage): motore di valutazione fail-closed e controlli per tier"
```

---

### Task 4: Validator di intake (V1, V2, V2b)

**Files:**
- Create: `src/triage/validators/intake.py`, `tests/test_intake.py`

**Interfaces:**
- Consumes: `Context`, `Finding`, `Catalog`, `Policy`.
- Produces (in `triage.validators.intake`):
  - `tier_floor_for(request: Request, catalog: Catalog, policy: Policy) -> int`: `criticality_floor[component.criticality]` se il componente è nel catalogo, altrimenti 0.
  - `CompletenessValidator` (`id="V1"`), `AreaValidator` (`id="V2"`), `CriticalityValidator` (`id="V2b"`), tutti con `checkpoints={"intake"}`.
  - `intake_validators() -> list[Validator]`: nell'ordine V1, V2, V2b.

Regole (spec §5.5 e §5.2a). "Presente" significa non vuoto dopo `strip()`. Per ogni mancanza un finding `eligible=False` con evidenza in italiano:
- V1:
  - `V1.section.<nome>` per ogni sezione di `required_sections` assente. `acceptance_criteria` è assente se non contiene alcun elemento presente;
  - `V1.component.missing` se il componente manca, `V1.component.unknown` se non è nel catalogo (evidenza: il valore);
  - `V1.estimate.missing` se la stima manca, `V1.estimate.too_high` se supera `max_story_points` (evidenza `"5 > 3"`);
  - `V1.type.missing` se manca il tipo.
- V2: `V2.component` se il componente è nel catalogo con `excluded: true`; `V2.type` se `type` è in `excluded_types`; `V2.labels` se le etichette intersecano `excluded_labels` (evidenza: le etichette trovate). Confronti case-insensitive.
- V2b: se `tier_floor_for(...) > 0`, il finding `V2b.criticality` con `tier=floor` ed evidenza `"criticità high → tier minimo 1"`. Altrimenti nessun finding.

- [ ] **Step 1: Scrivi i test che falliscono** in `tests/test_intake.py` (fixture `good_request`: componente `storefront-ui`, stima 2, tipo `feature`, tutte le sezioni, due criteri).

```python
def test_complete_request_is_eligible(ctx_for):
    a = run_intake(ctx_for(good_request()))      # helper: assess con intake_validators()
    assert a.eligible and a.status == "eligible" and a.tier == 0 and a.findings == []

def test_whitespace_only_criteria_count_as_missing(ctx_for):           # Review Focus 3
    a = run_intake(ctx_for(good_request(acceptance_criteria=["  ", ""])))
    assert a.status == "needs_info"
    assert "V1.section.acceptance_criteria" in rules(a)

def test_unknown_component_is_needs_info_without_errors(ctx_for):       # Review Focus 4
    a = run_intake(ctx_for(good_request(component="nope")))
    assert a.status == "needs_info" and a.errors == [] and a.tier_floor == 0
    assert "V1.component.unknown" in rules(a)

def test_estimate_over_threshold(ctx_for):
    a = run_intake(ctx_for(good_request(estimate=5)))
    assert "V1.estimate.too_high" in rules(a)

def test_excluded_component(ctx_for):
    a = run_intake(ctx_for(good_request(component="legacy-auth")))
    assert a.status == "excluded" and a.tier == 2

def test_excluded_type_and_label_case_insensitive(ctx_for):
    a = run_intake(ctx_for(good_request(type="Security", labels=["Compliance"])))
    assert {"V2.type", "V2.labels"} <= rules(a)

def test_high_criticality_sets_floor(ctx_for):
    req = good_request(component="checkout-api")
    a = run_intake(ctx_for(req))
    assert a.eligible and a.tier == 1 and a.tier_floor == 1
    assert "V2b.criticality" in rules(a)
```

`ctx_for(request)` (in `conftest.py`) costruisce un `Context` di intake con `story_key=request.key` e `tier_floor=tier_floor_for(request, catalog, policy)`.

- [ ] **Step 2: Verifica che falliscano**

Run: `.venv/bin/pytest tests/test_intake.py -v`
Expected: FAIL (ImportError).

- [ ] **Step 3: Implementa `src/triage/validators/intake.py`.**

- [ ] **Step 4: Verifica che passino**

Run: `.venv/bin/pytest tests/test_intake.py -v`
Expected: 7 passed.

- [ ] **Step 5: Commit**

```bash
git add src/triage/validators/intake.py tests/test_intake.py tests/conftest.py
git commit -m "feat(triage): validator di intake V1, V2, V2b"
```

---

### Task 5: Lettura del diff Git

**Files:**
- Create: `src/triage/diff.py`, `tests/test_diff.py`; aggiungi a `tests/conftest.py` la fixture `git_repo`.

**Interfaces:**
- Produces (in `triage.diff`):
  - `@dataclass(frozen=True) FileChange(path: str, old_path: str | None, status: str, added: int | None, deleted: int | None, added_lines: tuple[str, ...])`. `status` è la prima lettera di `--name-status` (`A`, `M`, `D`, `R`, `C`, `T`); `added` e `deleted` sono `None` per i file binari.
  - `@dataclass(frozen=True) ChangeSet(files: tuple[FileChange, ...])` con `paths() -> set[str]`, che restituisce `path` e `old_path` non nulli.
  - `normalize_path(p: str) -> str`: separatori `/`, niente `./` iniziale, niente `/` iniziale, segmenti `.` rimossi e `..` risolti con `posixpath.normpath`.
  - `read_changeset(repo_dir: Path, base: str, head: str) -> ChangeSet`. Solleva `GitError(RuntimeError)` se `git` termina con codice ≠ 0.
- Fixture `git_repo(tmp_path)`: restituisce un helper con `write(path, text)`, `write_bytes(path, data)`, `rm(path)`, `mv(a, b)`, `commit(msg) -> sha`, `root`. Configura `user.name` e `user.email` locali.

Approccio: diff a tre punti (`base...head`), con rename attivo (`-M`):
1. `git diff -z -M --name-status base...head` → stato e path (per `R`/`C` due path: origine e destinazione);
2. `git diff -z -M --numstat base...head` → righe (`-` per i binari); con `-z` i rename hanno path vuoto seguito da origine e destinazione come campi separati;
3. `git diff -M -U0 --no-color base...head` → righe aggiunte (`+` non seguito da `++`), assegnate al file dell'ultima intestazione `+++ b/<path>`.

Unisci per path di destinazione.

- [ ] **Step 1: Scrivi i test che falliscono** in `tests/test_diff.py`

```python
def test_added_modified_deleted(git_repo):
    git_repo.write("a.txt", "1\n"); git_repo.write("b.txt", "x\n"); base = git_repo.commit("base")
    git_repo.write("a.txt", "1\n2\n"); git_repo.rm("b.txt"); git_repo.write("c.txt", "new\n"); head = git_repo.commit("head")
    cs = read_changeset(git_repo.root, base, head)
    by = {f.path: f for f in cs.files}
    assert by["a.txt"].status == "M" and by["a.txt"].added == 1 and by["a.txt"].added_lines == ("2",)
    assert by["b.txt"].status == "D" and by["c.txt"].status == "A"

def test_rename_keeps_old_path(git_repo):
    git_repo.write("src/x.ts", "export const a = 1\n" * 20); base = git_repo.commit("b")
    git_repo.mv("src/x.ts", "src/auth/x.ts"); head = git_repo.commit("h")
    (f,) = read_changeset(git_repo.root, base, head).files
    assert f.status == "R" and f.path == "src/auth/x.ts" and f.old_path == "src/x.ts"

def test_binary_file_has_no_line_counts(git_repo):                     # Review Focus 1
    git_repo.write("a.txt", "a\n"); base = git_repo.commit("b")
    git_repo.write_bytes("img.png", b"\x89PNG\x00\x01\x02"); head = git_repo.commit("h")
    (f,) = read_changeset(git_repo.root, base, head).files
    assert f.added is None and f.deleted is None

def test_paths_with_spaces_and_unicode(git_repo):                      # Review Focus 5
    git_repo.write("a.txt", "a\n"); base = git_repo.commit("b")
    git_repo.write("docs/più spazi/é.md", "x\n"); head = git_repo.commit("h")
    assert read_changeset(git_repo.root, base, head).paths() == {"docs/più spazi/é.md"}

def test_unknown_ref_raises(git_repo):
    git_repo.write("a.txt", "a\n"); git_repo.commit("b")
    with pytest.raises(GitError):
        read_changeset(git_repo.root, "nope", "HEAD")

@pytest.mark.parametrize("raw,expected", [("./a/b", "a/b"), ("/a/./b", "a/b"), ("a/x/../b", "a/b"), ("a\\b", "a/b")])
def test_normalize_path(raw, expected):
    assert normalize_path(raw) == expected
```

- [ ] **Step 2: Verifica che falliscano**

Run: `.venv/bin/pytest tests/test_diff.py -v`
Expected: FAIL (ImportError).

- [ ] **Step 3: Implementa `src/triage/diff.py`.** Esegui `git` con `subprocess.run([...], cwd=repo_dir, capture_output=True, check=False)` e decodifica in UTF-8. Senza `-z`, nel terzo comando i path non ASCII arrivano tra virgolette: imposta `-c core.quotePath=false` su tutti i comandi e, in quel comando, ricava il path dalle intestazioni `+++ b/`.

- [ ] **Step 4: Verifica che passino**

Run: `.venv/bin/pytest tests/test_diff.py -v`
Expected: 9 passed.

- [ ] **Step 5: Commit**

```bash
git add src/triage/diff.py tests/test_diff.py tests/conftest.py
git commit -m "feat(triage): lettura del diff Git con rename e file binari"
```

---

### Task 6: Controlli di contesto (C1–C3) e path sensibili (V3)

**Files:**
- Create: `src/triage/validators/pre_merge.py`, `tests/test_pre_merge_context.py`

**Interfaces:**
- Consumes: `Context` (con `change`, `repo`, `intake`), `ChangeSet`, `Catalog`, `Policy`.
- Produces (in `triage.validators.pre_merge`), tutti con `checkpoints={"pre_merge"}`:
  - `IntakeLinkValidator` (`id="C1"`): `ctx.intake is None` oppure `not ctx.intake.eligible` → `C1.intake`, tier 2, evidenza `"nessuna valutazione di intake"` oppure `"storia non idonea (<status>)"`.
  - `RepoMatchValidator` (`id="C2"`): se il componente dell'intake è nel catalogo e `catalog[...].repo != ctx.repo` → `C2.repo_mismatch` con `tier=policy.pre_merge.repo_mismatch_tier` ed evidenza `"<repo PR> ≠ <repo componente>"`. Senza intake o senza componente: nessun finding (ci pensa C1).
  - `ComponentPathValidator` (`id="C3"`): se `component.path` non è vuoto, i path di `ctx.change.paths()` non uguali a `path` e non sotto `path + "/"` → `C3.outside_component`, tier 1, evidenza: i path.
  - `SensitivePathsValidator` (`id="V3"`): confronta con `pathspec.PathSpec.from_lines("gitwildmatch", ...)` tutti i path di `ctx.change.paths()` (origine e destinazione), normalizzati. Match in `stop` → `V3.stop`, tier 2. Altrimenti match in `tier_1` → `V3.tier_1`, tier 1. Un finding per regola, con tutti i path che corrispondono come evidenza.
  - `pre_merge_validators(gitleaks_runner: Callable | None = None) -> list[Validator]`: per ora C1, C2, C3, V3. I Task 7–9 aggiungono V4, V5, V6 in quest'ordine.
- In `tests/conftest.py`: `pre_ctx(change: ChangeSet, *, repo="acme/shop-web", component="storefront-ui", intake_eligible=True, story_history=())`, che costruisce un `Context` di pre-merge con un intake fittizio e `tier_floor` preso dall'intake.

- [ ] **Step 1: Scrivi i test che falliscono** in `tests/test_pre_merge_context.py` (helper `cs(*FileChange)` e `fc(path, old_path=None, status="M", added=1, deleted=0, lines=())`).

```python
def test_missing_intake_is_tier_2(pre_ctx):
    ctx = pre_ctx(cs(fc("apps/storefront/a.ts"))); ctx.intake = None
    assert run_pm(ctx).tier == 2 and "C1.intake" in rules(run_pm(ctx))

def test_repo_mismatch(pre_ctx):
    a = run_pm(pre_ctx(cs(fc("apps/storefront/a.ts")), repo="acme/shop-backend"))
    assert "C2.repo_mismatch" in rules(a) and a.tier == 2

def test_outside_component_path_is_tier_1(pre_ctx):
    a = run_pm(pre_ctx(cs(fc("apps/storefront/a.ts"), fc("apps/admin/b.ts"))))
    f = finding(a, "C3.outside_component")
    assert f.tier == 1 and f.evidence == ["apps/admin/b.ts"]

def test_stop_path(pre_ctx):
    a = run_pm(pre_ctx(cs(fc("apps/storefront/auth/login.ts"))))
    assert finding(a, "V3.stop").tier == 2

def test_rename_out_of_sensitive_path_still_matches(pre_ctx):           # Review Focus 2
    a = run_pm(pre_ctx(cs(fc("apps/storefront/login.ts", old_path="apps/storefront/auth/login.ts", status="R"))))
    assert "V3.stop" in rules(a)

def test_tier_1_path(pre_ctx):
    a = run_pm(pre_ctx(cs(fc("apps/storefront/package.json"))))
    assert finding(a, "V3.tier_1").tier == 1 and a.tier == 1

def test_root_anchored_pattern(pre_ctx):
    a = run_pm(pre_ctx(cs(fc("apps/storefront/infra/readme.md"))))
    assert "V3.stop" not in rules(a)          # "infra/**" vale solo dalla radice
```

`run_pm(ctx)` = `assess(ctx, pre_merge_validators(gitleaks_runner=lambda *a: []), policy_version="p", catalog_version="c")`.

- [ ] **Step 2: Verifica che falliscano**

Run: `.venv/bin/pytest tests/test_pre_merge_context.py -v`
Expected: FAIL (ImportError).

- [ ] **Step 3: Implementa i quattro validator e `pre_merge_validators`** in `src/triage/validators/pre_merge.py`.

- [ ] **Step 4: Verifica che passino**

Run: `.venv/bin/pytest tests/test_pre_merge_context.py -v`
Expected: 7 passed.

- [ ] **Step 5: Commit**

```bash
git add src/triage/validators/pre_merge.py tests/test_pre_merge_context.py tests/conftest.py
git commit -m "feat(triage): controlli di contesto C1-C3 e path sensibili V3"
```

---

### Task 7: Dimensione e dispersione (V4), anche per storia

**Files:**
- Modify: `src/triage/validators/pre_merge.py`
- Create: `tests/test_size.py`

**Interfaces:**
- Consumes: `ChangeSet`, `SizeStats`, `ctx.story_history`.
- Produces:
  - `size_stats(change: ChangeSet, ignore: list[str]) -> SizeStats`. Esclude i file il cui path di destinazione corrisponde a `ignore` (gitwildmatch). `lines = Σ(added + deleted)`, con i binari a 0. `files` = numero di file restanti. `top_dirs` = primi segmenti distinti dei path, ordinati; un file nella radice conta come `"."`.
  - `size_tier(stats: SizeStats, policy: SizePolicy) -> int`: 2 se una qualsiasi metrica supera **strettamente** la soglia `tier_2`; altrimenti 1 se ne supera una di `tier_1`; altrimenti 0. Per `top_dirs` si confronta `len(top_dirs)`.
  - `SizeValidator` (`id="V4"`): imposta `ctx.size = size_stats(...)` e restituisce **sempre** `V4.size` (tier da `size_tier`, evidenza `"212 righe, 6 file, 1 cartella"`). Se `ctx.story_history` non è vuota, aggiunge `V4.story_size`, calcolato sull'aggregato: `lines` e `files` sommati, `top_dirs` unione degli insiemi. Evidenza: `"storia: N righe, M file, K cartelle su P PR"`, con P = PR precedenti + 1.
  - `pre_merge_validators` aggiunge `SizeValidator` dopo V3.

*(Scelta del piano: nell'aggregato `files` è una somma e non un'unione, perché le schede salvate contengono solo le statistiche. Se due PR toccano lo stesso file, il valore risulta sovrastimato, cioè più prudente.)*

- [ ] **Step 1: Scrivi i test che falliscono** in `tests/test_size.py`

```python
def test_lock_and_generated_files_ignored(policy):
    s = size_stats(cs(fc("package-lock.json", added=5000), fc("web/a.ts", added=10, deleted=2)), policy.pre_merge.size.ignore)
    assert s == SizeStats(lines=12, files=1, top_dirs=["web"])

def test_binary_counts_as_file_with_zero_lines(policy):                # Review Focus 1
    s = size_stats(cs(fc("web/img.png", added=None, deleted=None)), policy.pre_merge.size.ignore)
    assert s.lines == 0 and s.files == 1

def test_thresholds_are_strict(policy):
    sp = policy.pre_merge.size
    assert size_tier(SizeStats(lines=300, files=1, top_dirs=["a"]), sp) == 0
    assert size_tier(SizeStats(lines=301, files=1, top_dirs=["a"]), sp) == 1
    assert size_tier(SizeStats(lines=10, files=26, top_dirs=["a"]), sp) == 2
    assert size_tier(SizeStats(lines=10, files=1, top_dirs=["a", "b", "c"]), sp) == 1

def test_v4_always_reports_and_sets_ctx_size(pre_ctx):
    a = run_pm(pre_ctx(cs(fc("apps/storefront/a.ts", added=10))))
    assert finding(a, "V4.size").tier == 0 and a.size.lines == 10

def test_story_aggregate_raises_tier(pre_ctx):
    hist = [SizeStats(lines=290, files=3, top_dirs=["apps"])]
    a = run_pm(pre_ctx(cs(fc("apps/storefront/a.ts", added=20)), story_history=hist))
    assert finding(a, "V4.size").tier == 0
    assert finding(a, "V4.story_size").tier == 1 and a.tier == 1
```

- [ ] **Step 2: Verifica che falliscano**

Run: `.venv/bin/pytest tests/test_size.py -v`
Expected: FAIL (ImportError su `size_stats`).

- [ ] **Step 3: Implementa `size_stats`, `size_tier`, `SizeValidator`**; aggiorna `pre_merge_validators`.

- [ ] **Step 4: Verifica che passino, anche i test precedenti**

Run: `.venv/bin/pytest -v`
Expected: tutti i test passano.

- [ ] **Step 5: Commit**

```bash
git add src/triage/validators/pre_merge.py tests/test_size.py
git commit -m "feat(triage): V4 dimensione per PR e per storia"
```

---

### Task 8: Test manomessi (V5)

**Files:**
- Modify: `src/triage/validators/pre_merge.py`
- Create: `tests/test_tests_tampering.py`

**Interfaces:**
- Produces: `TestTamperingValidator` (`id="V5"`), aggiunto a `pre_merge_validators` dopo V4.
  - `V5.deleted` (tier 2): file con `status == "D"` il cui path corrisponde a `tests.globs`, oppure rename (`R`) con `old_path` di test e `path` non di test. Evidenza: il path del test.
  - `V5.disabled` (tier 2): una riga aggiunta che corrisponde a una regex di `tests.disable_patterns` (`re.search`), **solo nei file di test**. Fuori dai test, `.skip(` è un uso legittimo (es. `Stream.skip(` in Java). Evidenza: `"<path>: <riga senza spazi iniziali>"`.

- [ ] **Step 1: Scrivi i test che falliscono** in `tests/test_tests_tampering.py`

```python
def test_deleted_test_file(pre_ctx):
    a = run_pm(pre_ctx(cs(fc("apps/storefront/cart.spec.ts", status="D"))))
    assert finding(a, "V5.deleted").tier == 2

def test_test_moved_out_of_test_tree(pre_ctx):
    a = run_pm(pre_ctx(cs(fc("apps/storefront/cart_helper.ts", old_path="apps/storefront/cart.spec.ts", status="R"))))
    assert "V5.deleted" in rules(a)

def test_java_disabled_annotation(pre_ctx):
    ch = cs(fc("apps/storefront/src/test/java/CartTest.java", lines=("    @Disabled", "void x() {}")))
    assert finding(run_pm(pre_ctx(ch)), "V5.disabled").evidence == ["apps/storefront/src/test/java/CartTest.java: @Disabled"]

def test_ts_skip_in_spec(pre_ctx):
    ch = cs(fc("apps/storefront/cart.spec.ts", lines=("it.skip('x', () => {})",)))
    assert "V5.disabled" in rules(run_pm(pre_ctx(ch)))

def test_stream_skip_in_production_code_is_ignored(pre_ctx):
    ch = cs(fc("apps/storefront/src/main/java/Cart.java", lines=("items.stream().skip(1)",)))
    assert "V5.disabled" not in rules(run_pm(pre_ctx(ch)))
```

- [ ] **Step 2: Verifica che falliscano**

Run: `.venv/bin/pytest tests/test_tests_tampering.py -v`
Expected: FAIL (nessun finding V5).

- [ ] **Step 3: Implementa `TestTamperingValidator`.** Compila le regex una volta per esecuzione.

- [ ] **Step 4: Verifica che passino**

Run: `.venv/bin/pytest -v`
Expected: tutti i test passano.

- [ ] **Step 5: Commit**

```bash
git add src/triage/validators/pre_merge.py tests/test_tests_tampering.py
git commit -m "feat(triage): V5 test eliminati o disattivati"
```

---

### Task 9: Segreti (V6)

**Files:**
- Create: `src/triage/validators/secrets.py`, `tests/test_secrets.py`
- Modify: `src/triage/validators/pre_merge.py` (`pre_merge_validators` aggiunge V6 per ultimo)

**Interfaces:**
- Produces (in `triage.validators.secrets`):
  - `GitleaksRunner = Callable[[Path, str, str], list[dict]]`
  - `run_gitleaks(repo_dir: Path, base: str, head: str) -> list[dict]`. Esegue `gitleaks git <repo_dir> --log-opts "<base>..<head>" --report-format json --report-path <file temporaneo> --exit-code 0 --redact --no-banner` e restituisce il JSON del report (lista vuota se il file è vuoto). Solleva `RuntimeError` se `gitleaks` manca o termina con codice ≠ 0.
  - `SecretsValidator(runner: GitleaksRunner | None = None)` (`id="V6"`): in `run` usa `self.runner`, oppure il `run_gitleaks` del modulo, risolto a ogni esecuzione così che i test possano sostituirlo con `monkeypatch`. richiede `ctx.repo_dir`, `ctx.base` e `ctx.head`; se mancano solleva `ValueError`, che diventa un errore fail-closed. Per ogni risultato del report: finding `V6.secret`, tier 2, `always_block=True`, evidenza `"<File>:<StartLine> <RuleID>"`. Il segreto non va mai nell'evidenza.
  - `pre_merge_validators(gitleaks_runner)` passa il runner a `SecretsValidator`.

- [ ] **Step 1: Scrivi i test che falliscono** in `tests/test_secrets.py`

```python
LEAK = {"File": "apps/storefront/.env", "StartLine": 3, "RuleID": "generic-api-key", "Secret": "REDACTED"}

def test_finding_blocks_even_in_shadow(pre_ctx_git):          # pre_ctx_git: pre_ctx con repo_dir, base e head valorizzati
    a = assess(pre_ctx_git, pre_merge_validators(gitleaks_runner=lambda *_: [LEAK]), policy_version="p", catalog_version="c")
    f = finding(a, "V6.secret")
    assert f.always_block and f.evidence == ["apps/storefront/.env:3 generic-api-key"]
    assert a.mode == "shadow" and a.controls.blocked and not a.controls.override_allowed

def test_runner_failure_is_fail_closed(pre_ctx_git):
    def boom(*_): raise RuntimeError("gitleaks non trovato")
    a = assess(pre_ctx_git, pre_merge_validators(gitleaks_runner=boom), policy_version="p", catalog_version="c")
    assert a.tier == 2 and any(e.startswith("V6: RuntimeError") for e in a.errors)

def test_missing_refs_is_error(pre_ctx):
    a = run_pm(pre_ctx(cs(fc("apps/storefront/a.ts"))))        # pre_ctx senza repo_dir
    assert any(e.startswith("V6: ValueError") for e in a.errors)

@pytest.mark.gitleaks
@pytest.mark.skipif(shutil.which("gitleaks") is None, reason="gitleaks non installato")
def test_real_gitleaks_finds_aws_key(git_repo):
    git_repo.write("a.txt", "a\n"); base = git_repo.commit("b")
    git_repo.write("conf.py", 'AWS_KEY = "AKIAIOSFODNN7EXAMPLE1"\n'); head = git_repo.commit("h")
    assert run_gitleaks(git_repo.root, base, head)
```

Nota: dopo questo task `run_pm` (Task 6) restituisce un errore V6 perché il contesto non ha `repo_dir`. Aggiorna l'helper `run_pm` in modo che usi `gitleaks_runner=lambda *_: []` e che `pre_ctx` valorizzi `repo_dir=Path(".")`, `base="b"` e `head="h"`. Il test `test_missing_refs_is_error` costruisce il contesto senza questi campi.

- [ ] **Step 2: Verifica che falliscano**

Run: `.venv/bin/pytest tests/test_secrets.py -v`
Expected: FAIL (ImportError).

- [ ] **Step 3: Implementa `src/triage/validators/secrets.py`** e aggiorna `pre_merge_validators` e gli helper di test.

- [ ] **Step 4: Verifica che passino**

Run: `.venv/bin/pytest -v`
Expected: tutti i test passano; quello marcato `gitleaks` viene saltato se lo strumento non è installato.

- [ ] **Step 5: Commit**

```bash
git add src/triage/validators tests
git commit -m "feat(triage): V6 segreti con gitleaks, bloccante anche in shadow"
```

---

### Task 10: CLI

**Files:**
- Create: `src/triage/cli.py`, `tests/test_cli.py`, `tests/fixtures/request_ok.json`, `tests/fixtures/request_incomplete.json`

**Interfaces:**
- Consumes: tutto quanto sopra.
- Produces: `main(argv: list[str] | None = None) -> int`, entry point `triage`. È il contratto usato dai piani 2 e 3.

```
triage intake --request R.json --catalog C.yaml --policy P.yaml --config-version SHA [--out FILE]
triage pre-merge --repo-dir DIR --base REF --head REF --repo OWNER/NAME --story-key KEY
                 --catalog C.yaml --policy P.yaml --config-version SHA
                 [--intake I.json] [--story-history H.json] [--pr URL] [--out FILE]
```

- `R.json` è una `Request`, `I.json` è un'`Assessment` di intake, `H.json` è una lista di `SizeStats`.
- `--config-version` valorizza sia `policy_version` sia `catalog_version`.
- La scheda viene scritta su stdout (JSON indentato) e, se richiesto, su `--out`.
- Exit code:
  - `0` per una valutazione prodotta;
  - `1` solo per `pre-merge` con `controls.blocked`;
  - `2` per errori di input o di configurazione (`ConfigError`, JSON non valido, file mancante), con il messaggio su stderr e nessuna scheda.
- `pre-merge` legge il diff con `read_changeset`. Se fallisce (`GitError`), la scheda viene comunque prodotta con un change set vuoto e l'errore `diff: GitError: …` in `errors` (tier 2, fail-closed). Questo vale anche per un `--intake` illeggibile: diventa `intake = None`, quindi C1 scatta, e il motivo va in `errors`.

- [ ] **Step 1: Scrivi i test che falliscono** in `tests/test_cli.py`

```python
def test_intake_ok(capsys, catalog_path, policy_path):
    rc = main(["intake", "--request", FIX / "request_ok.json", "--catalog", catalog_path, "--policy", policy_path, "--config-version", "abc"])
    out = json.loads(capsys.readouterr().out)
    assert rc == 0 and out["status"] == "eligible" and out["policy_version"] == "abc" and out["checkpoint"] == "intake"

def test_intake_incomplete(capsys, catalog_path, policy_path):
    main(["intake", "--request", FIX / "request_incomplete.json", "--catalog", catalog_path, "--policy", policy_path, "--config-version", "abc"])
    assert json.loads(capsys.readouterr().out)["status"] == "needs_info"

def test_bad_policy_exit_2(capsys, tmp_path, catalog_path):
    bad = tmp_path / "p.yaml"; bad.write_text("mode: [")
    rc = main(["intake", "--request", FIX / "request_ok.json", "--catalog", catalog_path, "--policy", bad, "--config-version", "abc"])
    assert rc == 2 and capsys.readouterr().out == ""

def test_pre_merge_end_to_end(capsys, git_repo, catalog_path, policy_path, tmp_path, monkeypatch):
    monkeypatch.setattr("triage.validators.secrets.run_gitleaks", lambda *_: [])
    git_repo.write("apps/storefront/a.ts", "a\n"); base = git_repo.commit("b")
    git_repo.write("apps/storefront/a.ts", "a\nb\n"); head = git_repo.commit("h")
    intake = tmp_path / "i.json"; intake.write_text(eligible_intake_json(component="storefront-ui"))
    rc = main(["pre-merge", "--repo-dir", git_repo.root, "--base", base, "--head", head, "--repo", "acme/shop-web",
               "--story-key", "123", "--intake", intake, "--catalog", catalog_path, "--policy", policy_path, "--config-version", "abc"])
    out = json.loads(capsys.readouterr().out)
    assert rc == 0 and out["tier"] == 0 and out["size"]["lines"] == 1 and out["intake_assessment_id"]

def test_pre_merge_bad_ref_is_fail_closed(capsys, git_repo, catalog_path, policy_path, monkeypatch):
    monkeypatch.setattr("triage.validators.secrets.run_gitleaks", lambda *_: [])
    git_repo.write("a", "a\n"); git_repo.commit("b")
    rc = main(["pre-merge", "--repo-dir", git_repo.root, "--base", "nope", "--head", "HEAD", "--repo", "acme/shop-web",
               "--story-key", "123", "--catalog", catalog_path, "--policy", policy_path, "--config-version", "abc"])
    out = json.loads(capsys.readouterr().out)
    assert rc == 0 and out["tier"] == 2 and any(e.startswith("diff: GitError") for e in out["errors"])
```

- [ ] **Step 2: Verifica che falliscano**

Run: `.venv/bin/pytest tests/test_cli.py -v`
Expected: FAIL (ImportError).

- [ ] **Step 3: Implementa `src/triage/cli.py`** con `argparse` e due sotto-comandi. Il `tier_floor` del pre-merge è `intake.tier_floor`, oppure 0 se l'intake manca.

- [ ] **Step 4: Verifica tutta la suite e l'entry point**

Run: `.venv/bin/pytest -v && .venv/bin/triage intake --request tests/fixtures/request_ok.json --catalog config/catalog.example.yaml --policy config/policy.example.yaml --config-version dev`
Expected: tutti i test passano; la CLI stampa una scheda con `"status": "eligible"`.

- [ ] **Step 5: Commit**

```bash
git add src/triage/cli.py tests/test_cli.py tests/fixtures
git commit -m "feat(triage): CLI per intake e pre-merge"
```
