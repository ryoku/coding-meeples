-- Idempotenza degli esiti: lo stesso evento ricevuto due volte si registra una volta sola.
create unique index outcomes_dedup on outcomes (repo, pr, kind, coalesce(actor, ''), occurred_at);
