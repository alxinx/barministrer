import { useCallback, useEffect, useMemo, useState } from 'react'
import { api, money } from '../lib/api'
import { getSocket } from '../lib/socket'
import { fraccionDe, QR_Y_FIAR_PAUSADOS } from '../lib/division'
import { useRecargaEnVivo } from '../hooks/useRecargaEnVivo'
import { Icon } from './Icons'
import MiniaturaProducto from './MiniaturaProducto'
import CerrarCuentaModal from './CerrarCuentaModal'
import FiarParteModal from './FiarParteModal'
import QrDivisionModal from './QrDivisionModal'
import PinField from './PinField'
import { usePinVerificado } from '../hooks/usePinVerificado'

/**
 * Division de cuenta en caja (modulo opcional). Un solo gesto para todo:
 * elegir a quien (una o varias personas) y tocar el producto. Una persona =
 * una unidad para ella; varias = esa unidad compartida entre ellas.
 *
 *   1. Entre cuantos:  [2] [3] [4] [5] [Mas]
 *   2. Como pagan:     [Partes iguales]  o  [Cada quien paga lo suyo]
 * Nunca se asume: solo "Partes iguales" reparte solo (exacto) y bloquea
 * cargarle productos a alguien. "Cada quien lo suyo" crea las personas
 * vacias y caja (o cada uno por el QR) se carga lo suyo.
 *   Por consumo:     Ana -> producto (cada toque, una unidad)
 *
 * Cobrar abre el cobro de siempre en modo "parte de una persona". Cuando
 * todos pagaron (o se les fio), la cuenta se cierra sola y la mesa queda
 * libre. Todos los montos los calcula el servidor; aqui solo se muestran.
 */
