// The agent dock: a side panel on the canvas where you ask for a change and
// approve it.
//
// Deliberately not a chat widget. The agent's useful output is a *plan* — a list
// of canvas operations — so the panel renders two kinds of turn: prose (what it
// read, what it concluded) and a proposal card that reads like a diff and ends
// with Accept or Decline. Nothing on this panel mutates the graph; the mutations
// happen server-side only after Accept, and the canvas is then reloaded from the
// API so what you see is what was written.
import { useCallback, useEffect, useRef, useState } from 'react'
import { Spinner } from '../components/ui'
import AgentDeployments from '../components/AgentDeployments'
import { streamAgent, type PlanProposal } from '../lib/agentStream'
import type { AgentDeployment } from '../lib/types'
import { api } from '../api'

interface Turn {
  id: number
  role: 'you' | 'agent'
  text: string
}

const cls = {
  panel: 'pointer-events-auto flex w-[min(400px,calc(100vw-2rem))] flex-col overflow-hidden rounded-xl border border-line bg-surface shadow-lg',
  head: 'flex items-center gap-2 border-b border-line px-3.5 py-2.5',
  body: 'min-h-0 flex-1 space-y-3 overflow-y-auto px-3.5 py-3',
  you: 'ml-auto max-w-[85%] whitespace-pre-wrap rounded-lg rounded-br-sm bg-brand-fg px-2.5 py-1.5 text-[12.5px] text-brand',
  agent: 'max-w-full whitespace-pre-wrap text-[12.5px] leading-relaxed text-ink',
  meta: 'font-mono text-[10px] uppercase tracking-[0.16em] text-muted',
}

