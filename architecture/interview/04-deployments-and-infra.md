# Interview — Deployments & Infrastructure

The product is a deployment orchestrator, so this is the deepest area. Questions move from
"walk me through a deploy" to "design the queue" to "the build fails in production".

---

## The deploy path

**1. Walk me through what happens when someone clicks Deploy.**
Resolve the target provider and the user's credential → reject if a deployment is already
in flight → resolve the commit (so `commit_sha` is never null) → freeze a `config_snapshot` →
insert the deployment row as `queued` → refresh linked URLs → load and decrypt env vars →
`ensureProject` on the provider → push env vars → trigger the build → store the provider id →
status is polled (or pushed) until terminal.

**2. Why is the database row written before the provider call?**
So a crash leaves a visible `failed` row rather than a build nobody can find. The row is the
system of record for "an attempt happened"; the provider is a side effect.

**3. Why resolve the commit instead of passing the branch?**
A branch is a moving pointer. Storing the resolved SHA makes the deployment reproducible and
lets the UI say exactly what shipped. It also fails fast (`400 BRANCH_EMPTY`) before any row
exists.

**4. What's in `config_snapshot` and why freeze it?**
Env var keys, git source, service settings, provider ids. The service row is editable, so
reconstructing "what was deployed" later gives the wrong answer.

**5. Why push environment variables before the build, not after?**
Every provider snapshots the environment at build time. Pushing afterwards does not reach the
deployment that just started. For a frontend this is decisive: `VITE_*` and `NEXT_PUBLIC_*`
are inlined into the bundle.

**6. Why does an env sync failure fail the deploy?**
Shipping without the variables the user configured produces an app that starts and then
malfunctions — worse than a red build, because nobody knows to look.

**7. What is `createdNow` for?**
Render and Railway accept env vars in their create call, and Render starts the first build
immediately. `createdNow` tells the adapter to skip a second push it already made.

**8. Why `assertNoActiveDeployment`?**
Two concurrent deploys of one service race on the same provider object; the loser's status
is a lie and the container path could kill the only healthy version.

**9. What does two-direction status synchronisation mean here?**
Provider deploys are **pull** (`syncDeployment` asks the adapter). Container deploys are
**push** (the worker POSTs to `/internal/.../status`), because the control plane cannot poll
Docker on someone else's host.

**10. Why does `syncDeployment` refuse to poll container deployments?**
There is no provider-side deployment id to ask about; querying Vercel with a container id
would 404 and wrongly mark the deployment failed.

**11. What happens if the provider connection is revoked mid-deploy?**
`syncDeployment` leaves the row untouched rather than rewriting history — the build may well
still be running. A *new* deploy fails immediately with a reconnect hint.

## Providers and adapters

**12. Why an adapter interface instead of branching on provider name?**
Adding Railway was a new directory plus one registry call, not edits to five files. The
service layer calls `ensureProject`/`syncEnv`/`deploy`/`status`/`logs`/`cancel` and never
knows which vendor answered.

**13. Where does the abstraction break?**
The container target: it has no `ensureProject`, no `status` polling, and `deploy` means
"enqueue a job". The code names that difference (`providerRef.type === 'container'` short
circuits) rather than pretending one interface fits.

**14. What does the registry actually enforce?**
`supportedServiceTypes` — a `database` node can never reach `triggerDeployment`, because
nothing may target it. Plus `requiresConnection` and `isConfigured()` so a keyless
self-hosted target can exist.

**15. Why remember provider-side ids in `service_config`?**
Because name matching is wrong: the user may rename the project in the provider's dashboard,
and a name lookup would then create a duplicate service on the next deploy.

**16. How do you add Cloudflare Pages as a provider?**
A new `integrations/providers/cloudflare` adapter implementing the six methods, an entry in
`integrations/index.js` with its `supportedServiceTypes`, and nothing else — routing, links
and the agent pick it up from the registry.

**17. What's the hard part of adding a new provider?**
Not the HTTP calls — it is mapping the provider's status vocabulary onto ours and deciding
where the environment snapshot happens (create-time vs pre-build).

## Containers and queues

**18. Why is the container path queued when everything else is synchronous?**
Building an image takes minutes and needs a machine with a Docker daemon. Enqueueing
decouples the API request from the work and gives you depth visibility and dedupe.

