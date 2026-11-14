// El turno abierto lo necesitan Nueva venta (para saber si puede vender),
// Caja (para mostrarlo y cerrarlo) y Compras (pagar desde caja). Es un
// estado compartido, pero NUNCA un cache: trae ventas, devoluciones y
// egresos, asi que se vuelve a pedir al servidor cada vez que algo lo mueve
// (aviso 'turno:actualizado'), al reconectar el socket y al volver a la
// pestaña, y cada pantalla que lo muestra llama reload() al montarse. Antes
// era un solo fetch por sesion: una devolucion hecha desde Nueva venta no
// aparecia en el resumen de /caja hasta refrescar la pagina.
import { createContext, useCallback, useContext, useEffect, useState } from 'react'
import { api } from '../lib/api'
import { useAuth } from './AuthContext'
import { useRecargaEnVivo, AREAS_DINERO } from '../hooks/useRecargaEnVivo'

const ShiftContext = createContext(null)

export function ShiftProvider({ children }) {
  const { session } = useAuth()
  const [shift, setShift] = useState(undefined) // undefined = cargando, null = sin turno abierto

  const reload = useCallback(() => {
    if (!session) return Promise.resolve()
    return api('/shifts/current').then(setShift)
  }, [session])

  useEffect(() => {
    if (session) reload()
    else setShift(undefined)
  }, [session, reload])

  useRecargaEnVivo(reload, { areas: AREAS_DINERO, eventos: ['turno:actualizado'], activo: Boolean(session) })

  return <ShiftContext.Provider value={{ shift, setShift, reload }}>{children}</ShiftContext.Provider>
}

export const useShift = () => useContext(ShiftContext)
