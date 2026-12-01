import { useEffect, useState } from 'react'
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom'
import { api, money } from '../lib/api'
import { Icon } from '../components/Icons'
import RangoFechas from '../components/RangoFechas'
import HojaAnimada from '../components/HojaAnimada'
import { parseISOLocal } from '../lib/fechas'

const CLAVE_VISTA = 'licorplus:turnosVista'

/**
 * Todos los turnos cerrados, de 10 en 10 (GET /shifts/historial). La tarjeta
 * de /caja solo muestra los ultimos 7 y trae hasta aqui con "Ver todos".
 * Los filtros viven en la URL y no en estado local: al entrar al detalle de
 * un turno y volver con el boton atras, la pagina y los filtros siguen
 * donde estaban.
 */
export default function TurnosHistorial() {
  const navigate = useNavigate()
  const [params, setParams] = useSearchParams()
  const desde = params.get('desde') || ''
  const hasta = params.get('hasta') || ''
  const abrio = params.get('abrio') || ''
  const cerro = params.get('cerro') || ''
  const pagina = Number(params.get('pagina')) || 1

  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  const filtrosKey = `${desde}|${hasta}|${abrio}|${cerro}`
  const [vista, setVista] = useState(() => {
    try {
      return localStorage.getItem(CLAVE_VISTA) === 'grid' ? 'grid' : 'list'
    } catch {
      return 'list'
    }
  })

  useEffect(() => {
    let vigente = true
    const qs = new URLSearchParams({
      ...(desde && hasta && { desde, hasta }),
      ...(abrio && { abrio }),
      ...(cerro && { cerro }),
      pagina: String(pagina),
    })
    setError('')
    api(`/shifts/historial?${qs}`)
      // filtrosKey viaja con la respuesta: HojaAnimada debe comparar la
      // pagina y los filtros de lo que esta EN PANTALLA, no los de la URL,
      // que cambian antes de que lleguen los datos.
      .then((r) => vigente && setData({ ...r, filtrosKey }))
      .catch((e) => vigente && setError(e.message))
    // Si la respuesta de un filtro viejo llega despues de la del nuevo, no
    // debe pisarla.
    return () => {
      vigente = false
    }
  }, [desde, hasta, abrio, cerro, pagina, filtrosKey])

  // Cambiar un filtro siempre vuelve a la pagina 1: la 4 de un filtro
  // anterior puede no existir en el nuevo.
  function filtrar(cambios) {
    const siguiente = new URLSearchParams(params)
    for (const [k, v] of Object.entries(cambios)) {
      if (v) siguiente.set(k, v)
      else siguiente.delete(k)
    }
    if (!('pagina' in cambios)) siguiente.delete('pagina')
    setParams(siguiente)
  }

  function cambiarVista(nueva) {
    setVista(nueva)
    try {
      localStorage.setItem(CLAVE_VISTA, nueva)
    } catch {
      // Sin almacenamiento la vista igual cambia, solo no se recuerda.
    }
  }

  const hayFiltros = Boolean(desde || abrio || cerro)
  const rango = desde && hasta ? { from: parseISOLocal(desde), to: parseISOLocal(hasta) } : { from: new Date(), to: new Date() }
  const operadores = data?.operadores || []
  const location = useLocation()
  // El detalle vuelve aqui con su "atras" propio, no a /caja: ver TurnoDetalle.
  const verTurno = (id) => navigate(`/caja/turnos/${id}`, { state: { volverA: location.pathname + location.search } })

  return (
    <div className="p-5 md:p-7 max-w-[1200px] mx-auto space-y-5">
      <header className="flex items-start gap-3">
        <button
          type="button"
          onClick={() => navigate('/caja')}
          aria-label="Volver a caja"
          className="w-9 h-9 rounded-lg bg-raised border border-edge grid place-items-center text-muted hover:text-ink shrink-0 mt-0.5"
        >
          <Icon.chevronLeft width={18} height={18} />
        </button>
        <div>
          <h1 className="text-2xl font-bold">Turnos anteriores</h1>
          <p className="text-muted text-sm mt-1">
            {data ? `${data.total} turno${data.total === 1 ? '' : 's'} cerrado${data.total === 1 ? '' : 's'}` : 'Cargando…'}
            {hayFiltros && data ? ' con estos filtros' : ''}
          </p>
        </div>
      </header>

      <section className="card p-4 flex flex-wrap items-end gap-3">
        <div>
          <span className="label">Fechas</span>
          <RangoFechas
            rango={rango}
            activo={Boolean(desde && hasta)}
            labelOcioso="Todas las fechas"
            onElegir={({ desde: d, hasta: h }) => filtrar({ desde: d, hasta: h })}
          />
        </div>
        <SelectorOperador
          id="filtro-abrio"
          label="Abrió"
          value={abrio}
          operadores={operadores}
          onChange={(v) => filtrar({ abrio: v })}
        />
        <SelectorOperador
          id="filtro-cerro"
          label="Cerró"
          value={cerro}
          operadores={operadores}
          onChange={(v) => filtrar({ cerro: v })}
        />
        {hayFiltros && (
          <button type="button" onClick={() => setParams(new URLSearchParams())} className="btn-ghost h-9 text-xs">
            <Icon.x width={14} height={14} /> Quitar filtros
          </button>
        )}
        <div
          className="ml-auto flex items-center gap-1 rounded-lg border border-edge bg-raised p-0.5"
          role="group"
          aria-label="Forma de ver los turnos"
        >
          <button
            type="button"
            onClick={() => cambiarVista('list')}
            aria-label="Ver en lista"
            aria-pressed={vista === 'list'}
            className={`w-9 h-9 rounded-md grid place-items-center ${vista === 'list' ? 'bg-amber text-night' : 'text-muted hover:text-ink'}`}
          >
            <Icon.list width={16} height={16} />
          </button>
          <button
            type="button"
            onClick={() => cambiarVista('grid')}
            aria-label="Ver en cuadros"
            aria-pressed={vista === 'grid'}
            className={`w-9 h-9 rounded-md grid place-items-center ${vista === 'grid' ? 'bg-amber text-night' : 'text-muted hover:text-ink'}`}
          >
            <Icon.grid width={16} height={16} />
          </button>
        </div>
      </section>

      {error && <p className="text-sm text-ocupada border border-ocupada/30 bg-ocupada/10 rounded-xl px-3 py-2.5">{error}</p>}

      {data && data.turnos.length === 0 && (
        <p className="card p-6 text-sm text-muted text-center">
          {hayFiltros ? 'Ningún turno coincide con estos filtros.' : 'Todavía no hay turnos cerrados.'}
        </p>
      )}

      {data && data.turnos.length > 0 && (
        <HojaAnimada pagina={data.pagina} grupo={`${data.filtrosKey}|${vista}`}>
          {vista === 'grid' ? (
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">
            {data.turnos.map((t) => (
              <TurnoCuadro key={t.id} turno={t} onVer={verTurno} />
            ))}
          </div>
        ) : (
          <div className="card overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-[10px] font-bold uppercase tracking-wide text-muted border-b border-edge">
                  <th className="px-4 py-3 font-bold">Turno</th>
                  <th className="px-4 py-3 font-bold">Abrió</th>
                  <th className="px-4 py-3 font-bold">Cerró</th>
                  <th className="px-4 py-3 font-bold text-right">Ventas</th>
                  <th className="px-4 py-3 font-bold text-right">Efectivo</th>
                  <th className="w-8" />
                </tr>
              </thead>
              <tbody>
                {data.turnos.map((t) => (
                  <TurnoFila key={t.id} turno={t} onVer={verTurno} />
                ))}
              </tbody>
            </table>
          </div>
          )}
        </HojaAnimada>
      )}

      {data && data.paginas > 1 && (
        <nav className="flex items-center justify-center gap-3" aria-label="Páginas de turnos">
          <button
            type="button"
            className="btn-ghost h-9"
            disabled={data.pagina <= 1}
            onClick={() => filtrar({ pagina: String(data.pagina - 1) })}
          >
            <Icon.chevronLeft width={14} height={14} /> Anterior
          </button>
          <span className="text-sm text-muted tabular-nums">
            Página {data.pagina} de {data.paginas}
          </span>
          <button
            type="button"
            className="btn-ghost h-9"
            disabled={data.pagina >= data.paginas}
            onClick={() => filtrar({ pagina: String(data.pagina + 1) })}
          >
            Siguiente <Icon.chevronLeft width={14} height={14} className="rotate-180" />
          </button>
        </nav>
      )}
    </div>
  )
}