export default function DivisionCuenta({ orderId, tenant, role, puedeDescuento, onVolver, onSalir, onCerrada }) {
  const [estado, setEstado] = useState(null)
  const [seleccion, setSeleccion] = useState(() => new Set())
  const [error, setError] = useState('')
  const [trabajando, setTrabajando] = useState(false)
  const [personas, setPersonas] = useState(6) // solo para "Mas de 5"
  const [masDeCinco, setMasDeCinco] = useState(false)
  const [cuantos, setCuantos] = useState(null) // paso 2: ya eligio entre cuantos
  const [cobrando, setCobrando] = useState(null) // subcuenta
  const [fiando, setFiando] = useState(null)
  const [verQr, setVerQr] = useState(false)
  const [ajustesAbiertos, setAjustesAbiertos] = useState(false)
  const [avisoCaja, setAvisoCaja] = useState(null)
  const puedeCobrar = role === 'ADMIN' || role === 'CAJERO'

  const cargar = useCallback(async () => {
    try {
      const e = await api(`/orders/${orderId}/division`)
      setEstado(e)
    } catch (err) {
      setError(err.message)
    }
  }, [orderId])

  useEffect(() => {
    cargar()
  }, [cargar])
  useRecargaEnVivo(cargar, { areas: ['orders'], eventos: ['division:actualizada'] })

  // "Voy a pagar en caja" desde un celular.
  useEffect(() => {
    const socket = getSocket()
    const alPedir = (p) => p.orderId === orderId && setAvisoCaja(p.apodo)
    socket.on('division:pide-caja', alPedir)
    return () => socket.off('division:pide-caja', alPedir)
  }, [orderId])

  async function escribir(ruta, { method = 'POST', body } = {}) {
    setTrabajando(true)
    setError('')
    try {
      const e = await api(`/orders/${orderId}/division${ruta}`, { method, body })
      setEstado(e)
      return e
    } catch (err) {
      setError(err.message)
      cargar()
      return null
    } finally {
      setTrabajando(false)
    }
  }

  // La seleccion solo conserva personas que siguen abiertas. Si queda una
  // sola (los demas ya pagaron), queda elegida sola: es a quien le toca.
  useEffect(() => {
    if (!estado) return
    const abiertasIds = estado.subcuentas.filter((s) => s.status === 'OPEN').map((s) => s.id)
    setSeleccion((prev) => {
      const vigentes = [...prev].filter((id) => abiertasIds.includes(id))
      if (vigentes.length === 0 && abiertasIds.length === 1 && estado.hayPagos) return new Set(abiertasIds)
      return vigentes.length === prev.size ? prev : new Set(vigentes)
    })
  }, [estado])

  // Pagaron todos menos uno (o todos) y quedo algo sin dueño: se le asigna a
  // la ultima persona (o a una nueva) apenas se abre, sin tocar nada.
  useEffect(() => {
    if (!estado || !puedeCobrar || estado.completa || estado.subcuentas.length === 0) return
    const abiertasN = estado.subcuentas.filter((s) => s.status === 'OPEN').length
    const iguales = estado.modo === 'IGUALES' && abiertasN > 1
    const ultima = estado.hayPagos && abiertasN <= 1
    if (iguales || ultima) escribir('/completar')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [estado?.pendiente, estado?.hayPagos])

  const abiertas = useMemo(() => estado?.subcuentas.filter((s) => s.status === 'OPEN') ?? [], [estado])
  const elegidas = abiertas.filter((s) => seleccion.has(s.id))
  const unaSola = elegidas.length === 1 ? elegidas[0] : null

  function alternar(id) {
    setSeleccion((prev) => {
      const sig = new Set(prev)
      if (sig.has(id)) sig.delete(id)
      else sig.add(id)
      return sig
    })
  }

  async function nuevaPersona() {
    const e = await escribir('/subcuentas', { body: {} })
    if (e) {
      const nueva = e.subcuentas.filter((s) => s.status === 'OPEN').at(-1)
      if (nueva) setSeleccion(new Set([nueva.id]))
    }
  }

  async function dividir(modo) {
    const e = await escribir(modo === 'IGUALES' ? '/iguales' : '/personas', { body: { personas: cuantos } })
    if (e) {
      setSeleccion(new Set())
      setMasDeCinco(false)
      setCuantos(null)
    }
  }

  async function cambiarDivision() {
    const e = await escribir('', { method: 'DELETE' })
    if (e) setSeleccion(new Set())
  }

  function asignar(item, todo = false) {
    if (item.congelada) return
    if (!elegidas.length) {
      setError('Primero elige a quién le toca (arriba)')
      return
    }
    escribir('/asignar', {
      body: { orderItemId: item.id, subAccountIds: elegidas.map((s) => s.id), cantidad: todo ? null : 1 },
    })
  }

  async function terminarCobro(respuesta) {
    setCobrando(null)
    setFiando(null)
    if (respuesta?.cerrada) return onCerrada()
    setEstado(respuesta)
    setSeleccion(new Set())
  }

  async function cobrar(payload) {
    const r = await api(`/orders/${orderId}/division/subcuentas/${cobrando.id}/cobrar`, {
      method: 'POST',
      body: { payments: payload.payments, pin: payload.pin, total: cobrando.total },
    })
    await terminarCobro(r)
  }

  if (!estado) {
    return (
      <Marco onVolver={onVolver} onSalir={onSalir}>
        {error ? (
          <p role="alert" className="m-5 text-sm text-ocupada">
            {error}
          </p>
        ) : (
          <div className="p-5 space-y-3" aria-busy="true">
            <div className="h-12 rounded-xl bg-raised animate-pulse" />
            <div className="h-40 rounded-xl bg-raised animate-pulse" />
          </div>
        )}
      </Marco>
    )
  }

  const sinPersonas = estado.subcuentas.length === 0

  return (
    <Marco
      onVolver={estado.hayPagos ? null : onVolver}
      onSalir={onSalir}
      titulo={`Dividir cuenta · ${estado.mesa ? `Mesa ${estado.mesa}` : 'Mostrador'}`}
      derecha={
        !QR_Y_FIAR_PAUSADOS && (
          <button type="button" onClick={() => setVerQr(true)} className="btn-ghost h-10 px-3 text-sm gap-2">
            <Icon.grid width={16} height={16} />
            QR para la mesa
            {estado.invitados.length > 0 && (
              <span className="min-w-5 h-5 px-1 rounded-full bg-amber text-night text-[11px] font-bold grid place-items-center">
                {estado.invitados.length}
              </span>
            )}
          </button>
        )
      }
    >
      {/* Totales: lo que importa de un vistazo es cuanto falta por repartir. */}
      <div className="px-4 pt-4 pb-3 flex flex-wrap items-baseline gap-x-6 gap-y-1 border-b border-edge">
        <p className="text-sm text-muted">
          Total <span className="text-ink text-lg font-bold tabular-nums">{money(estado.total)}</span>
        </p>
        {estado.pendiente > 0 ? (
          <p className="text-sm text-warningText font-semibold">Sin dueño {money(estado.pendiente)}</p>
        ) : (
          <p className="text-sm text-libre font-semibold flex items-center gap-1.5">
            <Icon.check width={14} height={14} /> Todo repartido
          </p>
        )}
        {(estado.descuento > 0 || estado.propina > 0) && (
          <p className="text-xs text-muted tabular-nums">
            {estado.descuento > 0 && `Descuento ${money(estado.descuento)}`}
            {estado.descuento > 0 && estado.propina > 0 && ' · '}
            {estado.propina > 0 && `Propina ${money(estado.propina)}`}
          </p>
        )}
      </div>

      {avisoCaja && (
        <div className="mx-4 mt-3 flex items-center justify-between gap-3 rounded-xl border border-amber/50 bg-amber/10 px-3 py-2">
          <p className="text-sm">
            <span className="font-semibold">{avisoCaja}</span> va a pagar en caja
          </p>
          <button type="button" onClick={() => setAvisoCaja(null)} className="text-xs text-muted hover:text-ink">
            Listo
          </button>
        </div>
      )}

      {error && (
        <p role="alert" className="mx-4 mt-3 text-sm text-ocupada border border-ocupada/30 bg-ocupada/10 rounded-xl px-3 py-2.5">
          {error}
        </p>
      )}

      <div className="flex-1 min-h-0 overflow-y-auto">
        {/* Paso 1 y 2: entre cuantos, y como pagan. Nada se reparte hasta
            que el operador elige la forma. */}
        {puedeCobrar && sinPersonas && (
          <div className="px-4 pt-3 space-y-3">
            {!cuantos ? (
              <>
                <p className="text-sm font-semibold text-muted">¿Entre cuántas personas?</p>
                <div className="flex flex-wrap items-center gap-2">
                  {[2, 3, 4, 5].map((n) => (
                    <button
                      key={n}
                      type="button"
                      onClick={() => setCuantos(n)}
                      aria-label={`Entre ${n} personas`}
                      className="w-12 h-12 rounded-xl border-2 border-edge bg-raised text-lg font-bold tabular-nums hover:border-amber hover:bg-amber/10 transition-colors"
                    >
                      {n}
                    </button>
                  ))}
                  {masDeCinco ? (
                    <div className="flex items-center gap-2">
                      <div className="flex items-center rounded-xl border-2 border-amber bg-raised h-12">
                        <button
                          type="button"
                          onClick={() => setPersonas((n) => Math.max(6, n - 1))}
                          className="w-10 h-full text-xl text-muted hover:text-ink"
                          aria-label="Una persona menos"
                        >
                          −
                        </button>
                        <input
                          aria-label="Número de personas"
                          inputMode="numeric"
                          className="w-10 bg-transparent text-center text-lg font-bold tabular-nums outline-none"
                          value={personas}
                          onChange={(e) => setPersonas(Math.min(30, Number(e.target.value.replace(/\D/g, '')) || 0))}
                          autoFocus
                        />
                        <button
                          type="button"
                          onClick={() => setPersonas((n) => Math.min(30, n + 1))}
                          className="w-10 h-full text-xl text-muted hover:text-ink"
                          aria-label="Una persona más"
                        >
                          +
                        </button>
                      </div>
                      <button type="button" onClick={() => setCuantos(personas)} disabled={personas < 2} className="btn-primary h-12 px-4">
                        Seguir
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setMasDeCinco(true)}
                      className="h-12 px-3 rounded-xl border-2 border-dashed border-edge text-sm font-semibold text-muted hover:text-ink hover:border-muted"
                    >
                      Más
                    </button>
                  )}
                </div>
              </>
            ) : (
              <>
                <div className="flex items-center justify-between gap-3">
                  <p className="text-sm font-semibold text-muted">¿Cómo pagan las {cuantos} personas?</p>
                  <button type="button" onClick={() => setCuantos(null)} className="text-xs text-muted hover:text-ink">
                    Cambiar número
                  </button>
                </div>
                <div className="grid sm:grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => dividir('IGUALES')}
                    disabled={trabajando}
                    className="text-left rounded-2xl border-2 border-edge bg-raised p-3.5 hover:border-amber hover:bg-amber/10 transition-colors"
                  >
                    <span className="block font-bold">Partes iguales</span>
                    <span className="block text-sm text-muted mt-0.5">
                      {money(Math.round(estado.total / cuantos))} cada uno, exacto
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => dividir('CONSUMO')}
                    disabled={trabajando}
                    className="text-left rounded-2xl border-2 border-edge bg-raised p-3.5 hover:border-amber hover:bg-amber/10 transition-colors"
                  >
                    <span className="block font-bold">Cada quien paga lo suyo</span>
                    <span className="block text-sm text-muted mt-0.5">Le cargas a cada uno lo que consumió</span>
                  </button>
                </div>
              </>
            )}
          </div>
        )}

        {!sinPersonas && (
          <div className="px-4 pt-3 flex items-center justify-between gap-3">
            <p className="text-sm">
              <span className="font-semibold">
                {estado.modo === 'IGUALES'
                  ? `Partes iguales entre ${estado.subcuentas.length}`
                  : 'Cada quien paga lo suyo'}
              </span>
              {estado.modo === 'IGUALES' && <span className="text-muted"> · los productos no se cargan a nadie</span>}
            </p>
            {puedeCobrar && !estado.hayPagos && (
              <button type="button" onClick={cambiarDivision} disabled={trabajando} className="text-xs text-muted hover:text-ink shrink-0">
                Cambiar forma
              </button>
            )}
          </div>
        )}

        {/* Personas: tocar para elegir a quien se le asigna. Varias = compartir. */}
        {!sinPersonas && (
        <section className="px-4 pt-4" aria-label="Personas">
          <div className="flex items-center justify-between gap-3 mb-2">
            <h3 className="text-sm font-semibold text-muted">
              {estado.modo === 'IGUALES' ? 'Toca a quién vas a cobrar' : 'Toca a quién, luego el producto'}
            </h3>
            {seleccion.size > 1 && <p className="text-xs text-amberText font-semibold">Compartido entre {seleccion.size}</p>}
          </div>
          <div className="flex gap-2 overflow-x-auto pb-1 -mx-1 px-1">
            {estado.subcuentas.map((s) => (
              <ChipPersona key={s.id} sub={s} color={colorDe(estado.subcuentas, s.id)} elegida={seleccion.has(s.id)} onToggle={() => s.status === 'OPEN' && alternar(s.id)} />
            ))}
            {puedeCobrar && estado.modo !== 'IGUALES' && (
              <button
                type="button"
                onClick={nuevaPersona}
                disabled={trabajando}
                className="shrink-0 h-[60px] px-4 rounded-2xl border-2 border-dashed border-edge text-muted hover:text-ink hover:border-muted flex items-center gap-2 text-sm font-semibold"
              >
                <Icon.plus width={16} height={16} />
                Persona
              </button>
            )}
          </div>
        </section>
        )}

        {/* Productos: un toque = una unidad para quien este elegido. */}
        <section className="px-4 pt-4 pb-6" aria-label="Productos">
          <ul className="divide-y divide-edge/70 rounded-2xl border border-edge bg-surface overflow-hidden">
            {estado.items.map((item) => (
              <FilaProducto
                key={item.id}
                item={item}
                subcuentas={estado.subcuentas}
                puedeTocar={puedeCobrar && !trabajando && estado.modo !== 'IGUALES'}
                haySeleccion={elegidas.length > 0}
                seleccion={seleccion}
                onTocar={() => asignar(item)}
                onTodo={() => asignar(item, true)}
                onQuitar={() => escribir('/asignar', { body: { orderItemId: item.id, subAccountIds: [], cantidad: null } })}
              />
            ))}
          </ul>
        </section>

        {estado.invitados.length > 0 && <Invitados estado={estado} puedeCobrar={puedeCobrar} escribir={escribir} />}

        {puedeCobrar && !estado.hayPagos && (
          <Ajustes
            abierto={ajustesAbiertos}
            onAlternar={() => setAjustesAbiertos((v) => !v)}
            estado={estado}
            tenant={tenant}
            puedeDescuento={puedeDescuento}
            escribir={escribir}
            onDeshacer={async () => {
              const e = await escribir('', { method: 'DELETE' })
              if (e) setSeleccion(new Set())
            }}
          />
        )}
      </div>

      {/* Barra de accion de la persona elegida: cobrar o fiar en un toque. */}
      {puedeCobrar && unaSola && (
        <footer className="border-t border-edge bg-surface px-5 py-3 flex flex-wrap items-center gap-3">
          <p className="text-sm text-muted mr-auto">
            Lo de <span className="text-ink font-semibold">{unaSola.label}</span>
            {unaSola.subtotal <= 0 && ' · todavía nada asignado'}
          </p>
          {unaSola.subtotal > 0 && estado.modo !== 'IGUALES' && (
            <button
              type="button"
              onClick={() => escribir(`/subcuentas/${unaSola.id}/limpiar`)}
              disabled={trabajando}
              className="btn-ghost h-12 px-3 text-sm text-muted hover:text-ocupada"
              title={`Quitarle todo a ${unaSola.label} y repartirle de nuevo`}
            >
              <Icon.undo width={15} height={15} />
              Borrar
            </button>
          )}
          {estado.subcuentas.length > 1 && unaSola.subtotal <= 0 && estado.modo !== 'IGUALES' && (
            <button type="button" onClick={() => escribir(`/subcuentas/${unaSola.id}`, { method: 'DELETE' })} className="btn-ghost h-12">
              Quitar persona
            </button>
          )}
          {!QR_Y_FIAR_PAUSADOS && (
            <button
              type="button"
              disabled={unaSola.subtotal <= 0}
              onClick={() => setFiando(unaSola)}
              className="btn-ghost h-12 px-4 border-reservada/50 text-reservada"
            >
              Fiar
            </button>
          )}
          <button
            type="button"
            disabled={unaSola.subtotal <= 0}
            onClick={() => setCobrando(unaSola)}
            className="btn-primary h-12 px-5 text-base"
          >
            Cobrar {money(unaSola.total)}
          </button>
        </footer>
      )}

      {cobrando && (
        <CerrarCuentaModal
          orderId={orderId}
          total={cobrando.total}
          customer={null}
          saldoCliente={0}
          puedeDescuento={false}
          tableLabel={estado.mesa ? `Mesa ${estado.mesa}` : 'Mostrador'}
          items={lineasComoItems(cobrando, estado)}
          tenant={tenant}
          subcuenta={cobrando}
          onClose={() => setCobrando(null)}
          onConfirm={cobrar}
        />
      )}
      {fiando && <FiarParteModal orderId={orderId} parte={fiando} onCancel={() => setFiando(null)} onListo={terminarCobro} />}
      {verQr && (
        <QrDivisionModal orderId={orderId} mesa={estado.mesa} tenant={tenant} puedeImprimir={puedeCobrar} onClose={() => setVerQr(false)} />
      )}
    </Marco>
  )
}

