# 09 — Frontend LLD

React 19 + Vite 8 + TypeScript. `@xyflow/react` for the canvas, `three` for the 3D views,
`react-router-dom` for routing, Tailwind 4 for styling. No global state library, no data
library — the app is small enough that hooks and a fetch wrapper suffice.

## 1. Structure

```
src/
  main.tsx            router + auth gate
  api.ts              typed fetch wrapper for /api/v1 (+ OAuth URLs)
  pages/              Landing · Projects · ProjectCanvas · Connections · Agent
  canvas/             16 components: nodes, panels, tabs, dialogs, docks, 3D view
  components/         TopBar, AppFooter, landing sections, HarborAudioToggle
  lib/                api helpers, hooks, types, theme, audio, streaming client
  integrations/       provider-specific connect flows
  three/              3D scene helpers
```

## 2. Routes and the auth gate

```
/                      Landing (public; changes when signed in)
/projects              Projects list          ┐
/projects/:projectId   ProjectCanvas          │ requireUser(...)
/connections           Connections            │ → <Navigate to="/" /> when no user
/agent                 Agent                  ┘
/debug                 Debug console
*                      → /projects or /
```

`useAuth()` runs once on mount (`/api/v1/auth/me`), returns `{ user, loading, logout }`.
The gate is a wrapper, not a redirect in every page, so a session expiry can be handled in
one place.

## 3. `api.ts` — the only network seam

```js
const opts = { credentials: 'include' }        // the session cookie, cross-origin too

async function req(path, init) {
  const res = await fetch(backendUrl(path), { ...opts, ...init, headers: {…} })
  if (!res.ok) throw { status: res.status, body }   // throws, never returns an error object
  return body
}

export const api = { me, projects, services, deployments, envVars, links, agentThread, … }
```

Two deliberate choices:

- **`backendUrl()`** resolves relative in dev (so Vite's proxy handles `/api`) and absolute
  when `VITE_BACKEND_URL` is set for a deployed build. One function, both environments.
- **Errors are thrown as `{ status, body }`**, so a caller can distinguish `401`
  (re-auth) from a `409` (business rule) without parsing strings.

## 4. `ProjectCanvas` — the core screen

```
┌ TopBar ──────────────────────────────────────────────┐
│ project · view switch · deploy · settings            │
├───────────────────────────────┬──────────────────────┤
│                               │                      │
│   ReactFlow canvas            │  ServicePanel        │
│   ServiceNode × N             │   (settings/env/…    │
│   edges = links               │    link/detect)      │
│                               │                      │
│   CanvasStudioDock (tools)    │                      │
│   AgentDock (chat)            │                      │
└───────────────────────────────┴──────────────────────┘
```

- **Nodes are services**, positioned by `service_config.canvas.{x,y}` and persisted on
  drag end. **Edges are links**, drawn from `service_config.canvas.dependsOn`.
- `reload()` is extracted so any panel that mutates the graph (agent apply, link dialog,
  settings save) can refetch services once instead of duplicating fetch logic.
- The panel is tabbed (`SettingsTab`, `EnvVarsTab`, `ServiceToolPanel`), so one selected
  node owns the whole right rail rather than stacking dialogs.
- `Topology3DView` offers a spatial alternative for reading a large graph.

`ServiceNode` is memoised and resolves type → icon/meta through `lib/meta.ts`, which has a
`UNKNOWN_TYPE_META` fallback so a service type added by the backend renders as a generic
node instead of crashing the canvas.

## 5. Agent streaming client

`lib/agentStream.ts` reads the SSE stream **by hand**, not with `EventSource`:

```js
fetch(url, { method:'POST', body, signal })   // EventSource cannot POST or be aborted
  → read the body as a stream, split on \n\n, parse event:/data: frames
  → handlers: onToken, onTool, onInterrupt, onDone, onError
```

Why not `EventSource`: it cannot send a body (the message) and cannot be aborted when the
panel unmounts.

`AgentDock` renders the transcript. Two implementation notes that were bugfixes:

1. **The draft is mirrored in a ref.** Folding the finished answer into the transcript from
   inside a `setDraft` updater called `setTurns` twice, because React invokes updaters twice
   to surface impurity — every reply rendered twice.
2. **An interrupt clears the draft.** The plan card replaces the preamble; leaving streamed
   text above an approval card makes it look like the turn finished when it did not.

## 6. Hooks worth knowing

| Hook | Purpose | Detail |
|---|---|---|
| `useAuth` | session | one fetch on mount; `loading` gates the UI |
| `useReveal` | scroll reveal | `IntersectionObserver`; the wrapper animates `translateY`, **not** `clip-path`, because clipping broke the observer's rects |
| `useScrollProgress` | scroll-driven animation | 0→1 progress for the landing charts |
| `usePrefersReducedMotion` | accessibility | every scroll animation checks it |
| `usePoll` | live deployment status | interval + `active` flag, so a hidden tab stops polling |

## 7. Design system notes

- **Theme** lives in `lib/theme.tsx` (context + tokens). Colours are semantic
  (`--line`, `--ink`, `--plate`), not literal, so a chart plate and a panel read as one
  surface.
- **Landing** is a chart/survey metaphor: `SectionShell` provides margins with graduated
  rules, an index and a live clock; `WorkflowRoute` plots the four steps as legs of a
  course; `ArchitecturePlate` renders the system as a survey plate with depth contours.
  Imagery is SVG, not bitmaps — it re-colours with the theme and stays sharp.
- **Audio** (`lib/harborAudio.ts`) is procedural WebAudio: sea, foam, wind, gulls, a buoy
  bell, foghorn, per-section mixes with a 1.6 s crossfade. It is opt-in and the
  `AudioContext` is closed on stop, so nothing plays or holds a device without consent.

## 8. Performance and robustness

| Concern | Handling |
|---|---|
| Canvas re-renders | memoised `ServiceNode`, stable callbacks |
| Large graphs | 3D topology view; sparse decoration |
| Slow network | explicit `loading` states; errors thrown with status |
| Session expiry | `401` from any call → auth gate |
| Motion | `prefers-reduced-motion` disables scroll animations and audio |
| Long agent turns | streaming tokens, so the UI moves during a 40 s turn |

## 9. Frontend testing posture

There is no component test suite; verification is `tsc -b`, `oxlint`, `vite build`, and
headless-browser DOM audits during UI work. That is a deliberate trade-off for a
single-developer project — and the honest gap to name in an interview: canvas interactions
are the part most worth a Playwright suite.