function SelectorOperador({ id, label, value, operadores, onChange }) {
  return (
    <div>
      <label htmlFor={id} className="label">
        {label}
      </label>
      <select id={id} className="field h-9 min-w-44" value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">Cualquiera</option>
        {operadores.map((o) => (
          <option key={o.id} value={o.id}>
            {o.name}
            {o.active ? '' : ' (inactivo)'}
          </option>
        ))}
      </select>
    </div>
  )
}

// Diferencia del conteo ciego en efectivo: es lo que se mira primero de un
// turno viejo ("¿cuadró?"), por eso va al lado de las ventas.
function DiferenciaEfectivo({ turno }) {
  const efectivo = (turno.counts || []).find((c) => c.method === 'EFECTIVO')
  if (!efectivo) return <span className="text-muted">—</span>
  return (
    <span className={`font-semibold ${diffColor(efectivo.difference)}`}>
      {efectivo.difference === 0 ? 'Cuadrado' : money(efectivo.difference)}
    </span>
  )
}

function TurnoCuadro({ turno: t, onVer }) {
  return (
    <button
      type="button"
      onClick={() => onVer(t.id)}
      className="card p-4 text-left space-y-3 transition-colors hover:border-amber/60"
    >
      <div>
        <p className="font-semibold capitalize">{formatFecha(t.openedAt)}</p>
        <p className="text-xs text-muted">
          {formatHora(t.openedAt)} – {formatHora(t.closedAt)}
        </p>
      </div>
      <p className="text-lg font-bold tabular-nums">{money(t.sales?.totalVentas || 0)}</p>
      <div className="text-xs space-y-1">
        <p className="truncate">
          <span className="text-muted">Abrió </span>
          {t.openedBy?.name}
        </p>
        <p className="truncate">
          <span className="text-muted">Cerró </span>
          {t.closedBy?.name || '—'}
        </p>
        <p>
          <span className="text-muted">Efectivo </span>
          <DiferenciaEfectivo turno={t} />
        </p>
      </div>
    </button>
  )
}