// El desglose del cobro espera "items" de la cuenta: aqui son las lineas de
// esa persona, con su parte.
function lineasComoItems(sub, estado) {
  return sub.lineas.map((l) => {
    const item = estado.items.find((i) => i.id === l.orderItemId)
    const compartido = l.num !== l.den
    return {
      id: l.shareId,
      status: 'ACTIVE',
      qty: compartido ? 1 : item?.cantidad ?? 1,
      name: compartido ? `${fraccionDe(l.num, l.den)} ${item?.nombre}` : item?.nombre,
      variantName: item?.presentacion,
      price: compartido ? l.monto : l.monto / (item?.cantidad || 1),
    }
  })
}

// Dos salidas, siempre a la vista:
//  - "<" Volver al cobro normal: solo mientras nadie ha pagado (despues el
//    cobro normal ya no aplica).
//  - "Salir": cierra esta ventana y vuelve a la mesa. No se pierde nada: lo
//    pagado y lo repartido queda guardado; "Cerrar cuenta" lo vuelve a abrir.
function Marco({ children, onVolver, onSalir, titulo = 'Dividir cuenta', derecha }) {
  useEffect(() => {
    const esc = (e) => e.key === 'Escape' && onSalir()
    document.addEventListener('keydown', esc)
    return () => document.removeEventListener('keydown', esc)
  }, [onSalir])

  return (
    // ~30% mas chico que antes y pegado al lado de la cuenta (derecha en
    // pantallas anchas), con el fondo apenas oscurecido: el operador sigue
    // viendo que esta trabajando ESA cuenta, no que se fue a otra pantalla.
    <div className="fixed inset-0 z-50 bg-black/25 flex items-center justify-center xl:justify-end p-0 sm:p-4 xl:pr-8">
      <div
        className="card w-full sm:max-w-[620px] h-full sm:h-auto sm:max-h-[78vh] flex flex-col overflow-hidden rounded-none sm:rounded-2xl shadow-2xl"
        role="dialog"
        aria-label={titulo}
      >
        <header className="px-4 py-3.5 flex items-center gap-3 border-b border-edge">
          {onVolver && (
            <button
              type="button"
              onClick={onVolver}
              title="Volver al cobro normal (sin dividir)"
              aria-label="Volver al cobro normal"
              className="text-muted hover:text-ink p-1 -ml-1"
            >
              <Icon.chevronLeft width={20} height={20} />
            </button>
          )}
          <h2 className="text-lg font-bold mr-auto truncate">{titulo}</h2>
          {derecha}
          <button
            type="button"
            onClick={onSalir}
            className="btn-ghost h-10 px-3 text-sm gap-1.5 shrink-0"
            title="Volver a la mesa. Lo pagado y repartido queda guardado."
          >
            <Icon.x width={16} height={16} />
            Salir
          </button>
        </header>
        {children}
      </div>
    </div>
  )
}

