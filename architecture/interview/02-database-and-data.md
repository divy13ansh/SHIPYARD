# Interview — Database & Data

PostgreSQL as the only system of record: 12 tables, no ORM, no migration tool. These are
the questions that follow from those three facts.

---

## Schema design

**1. Why no ORM?**
The queries join ownership into every statement (`JOIN projects p ON … AND p.user_id = $n`),
which is precisely the part an ORM hides. Raw SQL keeps tenancy visible in review and avoids
an N+1 layer nobody asked for. Cost: no automatic migrations, and row→object mapping is
hand-written in `serialize*` functions.

**2. How do you decide between a column and JSONB?**
Column if it is queried, joined, constrained or indexed. JSONB if it is provider-specific
or view state. `service_config` holds canvas position, provider settings and link records;
`service_type` is a column with a CHECK.

**3. What's the risk of that JSONB column, and how is it contained?**
Silent loss. `PATCH /services` replaces the whole object, so a partial update erases keys. It
is contained by having exactly two writers (settings tab, agent `update_service` op) that
read-merge-write, and by keeping in it only data whose loss is recoverable.

**4. Why are primary keys `varchar(64)` with prefixes instead of UUIDs or bigints?**
Readability in logs and URLs (`svc_…` is obviously a service), no cross-table guessing, and
safe in a URL without encoding. A bigint leaks volume; a raw UUID is unreadable at a glance.

**5. Where are the unique constraints that matter?**
`(user_id, project_name)` — names unique per user, not globally.
`(project_id, service_name)` — the canvas cannot hold two nodes with one name, which keeps
link references unambiguous.
`(service_id, key)` on env vars — setting twice is an update, not a duplicate.

**6. Why is `deployments.commit_sha` NOT NULL?**
A deployment without a commit is not a deployment. It is resolved *before* the row is
written, so a dead branch fails with `400 BRANCH_EMPTY` instead of creating an unrunnable
row.

**7. What is `config_snapshot` for, and why not reconstruct it?**
It is the audit answer to "what was actually shipped": env var **keys**, git source, service
settings, provider ids, frozen at trigger time. Reconstructing from live tables would be
wrong by definition — the service may have been edited and the env vars changed since.

**8. What must never appear in a snapshot?**
Secret **values**. It records `{ keys: ["API_URL"], count: 1 }`. A snapshot is readable by
anyone with database access.

**9. Describe the deployments state machine.**
`queued → validating → building → deploying → healthy`, with `failed` reachable from any
non-terminal state, `cancelled` from `queued`, and `healthy → rolling_back → rolled_back`.
`isTerminal()` protects pollers from spinning forever.

**10. How do you represent "one deploy replaces another"?**
Two places. On the container path, the job carries `supersedes` (the running deployment id);
the worker stops the old container only after the new one is healthy. On the provider path,
`assertNoActiveDeployment` prevents overlap in the first place.

## Secrecy

**11. How are secrets stored?**
AES-256-GCM, format `enc:v1:<iv_hex>:<tag_hex>:<ciphertext_b64>`, in `*_ref` columns
(`users.user_github.access_token_ref`, `provider_connections.credentials_ref`,
`environment_vars.secret_ref`, `project_resources.connection_string_ref`).

**12. Why GCM and not CBC?**
GCM authenticates: a tampered ciphertext fails to decrypt rather than yielding plausible
garbage that gets shipped to a provider as a credential.

**13. What's in that format string that matters?**
The version tag. `v1` lets a rotation introduce `v2` and decrypt both while re-encrypting
lazily — the alternative is a hard cutover nobody schedules.

**14. Where is the key allowed to live?**
Only in the environment (`TOKEN_ENCRYPTION_KEY`). Never in the database, never in a snapshot,
never in a log line.

**15. How do you prevent a secret ending up in an API response?**
Three layers: values are never returned in list endpoints; `serializeService` redacts
`service_config` keys matching `/secret|token|password|key/i`; and `middleware/auth.js` strips
`access_token_ref` from the profile before responding.

