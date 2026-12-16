import { useEffect, useState } from 'react'
import { api } from '../api'
import type { AgentDeployment } from '../lib/types'

export default function AgentDeployments({
  deployments,
}: {
  deployments: Record<string, AgentDeployment>
}) {
  return Object.values(deployments).map((deployment) => (
    <DeploymentStatus key={deployment.deploymentId} deployment={deployment} />
  ))
}

function DeploymentStatus({ deployment }: { deployment: AgentDeployment }) {
  const [status, setStatus] = useState(deployment.status)
  const [error, setError] = useState('')
  const [url, setUrl] = useState('')
  const [terminal, setTerminal] = useState(false)
  const { deploymentId, name } = deployment

  useEffect(() => {
    if (terminal) return
    let active = true
    let timer: ReturnType<typeof setTimeout>

    async function check() {
      try {
        const { deployment: current } = await api.deployment(deploymentId)
        if (!active) return
        setStatus(current.status)
        setError(current.errorMessage || '')
        setUrl(current.status === 'healthy' && /^https?:\/\//i.test(current.url ?? '') ? current.url : '')
        if (current.isTerminal) {
          setTerminal(true)
          return
        }
      } catch (err) {
        if (!active) return
        setStatus('status unavailable')
        const response = err as { status?: number }
        if (response.status === 401 || response.status === 404) {
          setTerminal(true)
          return
        }
      }
      if (active) timer = setTimeout(check, 10_000)
    }
    void check()
    return () => { active = false; clearTimeout(timer) }
  }, [deploymentId, terminal])

  return (
    <div role="status" className="rounded-lg border border-line px-3 py-2 text-[12px] text-muted">
      <p>{name} · {status.replaceAll('_', ' ')}</p>
      {url && <a className="underline" href={url} target="_blank" rel="noreferrer">Open deployment</a>}
      {error && <p className="mt-1 break-words text-danger">{error}</p>}
    </div>
  )
}