// Un color por persona (en el orden en que se crearon), para ver de un
// vistazo de quien es cada producto. Los tonos salen de --color-persona-N,
// que cada tema define a su manera (ver index.css): siempre en armonia con el
// estilo que eligio el bar. Clases literales: Tailwind solo genera las que ve
// escritas completas.
const COLORES = [
  { punto: 'bg-persona1', texto: 'text-persona1', elegida: 'border-persona1 bg-persona1/15', fila: 'bg-persona1/10 ring-1 ring-inset ring-persona1/50' },
  { punto: 'bg-persona2', texto: 'text-persona2', elegida: 'border-persona2 bg-persona2/15', fila: 'bg-persona2/10 ring-1 ring-inset ring-persona2/50' },
  { punto: 'bg-persona3', texto: 'text-persona3', elegida: 'border-persona3 bg-persona3/15', fila: 'bg-persona3/10 ring-1 ring-inset ring-persona3/50' },
  { punto: 'bg-persona4', texto: 'text-persona4', elegida: 'border-persona4 bg-persona4/15', fila: 'bg-persona4/10 ring-1 ring-inset ring-persona4/50' },
  { punto: 'bg-persona5', texto: 'text-persona5', elegida: 'border-persona5 bg-persona5/15', fila: 'bg-persona5/10 ring-1 ring-inset ring-persona5/50' },
  { punto: 'bg-persona6', texto: 'text-persona6', elegida: 'border-persona6 bg-persona6/15', fila: 'bg-persona6/10 ring-1 ring-inset ring-persona6/50' },
]

