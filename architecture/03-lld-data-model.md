# 03 — Data Model LLD

PostgreSQL (Neon in deployment). One file, `schema.sql`, 12 tables. There is **no
migration tool**: every statement is `IF NOT EXISTS`-guarded and applied by hand, so
the file must stay re-runnable against a live database.

## 1. Entity map

```
users ──1:N── projects ──1:N── services ──1:N── deployments ──1:N── deployment_logs
  │             │                 │                          └──1:N── deployment_events
  │             │                 ├──1:N── environment_vars
  │             │                 ├──1:N── domains
  │             │                 ├──1:N── service_routes
  │             │                 └──N:1── provider_connections
  │             └──1:N── project_resources ──N:1── provider_connections
  └──1:N── provider_connections
  └──1:N── agent_threads ──N:1── projects
```

`ON DELETE CASCADE` runs down the owner chain (user → project → service → deployment →
logs), so deleting a user is a genuine erasure. `provider_connections` uses `SET NULL`
on the two references to it: losing a credential should orphan nothing and delete
nothing — the service survives and simply cannot deploy until reconnected.

## 2. Tables

### 2.1 `users`

| Column | Type | Notes |
|---|---|---|
| `user_id` | `varchar(64)` PK | `usr_<32 hex>` |
| `username` | `varchar(255)` | GitHub login |
| `user_github` | `jsonb` | `{ github_id, username, avatar_url, email, access_token_ref }` |
| `no_of_deployments` | `int` | denormalised counter for the UI |
| `created_at`, `updated_at` | `timestamptz` | trigger-maintained |

Why the GitHub token lives *inside* the JSONB profile and not in its own table: it is
1:1 with the user and never queried independently. `access_token_ref` is an
`enc:v1:` ciphertext, and `middleware/auth.js` strips it before any response, so the
profile can be returned to the client wholesale.

Unique index on `(user_github->>'github_id')` (partial, `IS NOT NULL`) is what makes
"one account per GitHub identity" true without a second lookup column.

### 2.2 `provider_connections`

| Column | Type | Notes |
|---|---|---|
| `connection_id` | `varchar(64)` PK | |
| `user_id` | FK → users, cascade | |
| `provider_type` | enum CHECK | `vercel, render, railway, cloudflare, azure, neon, atlas, homelab` |
| `external_account_id` | | provider-side id (team/account) |
| `credentials_ref` | `text` | `enc:v1:` ciphertext |
| `connection_status` | enum CHECK | `active, revoked, error` |

The `provider_type` CHECK is a deliberate **union of every provider any branch
registers**, and the file explains why: narrowing it orphans rows and fails
revalidation. Widening a CHECK on an existing database is *not* covered by
`IF NOT EXISTS` — it needs an explicit `DROP CONSTRAINT`/`ADD CONSTRAINT` block, which
`docs/02-database-schema.md` documents as a procedure.

### 2.3 `projects`

| Column | Type | Notes |
|---|---|---|
| `project_id` | `varchar(64)` PK | `prj_…` |
| `user_id` | FK → users, cascade | the tenancy root |
| `project_name` | `varchar(255)` | |
| `github_url` | `text` | repository URL or `owner/repo` |
| unique | `(user_id, project_name)` | names are unique per user, not globally |

### 2.4 `services` — the canvas node

| Column | Type | Notes |
|---|---|---|
| `service_id` | `varchar(64)` PK | `svc_…` |
| `project_id` | FK → projects, cascade | |
| `provider_connection_id` | FK → provider_connections, `SET NULL` | usually null; per-deployment lookup is the norm |
| `service_name` | `varchar(255)` | unique per project |
| `service_type` | CHECK | `backend, frontend, database, resource` |
| `repository`, `branch`, `root_directory` | | source location; branch defaults `main`, root defaults `.` |
| `build_command`, `pre_deploy_command`, `start_command` | nullable | null = "let the provider decide" |
| `service_config` | `jsonb` | provider settings **and** canvas position, links, preset |

`service_config` is the schema's pressure valve. Current keys:

```json
{
  "canvas":   { "x": 413.8, "y": 386.0, "dependsOn": ["svc_…"] },
  "provider": "cloudflare",            // the ENVIRONMENT name
  "deployTarget": "cloudflare",        // the PROVIDER selector
  "preset": "vite",
  "vercel":   { "framework": "vite", "installCommand": "bun install", "outputDirectory": "dist" },
  "azure":    { "port": 3000, "serviceKind": "container_apps" },
  "cloudflare": { "framework": "", "buildCommand": "", "destinationDir": "dist" },
  "links":    { "svc_other": { "url": "https://…", "kind": "url", "varName": "API_URL" } }
}
```

Two consequences to remember:

1. **PATCH replaces `service_config` wholesale.** A partial update must read, merge and
   write — otherwise the canvas position disappears. The agent's `update_service` op
   does the merge for exactly this reason.
2. **Secret-looking keys are redacted on read.** `serializeService` replaces any key
   matching `/secret|token|password|key/i` with `********`.

### 2.5 `deployments` — one build attempt

| Column | Notes |
|---|---|
| `deployment_id` | `dep_…` |
| `service_id`, `commit_sha`, `branch` | what was built |
| `status` | state machine below |
| `config_snapshot` | JSONB frozen at trigger time: env keys, git source, service settings, provider |
| `image_id`, `container_id` | container path only |
| `deployment_url` | the live URL; links read this |
| `retry_count` | incremented by retry |
| `created_at`, `started_at`, `finished_at` | |

