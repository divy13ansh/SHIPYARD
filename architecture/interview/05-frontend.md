# Interview — Frontend

React 19 + Vite + TypeScript, `@xyflow/react` for the graph, `three` for 3D, no state
library. The interesting questions are about the canvas, streaming and rendering discipline.

---

## React and state

**1. Why no Redux/Zustand?**
The state is either server-owned (projects, services, deployments — fetched and refetched) or
local to a screen. Nothing is shared across distant branches, so a store would add a
synchronisation problem without removing one. The canvas is the one place with real client
state, and it lives in the page component.

**2. When would you add a state library?**
When two leaves need the same mutable slice and prop-drilling gets deeper than three levels,
or when undo/redo appears. Neither is true yet.

**3. How does the canvas stay consistent after an agent applies a plan?**
`reload()` is extracted from `ProjectCanvas`, and every mutator (agent dock, link dialog,
settings save) calls it — one refetch path instead of each panel inventing its own.

**4. Why optimistic UI is mostly absent here?**
A canvas node that appears and then vanishes is worse than a spinner, because the user may
have acted on it (dragged it, linked it). Mutations are fast enough that waiting is honest.

**5. What's the cost of that decision?**
A perceived sluggishness on slow networks, and no offline tolerance. The right extension is
optimistic *with* rollback, per mutation, not globally.

**6. How do you avoid re-rendering 50 nodes on every drag?**
Memoised `ServiceNode`, stable callback identities from `useCallback`, and position updates
that only touch the dragged node. React Flow keeps the node's transform outside React state
during a drag, which is the main reason it is usable at this size.

**7. What is `useAuth` doing that a context could not?**
Nothing yet — it is a hook that fetches once and returns `{ user, loading, logout }`. A
context would be needed the moment a deeply nested component needs the user. Until then the
prop is cheap and explicit.

**8. How do you handle session expiry mid-session?**
`api.ts` throws `{ status, body }`; a `401` bubbles to the auth gate which redirects to `/`.
The uniform error shape is what makes that a three-line rule instead of per-call handling.

## The canvas

**9. Where does canvas state actually live?**
In the database: `service_config.canvas.{x,y}` for a node and `canvas.dependsOn` for edges.
The client is a view. That is why a reload restores the exact layout on another device.

**10. Why persist position on drag end rather than continuously?**
Each write is a PATCH of the whole `service_config`. Continuous writes would hammer the API
and race each other for no benefit — the intermediate positions are not information.

**11. How do edges relate to the domain?**
An edge *is* a link: it means "provider X supplies a value to consumer Y". Drawing one
creates an env var; deleting one removes it. The canvas is not decoration over the data, it
is the data.

**12. What happens when a node's service type is unknown to the UI?**
`lib/meta.ts` has `UNKNOWN_TYPE_META` and `typeIcon()` falls back to a generic node, so a
backend addition cannot crash the canvas.

**13. How would you make the canvas keyboard-accessible?**
Nodes become focusable with `role="button"`, arrow keys move between nodes (React Flow
supports focus ordering), Enter opens the panel, Delete removes with confirmation — plus an
outline that is visible on the plate colours.

**14. Why is there a 3D topology view?**
For large graphs where 2D layout becomes a hairball. It is a readability tool for the same
data, not a separate model.

## Streaming UI

**15. Why does the client parse SSE by hand?**
`EventSource` cannot POST a body (the message), cannot be aborted, and cannot send
credentials cross-origin the way `fetch` can. The client reads the response stream and splits
on blank lines.

**16. What is the frame format you parse?**
`event: token\ndata: {"text":"…"}\n\n`, with a heartbeat comment frame (`: ping`) to keep
intermediaries from closing an idle connection.

**17. How does the UI keep the transcript scroll anchored?**
Scroll to bottom on `turns`, `draft` and `plan` changes — three explicit triggers, because
scroll-on-every-render fights the user when they scroll up to read.

**18. Describe a bug that only appears in React strict mode.**
Folding the finished answer into the transcript happened inside a `setDraft` updater, which
also called `setTurns`. React invokes updaters twice to surface impurity, so every reply
rendered twice. Fix: mirror the draft in a ref and keep the update path pure.

**19. How do you avoid duplicated stream output in general?**
Server-side dedupe: only `ai` messages are forwarded, and each tool is announced once per
turn. Client-side: an interrupt clears the draft, so streamed preamble cannot sit above an
approval card.

**20. What happens if the user navigates away mid-turn?**
`AgentDock` aborts the `AbortController` on unmount. The server-side turn still completes and
its result is persisted in the thread, which is why returning to the thread shows the answer.

## Performance and rendering

**21. What are the expensive parts of this app?**
The 3D scenes (three.js), the canvas at many nodes, and the landing page's scroll-driven SVG.
Each is isolated so it cannot make the rest of the app janky.

**22. How do you keep scroll animations from hurting?**
`useScrollProgress` reads a single rAF-throttled value; nothing animates from React state per
frame. `usePrefersReducedMotion` short-circuits the whole path for users who ask for it.

**23. Why `translateY` instead of `clip-path` for reveals?**
`clip-path` changed the element's rects in a way that broke `IntersectionObserver`
measurements — the reveal never fired reliably. Animating `transform` on a wrapper is
compositor-friendly and observable.

**24. How would you cut the bundle?**
The 1.6 MB main chunk is mostly three.js and the landing scenes. Dynamic `import()` for the 3D
views behind the view switch, and for the landing sections below the fold.

**25. How do you keep the audio feature from being a nuisance?**
Opt-in only, `AudioContext` created on click and closed on stop, and per-section mixes with a
crossfade so scrolling does not create a jarring cut. Verified by instrumentation: 0 contexts
before the click, 1 running after, closed on stop.

## Accessibility and design

**26. What does the theme system give you?**
Semantic tokens (`--line`, `--ink`, `--plate`) instead of literal colours, so a chart plate and
a panel share one surface and dark/light comes from the token, not from per-component logic.

**27. Why SVG for the landing imagery?**
It recolours with the theme, stays sharp at any zoom, and costs no network request for
bitmaps. The survey/chart metaphor is line work, which is what SVG is for.

**28. What's the accessible name for a canvas node?**
Service name + type + deployment status, e.g. "api, backend, healthy". A node that is just
"api" hides the state that matters most.

**29. How do you test frontend behaviour here?**
`tsc -b`, `oxlint`, `vite build`, plus headless-browser DOM audits when doing UI work. No
component tests — the honest gap, and the one to name first.

**30. What would you test first if you added a test suite?**
Canvas interactions: create node → link → the env var appears; agent interrupt → approve →
the canvas refetches. Those are the paths where a regression costs the user real work.
