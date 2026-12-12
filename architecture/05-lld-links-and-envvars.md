# 05 — Links & Environment Variables LLD

The feature the product is named for: one node's address appears in another node's
environment, and stays correct.

## 1. What a link concretely is

Three writes, always together (`links/service.js`):

```
1. an edge on the graph     consumer.service_config.canvas.dependsOn += providerServiceId
2. an env var row           environment_vars(service_id=consumer, key=varName)
3. a provenance record      consumer.service_config.links[providerServiceId] = { url, kind, varName, … }
```

Why all three:

- **(1)** is what the canvas draws and what the user can delete.
- **(2)** is the *delivery mechanism*. Not a parallel store: the value lands in the same
  table as every hand-typed variable, so the existing deploy path injects it with no
  special-casing, the existing serializer masks it when it should, and the existing
  reveal endpoint reveals it.
- **(3)** is how the value gets refreshed later, and how the UI explains where it came
  from.

## 2. The three kinds of value

Dispatch is in `valueFor(userId, providerService, kind)`:

| Kind | Provider node | Value | Sensitive? | Default var name |
|---|---|---|---|---|
| `database` | `database` | decrypted connection string | **yes** | provider's (`DATABASE_URL`, `MONGO_URL`, …) |
| `resource` | Cloudflare resource | its env map (several keys possible) | depends | first key, e.g. `CLOUDFLARE_RESOURCE` |
| `url` | deployed `frontend`/`backend` | latest healthy deployment URL | **no** | `API_URL` |

`kindForProviderType(serviceType)` decides which of the first two applies, then
`liveUrlFor` or `connectionStringFor` produces the value.

The asymmetry in `sensitive` is deliberate:

- a connection string in a masked field is still usable and should never be readable;
- an API base URL is *public by construction* (it is a deployed web address), so masking
  it makes debugging harder and protects nothing. It is stored unmasked.

`liveUrlFor` refuses to invent a value:

```js
if (!row?.deployment_url) throw fail(409, 'SERVICE_NOT_DEPLOYED',
  `"${name}" has no live URL yet — it has never finished a deployment. Deploy it first, then link it.`)
```

Refusing beats injecting an empty string: an app built against `VITE_API_URL=""` fails in
a way that looks like a code bug, days later, in someone else's browser.

## 3. `createLink` — order of operations

```
POST /projects/:pid/services/:consumerId/links { providerServiceId, varName? }
```

1. Load both services, both ownership-checked.
2. Reject `consumer === provider` (`LINK_SELF`).
3. Resolve the value (`valueFor`) — this is where `SERVICE_NOT_DEPLOYED` comes from.
4. Choose the key: `varName ?? meta.defaultVarName`, trimmed.
5. `upsertEnvVar(consumer, key, encrypt(value), sensitive, scope)`
6. Record the link + edge in `service_config` (merged, never replaced wholesale).
7. Return the link with `{ varName, kind, url|label, providerType }`.

Re-linking the same pair is an **update**, not a duplicate: both the env var
(`UNIQUE (service_id, key)`) and the `links[providerServiceId]` map are keyed.

## 4. Keeping values fresh

Two refresh paths exist, and they run at different times for different reasons:

| Function | When | Why |
|---|---|---|
| `refreshUrlLinks(userId, projectId, consumerId)` | start of every deploy, for the service being deployed | build-time inlining: the artifact freezes whatever is there *now* |
| `resyncLinksForProvider(userId, projectId, providerServiceId)` | when the provider redeploys and gets a new URL | every consumer of that provider should see the new address |

`refreshUrlLinks` is the one that matters most. `VITE_*`, `NEXT_PUBLIC_*`,
`REACT_APP_*` and `PUBLIC_*` are substituted by the bundler, so a consumer built after
its provider moved domains picks the new URL up automatically. `consumersOfProvider()`
finds those consumers by scanning `service_config.links` — a JSONB containment query, not
a join, because the link record is the only place the relationship exists.

## 5. Removing a link

`removeLink(userId, projectId, consumerId, providerServiceId, { keepVar })`:

- drops the edge (`canvas.dependsOn`) and the provenance record;
- deletes the env var **unless** `keepVar: true`, which exists because "forget the edge"
  and "delete the variable I hand-tuned" are different intents;
- is idempotent: removing a link that is already gone is not an error.

## 6. Environment variables, generally

`environment_vars` is the single source of truth for what a service receives.

| Property | Value |
|---|---|
| Storage | `secret_ref` = `enc:v1:<iv>:<tag>:<ciphertext>` |
| Uniqueness | `(service_id, key)` |
| Scope | `production`, `preview`, `all` |
| Read path | list returns keys + `sensitive`; values are never returned in a list |
| Reveal path | an explicit endpoint decrypts one value on demand |
| Write path | `upsertEnvVar`, so setting twice updates |

The deploy path (`loadEnvForDeploy`) decrypts into memory for one provider call and
never writes plaintext anywhere — not to the deployment row, not to logs. The
`config_snapshot` records **key names only**:

```json
{ "env": { "keys": ["API_URL"], "count": 1, "synced": { "created": 0, "updated": 1, "removed": 0 } } }
```

That is intentional: a snapshot is queryable by anyone with database access, so it must
not contain values.

## 7. Routes

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/projects/:pid/services/:sid/links` | create/replace a link into this consumer |
| `GET` | `/projects/:pid/services/:sid/links` | list links out of this consumer |
| `DELETE` | `/projects/:pid/services/:sid/links/:providerServiceId` | remove (`?keepVar=true` to keep the variable) |
| `GET` | `/projects/:pid/services/:sid/env` | list variables (masked) |
| `POST` | `/projects/:pid/services/:sid/env` | upsert a variable |
| `DELETE` | `/projects/:pid/services/:sid/env/:varId` | delete |
| `GET` | `…/env/:varId/reveal` | decrypt one value |

## 8. Failure modes

| Situation | Result |
|---|---|
| Provider never deployed | `409 SERVICE_NOT_DEPLOYED`, naming the service |
| Provider's deployment was torn down | same 409 — the URL is gone, so the value is gone |
| Database resource still provisioning | `409`, no connection string to give |
| Consumer already has that key | overwritten; the response says so |
| Service renamed after linking | link survives (records are by id), env var key unchanged |

## 9. Design notes for a review

1. **A link is data about a value, not a foreign key.** Modelling it as a FK would mean
   resolving at read time, which is too late: the artifact already contains the literal
   string.
2. **The three-way write is intentionally not one transaction** in the current code path
   (env var, then canvas merge). A failure between them leaves a variable with no edge —
   recoverable, and less harmful than an edge with no variable, which the canvas would
   render as "wired" while the app has no URL.
3. **Masking is a product decision, not a security one**, for `url` links. For
   `database` links it *is* a security decision. Conflating them is the easy bug.