export default function AgentDock({
  projectId,
  onApplied,
}: {
  projectId: string
  /** Called after an approved plan runs, so the canvas reloads from the API. */
  onApplied?: () => void | Promise<void>
}) {
  const [open, setOpen] = useState(false)
  const [turns, setTurns] = useState<Turn[]>([])
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [draft, setDraft] = useState('')
  const [plan, setPlan] = useState<PlanProposal | null>(null)
  const [deploymentProgress, setDeploymentProgress] = useState('')
  const [tracked, setTracked] = useState<Record<string, AgentDeployment>>({})
  const [note, setNote] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [unavailable, setUnavailable] = useState(false)

  const threadId = useRef<string | null>(null)
  const abort = useRef<AbortController | null>(null)
  const scroll = useRef<HTMLDivElement | null>(null)
  const nextId = useRef(0)
  // The streamed answer lives here as well as in state. Folding the draft into
  // the transcript used to call setTurns from inside setDraft's updater, and
  // React invokes updaters twice to surface impurity — so every reply appeared
  // twice in the panel. Reading a ref keeps the update sequence pure.
  const draftRef = useRef('')

  // Abort an in-flight turn when the panel unmounts, or the browser keeps the
  // connection open long after the user navigated away.
  useEffect(() => () => abort.current?.abort(), [])

  useEffect(() => {
    scroll.current?.scrollTo({ top: scroll.current.scrollHeight })
  }, [turns, draft, plan])

  const handlers = useCallback((onFinish?: () => void) => {
    const pushHistory = (entry: Omit<Turn, 'id'>) => {
      const id = nextId.current++
      setTurns((t) => [...t, { id, ...entry }])
    }
    const pushTurn = (text: string) => pushHistory({ role: 'agent', text })
    const clearDraft = () => {
      draftRef.current = ''
      setDraft('')
    }

    return {
      onToken: (text: string) => {
        draftRef.current += text
        setDraft(draftRef.current)
      },
      onOutcome: pushTurn,
      onHistory: pushHistory,
      onDeployment: (deployment: AgentDeployment & { followup?: boolean }) => {
        setDeploymentProgress(`${deployment.name} · ${deployment.status.replaceAll('_', ' ')}`)
        if (deployment.followup) setTracked((current) => ({ ...current, [deployment.deploymentId]: deployment }))
      },
      onInterrupt: (p: PlanProposal) => {
        // The plan replaces whatever was streamed; keeping the draft would leave
        // the preamble above the approval card for a turn that never finished.
        clearDraft()
        setPlan(p)
      },
      onDone: () => {
        const text = draftRef.current.trim()
        clearDraft()
        if (text) pushTurn(text)
        onFinish?.()
      },
      onError: (e: { code: string; message: string }) => {
        if (e.code === 'AGENT_NOT_CONFIGURED') setUnavailable(true)
        setError(e.message)
        clearDraft()
      },
    }
  }, [])

  const run = useCallback(async (work: (signal: AbortSignal) => Promise<void>) => {
    setBusy(true)
    setDeploymentProgress('')
    setError(null)
    abort.current = new AbortController()
    try { await work(abort.current.signal) } finally { setBusy(false) }
  }, [])

  const send = useCallback(async () => {
    const text = input.trim()
    if (!text || busy) return
    setInput('')
    setTurns((t) => [...t, { id: nextId.current++, role: 'you', text }])

    await run(async (signal) => {
      // A thread is created lazily on the first message: an open dock with no
      // question should not leave a row in the database.
      if (!threadId.current) {
        try {
          const created = await api.agentThread(projectId)
          threadId.current = created.threadId
        } catch (e) {
          setError(e instanceof Error ? e.message : 'Could not start a thread.')
          return
        }
      }
      await streamAgent(
        `/api/v1/agent/threads/${threadId.current}/message`,
        { text },
        handlers(),
        signal,
      )
    })
  }, [input, busy, projectId, run, handlers])

  const decide = useCallback(async (approved: boolean) => {
    if (!threadId.current || !plan || busy) return

    await run(async (signal) => {
      await streamAgent(
        `/api/v1/agent/threads/${threadId.current}/resume`,
        { planId: plan.id, approved, note: note.trim() || undefined },
        {
          onMeta: () => {
            setPlan(null)
            setNote('')
          },
          ...handlers(() => {
            if (approved) void onApplied?.()
          }),
        },
        signal,
      )
    })
  }, [busy, note, plan, run, handlers, onApplied])

  if (!open) {
    return (
      <div className="pointer-events-none absolute right-3 top-3 z-10">
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="pointer-events-auto inline-flex items-center gap-1.5 rounded-full border border-line bg-surface px-3 py-1.5 text-[11.5px] font-medium text-ink shadow-sm transition hover:border-line-strong"
        >
          <span aria-hidden className="size-1.5 rounded-full bg-accent" />
          Agent
        </button>
      </div>
    )
  }

  return (
    <div className="pointer-events-none absolute right-3 top-3 z-10 flex max-h-[calc(100%-1.5rem)] flex-col">
      <div className={`${cls.panel} max-h-[inherit]`}>
        <div className={cls.head}>
          <span aria-hidden className="size-1.5 rounded-full bg-accent" />
          <span className="font-display text-[12.5px] font-semibold tracking-tight text-ink">Agent</span>
          <span className={cls.meta}>· proposes, you approve</span>
          <button
            type="button"
            onClick={() => setOpen(false)}
            className="ml-auto rounded px-1.5 text-[11px] text-muted transition hover:text-ink"
            aria-label="Close agent panel"
          >
            ✕
          </button>
        </div>

        <div ref={scroll} className={cls.body}>
          {turns.length === 0 && !draft && (
            <p className="text-[12px] leading-relaxed text-muted">
              Ask for a change. Nothing is created until you accept the plan.
            </p>
          )}
          {turns.map((t) => (
            <div key={t.id} className={t.role === 'you' ? cls.you : cls.agent}>{t.text}</div>
          ))}
          {draft && <div className={cls.agent}>{draft}</div>}
          {busy && !draft && (
            <div className="inline-flex items-center gap-2 text-[11.5px] text-muted">
              <Spinner className="size-3" /> {deploymentProgress || 'working'}
            </div>
          )}
          <AgentDeployments deployments={tracked} />

          {plan && (
            <div className="rounded-lg border border-accent/40 bg-accent/5 p-2.5">
              <p className={cls.meta}>Proposed plan</p>
              <p className="mt-1 text-[12.5px] font-medium leading-snug text-ink">{plan.summary}</p>
              <ul className="mt-2 space-y-1">
                {plan.lines.map((line, i) => (
                  <li key={i} className="flex gap-1.5 font-mono text-[11px] leading-relaxed text-muted">
                    <span aria-hidden className="text-accent">▸</span>
                    <span>{line}</span>
                  </li>
                ))}
              </ul>
              {plan.needsAttention && (
                <p className="mt-2 text-[11px] text-muted">Deployments in this plan start builds immediately.</p>
              )}
              <input
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="Optional note if you decline"
                className="mt-2 w-full rounded border border-line bg-surface px-2 py-1 text-[11.5px] text-ink outline-none placeholder:text-faint focus:border-accent"
              />
              <div className="mt-2 flex gap-1.5">
                <button
                  type="button"
                  onClick={() => void decide(true)}
                  disabled={busy}
                  className="rounded-md bg-brand-fg px-2.5 py-1 text-[11.5px] font-medium text-brand transition hover:opacity-90 disabled:opacity-50"
                >
                  Accept
                </button>
                <button
                  type="button"
                  onClick={() => void decide(false)}
                  disabled={busy}
                  className="rounded-md border border-line px-2.5 py-1 text-[11.5px] text-muted transition hover:text-ink disabled:opacity-50"
                >
                  Decline
                </button>
              </div>
            </div>
          )}

          {error && (
            <p className="rounded border border-line bg-page px-2 py-1.5 text-[11.5px] text-muted">
              {unavailable ? 'The agent is not configured on this server.' : error}
            </p>
          )}
        </div>

        <form
          onSubmit={(e) => { e.preventDefault(); void send() }}
          className="flex items-center gap-1.5 border-t border-line px-2.5 py-2"
        >
          <input
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder={plan ? 'Answer the plan above first' : 'Wire a Postgres to my frontend…'}
            disabled={busy || unavailable || !!plan}
            className="min-w-0 flex-1 rounded border border-line bg-surface px-2 py-1.5 text-[12px] text-ink outline-none placeholder:text-faint focus:border-accent disabled:opacity-60"
          />
          <button
            type="submit"
            disabled={busy || unavailable || !!plan || !input.trim()}
            className="rounded-md bg-brand-fg px-2.5 py-1.5 text-[11.5px] font-medium text-brand transition hover:opacity-90 disabled:opacity-40"
          >
            Send
          </button>
        </form>
      </div>
    </div>
  )
}