**16. How would you move to envelope encryption with a KMS?**
Store a per-row data key encrypted by the KMS, keep `enc:v1:` ciphertext in the row, and
decrypt the data key on demand with caching. The format string already carries the version
needed to do this without downtime.

## Concurrency and integrity

**17. Two deploys of the same service at once — what happens?**
`assertNoActiveDeployment` rejects the second. Two concurrent builds of one provider project
would race on the same object and the loser's status would be a lie.

**18. Two links to the same consumer key at once?**
Both upsert the same `(service_id, key)` row; last write wins, and the canvas shows one
binding. Acceptable: the user can see and change it.

**19. Where would a transaction be required but isn't currently used?**
The link write does env var, then `service_config` merge, as two statements. A failure
between them leaves a variable with no edge — visible and recoverable — rather than an edge
with no variable, which the canvas would render as "wired" while the app has no URL.

**20. How do you stop a migration from half-applying?**
`schema.sql` is `IF NOT EXISTS`-guarded and re-runnable, so re-running is the recovery
strategy. It is not atomic, and the file says so: creation is idempotent, **widening a CHECK
is not** and needs an explicit constraint swap.

**21. Why can't `IF NOT EXISTS` widen a CHECK constraint?**
Because the constraint already exists; the table creation is skipped entirely, so the new
list is never applied. You must `ALTER TABLE … DROP CONSTRAINT` then `ADD CONSTRAINT`, and
validate against existing rows — the file documents the `azure` case where a naive narrowing
would have orphaned an active row.

**22. What indexes exist and what do they serve?**
Ownership lookups (`projects(user_id)`, `services(project_id)`), deployment history
(`deployments(service_id, created_at DESC)`), status scans (`deployments(status)`), and
chronological log reads (`(deployment_id, created_at ASC)`). Partial unique index on
`user_github->>'github_id'` enforces one account per GitHub identity.

**23. When does `ON DELETE CASCADE` bite you?**
Deleting a user erases projects → services → deployments → logs. That is the intent
(erasure means erasure), but it means an accidental `DELETE FROM users` is unrecoverable
without a backup. The `SET NULL` on `provider_connections` is the opposite decision: losing a
credential orphans nothing.

**24. Why does `agent_threads` hold no messages?**
LangGraph's checkpointer owns conversation state. Duplicating it would create two sources of
truth for "what did the agent say". The table is a *permission record* — every agent route
resolves `(thread_id, user_id)` here before resuming.

**25. How does that table exist on an old database?**
`ensureTable()` self-heals on first use with an embedded DDL copy, and
`scripts/check-agent-ddl.mjs` fails the build if that copy drifts from `schema.sql`. The
drift guard was proven by changing one word in a type and watching it fail.

## Operations and evolution

**26. How do you apply a schema change today, and what would you build?**
Today: run `schema.sql` against the target, hand-verified. Next: a migration runner with
numbered files, a `schema_migrations` table and a transaction per migration — plus a CI check
that `schema.sql` produces the same schema as the accumulated migrations.

**27. How do you keep documentation from drifting from DDL?**
It is generated: `scripts/gen_schema_doc.py` parses `schema.sql` and writes
`docs/02-database-schema.md`. Prose that is transcribed drifts; prose that is generated
cannot.

**28. How would you add read replicas without changing the API?**
Route reads through a pool with `target_session_attrs`/read preference, keep writes on the
primary, and accept read-after-write lag only where it is harmless (lists, historical logs).
Deployment status reads are the case that must hit the primary.

**29. How would you shard this if it outgrew one database?**
It shards naturally by `user_id` — every table has an owner chain to it. You would move to
per-user (or per-org) schema/partition routing, and the loopback HTTP callbacks for status
would need to resolve the owner first.

**30. What's the biggest data risk in this system?**
The `service_config` JSONB write pattern: a read-modify-write on a whole object with no
version check. It is the only place a lost update silently destroys information (canvas
position, provider settings, link records).