```
             ┌──────── ── cancelled ──────┐
queued ─▶ validating ─▶ building ─▶ deploying ─▶ healthy
   │           │            │            │
   └───────────┴────────────┴────────────┴──▶ failed
                                            
healthy ─▶ rolling_back ─▶ rolled_back
```

Not every transition is driven by this codebase: provider adapters report what the
provider says, and `syncDeployment` maps it onto these states.

`config_snapshot` is the audit answer to "what was actually deployed", and it is the
only place the build-time environment is recorded — `environment_vars` may have changed
since.

### 2.6 `environment_vars`

| Column | Notes |
|---|---|
| `var_id` | |
| `service_id` | FK cascade |
| `key` | unique per service |
| `secret_ref` | `enc:v1:<iv>:<tag>:<ciphertext>` — never plaintext |
| `sensitive` | boolean; `true` by default, `false` for link-injected URLs |
| `scope` | `production, preview, all` |

Values are decrypted only at the moment they are pushed to a provider, inside
`triggerDeployment`. No API path returns a decrypted value; the UI shows the key and a
mask.

### 2.7 `domains`

`verification_status` (`pending/verified/failed`) and `tls_status`
(`pending/provisioning/active/failed`) are separate because they fail independently: a
domain can be verified while its certificate is still issuing.

### 2.8 `service_routes`

Container ingress: `path_prefix` → `target_port`, with `strip_prefix` for APIs mounted
under a subpath. Default port `8000`.

### 2.9 `project_resources`

Provisioned databases/buckets: `resource_type` (`postgres, mongodb, redis, storage`),
`status` (`provisioning, ready, failed, deleted`), `connection_string_ref` (encrypted),
`metadata` (provider extras). This is the source that `links` reads when a database node
supplies a value.

### 2.10 `deployment_logs` / `deployment_events`

Logs are `stream` (`stdout|stderr`) + `log_content`, chronological index. Events are
`event_type` + `message` + `metadata` — the audit trail of a deployment's life
("queued", "provider accepted", "failed at npm install"). Both cascade with the
deployment.

Note: for providers whose logs are only available live (Vercel), these tables can be
empty — the API falls back to fetching from the provider. That is a known gap, not an
oversight.

### 2.11 `agent_threads`

Six columns, and **no messages**. It is a *permission record*:

```sql
thread_id, user_id → users, project_id → projects, title, created_at, updated_at
```

LangGraph's `PostgresSaver` owns the conversation (`checkpoints`, `checkpoint_writes`,
`checkpoint_blobs`). Keeping conversation state out of our table avoids two sources of
truth for "what did the agent say". Every agent route resolves `(thread_id, user_id)`
here before resuming, which is why a guessed thread id cannot continue someone else's
conversation.

The table self-heals on first use (`ensureTable()` + embedded DDL) because a database
that predates the feature would otherwise 500 with `42P01 relation "agent_threads" does
not exist`. `scripts/check-agent-ddl.mjs` fails the build if the embedded copy drifts
from `schema.sql`.

## 3. Cross-cutting conventions

| Convention | Value | Why |
|---|---|---|
| Primary keys | `varchar(64)`, prefixed (`usr_`, `prj_`, `svc_`, `dep_`, …) | readable in logs; no UUID guessing across tables; safe in URLs |
| Timestamps | `timestamptz`, default `CURRENT_TIMESTAMP` | timezone-safe |
| `updated_at` | trigger `update_updated_at_column()` on every table | cannot be forgotten by a code path |
| Secrets | always `enc:v1:` ciphertext in a `*_ref`/`*_secret` column | one rotation story |
| Money/limits | none in the schema | pricing is not modelled |
| Soft delete | only in `project_resources.status = 'deleted'` | everything else is a hard delete |

## 4. Encryption at rest

`utils/crypto.js`, AES-256-GCM:

```
enc:v1:<iv_hex>:<tag_hex>:<ciphertext_b64>
```

- Key: `TOKEN_ENCRYPTION_KEY` as 64 hex chars, or any string hashed with SHA-256.
- `v1` is in the format so a rotation can introduce `v2` and re-encrypt lazily.
- GCM (not CBC) gives integrity: a tampered ciphertext fails to decrypt rather than
  yielding garbage that gets shipped to a provider.

Three things are encrypted with it: GitHub tokens, provider credentials, env var values
and database connection strings.

## 5. Invariants worth defending in review

1. `services (project_id, service_name)` is unique — the canvas cannot hold two nodes
   with one name, which keeps links (`from`/`to` by name) unambiguous.
2. `environment_vars (service_id, key)` is unique — setting a variable twice is an
   update, not a duplicate that the provider silently resolves one way.
3. `deployments.commit_sha` is `NOT NULL` — a deployment without a commit is not a
   deployment. It is resolved *before* the row is written.
4. A `deployment` row exists **before** the provider is called, so a crash leaves a
   visible `failed` row rather than a phantom build.
5. `project_resources.connection_string_ref` is nullable until provisioning finishes;
   a resource in `provisioning` has no value to give, and links must not invent one.

## 6. Operational notes

- **Applying schema changes**: run `schema.sql` against the target. It is idempotent for
  creation, *not* for CHECK widening — widen with an explicit constraint swap.
- **Regenerating documentation**: `scripts/gen_schema_doc.py` parses `schema.sql` and
  writes `docs/02-database-schema.md`, so the prose cannot drift from the DDL.
- **Drift guard**: `scripts/check-agent-ddl.mjs` compares the embedded `agent_threads`
  DDL against `schema.sql`; a one-word type change fails it.
- **Testing**: repository functions are exercised through `node --test` with the pool
  mocked at the call boundary, so no test needs a live database.
