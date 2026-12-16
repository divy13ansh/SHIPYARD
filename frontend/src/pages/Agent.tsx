import { useCallback, useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../api'
import { TopBar } from '../components/TopBar'
import { Spinner } from '../components/ui'
import AgentDeployments from '../components/AgentDeployments'
import { PlusIcon, TrashIcon } from '../components/icons'
import { errMessage, type AgentDeployment, type AgentThread, type User } from '../lib/types'
import { streamAgent, type PlanProposal } from '../lib/agentStream'

/**
 * `/agent` — the global agent. A chat box that can create a project from a
 * repository, or inspect and fix an existing one.
 *
 * This is the same harness the canvas dock uses (`canvas/AgentDock.tsx`), with
 * one difference that drives the whole page: a thread here starts with **no
 * project**. That is what lets the first message be "ship github.com/me/shop"
 * — the plan creates the project, and the thread binds to it on approval.
 *
 * Three things are deliberate:
 *
 *  1. **History is server-side.** There is no messages table; the transcript is
 *     reconstructed from the LangGraph checkpoint by `GET …/messages`. So a
 *     reload, or opening a thread from the sidebar, shows the real conversation
 *     rather than an empty box — including a plan it was left paused on.
 *  2. **Nothing here mutates.** Every change goes through the approval card, and
 *     the card is rendered from the server's own description of the plan. The
 *     page cannot apply an op on its own.
 *  3. **A turn is abortable.** Navigating away or switching threads mid-stream
 *     aborts the fetch; the server treats a closed connection as "stop", not as
 *     an error.
 */

interface Turn {
  id: number
  role: 'you' | 'agent'
  text: string
}

const EXAMPLES = [
  'Ship github.com/me/shop — create a project and deploy the web app to Vercel.',
  'My api service failed its last deploy. Read the logs and tell me what broke.',
  'In project shop, add a Postgres node and wire it to the api.',
  'Which of my projects have a backend that has never deployed?',
]

/** Relative time, because an absolute timestamp in a chat list is noise. */
function ago(iso: string | null): string {
  if (!iso) return ''
  const ms = Date.now() - new Date(iso).getTime()
  if (!Number.isFinite(ms) || ms < 0) return ''
  const mins = Math.floor(ms / 60_000)
  if (mins < 1) return 'now'
  if (mins < 60) return `${mins}m`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours}h`
  return `${Math.floor(hours / 24)}d`
}

export default function Agent({ user, onLogout }: { user: User; onLogout: () => void }) {
  const [threads, setThreads] = useState<AgentThread[]>([])
  const [activeId, setActiveId] = useState<string | null>(null)
  const [activeProject, setActiveProject] = useState<{ id: string; name: string | null } | null>(null)

  const [turns, setTurns] = useState<Turn[]>([])
  const [input, setInput] = useState('')
  const [draft, setDraft] = useState('')
  const [plan, setPlan] = useState<PlanProposal | null>(null)
  const [deploymentProgress, setDeploymentProgress] = useState('')
  const [tracked, setTracked] = useState<Record<string, AgentDeployment>>({})
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [loadingThread, setLoadingThread] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [unavailable, setUnavailable] = useState(false)
  const [tools, setTools] = useState<string[]>([])

  const abort = useRef<AbortController | null>(null)
  const scroll = useRef<HTMLDivElement | null>(null)
  const nextId = useRef(0)
  // The streamed answer lives here as well as in state. Folding the draft into
  // the transcript from inside setDraft's updater called setTurns during an
  // update, and React invokes updaters twice to surface impurity — so every
  // reply appeared twice. Reading a ref keeps the update sequence pure.
  const draftRef = useRef('')
  const threadLoad = useRef(0)

  useEffect(() => () => abort.current?.abort(), [])
  useEffect(() => {
    scroll.current?.scrollTo({ top: scroll.current.scrollHeight, behavior: 'smooth' })
  }, [turns, draft, plan])

  const loadThreads = useCallback(async () => {
    try {
      const r = await api.agentThreads()
      setThreads(r.threads ?? [])
    } catch {
      // A failed list is not worth blocking the composer over — you can still
      // start a new conversation.
      setThreads([])
    }
  }, [])

  useEffect(() => { void loadThreads() }, [loadThreads])

  /* ------------------------------------------------------------ stream glue */

  const handlers = useCallback((onFinish?: () => void) => {
    const pushHistory = (entry: Omit<Turn, 'id'>) => {
      const id = nextId.current++
      setTurns((t) => [...t, { id, ...entry }])
    }
    const pushTurn = (text: string) => pushHistory({ role: 'agent', text })
    const clearDraft = () => { draftRef.current = ''; setDraft('') }

    return {
      onToken: (text: string) => {
        draftRef.current += text
        setDraft(draftRef.current)
      },
      onOutcome: pushTurn,
      onHistory: pushHistory,
      // Tool calls are shown as a transient line rather than a transcript entry:
      // "· list_services" is useful while you wait and clutter afterwards.
      onTool: (e: { name: string }) => setTools((t) => (t.includes(e.name) ? t : [...t, e.name])),
      onDeployment: (deployment: AgentDeployment & { followup?: boolean }) => {
        setDeploymentProgress(`${deployment.name} · ${deployment.status.replaceAll('_', ' ')}`)
        if (deployment.followup) setTracked((current) => ({ ...current, [deployment.deploymentId]: deployment }))
      },
      onInterrupt: (p: PlanProposal) => {
        // The plan replaces whatever was streamed; keeping the draft would leave
        // a half-sentence preamble above the approval card.
        clearDraft()
        setPlan(p)
      },
      onDone: () => {
        const text = draftRef.current.trim()
        clearDraft()
        setTools([])
        if (text) pushTurn(text)
        onFinish?.()
      },
      onError: (e: { code: string; message: string }) => {
        if (e.code === 'AGENT_NOT_CONFIGURED') setUnavailable(true)
        setError(e.message)
        clearDraft()
        setTools([])
      },
    }
  }, [])

  const run = useCallback(async (work: (signal: AbortSignal) => Promise<void>) => {
    setBusy(true)
    setDeploymentProgress('')
    setError(null)
    const controller = new AbortController()
    abort.current = controller
    try { await work(controller.signal) } finally {
      if (abort.current === controller) setBusy(false)
    }
  }, [])

  /* ----------------------------------------------------------- thread moves */

  const newChat = useCallback(() => {
    threadLoad.current++
    abort.current?.abort()
    abort.current = null
    setBusy(false)
    setLoadingThread(false)
    setActiveId(null)
    setTracked({})
    setActiveProject(null)
    setTurns([])
    setPlan(null)
    setNote('')
    setDraft('')
    draftRef.current = ''
    setError(null)
    setTools([])
  }, [])

  const openThread = useCallback(async (threadId: string) => {
    const loadId = ++threadLoad.current
    abort.current?.abort()
    abort.current = null
    setBusy(false)
    setActiveId(threadId)
    setTracked({})
    setPlan(null)
    setNote('')
    setDraft('')
    draftRef.current = ''
    setError(null)
    setTools([])
    setLoadingThread(true)
    try {
      const state = await api.agentMessages(threadId)
      if (loadId !== threadLoad.current) return
      setTurns(state.messages.map((m) => ({ id: nextId.current++, role: m.role, text: m.text })))
      setTracked(Object.fromEntries((state.pendingDeployments ?? []).map((deployment) => [deployment.deploymentId, deployment])))
      // A thread left mid-approval reopens on its card, so it can still be
      // accepted — otherwise the conversation dead-ends on a proposal.
      if (state.pending) setPlan(state.pending as PlanProposal)
      const row = threads.find((t) => t.threadId === threadId)
      setActiveProject(state.projectId ? { id: state.projectId, name: row?.projectName ?? null } : null)
    } catch (e) {
      if (loadId !== threadLoad.current) return
      setTurns([])
      setError(errMessage(e, 'Could not load that conversation'))
    } finally {
      if (loadId === threadLoad.current) setLoadingThread(false)
    }
  }, [threads])

  const removeThread = useCallback(async (threadId: string) => {
    if (!window.confirm('Delete this conversation? Nothing it already created is removed.')) return
    try {
      await api.deleteAgentThread(threadId)
      if (threadId === activeId) newChat()
      await loadThreads()
    } catch (e) {
      setError(errMessage(e, 'Could not delete that conversation'))
    }
  }, [activeId, newChat, loadThreads])

  /* ------------------------------------------------------------------ turns */

  const send = useCallback(async () => {
    const text = input.trim()
    if (!text || busy) return
    setInput('')
    setTurns((t) => [...t, { id: nextId.current++, role: 'you', text }])

    await run(async (signal) => {
      let threadId = activeId
      // Created lazily on the first message: an open page with no question
      // should not leave a row in the database. No projectId — that is what
      // makes it global.
      if (!threadId) {
        try {
          const created = await api.agentThread()
          threadId = created.threadId
          setActiveId(threadId)
        } catch (e) {
          setError(errMessage(e, 'Could not start a conversation'))
          return
        }
      }
      await streamAgent(
        `/api/v1/agent/threads/${threadId}/message`,
        { text },
        handlers(() => { void loadThreads() }),
        signal,
      )
    })
  }, [input, busy, activeId, run, handlers, loadThreads])

  const decide = useCallback(async (approved: boolean) => {
    if (!activeId || !plan || busy) return

    await run(async (signal) => {
      await streamAgent(
        `/api/v1/agent/threads/${activeId}/resume`,
        { planId: plan.id, approved, note: note.trim() || undefined },
        {
          onMeta: () => {
            setPlan(null)
            setNote('')
          },
          ...handlers(async () => {
            await loadThreads()
            if (signal.aborted) return
            try {
              const state = await api.agentMessages(activeId)
              if (!signal.aborted && state.projectId) setActiveProject((p) => p ?? { id: state.projectId!, name: null })
            } catch { /* the transcript is already on screen */ }
          }),
        },
        signal,
      )
    })
  }, [activeId, busy, note, plan, run, handlers, loadThreads])

  const composerDisabled = busy || unavailable || !!plan

  return (
    <div className="flex h-dvh flex-col bg-page">
      <TopBar user={user} onLogout={onLogout}>
        <span className="shrink-0 text-line-strong">/</span>
        <span className="text-sm font-medium text-ink">Agent</span>
        {activeProject && (
          <Link
            to={`/projects/${activeProject.id}`}
            className="ml-1 shrink-0 rounded-md border border-line bg-surface px-2 py-0.5 font-mono text-[10.5px] text-muted transition hover:text-ink"
            title="Open this conversation's project on the canvas"
          >
            {activeProject.name ?? activeProject.id}
          </Link>
        )}
      </TopBar>

      <div className="flex min-h-0 flex-1">
        {/* ------------------------------------------------------- sidebar */}
        <aside className="hidden w-60 shrink-0 flex-col border-r border-line bg-sunken md:flex">
          <div className="p-2.5">
            <button
              type="button"
              onClick={newChat}
              className="flex w-full items-center gap-2 rounded-lg border border-line bg-surface px-2.5 py-2 text-[12.5px] font-medium text-ink transition hover:border-line-strong"
            >
              <PlusIcon size={14} /> New chat
            </button>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto px-2.5 pb-2.5">
            {threads.length === 0 ? (
              <p className="px-1 py-2 text-[11.5px] leading-relaxed text-faint">
                No conversations yet.
              </p>
            ) : (
              <ul className="space-y-0.5">
                {threads.map((t) => (
                  <li key={t.threadId} className="group relative">
                    <button
                      type="button"
                      onClick={() => void openThread(t.threadId)}
                      className={`w-full rounded-lg px-2.5 py-2 pr-7 text-left transition ${
                        t.threadId === activeId ? 'bg-raised' : 'hover:bg-raised/60'
                      }`}
                    >
                      <span className="block truncate text-[12.5px] text-ink">
                        {t.title || 'Untitled'}
                      </span>
                      <span className="mt-0.5 flex items-center gap-1.5 font-mono text-[10px] text-faint">
                        <span className="truncate">{t.projectName ?? 'No project'}</span>
                        {ago(t.updatedAt) && <span aria-hidden>·</span>}
                        <span>{ago(t.updatedAt)}</span>
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void removeThread(t.threadId)}
                      aria-label="Delete conversation"
                      className="absolute right-1.5 top-2 rounded p-1 text-faint opacity-0 transition hover:text-danger focus-visible:opacity-100 group-hover:opacity-100"
                    >
                      <TrashIcon size={13} />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <p className="border-t border-line px-3 py-2.5 text-[10.5px] leading-relaxed text-faint">
            The agent proposes; you approve. Nothing is created or deployed until you accept a plan.
          </p>
        </aside>

        {/* -------------------------------------------------------- transcript */}
        <main className="flex min-w-0 flex-1 flex-col">
          <div ref={scroll} className="min-h-0 flex-1 overflow-y-auto">
            <div className="mx-auto w-full max-w-3xl px-5 py-6">
              {unavailable && (
                <div className="mb-5 rounded-xl border border-line bg-surface px-4 py-3">
                  <p className="text-[13px] font-medium text-ink">The agent is not configured on this server.</p>
                  <p className="mt-1 text-[12.5px] leading-relaxed text-muted">
                    Set <code className="font-mono">AZURE_OPENAI_ENDPOINT</code>,{' '}
                    <code className="font-mono">AZURE_OPENAI_DEPLOYMENT</code> and{' '}
                    <code className="font-mono">AZURE_OPENAI_API_KEY</code> in{' '}
                    <code className="font-mono">mern_backend/.env</code>, then restart the Control API.
                    Everything else on ShipYard keeps working without it.
                  </p>
                </div>
              )}

              {loadingThread ? (
                <div className="grid place-items-center py-16 text-faint"><Spinner className="size-5" /></div>
              ) : turns.length === 0 && !draft && !plan ? (
                <div className="py-10">
                  <h1 className="font-display text-[clamp(1.5rem,3vw,2rem)] font-semibold leading-tight tracking-[-0.03em] text-ink">
                    What should I ship?
                  </h1>
                  <p className="mt-2 max-w-[56ch] text-[13.5px] leading-relaxed text-muted">
                    Paste a repository and say where it should go. I can create the project, add the
                    services, wire them together and deploy — into your own provider accounts. I read
                    first, then show you a plan to approve.
                  </p>
                  <div className="mt-6 grid gap-2">
                    {EXAMPLES.map((ex) => (
                      <button
                        key={ex}
                        type="button"
                        onClick={() => setInput(ex)}
                        disabled={unavailable}
                        className="rounded-xl border border-line bg-surface px-3.5 py-2.5 text-left text-[12.5px] leading-relaxed text-muted transition hover:border-line-strong hover:text-ink disabled:opacity-50"
                      >
                        {ex}
                      </button>
                    ))}
                  </div>
                  <p className="mt-6 text-[11.5px] leading-relaxed text-faint">
                    Prefer your own tooling? The same operations are available over MCP — mint a token
                    from the landing page and point Claude Code or Cursor at it.
                  </p>
                </div>
              ) : (
                <div className="space-y-5">
                  {turns.map((t) => (
                    t.role === 'you' ? (
                      <div key={t.id} className="flex justify-end">
                        <p className="max-w-[80%] whitespace-pre-wrap rounded-2xl rounded-br-md bg-raised px-3.5 py-2 text-[13px] leading-relaxed text-ink">
                          {t.text}
                        </p>
                      </div>
                    ) : (
                      <p key={t.id} className="whitespace-pre-wrap text-[13.5px] leading-relaxed text-ink">
                        {t.text}
                      </p>
                    )
                  ))}

                  {draft && (
                    <p className="whitespace-pre-wrap text-[13.5px] leading-relaxed text-ink">{draft}</p>
                  )}

                  {busy && !draft && !plan && (
                    <div className="flex items-center gap-2 text-[12px] text-muted">
                      <Spinner className="size-3.5" />
                      {deploymentProgress || (tools.length > 0 ? `reading — ${tools.join(', ')}` : 'working')}
                    </div>
                  )}
                  <AgentDeployments deployments={tracked} />

                  {plan && (
                    <div className="rounded-xl border border-accent/40 bg-accent-soft/40 p-3.5">
                      <p className="font-mono text-[10px] uppercase tracking-[0.16em] text-muted">
                        Proposed plan — nothing applied yet
                      </p>
                      <p className="mt-1.5 text-[13px] font-medium leading-snug text-ink">{plan.summary}</p>
                      <ul className="mt-2.5 space-y-1">
                        {plan.lines.map((line, i) => (
                          <li key={i} className="flex gap-2 font-mono text-[11.5px] leading-relaxed text-muted">
                            <span aria-hidden className="text-accent">▸</span>
                            <span className="min-w-0">{line}</span>
                          </li>
                        ))}
                      </ul>
                      {plan.needsAttention && (
                        <p className="mt-2.5 text-[11.5px] leading-relaxed text-muted">
                          This plan starts a real build on a provider you own. It cannot be undone from here.
                        </p>
                      )}
                      <input
                        value={note}
                        onChange={(e) => setNote(e.target.value)}
                        placeholder="Optional note if you decline"
                        className="mt-2.5 w-full rounded-lg border border-line bg-surface px-2.5 py-1.5 text-[12px] text-ink outline-none placeholder:text-faint focus:border-accent"
                      />
                      <div className="mt-2.5 flex gap-2">
                        <button
                          type="button"
                          onClick={() => void decide(true)}
                          disabled={busy}
                          className="rounded-lg bg-accent px-3 py-1.5 text-[12px] font-medium text-accent-fg transition hover:bg-accent-hover disabled:opacity-50"
                        >
                          Accept &amp; apply
                        </button>
                        <button
                          type="button"
                          onClick={() => void decide(false)}
                          disabled={busy}
                          className="rounded-lg border border-line bg-surface px-3 py-1.5 text-[12px] text-muted transition hover:text-ink disabled:opacity-50"
                        >
                          Decline
                        </button>
                      </div>
                    </div>
                  )}

                  {error && !unavailable && (
                    <p className="rounded-lg border border-danger/30 bg-danger-soft px-3 py-2 text-[12px] leading-relaxed text-danger">
                      {error}
                    </p>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* ---------------------------------------------------------- composer */}
          <div className="border-t border-line bg-page">
            <form
              onSubmit={(e) => { e.preventDefault(); void send() }}
              className="mx-auto flex w-full max-w-3xl items-end gap-2 px-5 py-3.5"
            >
              <textarea
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  // Enter sends, Shift+Enter is a newline — the convention every
                  // chat box uses, and the reason this is a textarea at all.
                  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void send() }
                }}
                rows={1}
                placeholder={
                  plan ? 'Accept or decline the plan above first'
                    : unavailable ? 'The agent is not configured'
                      : 'Paste a repo and say where it should go…'
                }
                disabled={composerDisabled}
                className="max-h-40 min-h-[2.5rem] min-w-0 flex-1 resize-y rounded-xl border border-line bg-surface px-3 py-2 text-[13px] leading-relaxed text-ink outline-none transition placeholder:text-faint focus:border-accent disabled:opacity-60"
              />
              {busy ? (
                <button
                  type="button"
                  onClick={() => abort.current?.abort()}
                  className="shrink-0 rounded-xl border border-line bg-surface px-3.5 py-2 text-[12.5px] font-medium text-muted transition hover:text-ink"
                >
                  Stop
                </button>
              ) : (
                <button
                  type="submit"
                  disabled={composerDisabled || !input.trim()}
                  className="shrink-0 rounded-xl bg-accent px-3.5 py-2 text-[12.5px] font-medium text-accent-fg transition hover:bg-accent-hover disabled:opacity-40"
                >
                  Send
                </button>
              )}
            </form>
          </div>
        </main>
      </div>
    </div>
  )
}