**19. What are the three queue keys?**
`job_id` (identity), `dedupe_key` (enqueue twice → same job), `supersede_key` (which running
container this job replaces).

**20. Explain `supersedes` as a zero-downtime mechanism.**
The job records the currently running deployment. The worker starts the new container, health
checks it, and only then stops the old one. A failed build leaves the previous version
serving.

**21. Why is dedupe not the same as idempotency?**
Dedupe collapses *identical enqueues within a window*. Idempotency would mean replaying the
same job later is harmless. Here a cancel followed by a re-enqueue should build again, so
dedupe is scoped, not absolute.

**22. How would you make the worker scale horizontally?**
Multiple workers claiming from one queue, with a per-container lock so two workers cannot
supersede the same service. Today the constraint is one host with one Docker daemon.

**23. What happens when Redis is down?**
Container deploys cannot be enqueued; every other provider is unaffected. That asymmetry is
worth naming — the queue is not on the critical path for Vercel/Render/Railway.

**24. Why a `QueueBackend` protocol with TCP and REST implementations?**
The deployment target may reach Redis over TCP or only over HTTPS (Upstash REST). The queue
logic depends on the protocol, not on which transport is configured.

**25. How do you know a container deploy is stuck?**
`queueDepth` is stored in the deployment snapshot and exposed by `/queues`. A row that stays
`queued` while depth drops means the worker claimed it and died — visible, not silent.

## Failure analysis

**26. A build fails with `Command "npm install" exited with 1`. Walk me through triage.**
Read the actual log line, not the phrase: here it was an `ERESOLVE` peer conflict
(`esbuild ^0.25.0` in devDependencies vs `vite@8`'s `^0.27 || ^0.28`). Fix is configuration —
an install command that tolerates peers (`bun install`, since the repo ships `bun.lock`), or
removing the stale pin.

**27. How do you make that class of failure self-diagnosing?**
Two things: surface the failing command *and* its message in the log/event, and detect the
install command from the repository rather than defaulting to npm — which is what
`detect_commands` does.

**28. A deploy is stuck in `building` for an hour. What now?**
Check the provider first (its dashboard and our `status` call). If the provider says done and
we say building, the sync loop is the bug. If both say building, it is a provider-side hang →
cancel and redeploy.

**29. What's your rollback story?**
Provider-native (promote the previous Vercel deployment) plus the `rolling_back`/`rolled_back`
statuses on the row. Container path: re-enqueue the previous commit; `supersedes` makes that
a safe replace.

**30. How would you implement canary deploys?**
Two provider projects (or revisions) behind a route, with weighted ingress in
`service_routes`/the container layer; promote by shifting weight, and keep the old revision
serving until the canary is healthy.

**31. How do you prevent a deploy from shipping a broken environment after a link was
deleted?**
`refreshUrlLinks` runs at deploy time and rewrites every linked value from its provider. A
dangling link becomes a 409 at link time, not a silent empty string at build time.

## Infrastructure and ops

**32. What does the compose profile split protect you from?**
Running the CMS and Redis on a laptop that cannot run the worker — they are only useful with
a Docker-capable host, so they are behind `--profile containers`.

**33. Why isn't the worker in the root compose file?**
It drives the host's Docker daemon and needs host networking, which Docker Desktop on
macOS/Windows does not provide. It ships with its own compose file for a Linux host.

**34. Why is the encryption key not in compose?**
Secrets stay in each service's own `.env`; compose overrides only values that must change
inside the container network. Duplicating secrets into a compose file means two places to
rotate.

**35. What observability would you add first?**
Per-deploy trace events (already partly there as `deployment_events`), then a metrics
endpoint (deploy duration by provider, failure rate by reason), then queue depth alerting.

**36. How would you handle a provider API outage?**
Detect via elevated 5xx/429 per provider, stop retrying writes, mark in-flight deployments
`failed` with a clear reason, and surface a banner. Reads should keep working from cached
rows.

**37. What's the cost model of this system?**
Three components: provider spend (user's own accounts), model tokens (the agent), and the
control plane's own compute/DB. Only the middle one is metered by us today, and only by
`recursionLimit` — that is a gap if it becomes multi-tenant.
