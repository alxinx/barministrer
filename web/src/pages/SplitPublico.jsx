import { useCallback, useEffect, useRef, useState } from 'react'
import { useParams } from 'react-router-dom'
import { io } from 'socket.io-client'
import { money } from '../lib/api'
import { BASE as SOCKET_BASE } from '../lib/socket'
import { Icon } from '../components/Icons'
import MiniaturaProducto from '../components/MiniaturaProducto'
import { textoFraccion } from '../lib/division'

// Vista publica del QR de division de cuenta: la abre un cliente de la mesa
// en su propio celular, sin login. Todo lo que muestra y cada accion pasa por
// /api/public/split/:token, que valida y filtra en el servidor -- esta
// pantalla no decide nada: no manda montos, solo "es mio" / "ya no".

const API_BASE = import.meta.env.VITE_API_URL || ''

function claveGuardada(token) {
  try {
    return localStorage.getItem(`split:${token.slice(0, 12)}`)
  } catch {
    return null
  }
}
function guardarClave(token, clave) {
  try {
    localStorage.setItem(`split:${token.slice(0, 12)}`, clave)
  } catch {
    // Sin almacenamiento (modo privado estricto): sigue funcionando mientras
    // la pestaña este abierta, con la clave en memoria.
  }
}

async function pedir(token, ruta, { method = 'GET', body, clave } = {}) {
  // Sin credenciales del personal: aunque este celular tenga sesion de caja
  // abierta, aqui nunca viaja ese token.
  const res = await fetch(`${API_BASE}/api/public/split/${token}${ruta}`, {
    method,
    cache: 'no-store',
    credentials: 'omit',
    headers: { 'Content-Type': 'application/json', ...(clave ? { 'X-Invitado': clave } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const err = new Error(data.error || 'No se pudo completar')
    err.status = res.status
    throw err
  }
  return data
}

export default function SplitPublico() {
  const { token } = useParams()
  const [vista, setVista] = useState(null)
  const [terminado, setTerminado] = useState(false)
  const [clave, setClave] = useState(() => claveGuardada(token))
  const [apodo, setApodo] = useState('')
  const [entrando, setEntrando] = useState(false)
  const [ocupado, setOcupado] = useState(null) // id del producto en curso
  const [error, setError] = useState('')
  const [avisado, setAvisado] = useState(false)
  const claveRef = useRef(clave)
  claveRef.current = clave

  const cargar = useCallback(async () => {
    try {
      const usada = claveRef.current
      // Se anota con que llave se pidio: solo esa respuesta puede decidir que
      // la llave ya no sirve (ver efecto de abajo).
      setVista({ ...(await pedir(token, '', { clave: usada })), _clave: usada })
    } catch (err) {
      if (err.status === 410) setTerminado(true)
      else setError(err.message)
    }
  }, [token])

  useEffect(() => {
    cargar()
  }, [cargar])

  // Una llave guardada que el servidor ya no reconoce (expulsado, otra
  // cuenta): se olvida y se vuelve a pedir el nombre.
  useEffect(() => {
    if (vista && clave && vista._clave === clave && !vista.yo) {
      setClave(null)
      try {
        localStorage.removeItem(`split:${token.slice(0, 12)}`)
      } catch {
        /* nada que limpiar */
      }
    }
  }, [vista, clave, token])

  // En vivo: el servidor solo avisa "algo cambio" y aqui se vuelve a pedir el
  // estado completo (filtrado) por REST.
  useEffect(() => {
    const socket = io(`${SOCKET_BASE}/split`, { auth: { token, clave }, transports: ['websocket', 'polling'] })
    const refrescar = () => cargar()
    socket.on('order_items_updated', refrescar)
    socket.on('connect', refrescar)
    socket.on('session_terminated', () => setTerminado(true))
    socket.on('connect_error', (err) => {
      if (err.message === 'terminado' || err.message === 'invalido') setTerminado(true)
    })
    const alVolver = () => document.visibilityState === 'visible' && cargar()
    document.addEventListener('visibilitychange', alVolver)
    return () => {
      socket.disconnect()
      document.removeEventListener('visibilitychange', alVolver)
    }
  }, [token, clave, cargar])

  async function entrar(e) {
    e.preventDefault()
    if (!apodo.trim()) return
    setEntrando(true)
    setError('')
    try {
      const r = await pedir(token, '/unirse', { method: 'POST', body: { apodo } })
      guardarClave(token, r.clave)
      claveRef.current = r.clave
      await cargar()
      setClave(r.clave)
    } catch (err) {
      if (err.status === 410) setTerminado(true)
      else setError(err.message)
    } finally {
      setEntrando(false)
    }
  }

  async function accion(ruta, item, modo) {
    setOcupado(item.id)
    setError('')
    try {
      setVista({ ...(await pedir(token, ruta, { method: 'POST', body: { orderItemId: item.id, modo }, clave })), _clave: clave })
    } catch (err) {
      if (err.status === 410) setTerminado(true)
      else {
        setError(err.message)
        cargar()
      }
    } finally {
      setOcupado(null)
    }
  }

  async function avisarCaja() {
    setError('')
    try {
      await pedir(token, '/pagar-en-caja', { method: 'POST', clave })
      setAvisado(true)
    } catch (err) {
      setError(err.message)
    }
  }

  if (terminado) {
    return (
      <Pantalla>
        <div className="min-h-dvh grid place-items-center px-6 text-center">
          <div className="space-y-3 max-w-xs">
            <span className="mx-auto w-14 h-14 rounded-2xl bg-raised grid place-items-center text-muted">
              <Icon.lock width={26} height={26} />
            </span>
            <h1 className="text-xl font-bold">Esta cuenta ya no está abierta</h1>
            <p className="text-sm text-muted">
              Se cerró en caja o el enlace venció. Si todavía falta pagar algo, pídele a tu mesero un QR nuevo.
            </p>
          </div>
        </div>
      </Pantalla>
    )
  }

  if (!vista) {
    return (
      <Pantalla>
        <div className="px-4 pt-6 space-y-3" aria-busy="true">
          <div className="h-5 w-32 rounded bg-raised animate-pulse" />
          <div className="h-12 w-24 rounded bg-raised animate-pulse" />
          {[0, 1, 2].map((i) => (
            <div key={i} className="h-16 rounded-2xl bg-surface animate-pulse" />
          ))}
        </div>
      </Pantalla>
    )
  }

  const yo = vista.yo
  const iguales = vista.modo === 'IGUALES'
  // En partes iguales nadie se carga productos: lo de cada uno es la parte
  // igual de quien todavia no ha pagado.
  const parteIgual = iguales ? vista.personas.find((p) => !p.pagado)?.total ?? 0 : 0
  const miTotal = iguales ? parteIgual : yo?.total ?? 0
  const sinDueno = vista.items.filter((i) => i.libre > 0)

  return (
    <Pantalla>
      <header className="px-4 pt-5 pb-4 border-b border-edge bg-canvas sticky top-0 z-10">
        <p className="text-sm text-muted truncate">{vista.bar}</p>
        <div className="flex items-end justify-between gap-3">
          <h1 className="font-extrabold text-amberText leading-none text-mesa">
            {vista.mesa ? vista.mesa : 'Mostrador'}
          </h1>
          <div className="text-right">
            <p className="text-xs text-muted">Total de la mesa</p>
            <p className="text-xl font-bold tabular-nums">{money(vista.total)}</p>
          </div>
        </div>
        {vista.pendiente > 0 && (
          <p className="mt-2 text-xs text-warningText">
            Faltan {money(vista.pendiente)} sin dueño
            {sinDueno.length ? ` · ${sinDueno.length} ${sinDueno.length === 1 ? 'producto' : 'productos'}` : ''}
          </p>
        )}
      </header>

      {!yo ? (
        <form onSubmit={entrar} className="px-4 py-5 space-y-3 border-b border-edge">
          <label htmlFor="apodo" className="block text-lg font-semibold">
            ¿Cómo te llamamos?
          </label>
          <p className="text-sm text-muted -mt-1">Después tocas lo que consumiste y pagas en caja.</p>
          <input
            id="apodo"
            className="field h-12 text-base"
            value={apodo}
            onChange={(e) => setApodo(e.target.value.slice(0, 20))}
            placeholder="Tu nombre o apodo"
            autoComplete="nickname"
            maxLength={20}
            autoFocus
          />
          <button type="submit" disabled={entrando || !apodo.trim()} className="btn-primary w-full h-12 text-base">
            {entrando ? 'Entrando…' : 'Entrar a la cuenta'}
          </button>
        </form>
      ) : null}

      {error && (
        <p role="alert" className="mx-4 mt-3 text-sm text-ocupada border border-ocupada/30 bg-ocupada/10 rounded-xl px-3 py-2.5">
          {error}
        </p>
      )}

      {vista.modo === 'IGUALES' && (
        <div className="mx-4 mt-3 rounded-2xl border border-amber/40 bg-amber/10 px-4 py-3">
          <p className="font-semibold">La cuenta se dividió en partes iguales</p>
          <p className="text-sm text-muted mt-0.5">
            {vista.personas.length} personas
            {vista.personas[0] ? ` · ${money(vista.personas.find((p) => !p.pagado)?.total ?? vista.personas[0].total)} cada una` : ''}. Paga tu
            parte en caja.
          </p>
        </div>
      )}

      <ul className={`px-4 pt-3 space-y-2 ${yo ? 'pb-40' : 'pb-10'}`}>
        {vista.items.map((item) => (
          <ItemPublico
            key={item.id}
            item={item}
            puedeTocar={Boolean(yo) && vista.modo !== 'IGUALES'}
            ocupado={ocupado === item.id}
            onTomar={() => accion('/reclamar', item, 'unidad')}
            onCompartir={() => accion('/reclamar', item, 'compartir')}
            onSoltar={() => accion('/soltar', item)}
          />
        ))}
      </ul>

      {yo && (
        <div className="fixed inset-x-0 bottom-0 z-20 border-t border-edge bg-surface px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          <div className="flex items-baseline justify-between gap-3">
            <p className="text-sm text-muted truncate">
              Lo de <span className="text-ink font-semibold">{yo.apodo}</span>
            </p>
            <p className="text-2xl font-extrabold tabular-nums text-amberText">{money(miTotal)}</p>
          </div>
          {!iguales && (yo.descuento > 0 || yo.propina > 0) && (
            <p className="text-xs text-muted text-right tabular-nums">
              {money(yo.subtotal)}
              {yo.descuento > 0 && ` − ${money(yo.descuento)} descuento`}
              {yo.propina > 0 && ` + ${money(yo.propina)} propina`}
            </p>
          )}
          {yo.pagado ? (
            <p className="mt-2 h-12 rounded-xl bg-libre/15 text-libre font-semibold grid place-items-center">
              Ya pagaste tu parte
            </p>
          ) : (
            <button
              type="button"
              onClick={avisarCaja}
              disabled={miTotal <= 0 || avisado}
              className="btn-primary w-full h-12 mt-2 text-base"
            >
              {avisado ? 'Le avisamos a caja' : 'Voy a pagar en caja'}
            </button>
          )}
        </div>
      )}
    </Pantalla>
  )
}

function Pantalla({ children }) {
  return <div className="min-h-dvh bg-canvas text-ink">{children}</div>
}

function ItemPublico({ item, puedeTocar, ocupado, onTomar, onCompartir, onSoltar }) {
  const mio = item.duenos.find((d) => d.tuyo)
  const pagado = item.duenos.length > 0 && item.duenos.every((d) => d.pagado)
  const otros = item.duenos.filter((d) => !d.tuyo)
  const libre = item.duenos.length === 0

  let accion = null
  if (puedeTocar && !pagado) {
    if (mio) {
      accion = (
        <button type="button" onClick={onSoltar} disabled={ocupado} className="btn-ghost h-11 px-3 text-sm">
          Soltar
        </button>
      )
    } else if (libre) {
      accion = (
        <button type="button" onClick={onTomar} disabled={ocupado} className="btn-primary h-11 px-4 text-sm">
          {ocupado ? '…' : 'Es mío'}
        </button>
      )
    } else if (item.cantidad === 1 && !otros.some((d) => d.pagado)) {
      accion = (
        <button type="button" onClick={onCompartir} disabled={ocupado} className="btn-ghost h-11 px-3 text-sm border-amber/50 text-amberText">
          Compartir
        </button>
      )
    }
  }

  return (
    <li
      className={`flex items-center gap-3 rounded-2xl border px-3.5 py-3 transition-colors ${
        mio ? 'border-amber bg-amber/10' : pagado ? 'border-edge/60 bg-surface opacity-60' : 'border-edge bg-surface'
      }`}
    >
      <MiniaturaProducto item={item} className="w-12 h-12" />
      <div className="min-w-0 flex-1">
        <p className="font-semibold leading-snug">
          {item.cantidad > 1 && <span className="tabular-nums">{item.cantidad} × </span>}
          {item.nombre}
          {item.presentacion ? <span className="text-muted font-normal"> · {item.presentacion}</span> : null}
        </p>
        <p className="text-sm text-muted mt-0.5">
          {libre ? (
            <span className="text-warningText">Sin dueño · {money(item.total)}</span>
          ) : (
            <>
              {item.duenos.map((d, i) => (
                <span key={i} className={d.tuyo ? 'text-amberText font-semibold' : ''}>
                  {i > 0 && ', '}
                  {d.tuyo ? 'Tú' : d.apodo}
                  {item.duenos.length > 1 && ` (${textoFraccion(d.fraccion)})`}
                  {d.pagado && ' · pagó'}
                </span>
              ))}
              <span className="tabular-nums"> · {money(item.total)}</span>
            </>
          )}
        </p>
        {item.cantidad > 1 && libre && puedeTocar && (
          <p className="text-xs text-muted mt-0.5">Tocar “Es mío” toma una unidad ({money(item.precio)})</p>
        )}
      </div>
      {mio && !pagado && (
        <span className="text-sm font-bold tabular-nums text-amberText shrink-0">{money(mio.monto)}</span>
      )}
      {accion && <div className="shrink-0">{accion}</div>}
    </li>
  )
}
