-- Schema iniziale (spec §5.9).

create table requests (
    id bigserial primary key,
    assessment_id text unique not null,
    story_key text not null,
    tracker text not null,
    task_id text not null,
    request_hash text not null,
    snapshot jsonb not null,
    created_at timestamptz not null
);

create table assessments (
    assessment_id text primary key,
    story_key text not null,
    checkpoint text not null,
    pr text,
    repo text,
    tier int not null,
    eligible bool not null,
    status text,
    policy_version text not null,
    catalog_version text not null,
    created_at timestamptz not null,
    document jsonb not null
);

create index assessments_story_checkpoint_created
    on assessments (story_key, checkpoint, created_at desc);

-- Solo lo schema: la scrittura arriva con il piano 3.
create table outcomes (
    id bigserial primary key,
    repo text not null,
    pr text not null,
    story_key text,
    kind text not null check (kind in ('changes_requested', 'label_too_high', 'label_too_low',
                                       'override', 'merged', 'revert', 'hotfix')),
    actor text,
    reason text,
    intervention text check (intervention in ('support', 'operational', 'takeover')),
    details jsonb,
    occurred_at timestamptz not null
);

create table webhook_events (
    key text primary key,
    tracker text not null,
    task_id text not null,
    status text not null check (status in ('processing', 'processed', 'failed')),
    attempts int not null default 1,
    error text,
    received_at timestamptz not null,
    updated_at timestamptz not null
);
