# Coding Meeples

We build AI Meeples. They build software. We drink Mojitos.

Installazione della GitHub Action del triage nei repo pilota: [actions/README.md](actions/README.md).

## Test

```bash
pip install -e '.[dev]'
python -m pytest -q
```

I test che richiedono Postgres o `gitleaks` vengono saltati se mancano. Per eseguirli in locale:

- `TRIAGE_TEST_DATABASE_URL` deve puntare a un database **usa e getta** il cui nome finisce con `_test`. I test svuotano le tabelle, e con un altro nome si rifiutano di partire. Esempio con un container temporaneo:
  `docker run -d --rm --name triage-pg-test -e POSTGRES_USER=triage -e POSTGRES_PASSWORD=triage -e POSTGRES_DB=triage_test -p 55432:5432 postgres:16`, poi `TRIAGE_TEST_DATABASE_URL=postgresql://triage:triage@localhost:55432/triage_test`.
- `gitleaks` deve essere nel `PATH`.

In CI (`.github/workflows/tests.yml`) Postgres e gitleaks ci sono sempre, e il job fallisce se anche un solo test viene saltato.