function TurnoFila({ turno: t, onVer }) {
  return (
    <tr
      onClick={() => onVer(t.id)}
      className="border-b border-edge/60 last:border-0 cursor-pointer transition-colors hover:bg-raised"
    >
      <td className="px-4 py-3">
        {/* El boton es el que recibe foco con teclado (la caja se opera con
            teclado); la fila entera tambien responde al clic. */}
        <button
          type="button"
          onClick={(e) => {
            // Sin esto el clic tambien sube a la fila y navega dos veces
            // (y "atras" necesitaria dos toques).
            e.stopPropagation()
            onVer(t.id)
          }}
          className="text-left"
        >
          <span className="font-medium capitalize block">{formatFecha(t.openedAt)}</span>
          <span className="text-xs text-muted">
            {formatHora(t.openedAt)} – {formatHora(t.closedAt)}
          </span>
        </button>
      </td>
      <td className="px-4 py-3">{t.openedBy?.name}</td>
      <td className="px-4 py-3">{t.closedBy?.name || '—'}</td>
      <td className="px-4 py-3 text-right font-semibold tabular-nums">{money(t.sales?.totalVentas || 0)}</td>
      <td className="px-4 py-3 text-right tabular-nums">
        <DiferenciaEfectivo turno={t} />
      </td>
      <td className="pr-3 text-muted">
        <Icon.chevronLeft width={16} height={16} className="rotate-180" />
      </td>
    </tr>
  )
}

function diffColor(diff) {
  if (diff === 0) return 'text-libre'
  return diff > 0 ? 'text-reservada' : 'text-ocupada'
}

// Fecha de APERTURA: es la que usa el filtro de fechas (el turno del viernes
// que cierra a las 3 am es del viernes), asi lo que se ve y lo que se
// filtra coinciden.
function formatFecha(iso) {
  if (!iso) return ''
  return new Date(iso).toLocaleDateString('es-CO', { weekday: 'short', day: '2-digit', month: 'short', year: 'numeric' })
}

function formatHora(iso) {
  if (!iso) return ''
  return new Date(iso).toLocaleTimeString('es-CO', { hour: 'numeric', minute: '2-digit' })
}
