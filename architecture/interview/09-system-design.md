# Interview — System Design Rounds

Six prompts with model answers. Each follows the same shape: requirements, the hard part,
the design, then what breaks. The last line of every answer ties it to this codebase so the
candidate can show they know a real implementation.

---

## Prompt 1 — Design this product from scratch

**Requirements.** Users connect cloud accounts, define services, deploy them, and wire them
together. Multi-tenant. Credentials are theirs. Cross-provider.

**The hard part is not deployment** — any provider API is a POST. It is (a) credentials that
belong to someone else, (b) values that must be correct *at build time*, and (c) a side effect
(a deploy) that cannot join a database transaction.

**Design**

```
browser → API (stateless) → Postgres (12 tables, ownership in every WHERE)
                        → adapters → provider APIs
                        → queue → worker → containers
```

- Tenancy in SQL joins, not middleware — 404 for other people's rows.
- Secrets: AES-256-GCM in `*_ref` columns; decrypted only at the moment of use.
- Deploy as a saga: row first (`queued`), side effect second, status third.
- Links render values eagerly into `environment_vars`, refreshed at deploy time.
- Build-time inlining drives the ordering of every step.

**What breaks first.** Provider fan-out without a queue; log tables without retention.

> *Here:* exactly this shape — `01-hld.md`, `04-lld-deployment-pipeline.md`.

---

## Prompt 2 — Design the agent for this platform

**Requirements.** Users ask in natural language; the agent must be able to change things,
without being trusted to. It must survive restarts. It must not be a security hole.

**The hard part** is the trust boundary: an LLM that can call tools that mutate infrastructure
is a loaded gun pointed at a user's cloud account.

**Design**

1. **Capability restriction, not instruction.** Positive allowlist of read tools; mutating tools
   physically absent from the toolset.
2. **One mutating verb** — `propose_plan` — that writes nothing.
3. **Human interrupt** between proposal and application; LangGraph's `interrupt()` plus a
   Postgres checkpointer makes the pause durable.
4. **Replay for execution** — approved ops go over loopback HTTP to the same API the UI uses, so
   authorisation and validation are identical for every caller.
5. **Derive order, don't trust it** — dependency ordering, including the provider/consumer split
   for deploys.
6. **Fail loudly.** Structured errors with hints; no silent retry of an unchanged action.

**What breaks first.** Context growth on long threads; cost control; the model's judgement
about which service you meant when it cannot read the canvas.

> *Here:* `07-lld-agent-harness.md`, `interview/06-ai-agents-and-llm.md`.

---

## Prompt 3 — Design the wiring (env var) subsystem

**Requirements.** Service A must receive service B's URL or connection string. It must stay
correct when B redeploys or moves. Secrets must not become readable; public URLs should not be
pointlessly masked.

**The hard part.** The consumer's *artifact* contains the literal value — bundlers inline
`VITE_*` at build time. Resolving at request time is too late.

**Design**

- A link is three writes: edge (view), env var row (delivery), provenance record (refresh).
- Value kinds: `database` (secret), `resource` (map), `url` (public).
- Refuse to invent: `409 SERVICE_NOT_DEPLOYED` rather than an empty string.
- Refresh on two triggers: consumer deploy start, and provider redeploy.
- Sensitive flag follows the value's nature, not a blanket rule.

**What breaks first.** Ordering — a link before the provider's first deploy, or a consumer
built before its edge exists.

> *Here:* `05-lld-links-and-envvars.md`.

---

## Prompt 4 — Design command detection (a repo → build settings service)

**Requirements.** Given a repository and directory, return install/build/start/output settings,
with an explanation and a confidence level. Read-only.

**The hard part.** Honesty. Most detectors guess a command and produce a confidently wrong
answer; a wrong start command ships a "healthy" deploy that serves nothing.

**Design**

- Ordered detectors: Node → Python → other ecosystems → static → Docker → unknown.
- Package manager from `packageManager` field, then lockfiles in the dir, then the repo root.
- Framework match order specific→generic, emitting the provider's own preset slug.
- Three encoded rules: never use `dev` as start; a frontend gets no invented start; `null`
  output directory means "do not set one" (Next.js).
- Return `signals` (the evidence) and `warnings` (the caveats) — the explanation is the product.

**What breaks first.** Monorepos (one directory only), and build steps that need execution.

> *Here:* `06-lld-detect.md`.

---

## Prompt 5 — Design multi-provider deployment behind one interface

**Requirements.** Deploy to Vercel, Render, Railway, Cloudflare, Azure and a self-hosted
container target. Add a provider without touching orchestration.

**The hard part.** Providers disagree about where the environment snapshot happens (create vs
pre-build), what a "deployment id" is, and whether progress is pull or push.

**Design**

- Six-method adapter: `ensureProject`, `syncEnv`, `deploy`, `status`, `logs`, `cancel`.
- Registry enforces `supportedServiceTypes` and `requiresConnection`.
- Provider-side ids written into `service_config` so renames do not create duplicates.
- Status vocabulary normalised in the adapter; orchestration only sees `{status,url,error}`.
- Container target allowed to be genuinely different: enqueue + push-based status.

**What breaks first.** Status mapping edge cases, and credential support per provider.

> *Here:* `04-lld-deployment-pipeline.md`.

---

## Prompt 6 — "A build failed and the user says the platform is broken." Design the diagnosis path

**Requirements.** A user reports a red build. The system should explain why without a support
engineer.

**The hard part.** The failure is in someone else's build, inside a log the user does not read.

**Design**

1. **Persist** the provider's log lines and lifecycle events at deploy time (today partly
   missing for one provider).
2. **Classify** common failures: missing lockfile, peer conflict (`ERESOLVE`), no build script,
   wrong root directory, OOM, framework mismatch.
3. **Recommend** a specific setting, with the command that fixes it — detection already knows
   the package manager.
4. **Surface** it in the UI next to the deployment and in the agent's context, so "fix it" is
   one turn rather than five.
5. **Never** re-run the same failed action unchanged, and say so in the summary.

**What breaks first.** Providers whose logs are only available live and expire.

> *Here:* the ERESOLVE case — `npm install` vs `bun install` in a repo shipping `bun.lock`.

---

## Cross-cutting answer patterns (say these and you sound senior)

| Question shape | Structure |
|---|---|
| "Design X" | requirements → the one hard constraint → design → what breaks → what you'd measure |
| "Why this choice?" | the alternative, the reason it loses, the cost you accepted |
| "What's wrong with it?" | name the real weakness first, then the mitigation or the deliberate deferral |
| "How would you scale it?" | find the synchronous fan-out, then the state, then the data growth |
| "Tell me about a bug" | symptom → how you got evidence → root cause → the guard that prevents repeats |
