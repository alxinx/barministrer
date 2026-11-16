// Indicador de operaciones offline encoladas pendientes de sincronizar.
// Solo aparece cuando el agente está activo (GET /api/agent/status responde)
// y hay mutaciones esperando. En modo cloud directo (sin agente) no se muestra.
import { useEffect, useState } from 'react'
import { Icon } from './Icons'

const BASE = import.meta.env.VITE_API_URL || ''

// Contra la nube (sin agente) /api/agent/status pide token de agente y
// responde 401/404: eso significa "no hay agente aqui", no un error. En ese
// caso se deja de preguntar para siempre, en vez de llenar la consola de
// 401 cada 30 segundos.
const SIN_AGENTE = 'sin-agente'

async function fetchStatus() {
  try {
    const res = await fetch(`${BASE}/api/agent/status`, { signal: AbortSignal.timeout(3000) })
    if (res.status === 401 || res.status === 404) return SIN_AGENTE
    if (!res.ok) return null
    return await res.json()
  } catch {
    return null
  }
}

export default function SyncBadge() {
  const [status, setStatus] = useState(null)

  useEffect(() => {
    let id = null
    let vigente = true
    async function revisar() {
      const r = await fetchStatus()
      if (!vigente) return
      if (r === SIN_AGENTE) {
        clearInterval(id)
        setStatus(null)
        return
      }
      setStatus(r)
    }
    revisar()
    id = setInterval(revisar, 30_000)
    return () => {
      vigente = false
      clearInterval(id)
    }
  }, [])

  if (!status) return null

  if (!status.online) {
    return (
      <span
        title="El agente no tiene conexión con la nube"
        className="inline-flex items-center gap-1 text-xs font-medium text-ocupada bg-ocupada/10 border border-ocupada/30 rounded-full px-2 py-0.5"
      >
        <Icon.wifiOff width={12} height={12} />
        Sin conexión
      </span>
    )
  }

  if (status.pendingSync > 0) {
    return (
      <span
        title={`${status.pendingSync} operación(es) guardada(s) offline. Se enviarán automáticamente.`}
        className="inline-flex items-center gap-1 text-xs font-medium text-amberText bg-amber/10 border border-amber/30 rounded-full px-2 py-0.5"
      >
        <Icon.cloudSync width={12} height={12} />
        {status.pendingSync} pendiente{status.pendingSync !== 1 ? 's' : ''}
      </span>
    )
  }

  return null
}