function colorDe(subcuentas, subId) {
  const i = subcuentas.findIndex((s) => s.id === subId)
  return COLORES[(i < 0 ? 0 : i) % COLORES.length]
}

function ChipPersona({ sub, color, elegida, onToggle }) {
  const pagada = sub.status === 'PAID'
  const fiada = sub.status === 'CREDIT'
  const cerrada = pagada || fiada
  return (
    <button
      type="button"
      onClick={onToggle}
      disabled={cerrada}
      aria-pressed={cerrada ? undefined : elegida}
      className={`shrink-0 h-[60px] min-w-[112px] px-3.5 rounded-2xl border-2 text-left transition-colors ${
        elegida
          ? color.elegida
          : cerrada
            ? fiada
              ? 'border-reservada/40 bg-reservada/10'
              : 'border-libre/40 bg-libre/10'
            : 'border-edge bg-raised hover:border-muted'
      }`}
    >
      <span className="flex items-center gap-1.5 text-sm font-semibold truncate max-w-[150px]">
        <span aria-hidden="true" className={`w-2.5 h-2.5 rounded-full shrink-0 ${color.punto}`} />
        {pagada && <Icon.check width={13} height={13} className="text-libre shrink-0" />}
        {sub.origin === 'QR' && !cerrada && <Icon.phone width={12} height={12} className="shrink-0 opacity-70" />}
        {sub.label}
      </span>
      <span className={`block text-sm tabular-nums ${elegida ? 'font-bold' : cerrada ? (fiada ? 'text-reservada' : 'text-libre') : 'text-muted'}`}>
        {fiada ? `Fiado ${money(sub.total)}` : pagada ? `Pagó ${money(sub.total)}` : money(sub.total)}
      </span>
    </button>
  )
}

