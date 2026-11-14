import { useCallback, useEffect, useState } from 'react'
import { api } from '../lib/api'
import { useRecargaEnVivo } from './useRecargaEnVivo'

// Resumen de cobranza (GET /customers/cobranza): por recaudar, cuantos deben
// y quienes estan en mora. Lo usan el numerito del menu y /clientes; siempre
// del servidor, y se vuelve a pedir con cada fiado o abono.
export function useCobranza(activo = true) {
  const [cobranza, setCobranza] = useState(null)

  const recargar = useCallback(() => {
    if (!activo) return Promise.resolve()
    return api('/customers/cobranza').then(setCobranza)
  }, [activo])

  useEffect(() => {
    recargar().catch(() => {})
  }, [recargar])

  useRecargaEnVivo(recargar, { areas: ['customers', 'orders'], activo })

  return { cobranza, recargar }
}
