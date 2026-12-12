# 06 — Command Detection LLD

`modules/detect/` answers one question: *given this repository directory, what are the
install, build, start and output settings?* It is a read-only inference, used by the
canvas's Detect button and by the agent's `detect_commands` tool.

Three files, ~900 lines total:

```
routes.js    HTTP shell: ownership check, overrides, response envelope
reader.js    reads the directory through the user's GitHub token
engine.js    the inference: signals, warnings, confidence
rules.js     the data: package managers, frameworks, ecosystems, entry files
```

## 1. Request path

```
GET /api/v1/projects/:pid/services/:sid/detect?repository&branch&rootDirectory
  → getService(userId, projectId, serviceId)          ownership
  → 400 UNSUPPORTED_SERVICE_TYPE for database/resource nodes
  → parseRepository(query.repository ?? service.repository)
  → normalizeRootDir(query.rootDirectory ?? service.root_directory)
  → loadGithubToken(userId)                           the user's own token
  → inspectRepoDirectory(...)
  → 200 { detection: { repository, branch, rootDirectory, …result } }
```

Every query field is optional and falls back to the saved row. That is not convenience:
the button sits next to the root-directory input, so the user types `apps/web`, clicks
Detect, and expects commands for `apps/web` — not for the `.` still stored in the
database.

Nothing is written. The result is a proposal the user (or the agent) may then apply
through `update_service`.

## 2. Reading the repository

`reader.js`:

- lists the target directory (`client.contents`);
- if the directory is not the repo root, **also lists the repo root** — so a monorepo's
  top-level lockfile is visible. This is non-fatal: without it the stack is still
  detected, just with the default package manager;
- exposes `readText(name)` (service directory) and `readRootText(name)` (repo root).

Error mapping is deliberate, because GitHub answers 404 for both a bad path and a bad
ref — and the message must name whichever the caller could actually have got wrong:

| Condition | Code |
|---|---|
| path resolves to a file | `400 ROOT_DIRECTORY_NOT_A_DIRECTORY` |
| root dir missing on the branch | `404 ROOT_DIRECTORY_NOT_FOUND` |
| branch missing | `404 BRANCH_NOT_FOUND` |

## 3. The inference

`detectStack({ entries, rootEntries, readText, readRootText })` runs **ordered**
detectors, first match wins:

```
1. Node      — package.json present (in the directory, else at the repo root)
2. Python    — requirements.txt / pyproject.toml / Pipfile / setup.py
3. Other     — go.mod, Cargo.toml, pom.xml, composer.json, …
4. Static    — index.html and no manifest  →  "nothing to run", output "."
5. Docker    — Dockerfile only             →  runtime docker, image CMD runs it
6. Unknown   — none of the above           →  warning explaining what to check
```

Order rationale, straight from the code comments:

- **Node first** because a `package.json` is the strongest single signal, and a polyglot
  repo (Python API + JS build step) is far more often deployed as the Node app owning the
  directory.
- **Static before Docker**: a directory holding `index.html` and no manifest is already
  built; the honest answer is "nothing to run", not a guessed npm script.
- **Docker last** because a Dockerfile is a fallback: when a stack was also detected, the
  native commands are more useful and the Dockerfile is reported alongside so the UI can
  offer the docker runtime instead.

## 4. Node detection in detail

```
resolvePackageManager({ pkg, files, rootFiles })
  1. explicit `packageManager` field in package.json   (bun@1.2.0, pnpm@9 …)
  2. a lockfile in the directory
  3. a lockfile at the repo root
  4. default: npm
```

The table it consults (`rules.js`):

| id | lockfiles | install | run |
|---|---|---|---|
| bun | `bun.lock`, `bun.lockb` | `bun install` | `bun run x` |
| pnpm | `pnpm-lock.yaml` | `pnpm install` | `pnpm run x` |
| yarn | `yarn.lock` | `yarn install` | `yarn run x` |
| npm | `package-lock.json`, `npm-shrinkwrap.json` | `npm install` | `npm run x` |

`npm ci` is deliberately **not** offered even though it is the correct install for a
lockfile: it hard-fails when the lockfile is even slightly out of sync, and a user
pasting a suggestion into a deploy wants the forgiving one.

Framework resolution (`NODE_FRAMEWORKS`, in match order, specific before generic — e.g.
`@sveltejs/kit` before `vite`, which SvelteKit also depends on) produces a `preset`
that is already the slug Vercel and Cloudflare Pages use, so it drops into either picker
with no translation table.

Command selection:

```js
buildCommand = scripts.build ? pm.run('build') : null

startCommand = scripts.start            ? pm.run('start')        // high
             : framework.fallbackStart ? framework.fallbackStart   // medium
             : (pkg.main ?? entryFile) ? `node ${entry}`           // medium/low
             : null
```

Three rules encoded here, each with a reason:

1. **`dev` is never used** as a start command. It is a watcher, and running one in
   production is the most common reason a deploy looks healthy and serves nothing.
2. **A frontend with low confidence gets no start command** rather than an invented
   `node index.js` — the host serves the build output.
3. **`outputDirectory: null` means "do not set one"**, not "unknown". Next.js is the
   example: Vercel manages `.next` itself, and pinning an output directory produces a
   build whose pages fail at runtime.

## 5. Result shape

```json
{
  "ecosystem": "node", "ecosystemLabel": "Node.js", "runtime": "node",
  "packageManager": "bun", "framework": "vite", "frameworkLabel": "Vite",
  "frameworkPreset": "vite", "serves": "frontend",
  "commands": {
    "installCommand": "bun install",
    "buildCommand": "bun run build",
    "startCommand": "bun run start",
    "preDeployCommand": null
  },
  "outputDirectory": "dist",
  "confidence": "high", "detected": true, "dockerfile": null,
  "signals": ["package.json", "bun.lock", "dependency vite@^8.3.0", "scripts.build", "scripts.start"],
  "warnings": [],
  "files": ["…first 60 names…"]
}
```

`signals` is the *explanation*: it names the evidence in the order it was used, so a
surprising answer is auditable without re-reading the repo. `warnings` is where honesty
lives — "no package.json here, these came from the repo root", "only a Dockerfile was
found, the image's own CMD runs the service".

## 6. How the agent consumes it

The harness exposes `detect_commands { service, rootDirectory? }`, which calls this route
over loopback with a short-lived agent token and returns:

```json
{ …detection, "suggestedPatch": {
  "installCommand": "bun install", "buildCommand": "bun run build",
  "startCommand": "bun run start", "outputDirectory": "dist", "framework": "vite" } }
```

`suggestedPatch` exists because the detector nests commands under `commands.*` while
`update_service` takes them flat. Flattening it server-side means the model copies one
object instead of re-naming three keys — the step where a good answer becomes a wrong
PATCH.

Why this matters in practice: a turn once guessed `npm install` for a repository that
ships `bun.lock`, and the build died with `ERESOLVE` — a peer-dependency conflict npm 11
refuses to resolve. The same repository detects as `packageManager: bun` with high
confidence. Reading beats guessing.

## 7. Limits and honest gaps

| Limit | Consequence |
|---|---|
| Reads one directory (+ repo root for lockfiles) | a workspace package's own lockfile is not consulted |
| Manifest-driven | a build that needs a code generator step is not inferred |
| No execution | it cannot run `npm run build` to see whether it works |
| 1 MB file cap | an enormous `package.json` is skipped with a warning |
| No caching | each click hits the GitHub API; fine at human rates, wasteful for an agent loop |