function FilaProducto({ item, subcuentas, puedeTocar, haySeleccion, seleccion, onTocar, onTodo, onQuitar }) {
  const nombres = new Map(subcuentas.map((s) => [s.id, s.label]))
  // Se ilumina con el color de la persona elegida si es suyo (o una parte).
  const duenoElegido = item.shares.find((sh) => seleccion.has(sh.subAccountId))
  const resaltado = duenoElegido ? colorDe(subcuentas, duenoElegido.subAccountId).fila : ''
  const sinDueno = item.shares.length === 0
  const hayAbiertas = item.shares.some((sh) => !sh.congelada)
  const tocable = puedeTocar && !item.congelada

  return (
    <li className={`flex items-center gap-3 px-3 py-2.5 transition-colors ${resaltado} ${item.congelada ? 'opacity-60' : ''}`}>
      <MiniaturaProducto item={item} />
      <button
        type="button"
        onClick={onTocar}
        disabled={!tocable}
        className={`min-w-0 flex-1 text-left rounded-lg -m-1 p-1 ${tocable && haySeleccion ? 'hover:bg-raised' : ''}`}
      >
        <p className="font-semibold leading-snug">
          {item.cantidad > 1 && <span className="tabular-nums">{item.cantidad} × </span>}
          {item.nombre}
          {item.presentacion && <span className="text-muted font-normal"> · {item.presentacion}</span>}
        </p>
        <p className="text-sm mt-0.5">
          {sinDueno ? (
            <span className="text-warningText">Sin dueño</span>
          ) : (
            <span className="text-muted">
              {item.shares.map((sh, i) => (
                <span key={sh.subAccountId} className="inline-flex items-center gap-1">
                  {i > 0 && <span className="text-muted mr-0.5">,</span>}
                  <span aria-hidden="true" className={`w-2 h-2 rounded-full ${colorDe(subcuentas, sh.subAccountId).punto}`} />
                  <span className={`font-medium ${colorDe(subcuentas, sh.subAccountId).texto}`}>{nombres.get(sh.subAccountId)}</span>
                  {sh.num !== sh.den && ` ${fraccionDe(sh.num, sh.den)}`}
                </span>
              ))}
              {item.montoLibre > 0 && <span className="text-warningText"> · falta {money(item.montoLibre)}</span>}
            </span>
          )}
        </p>
      </button>
      <span className="text-sm font-semibold tabular-nums shrink-0">{money(item.total)}</span>
      {item.congelada ? (
        <Icon.lock width={16} height={16} className="text-muted shrink-0" aria-label="Ya pagado" />
      ) : (
        puedeTocar && (
          <div className="flex gap-1 shrink-0">
            {item.cantidad > 1 && haySeleccion && (
              <button type="button" onClick={onTodo} className="btn-ghost h-9 px-2.5 text-xs">
                Todas
              </button>
            )}
            {hayAbiertas && (
              <button type="button" onClick={onQuitar} aria-label={`Quitar dueño de ${item.nombre}`} className="h-9 w-9 grid place-items-center rounded-lg text-muted hover:text-ocupada hover:bg-raised">
                <Icon.x width={15} height={15} />
              </button>
            )}
          </div>
        )
      )}
    </li>
  )
}

