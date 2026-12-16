// Minimal SSE reader for the agent streams.
//
// `EventSource` cannot POST and cannot be aborted, and the agent endpoints need
// both (a message body, and a cancel when the user closes the dock), so this
// reads the response body directly. The event vocabulary matches
// `mern_backend/src/modules/agent/routes.js` exactly.
import { backendUrl, CREDENTIALS } from './backend'
import type { AgentDeployment } from './types'

export type AgentEventName =
  | 'meta' | 'token' | 'history' | 'outcome' | 'node' | 'tool' | 'interrupt' | 'deployment' | 'done' | 'error'

export interface PlanProposal {
  type: 'plan_approval'
  id: string
  summary: string
  lines: string[]
  ops: unknown[]
  needsAttention: boolean
}

export interface AgentHandlers {
  /** `projectId` is null on a global thread that has not been bound to one yet. */
  onMeta?: (e: { threadId: string; projectId: string | null }) => void
  onToken?: (text: string) => void
  onOutcome?: (text: string) => void
  onHistory?: (entry: { role: 'you' | 'agent'; text: string }) => void
  onNode?: (name: string) => void
  onTool?: (e: { name: string; status: string }) => void
  onInterrupt?: (plan: PlanProposal) => void
  onDeployment?: (deployment: AgentDeployment & { followup?: boolean }) => void
  onDone?: () => void
  onError?: (e: { code: string; message: string }) => void
}

/**
 * Stream one agent turn.
 *
 * Resolves when the stream ends. The caller owns the AbortController; aborting it
 * closes the connection, which the server treats as "stop streaming" rather than
 * as an error worth logging.
 */
export async function streamAgent(
  path: string,
  body: unknown,
  handlers: AgentHandlers,
  signal?: AbortSignal,
): Promise<void> {
  let res: Response
  try {
    res = await fetch(backendUrl(path), {
      method: 'POST',
      credentials: CREDENTIALS,
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify(body),
      signal,
    })
  } catch (err) {
    if ((err as Error)?.name === 'AbortError') return
    handlers.onError?.({ code: 'NETWORK', message: 'Could not reach the agent.' })
    return
  }

  // Errors before the stream opens arrive as JSON, not SSE — so the status check
  // has to happen before any stream parsing or a 501 looks like a silent hang.
  if (!res.ok || !res.body) {
    let payload: { error?: { code?: string; message?: string } } | null = null
    try { payload = await res.json() } catch { /* non-JSON error body */ }
    handlers.onError?.({
      code: payload?.error?.code ?? `HTTP_${res.status}`,
      message: payload?.error?.message ?? 'The agent request failed.',
    })
    return
  }

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let finished = false
  const streamHandlers: AgentHandlers = {
    ...handlers,
    onDone: () => { finished = true; handlers.onDone?.() },
    onError: (error) => { finished = true; handlers.onError?.(error) },
  }

  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })

      // Frames are separated by a blank line; a trailing partial frame stays in
      // the buffer until the next read completes it.
      let sep: number
      while ((sep = buffer.indexOf('\n\n')) !== -1) {
        const frame = buffer.slice(0, sep)
        buffer = buffer.slice(sep + 2)
        dispatch(frame, streamHandlers)
      }
    }
    if (!finished && !signal?.aborted) {
      handlers.onError?.({ code: 'STREAM', message: 'The connection closed before the agent finished. Reopen the thread for the latest state.' })
    }
  } catch (err) {
    if ((err as Error)?.name !== 'AbortError') {
      handlers.onError?.({ code: 'STREAM', message: 'The connection dropped mid-turn.' })
    }
  } finally {
    reader.cancel().catch(() => {})
  }
}

function dispatch(frame: string, handlers: AgentHandlers) {
  let event = 'message'
  const data: string[] = []
  for (const line of frame.split('\n')) {
    if (line.startsWith(':')) continue           // keep-alive comment
    if (line.startsWith('event:')) event = line.slice(6).trim()
    else if (line.startsWith('data:')) data.push(line.slice(5).trim())
  }
  if (data.length === 0) return
  let parsed: unknown
  try { parsed = JSON.parse(data.join('\n')) } catch { return }

  switch (event) {
    case 'meta': return handlers.onMeta?.(parsed as never)
    case 'token': return handlers.onToken?.((parsed as { text: string }).text)
    case 'outcome': return handlers.onOutcome?.((parsed as { text: string }).text)
    case 'history': return handlers.onHistory?.(parsed as never)
    case 'node': return handlers.onNode?.((parsed as { name: string }).name)
    case 'tool': return handlers.onTool?.(parsed as never)
    case 'interrupt': return handlers.onInterrupt?.(parsed as PlanProposal)
    case 'deployment': return handlers.onDeployment?.(parsed as never)
    case 'done': return handlers.onDone?.()
    case 'error': return handlers.onError?.(parsed as never)
    default: return
  }
}