function Invitados({ estado, puedeCobrar, escribir }) {
  return (
    <section className="px-4 pb-6" aria-label="Conectados por QR">
      <h3 className="text-sm font-semibold text-muted mb-2">Conectados por QR</h3>
      <ul className="flex flex-wrap gap-2">
        {estado.invitados.map((g) => (
          <li key={g.id} className="flex items-center gap-2 rounded-xl border border-edge bg-raised pl-3 pr-1 h-10 text-sm">
            <Icon.phone width={13} height={13} className="text-muted" />
            {g.apodo}
            {puedeCobrar && (
              <button
                type="button"
                onClick={() => escribir(`/invitados/${g.id}/expulsar`)}
                className="h-8 px-2 rounded-lg text-xs text-muted hover:text-ocupada hover:bg-ocupada/10"
              >
                Sacar
              </button>
            )}
          </li>
        ))}
      </ul>
    </section>
  )
}

// Descuento, propina y tipo de factura: de toda la cuenta, antes del primer
// pago. Plegado: no es lo que se toca en cada mesa.
function Ajustes({ abierto, onAlternar, estado, tenant, puedeDescuento, escribir, onDeshacer }) {
  const [descuento, setDescuento] = useState('')
  const pin = usePinVerificado()
  const porcentaje = Number(tenant?.propinaPorcentaje) || 0

  return (
    <section className="px-4 pb-6">
      <button type="button" onClick={onAlternar} aria-expanded={abierto} className="text-sm font-semibold text-muted hover:text-ink flex items-center gap-1.5">
        <Icon.chevronDown width={14} height={14} className={abierto ? 'rotate-180' : ''} />
        Propina, descuento y factura
      </button>
      {abierto && (
        <div className="mt-3 space-y-4 rounded-2xl border border-edge bg-surface p-4">
          {porcentaje > 0 && (
            <Interruptor
              etiqueta={`Propina ${porcentaje}%`}
              detalle="Se reparte según lo que consumió cada uno"
              activo={estado.propina > 0}
              onCambiar={(v) => escribir('/ajustes', { method: 'PATCH', body: { propina: v } })}
            />
          )}
          <Interruptor
            etiqueta="Una factura por persona"
            detalle="Si está apagado, sale una sola factura con lo de cada uno"
            activo={estado.facturaPorPersona}
            onCambiar={(v) => escribir('/ajustes', { method: 'PATCH', body: { facturaPorPersona: v } })}
          />
          {puedeDescuento && (
            <div className="space-y-2">
              <label className="label" htmlFor="descuento-division">
                Descuento a toda la cuenta {estado.descuento > 0 && `(hoy ${money(estado.descuento)})`}
              </label>
              <input
                id="descuento-division"
                className="field"
                inputMode="numeric"
                value={descuento}
                onChange={(e) => setDescuento(e.target.value.replace(/\D/g, ''))}
                placeholder="Valor en pesos"
              />
              {descuento !== '' && (
                <>
                  <PinField pin={pin.pin} onChange={pin.setPin} verificando={pin.verificando} error={pin.error} bloqueado={pin.bloqueado} segundosRestantes={pin.segundosRestantes} />
                  <button
                    type="button"
                    disabled={!pin.valido}
                    onClick={async () => {
                      const e = await escribir('/ajustes', { method: 'PATCH', body: { descuento: Number(descuento), pin: pin.pin } })
                      if (e) setDescuento('')
                    }}
                    className="btn-primary w-full"
                  >
                    Aplicar descuento
                  </button>
                </>
              )}
            </div>
          )}
          <button type="button" onClick={onDeshacer} className="text-sm text-muted hover:text-ocupada flex items-center gap-1.5">
            <Icon.undo width={14} height={14} />
            Deshacer la división
          </button>
        </div>
      )}
    </section>
  )
}

function Interruptor({ etiqueta, detalle, activo, onCambiar }) {
  return (
    <label className="flex items-center justify-between gap-3 cursor-pointer">
      <span className="text-sm">
        {etiqueta}
        <span className="block text-xs text-muted">{detalle}</span>
      </span>
      <button
        type="button"
        role="switch"
        aria-checked={activo}
        onClick={() => onCambiar(!activo)}
        className={`h-6 w-11 rounded-pill relative transition-colors shrink-0 ${activo ? 'bg-amber' : 'bg-night/30 border border-edge'}`}
      >
        <span className={`absolute top-0.5 left-0.5 w-5 h-5 rounded-full transition-transform ${activo ? 'translate-x-5 bg-night' : 'bg-muted'}`} />
      </button>
    </label>
  )
}

