import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { api, money } from '../lib/api'
import { useAuth } from '../context/AuthContext'
import { useShift } from '../context/ShiftContext'
import { Icon } from '../components/Icons'
import MoneyInput from '../components/MoneyInput'
import BigMoneyInput from '../components/BigMoneyInput'
import PinField from '../components/PinField'
import { usePinVerificado } from '../hooks/usePinVerificado'
import ReciboModal from '../components/ReciboModal'
import ReciboAbonoModal from '../components/ReciboAbonoModal'
import CerrarCuentaModal from '../components/CerrarCuentaModal'
import TicketEgresoModal from '../components/TicketEgresoModal'
import ConsumoDetalleModal from '../components/ConsumoDetalleModal'
import CuadreResumen from '../components/CuadreResumen'
import { olvidarCodigoRecordado } from '../lib/codigoRecordado'
import RangoFechas from '../components/RangoFechas'
import TirillaTurnoModal from '../components/TirillaTurnoModal'
import { parseISOLocal } from '../lib/fechas'
import { METHODS, esperadoPorMetodo } from '../lib/paymentMethods'
import { useRecargaEnVivo, AREAS_DINERO } from '../hooks/useRecargaEnVivo'
import { etiquetaCuenta } from '../lib/mesa'

const PERIODOS = [
  { key: 'hoy', label: 'Hoy' },
  { key: 'ayer', label: 'Ayer' },
  { key: '7d', label: '7 días' },
  { key: '30d', label: '30 días' },
]

const TONOS_TURNO = [
  { fila: 'bg-raised/40 hover:bg-raised', etiqueta: 'text-muted border-edge bg-surface' },
  { fila: 'bg-warning/5 hover:bg-warning/10', etiqueta: 'text-warningText border-warning/40 bg-warning/10' },
  { fila: 'bg-libre/5 hover:bg-libre/10', etiqueta: 'text-libre border-libre/40 bg-libre/10' },
  { fila: 'bg-ocupada/5 hover:bg-ocupada/10', etiqueta: 'text-ocupada border-ocupada/40 bg-ocupada/10' },
  { fila: 'bg-reservada/5 hover:bg-reservada/10', etiqueta: 'text-reservada border-reservada/40 bg-reservada/10' },
]

const ETIQUETA_VARIACION = {
  hoy: 'vs. ayer',
  ayer: 'vs. antier',
  '7d': 'vs. periodo anterior',
  '30d': 'vs. periodo anterior',
  custom: 'vs. periodo anterior',
}

export default function Caja() {
  const { session, isAdmin } = useAuth()
  const navigate = useNavigate()
  const { shift, setShift, reload } = useShift() // compartido con Nueva venta: un solo fetch por sesion
  const [history, setHistory] = useState([])
  const [error, setError] = useState('')
  const [closing, setClosing] = useState(false)
  // Cuadre en dos pasos: primero se cuenta a ciegas (closing), despues se
  // confirma viendo esperado vs. contado y se pide el PIN (confirmando). El
  // conteo ya escrito se guarda en countsDraft para no perderlo si vuelve
  // atras desde la confirmacion.
  const [countsDraft, setCountsDraft] = useState(null)
  const [confirmando, setConfirmando] = useState(false)
  const [closedResult, setClosedResult] = useState(null)
  const [preparadosCierre, setPreparadosCierre] = useState(null)
  // Flujo de "cerrar turno" con cuentas todavia abiertas: primero se pregunta
  // que hacer con ellas (cobrarlas ya o dejarlas pasar), y si elige cobrarlas
  // se van mostrando una por una hasta que no quede ninguna.
  const [eligiendoCierre, setEligiendoCierre] = useState(null) // cuentas abiertas, mientras se decide
  const [colaCuentas, setColaCuentas] = useState(null) // [...pendientes] mientras se cobran una a una
  const [totalCola, setTotalCola] = useState(0) // tamano original de la cola, para "2 de 5"
  const [factura, setFactura] = useState(null)
  const [imprimirFactura, setImprimirFactura] = useState(false) // true = viene del boton Imprimir del detalle
  const [detalle, setDetalle] = useState(null)
  const [reciboAbono, setReciboAbono] = useState(null) // { payment, customer, imprimir }
  const [agregandoEgreso, setAgregandoEgreso] = useState(false)
  const [egresoTicket, setEgresoTicket] = useState(null)
  const [abriendoTurno, setAbriendoTurno] = useState(false)
  // Si la ultima venta de este turno fue hace mas de 8 horas, probablemente
  // nadie lo cerro al terminar la jornada anterior y seguir sumando ahi
  // mezclaria dos dias de venta. Se avisa una sola vez por turno (no cada
  // vez que se visita esta pagina), por eso el id ya avisado se guarda en un
  // ref en vez de en el servidor.
  const [avisoTurnoViejo, setAvisoTurnoViejo] = useState(false)
  const avisadoShiftRef = useRef(null)

  const [periodo, setPeriodo] = useState('hoy')
  const [rangoCustom, setRangoCustom] = useState(null) // { desde, hasta } (YYYY-MM-DD) | null
  const [movs, setMovs] = useState(null)
  const [cargandoMovs, setCargandoMovs] = useState(true)
  const [busqueda, setBusqueda] = useState('')
  const [filtroTipo, setFiltroTipo] = useState('TODOS')
  const [turnosSeleccionados, setTurnosSeleccionados] = useState(null)

  useEffect(() => {
    load()
  }, [])

  // Contador que fuerza a recargar los movimientos (tarjetas y tabla de la
  // izquierda): antes solo se pedian al cambiar de periodo, asi que una venta
  // nueva no aparecia ahi hasta recargar la pagina.
  const [versionMovs, setVersionMovs] = useState(0)

  // El resumen del turno (shift) lo mantiene fresco ShiftContext por su
  // cuenta; aqui solo se pide de nuevo al entrar a /caja (pudo cambiar
  // mientras se estaba en otra pantalla, p. ej. una devolucion desde Nueva
  // venta) y se recargan los movimientos con cada aviso del servidor.
  useEffect(() => {
    reload().catch(show)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  useRecargaEnVivo(() => setVersionMovs((v) => v + 1), { areas: AREAS_DINERO, eventos: ['turno:actualizado'] })

  // Sin turno abierto no hay nada que vender, asi que el modal de apertura
  // se muestra solo: aparece al cargar la pagina si nunca se abrio ninguno.
  // Justo despues de cerrar uno no se dispara aqui (closedResult de por
  // medio): primero se ve el voucher, y de ahi se pasa a /venta, donde
  // NuevaVenta tiene su propio aviso para abrir el siguiente turno.
  useEffect(() => {
    if (shift === null && !closedResult) setAbriendoTurno(true)
  }, [shift, closedResult])

  useEffect(() => {
    if (!shift) return
    if (avisadoShiftRef.current === shift.id) return
    const ultimaVenta = shift.facturas?.[0]?.closedAt || shift.openedAt
    const horasSinVenta = (Date.now() - new Date(ultimaVenta).getTime()) / 3_600_000
    if (horasSinVenta > 8) {
      avisadoShiftRef.current = shift.id
      setAvisoTurnoViejo(true)
    }
  }, [shift])

  useEffect(() => {
    // El "cargando" solo al cambiar de periodo: en un refresco por socket se
    // deja lo que hay en pantalla hasta que llega lo nuevo, sin parpadeo.
    if (versionMovs === 0) setCargandoMovs(true)
    let vigente = true
    const query = periodo === 'custom' && rangoCustom ? `desde=${rangoCustom.desde}&hasta=${rangoCustom.hasta}` : `modo=${periodo}`
    api(`/shifts/movimientos?${query}`)
      .then((r) => vigente && setMovs(r))
      .catch(() => {})
      .finally(() => vigente && setCargandoMovs(false))
    return () => {
      vigente = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [periodo, rangoCustom, versionMovs])

  async function load() {
    setHistory(await api('/shifts'))
  }

  function show(err) {
    setError(err.message)
    setTimeout(() => setError(''), 4000)
  }

  function elegirPeriodo(key) {
    setPeriodo(key)
    setRangoCustom(null)
    setTurnosSeleccionados(null)
  }

  async function abrirTurno(baseCash, pin) {
    try {
      const nuevo = await api('/shifts', { method: 'POST', body: { baseCash, pin } })
      setShift(nuevo)
      setAbriendoTurno(false)
    } catch (err) {
      show(err)
    }
  }

  async function agregarEgreso(payload) {
    try {
      const egreso = await api(`/shifts/${shift.id}/expenses`, { method: 'POST', body: payload })
      setShift((prev) => ({ ...prev, expenses: [egreso, ...prev.expenses] }))
      setAgregandoEgreso(false)
    } catch (err) {
      show(err)
    }
  }

  async function cerrarTurno(counts, pin) {
    try {
      const cerrado = await api(`/shifts/${shift.id}/close`, { method: 'POST', body: { counts, pin } })
      // Todo esto va de una, ANTES de cualquier otro await: el cierre avisa
      // 'turno:actualizado' por socket y la recarga deja shift en null
      // mientras se esperaba la consulta de preparados. Con el modal de
      // confirmacion todavia montado (lee shift.baseCash), React reventaba y
      // la pagina quedaba en blanco. closedResult tambien evita que se abra
      // solo el modal de "Abrir caja" mientras tanto.
      setConfirmando(false)
      setShift(null)
      setClosedResult(cerrado)
      setPreparadosCierre(undefined) // undefined = todavia cargando, la tirilla espera
      // Se espera antes de mostrar la tirilla (que imprime sola, ver
      // autoPrint) para que la seccion de preparados salga en esa primera
      // impresion; si falla, la tirilla igual sale sin esa seccion.
      const preparados = await api(`/shifts/${cerrado.id}/prepared-voids`).catch(() => null)
      setPreparadosCierre(preparados)
      // Un turno nuevo nunca hereda el codigo recordado del anterior: vuelve
      // a pedirse en la primera cuenta que se cierre del turno que sigue.
      olvidarCodigoRecordado()
    } catch (err) {
      show(err)
    }
  }

  // Del cuadre (conteo ciego) a la confirmacion (esperado vs. contado + PIN).
  // Lo esperado que se muestra al confirmar se pide al servidor justo aqui,
  // no se toma lo que ya habia en pantalla: entre abrir el cuadre y
  // confirmar pudo entrar una venta o un egreso. (Igual el servidor lo
  // recalcula al cerrar; esto es para que lo que ve el cajero sea lo mismo.)
  async function continuarAConfirmar(counts) {
    setCountsDraft(counts)
    try {
      await reload()
    } catch (err) {
      show(err)
      return
    }
    setClosing(false)
    setConfirmando(true)
  }

  // De vuelta al cuadre sin perder lo ya contado.
  function volverAContar() {
    setConfirmando(false)
    setClosing(true)
  }

  function cerrarVoucherYSeguir() {
    setClosedResult(null)
    setPreparadosCierre(null)
    load()
    navigate('/venta')
  }

  // Antes de dejar cuadrar el turno, hay que saber si quedan cuentas sin
  // cobrar: si no hay ninguna, directo al cuadre de siempre; si hay, primero
  // se pregunta que hacer con ellas.
  async function iniciarCierreTurno() {
    try {
      const abiertas = await api('/orders/open')
      setCountsDraft(null)
      if (abiertas.length === 0) return setClosing(true)
      setEligiendoCierre(abiertas)
    } catch (err) {
      show(err)
    }
  }

  function cobrarCuentasAbiertas() {
    const cuentas = eligiendoCierre
    setEligiendoCierre(null)
    setTotalCola(cuentas.length)
    setColaCuentas(cuentas)
  }

  function pasarAlSiguienteTurno() {
    setEligiendoCierre(null)
    setClosing(true)
  }

  async function confirmarCuentaDeLaCola(payload) {
    const actual = colaCuentas[0]
    const cerrada = await api(`/orders/${actual.id}/close`, { method: 'POST', body: payload })
    const resto = colaCuentas.slice(1)
    setColaCuentas(resto.length ? resto : null)
    if (!resto.length) setClosing(true)
    return cerrada
  }

  async function verFactura(id) {
    try {
      const order = await api(`/orders/${id}`)
      setFactura(order)
    } catch (err) {
      show(err)
    }
  }

  async function verDetalle(id) {
    try {
      const order = await api(`/orders/${id}`)
      setDetalle(order)
    } catch (err) {
      show(err)
    }
  }

  const rangoParaBoton = useMemo(() => {
    if (periodo === 'custom' && rangoCustom) {
      return { from: parseISOLocal(rangoCustom.desde), to: parseISOLocal(rangoCustom.hasta) }
    }
    return { from: new Date(), to: new Date() }
  }, [periodo, rangoCustom])

  // Un abono no tiene factura: su documento es el comprobante de abono, que
  // se arma con el cliente (pagos + saldo) igual que en Cajas y bancos.
  async function verAbono(m, imprimir) {
    try {
      const customer = await api(`/customers/${m.customerId}`)
      const payment = customer.payments.find((p) => p.id === m.customerPaymentId)
      if (!payment) throw new Error('No se encontró ese abono')
      setReciboAbono({ payment, customer, imprimir })
    } catch (err) {
      show(err)
    }
  }

  function abrirMovimiento(m, imprimir) {
    if (m.tipo === 'ABONO') return verAbono(m, imprimir)
    return imprimir ? verFactura(m.orderId) : verDetalle(m.orderId)
  }

  const movimientosVisibles = useMemo(() => {
    if (!movs) return []
    const term = busqueda.trim().toLowerCase()
    return movs.movimientos.filter((m) => {
      if (turnosSeleccionados && !turnosSeleccionados.includes(m.turnoId)) return false
      // "En crédito" = lo que todavia se debe; un fiado ya pagado con abonos
      // cuenta como venta cobrada.
      if (filtroTipo === 'CREDITO' && !(m.creditoPendiente > 0)) return false
      if (filtroTipo === 'VENTA' && (m.creditoPendiente > 0 || m.tipo === 'ABONO')) return false
      if (filtroTipo === 'ABONO' && m.tipo !== 'ABONO') return false
      if (!term) return true
      return m.descripcion.toLowerCase().includes(term) || m.detalle.toLowerCase().includes(term)
    })
  }, [movs, busqueda, filtroTipo, turnosSeleccionados])

  function cambiarTurnoSeleccionado(turnoId, checked) {
    const todosLosIds = (movs?.turnos || []).map((turno) => turno.id)
    const seleccionActual = turnosSeleccionados ?? todosLosIds
    const siguiente = checked
      ? [...new Set([...seleccionActual, turnoId])]
      : seleccionActual.filter((id) => id !== turnoId)
    setTurnosSeleccionados(siguiente.length === todosLosIds.length ? null : siguiente)
  }

  if (shift === undefined) {
    return <div className="p-7 text-muted text-sm">Cargando…</div>
  }

  const egresos = shift?.expenses || []
  const totalEgresos = egresos.reduce((s, e) => s + Number(e.amount), 0)
  const sales = shift?.sales || { byMethod: {}, fiado: 0, totalVentas: 0, tickets: 0, cortesias: 0, devoluciones: 0, abonos: { byMethod: {}, total: 0 } }
  const efectivoEsperado = shift
    ? Number(shift.baseCash) + (sales.byMethod.EFECTIVO || 0) + (sales.abonos.byMethod.EFECTIVO || 0) - totalEgresos
    : 0
  const separarTurnos = (movs?.turnos?.length || 0) > 1

  return (
    <div className="p-5 md:p-7 max-w-[1500px] mx-auto">
      <header className="flex items-start justify-between gap-4 flex-wrap mb-5">
        <div>
          <h1 className="text-2xl font-bold">Caja</h1>
          <p className="text-muted text-sm mt-1">Movimientos del día y turnos anteriores.</p>
        </div>
      </header>

      {error && (
        <p className="mb-5 text-sm text-ocupada border border-ocupada/30 bg-ocupada/10 rounded-xl px-3 py-2.5">
          {error}
        </p>
      )}

      <div className="grid lg:grid-cols-[1fr_360px] gap-5 items-start">
        <section className="space-y-5 min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            {PERIODOS.map((p) => (
              <button
                key={p.key}
                onClick={() => elegirPeriodo(p.key)}
                className={`h-10 px-4 rounded-xl text-sm font-semibold border flex items-center gap-1.5 transition-colors ${
                  periodo === p.key ? 'bg-amber text-night border-amber' : 'bg-surface text-muted border-edge hover:text-ink'
                }`}
              >
                <Icon.calendar width={14} height={14} />
                {p.label}
              </button>
            ))}
            <RangoFechas
              rango={rangoParaBoton}
              activo={periodo === 'custom'}
              labelOcioso="Rango personalizado"
              onElegir={(r) => {
                setPeriodo('custom')
                setRangoCustom(r)
                setTurnosSeleccionados(null)
              }}
            />
          </div>

          <div className="grid sm:grid-cols-2 xl:grid-cols-4 gap-3">
            <TarjetaCaja
              icon={Icon.chart}
              label="Total vendido"
              value={movs?.totales.totalVentas || 0}
              tono="amber"
              sub={
                movs?.totales.variacion != null && (
                  <span className={`flex items-center gap-1 ${movs.totales.variacion >= 0 ? 'text-libre' : 'text-ocupada'}`}>
                    <Icon.trendArrow
                      width={12}
                      height={12}
                      className={movs.totales.variacion >= 0 ? '' : 'scale-y-[-1]'}
                    />
                    {Math.abs(movs.totales.variacion).toFixed(1)}% {ETIQUETA_VARIACION[periodo]}
                  </span>
                )
              }
            />
            <TarjetaCaja
              icon={Icon.cash}
              label="Efectivo recibido"
              value={movs?.totales.efectivo || 0}
              sub={<DesgloseRecibido total={movs?.totales.efectivo} abonos={movs?.totales.efectivoAbonos} />}
            />
            <TarjetaCaja
              icon={Icon.card}
              label="Tarjeta / Transferencia"
              value={movs?.totales.tarjetaTransferencia || 0}
              sub={<DesgloseRecibido total={movs?.totales.tarjetaTransferencia} abonos={movs?.totales.tarjetaAbonos} />}
            />
            {/* Fiado: la parte de "Total vendido" que se vendio a credito en
                el periodo. Lo que ya se pago despues con abonos entra en
                Efectivo/Tarjeta; aqui solo se aclara cuanto sigue debiendose. */}
            <TarjetaCaja
              icon={Icon.clock}
              label="Vendido a crédito"
              value={movs?.totales.fiado || 0}
              tono="reservada"
              sub={
                <span>
                  {movs?.totales.cuentasFiadas || 0} {movs?.totales.cuentasFiadas === 1 ? 'cuenta fiada' : 'cuentas fiadas'}
                  {' · '}
                  {(movs?.totales.cuentasFiadas || 0) === 0
                    ? 'nada por cobrar'
                    : movs.totales.fiadoPendiente > 0
                      ? `${money(movs.totales.fiadoPendiente)} por cobrar`
                      : 'todo pagado'}
                </span>
              }
            />
          </div>

          <section className="card overflow-hidden">
            <div className="p-5 pb-4 flex items-center justify-between gap-3 flex-wrap">
              <h2 className="font-semibold flex items-center gap-2">
                <Icon.clipboard width={18} height={18} className="text-muted" />
                Movimientos del periodo
              </h2>
              <div className="flex items-center gap-2">
                <div className="relative">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted">
                    <Icon.search width={16} height={16} />
                  </span>
                  <input
                    className="field h-10 pl-9 w-56"
                    placeholder="Buscar movimiento…"
                    value={busqueda}
                    onChange={(e) => setBusqueda(e.target.value)}
                  />
                </div>
                <div className="relative">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted pointer-events-none">
                    <Icon.filter width={16} height={16} />
                  </span>
                  <select
                    value={filtroTipo}
                    onChange={(e) => setFiltroTipo(e.target.value)}
                    className="field h-10 pl-9 w-40"
                    aria-label="Filtrar por tipo de movimiento"
                  >
                    <option value="TODOS">Todos</option>
                    <option value="VENTA">Ventas</option>
                    <option value="CREDITO">En crédito</option>
                    <option value="ABONO">Abonos a fiado</option>
                  </select>
                </div>
                {(movs?.turnos?.length || 0) > 1 && (
                  <details className="relative">
                    <summary className="field h-10 px-3 flex items-center gap-2 cursor-pointer list-none whitespace-nowrap">
                      <Icon.filter width={15} height={15} className="text-muted" />
                      <span>
                        Turnos ·{' '}
                        {turnosSeleccionados === null
                          ? 'Todos'
                          : turnosSeleccionados.length === 0
                            ? 'Ninguno'
                            : `${turnosSeleccionados.length} seleccionados`}
                      </span>
                      <Icon.chevronDown width={14} height={14} className="text-muted" />
                    </summary>
                    <div className="absolute right-0 top-full z-30 mt-2 w-72 rounded-xl border border-edge bg-surface p-3 shadow-xl">
                      <div className="flex items-center justify-between gap-3 pb-2 border-b border-edge">
                        <p className="text-xs font-semibold text-muted">Turnos de este periodo</p>
                        <div className="flex items-center gap-3 text-xs">
                          <button
                            type="button"
                            onClick={() => setTurnosSeleccionados(null)}
                            className="text-amberText hover:underline"
                          >
                            Todos
                          </button>
                          <button
                            type="button"
                            onClick={() => setTurnosSeleccionados([])}
                            className="text-muted hover:text-ink"
                          >
                            Ninguno
                          </button>
                        </div>
                      </div>
                      <fieldset className="max-h-64 overflow-y-auto pt-2">
                        <legend className="sr-only">Seleccionar turnos para mostrar</legend>
                        {movs.turnos.map((turno) => (
                          <label
                            key={turno.id}
                            className="flex items-start gap-2.5 rounded-lg px-2 py-2 text-sm hover:bg-raised cursor-pointer"
                          >
                            <input
                              type="checkbox"
                              className="mt-0.5 accent-amber"
                              checked={turnosSeleccionados === null || turnosSeleccionados.includes(turno.id)}
                              onChange={(e) => cambiarTurnoSeleccionado(turno.id, e.target.checked)}
                            />
                            <span className="min-w-0">
                              <span className="block font-medium">
                                Turno {String(turno.numero).padStart(4, '0')}
                              </span>
                              <span className="block text-xs text-muted">
                                Abrió {turno.openedByName || 'Sin dato'} · {formatFechaHora(turno.openedAt)}
                              </span>
                              {turno.closedByName && (
                                <span className="block text-xs text-muted">Cerró {turno.closedByName}</span>
                              )}
                            </span>
                          </label>
                        ))}
                      </fieldset>
                    </div>
                  </details>
                )}
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-xs text-muted border-y border-edge">
                    <th className="px-5 py-2.5 text-left font-semibold">Fecha y hora</th>
                    {separarTurnos && <th className="px-4 py-2.5 text-left font-semibold">Turno</th>}
                    <th className="px-4 py-2.5 text-left font-semibold">Tipo</th>
                    <th className="px-4 py-2.5 text-left font-semibold">Descripción</th>
                    <th className="px-4 py-2.5 text-left font-semibold">Detalle</th>
                    <th className="px-4 py-2.5 text-left font-semibold">Método</th>
                    <th className="px-5 py-2.5 text-right font-semibold">Monto</th>
                    <th className="w-10" />
                  </tr>
                </thead>
                <tbody>
                  {movimientosVisibles.map((m) => (
                    <tr
                      key={m.id}
                      onClick={() => abrirMovimiento(m, false)}
                      className={`border-b border-edge/60 last:border-b-0 cursor-pointer ${
                        separarTurnos
                          ? TONOS_TURNO[((m.turnoNumero || 1) - 1) % TONOS_TURNO.length].fila
                          : 'hover:bg-raised/60'
                      }`}
                    >
                      <td className="px-5 py-3 text-muted whitespace-nowrap">{formatFechaHora(m.hora)}</td>
                      {separarTurnos && (
                        <td className="px-4 py-3 whitespace-nowrap">
                          <span
                            className={`inline-flex rounded-pill border px-2 py-1 text-[11px] font-semibold ${
                              TONOS_TURNO[((m.turnoNumero || 1) - 1) % TONOS_TURNO.length].etiqueta
                            }`}
                            title={`Abierto ${formatFechaHora(m.turnoAbiertoAt)}`}
                          >
                            Turno {m.turnoNumero}
                          </span>
                        </td>
                      )}
                      <td className="px-4 py-3">
                        <TipoMovimiento m={m} />
                      </td>
                      <td className="px-4 py-3 font-medium whitespace-nowrap">{m.descripcion}</td>
                      <td className="px-4 py-3 text-muted max-w-xs truncate" title={m.detalle}>
                        {m.detalle}
                      </td>
                      <td className="px-4 py-3 text-muted whitespace-nowrap">{m.metodo || '—'}</td>
                      <td className={`px-5 py-3 text-right font-semibold whitespace-nowrap ${m.monto < 0 ? 'text-ocupada' : ''}`}>
                        {m.monto < 0 ? '-' : ''}
                        {money(Math.abs(m.monto))}
                      </td>
                      <td className="pr-4 text-muted">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation()
                            abrirMovimiento(m, true)
                          }}
                          aria-label={m.tipo === 'ABONO' ? 'Reimprimir comprobante de abono' : 'Reimprimir factura'}
                          className="w-8 h-8 rounded-lg grid place-items-center hover:text-amberText hover:bg-raised transition-colors"
                        >
                          <Icon.receipt width={16} height={16} />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {!cargandoMovs && movimientosVisibles.length === 0 && (
                <p className="px-5 py-10 text-center text-muted text-sm">No hay movimientos con ese filtro.</p>
              )}
              {cargandoMovs && <p className="px-5 py-10 text-center text-muted text-sm">Cargando…</p>}
            </div>
          </section>

          {shift && (
            <section className="card p-5 space-y-4">
              <div className="flex items-center justify-between">
                <h2 className="font-semibold">Egresos y retiros de este turno</h2>
                <div className="flex items-center gap-3">
                  <span className="text-sm font-semibold text-ocupada">-{money(totalEgresos)}</span>
                  <button onClick={() => setAgregandoEgreso(true)} className="btn-ghost h-9 px-3 text-xs">
                    <Icon.plus width={14} height={14} />
                    Agregar
                  </button>
                </div>
              </div>
              {egresos.length === 0 ? (
                <p className="text-sm text-muted">Todavía no hay egresos en este turno.</p>
              ) : (
                <div>
                  {egresos.map((e) => (
                    <div key={e.id} className="flex items-center justify-between gap-3 py-2.5 border-b border-edge/60 last:border-0">
                      <div className="min-w-0">
                        <p className="text-sm font-medium truncate">{e.reason}</p>
                        <p className="text-xs text-muted">
                          {e.type === 'RETIRO' ? 'Retiro' : 'Gasto'} · {e.authorizedBy?.name}
                        </p>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <span className="text-sm font-semibold text-ocupada">-{money(e.amount)}</span>
                        <button
                          type="button"
                          onClick={() => setEgresoTicket(e)}
                          aria-label="Reimprimir comprobante"
                          className="w-8 h-8 rounded-lg grid place-items-center text-muted hover:text-amberText hover:bg-raised transition-colors"
                        >
                          <Icon.receipt width={16} height={16} />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>
          )}
        </section>

        <aside className="space-y-5">
          {shift ? (
            <TurnoActualCard shift={shift} onPedirCierre={iniciarCierreTurno} />
          ) : (
            <section className="card p-5 space-y-3">
              <h2 className="font-semibold">No hay turno abierto</h2>
              <p className="text-sm text-muted">
                Hace falta abrir turno con base inicial y PIN para empezar a vender.
              </p>
              <button onClick={() => setAbriendoTurno(true)} className="btn-primary w-full">
                Abrir turno
              </button>
            </section>
          )}

          {shift && (
            <ResumenTurnoCard
              shift={shift}
              sales={sales}
              totalEgresos={totalEgresos}
              efectivoEsperado={efectivoEsperado}
              onPedirCierre={iniciarCierreTurno}
            />
          )}

          <TurnosAnterioresCard
            turnos={history}
            onVer={(id) => navigate(`/caja/turnos/${id}`)}
            onVerTodos={() => navigate('/caja/turnos')}
          />
        </aside>
      </div>

      {closedResult && preparadosCierre !== undefined && (
        <TirillaTurnoModal
          shift={closedResult}
          sales={closedResult.sales}
          counts={closedResult.counts || []}
          egresos={closedResult.expenses || []}
          totalEgresos={(closedResult.expenses || []).reduce((s, e) => s + Number(e.amount), 0)}
          preparados={preparadosCierre}
          tenant={session?.tenant}
          autoPrint
          onImpreso={cerrarVoucherYSeguir}
          onClose={cerrarVoucherYSeguir}
        />
      )}

      {eligiendoCierre && (
        <ElegirCierreModal
          cantidad={eligiendoCierre.length}
          onCobrarlas={cobrarCuentasAbiertas}
          onPasarlas={pasarAlSiguienteTurno}
          onCancel={() => setEligiendoCierre(null)}
        />
      )}

      {colaCuentas && (
        <>
          <div className="fixed top-4 inset-x-0 z-[55] flex justify-center pointer-events-none">
            <span className="bg-night border border-amber/40 text-amber text-xs font-semibold px-3 py-1.5 rounded-pill shadow-lg">
              Cerrando cuentas abiertas · {totalCola - colaCuentas.length + 1} de {totalCola} ·{' '}
              {etiquetaCuenta(colaCuentas[0]).toLowerCase()}
            </span>
          </div>
          <CerrarCuentaModal
            key={colaCuentas[0].id}
            orderId={colaCuentas[0].id}
            total={colaCuentas[0].total}
            customer={colaCuentas[0].customer}
            saldoCliente={0}
            puedeDescuento={isAdmin || (session?.user.role === 'CAJERO' && session?.tenant.cajeroAplicaDescuentos)}
            tableLabel={etiquetaCuenta(colaCuentas[0])}
            items={colaCuentas[0].items}
            tenant={session?.tenant}
            onClose={() => setColaCuentas(null)}
            onConfirm={confirmarCuentaDeLaCola}
          />
        </>
      )}

      {closing && (
        <CuadreModal
          initial={countsDraft}
          onCancel={() => setClosing(false)}
          onContinuar={continuarAConfirmar}
          onAgregarEgreso={() => setAgregandoEgreso(true)}
        />
      )}

      {confirmando && shift && (
        <ConfirmarCierreModal
          counts={countsDraft}
          baseCash={shift.baseCash}
          sales={sales}
          totalEgresos={totalEgresos}
          onAtras={volverAContar}
          onCancel={() => {
            setConfirmando(false)
            setCountsDraft(null)
          }}
          onConfirm={cerrarTurno}
          onAgregarEgreso={() => setAgregandoEgreso(true)}
        />
      )}

      {abriendoTurno && (
        <AbrirTurnoModal onCancel={() => setAbriendoTurno(false)} onAbrir={abrirTurno} />
      )}

      {avisoTurnoViejo && (
        <AvisoTurnoViejoModal
          onSi={() => {
            setAvisoTurnoViejo(false)
            iniciarCierreTurno()
          }}
          onNo={() => setAvisoTurnoViejo(false)}
        />
      )}

      {agregandoEgreso && (
        <EgresoModal onCancel={() => setAgregandoEgreso(false)} onAgregar={agregarEgreso} />
      )}

      {factura && (
        <ReciboModal
          order={factura}
          splitCount={1}
          tenant={session?.tenant}
          autoPrint={imprimirFactura}
          abreCajon={false}
          onClose={() => {
            setFactura(null)
            setImprimirFactura(false)
          }}
        />
      )}

      {reciboAbono && (
        <ReciboAbonoModal
          payment={reciboAbono.payment}
          customer={reciboAbono.customer}
          tenant={session?.tenant}
          autoPrint={reciboAbono.imprimir}
          abreCajon={false}
          onClose={() => setReciboAbono(null)}
        />
      )}

      {detalle && (
        <ConsumoDetalleModal
          order={detalle}
          onClose={() => setDetalle(null)}
          onImprimir={() => {
            setImprimirFactura(true)
            setFactura(detalle)
            setDetalle(null)
          }}
        />
      )}

      {egresoTicket && (
        <TicketEgresoModal
          egreso={egresoTicket}
          tenant={session?.tenant}
          autoPrint={false}
          onClose={() => setEgresoTicket(null)}
        />
      )}
    </div>
  )
}

// "Ventas $X + Abonos $Y": de que se compone lo recibido por un medio. Sin
// abonos en el periodo queda solo "Ventas $X", para no llenar la tarjeta de
// ceros.
function DesgloseRecibido({ total = 0, abonos = 0 }) {
  return (
    <span className="text-muted font-medium">
      Ventas {money(total - abonos)}
      {abonos > 0 && (
        <>
          {' + Abonos '}
          <span className="text-amberText">{money(abonos)}</span>
        </>
      )}
    </span>
  )
}

const TONOS_CAJA = {
  amber: 'bg-amber/10 border-amber/40 text-amberText',
  reservada: 'bg-reservada/10 border-reservada/40 text-reservada',
  ocupada: 'bg-ocupada/10 border-ocupada/40 text-ocupada',
  default: 'bg-raised border-edge text-muted',
}

// Venta con algo fiado (toda o parte) va en naranja (token `reservada`, el
// mismo de "por resolver" en el plano): esa plata no entro al cajon. Si los
// abonos del cliente ya la cubrieron (FIFO, del fiado mas viejo al mas
// nuevo), pasa a verde "Fiado pagado": la plata entro, pero por el abono.
function TipoMovimiento({ m }) {
  if (m.tipo === 'ABONO') {
    return (
      <span className="inline-flex items-center gap-1 text-[11px] font-bold px-2 py-1 rounded-pill border whitespace-nowrap text-amberText border-amber/40 bg-amber/10">
        <Icon.cash width={11} height={11} />
        Abono
      </span>
    )
  }
  const fiado = m.montoCredito > 0
  const pendiente = m.creditoPendiente ?? m.montoCredito
  const enCredito = pendiente > 0
  const fiadoPagado = fiado && !enCredito
  const abonadoParcial = enCredito && pendiente < m.montoCredito
  const parcial = enCredito && !abonadoParcial && m.montoCredito < m.monto
  const Ico = enCredito ? Icon.clock : Icon.cash
  const titulo = fiadoPagado
    ? `Se fió ${money(m.montoCredito)} y ya lo pagó con abonos`
    : abonadoParcial
      ? `Se fió ${money(m.montoCredito)}; falta ${money(pendiente)}`
      : parcial
        ? `Fiado ${money(m.montoCredito)} de ${money(m.monto)}`
        : undefined
  return (
    <span
      title={titulo}
      className={`inline-flex items-center gap-1 text-[11px] font-bold px-2 py-1 rounded-pill border whitespace-nowrap ${
        enCredito ? 'text-reservada border-reservada/40 bg-reservada/10' : 'text-libre border-libre/40 bg-libre/10'
      }`}
    >
      <Ico width={11} height={11} />
      {fiadoPagado ? 'Fiado pagado' : enCredito ? 'En crédito' : 'Venta'}
      {abonadoParcial && <span className="font-medium opacity-80">· abonado</span>}
      {parcial && <span className="font-medium opacity-80">· parcial</span>}
    </span>
  )
}

function TarjetaCaja({ icon: Ico, label, value, tono = 'default', sub }) {
  return (
    <div className="card p-4">
      <div className="flex items-center gap-3 mb-3">
        <span className={`w-10 h-10 rounded-full grid place-items-center shrink-0 border ${TONOS_CAJA[tono]}`}>
          <Ico width={18} height={18} />
        </span>
        <p className="text-xs text-muted">{label}</p>
      </div>
      <p className="text-2xl font-bold leading-none truncate">{money(value)}</p>
      {sub && <p className="text-xs font-semibold mt-2">{sub}</p>}
    </div>
  )
}

// Tarjeta superior del sidebar: quien tiene la caja abierta ahora mismo, y el
// boton de cerrar siempre a mano sin tener que bajar a buscarlo.
function TurnoActualCard({ shift, onPedirCierre }) {
  return (
    <section className="card p-4">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <span className="w-10 h-10 rounded-xl bg-raised border border-edge grid place-items-center text-amberText shrink-0">
            <Icon.calendar width={18} height={18} />
          </span>
          <div className="min-w-0">
            <p className="text-xs font-semibold text-libre flex items-center gap-1.5">
              <span className="w-1.5 h-1.5 rounded-full bg-libre" />
              Turno actual
            </p>
            <p className="text-sm font-semibold truncate">{shift.openedBy?.name}</p>
            <p className="text-xs text-muted">{formatFechaHora(shift.openedAt)} - ahora</p>
          </div>
        </div>
        <button onClick={onPedirCierre} className="btn-primary h-9 px-3.5 text-xs shrink-0">
          Cerrar turno
        </button>
      </div>
    </section>
  )
}

function ResumenTurnoCard({ shift, sales, totalEgresos, efectivoEsperado, onPedirCierre }) {
  const [viendoDevoluciones, setViendoDevoluciones] = useState(false)
  const abonos = sales.abonos || { byMethod: {}, total: 0 }
  const cantidadDevoluciones = sales.devolucionesCantidad || 0
  return (
    <section className="card p-5 space-y-4">
      <h2 className="font-semibold flex items-center gap-2">
        <Icon.receipt width={18} height={18} className="text-muted" />
        Resumen del turno
      </h2>
      <div className="space-y-2.5 text-sm">
        <div className="flex items-center justify-between">
          <span className="text-muted">Apertura de caja</span>
          <ValorTurno value={shift.baseCash} className="font-semibold" />
        </div>
        <div className="flex items-center justify-between">
          <span className="text-muted">Ventas del turno</span>
          <ValorTurno value={sales.totalVentas} className="font-semibold text-libre" />
        </div>
        {/* Las ventas suman todos los medios, pero al cajon solo entra el
            efectivo: sin este desglose, "Ventas" y "Efectivo en caja" no
            cuadraban a simple vista y parecia un error de calculo. */}
        <div className="pl-3 border-l border-edge space-y-1 text-xs">
          {METHODS.filter((m) => (sales.byMethod[m.key] || 0) > 0).map((m) => (
            <div key={m.key} className="flex items-center justify-between">
              <span className="text-muted">{m.label}</span>
              <span className="tabular-nums">{money(sales.byMethod[m.key])}</span>
            </div>
          ))}
          {sales.fiado > 0 && (
            <div className="flex items-center justify-between">
              <span className="text-muted">Fiado</span>
              <span className="tabular-nums">{money(sales.fiado)}</span>
            </div>
          )}
        </div>
        {/* Plata de fiados viejos que entro en este turno: no es venta nueva,
            pero si esta en el cajon. Sin esta linea, "Efectivo en caja" no
            salia de sumar lo de arriba. Va siempre, aunque sea en $0. */}
        <div className="flex items-center justify-between">
          <span className="text-muted">Abonos recibidos</span>
          <ValorTurno value={abonos.total} className="font-semibold text-libre" />
        </div>
        {abonos.total > 0 && (
          <div className="pl-3 border-l border-edge space-y-1 text-xs">
            {METHODS.filter((m) => (abonos.byMethod[m.key] || 0) > 0).map((m) => (
              <div key={m.key} className="flex items-center justify-between">
                <span className="text-muted">{m.label}</span>
                <span className="tabular-nums">{money(abonos.byMethod[m.key])}</span>
              </div>
            ))}
          </div>
        )}
        {/* Informativa: son lineas anuladas antes de cobrar, ya estan fuera
            de las ventas. Restarlas otra vez descuadraria el cierre. */}
        <div className="flex items-center justify-between gap-3">
          <span className="text-muted">
            Devoluciones
            <span className="block text-xs">Anuladas antes de cobrar, no se restan</span>
          </span>
          {cantidadDevoluciones > 0 ? (
            <button
              type="button"
              onClick={() => setViendoDevoluciones(true)}
              className="inline-flex items-center gap-1 rounded-pill border border-edge bg-raised px-2.5 py-1 font-semibold
                         hover:border-amber/50 hover:text-amberText transition-colors
                         focus-visible:outline focus-visible:outline-2 focus-visible:outline-amber"
              aria-label={`Ver las ${cantidadDevoluciones} devoluciones del turno`}
            >
              {cantidadDevoluciones}
              <Icon.eye width={14} height={14} />
            </button>
          ) : (
            <span className="font-semibold text-muted">0</span>
          )}
        </div>
        <div className="flex items-center justify-between">
          <span className="text-muted">Egresos y retiros</span>
          <ValorTurno
            value={totalEgresos}
            className={`font-semibold ${totalEgresos > 0 ? 'text-ocupada' : ''}`}
          />
        </div>
      </div>
      {/* La cuenta exacta que hace el sistema (efectivoEsperado), para que el
          cajero la siga con el dedo: solo lo que entra o sale en efectivo. */}
      <div className="pt-4 border-t border-edge space-y-1.5 text-xs">
        <p className="text-muted font-semibold">Cuadre del efectivo</p>
        <LineaCuadre label="Apertura de caja" value={shift.baseCash} />
        <LineaCuadre label="+ Ventas en efectivo" value={sales.byMethod.EFECTIVO || 0} />
        <LineaCuadre label="+ Abonos en efectivo" value={abonos.byMethod.EFECTIVO || 0} />
        <LineaCuadre label="− Egresos y retiros" value={totalEgresos} negativo />
      </div>
      <div className="pt-3 border-t border-edge flex items-center justify-between">
        <span className="text-sm font-semibold">Efectivo en caja</span>
        <ValorTurno value={efectivoEsperado} className="text-2xl font-bold text-amberText" />
      </div>
      <button onClick={onPedirCierre} className="btn-primary w-full">
        <Icon.cash width={16} height={16} />
        Cerrar turno
      </button>
      {viendoDevoluciones && (
        <DevolucionesTurnoModal shiftId={shift.id} onClose={() => setViendoDevoluciones(false)} />
      )}
    </section>
  )
}

function LineaCuadre({ label, value, negativo = false }) {
  const resta = negativo && Number(value) > 0
  return (
    <div className="flex items-center justify-between">
      <span className="text-muted">{label}</span>
      <span className={`tabular-nums ${resta ? 'text-ocupada' : ''}`}>
        {resta ? '-' : ''}
        {money(value)}
      </span>
    </div>
  )
}

function DevolucionesTurnoModal({ shiftId, onClose }) {
  const [items, setItems] = useState(null)
  const [error, setError] = useState('')

  useEffect(() => {
    let vigente = true
    api(`/shifts/${shiftId}/devoluciones`)
      .then((data) => vigente && setItems(data))
      .catch((err) => vigente && setError(err.message))
    return () => {
      vigente = false
    }
  }, [shiftId])

  useEffect(() => {
    const onKey = (e) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  return (
    <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4" onClick={onClose} role="presentation">
      <section
        onClick={(e) => e.stopPropagation()}
        className="card w-full max-w-lg max-h-[85dvh] flex flex-col overflow-hidden"
        role="dialog"
        aria-modal="true"
        aria-labelledby="devoluciones-turno-titulo"
      >
        <header className="flex items-start justify-between gap-3 border-b border-edge px-5 py-4 shrink-0">
          <div>
            <h2 id="devoluciones-turno-titulo" className="text-lg font-bold">
              Devoluciones del turno
            </h2>
            <p className="text-xs text-muted mt-0.5">Anuladas antes de cobrar: no se restan de la caja.</p>
          </div>
          <button type="button" onClick={onClose} className="btn-ghost h-9 w-9 shrink-0 p-0" aria-label="Cerrar">
            <Icon.x width={16} height={16} />
          </button>
        </header>

        <div className="flex-1 overflow-y-auto px-5 py-3">
          {error && <p className="text-sm text-ocupada py-4">{error}</p>}
          {!error && items === null && <p className="text-sm text-muted py-4">Cargando devoluciones…</p>}
          {items?.length === 0 && <p className="text-sm text-muted py-4">No hay devoluciones en este turno.</p>}
          <ul className="divide-y divide-edge">
            {items?.map((d) => (
              <li key={d.id} className="py-3 flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-sm font-semibold">
                    {d.cantidad} × {d.nombre}
                  </p>
                  <p className="text-xs text-muted mt-0.5">
                    {formatHora(d.hora)}
                    {d.mesa != null && ` · Mesa ${d.mesa}`}
                    {d.autorizo && ` · ${d.autorizo}`}
                  </p>
                  <p className={`text-xs mt-1 ${d.motivo ? '' : 'text-muted italic'}`}>
                    {d.motivo ? `Motivo: ${d.motivo}` : 'Sin motivo registrado'}
                  </p>
                </div>
                <span className="text-sm text-muted tabular-nums whitespace-nowrap">{money(d.valor)}</span>
              </li>
            ))}
          </ul>
        </div>

        <footer className="border-t border-edge px-5 py-3 shrink-0 flex justify-end">
          <button type="button" onClick={onClose} className="btn-ghost">
            Cerrar
          </button>
        </footer>
      </section>
    </div>
  )
}

function ValorTurno({ value, className = '' }) {
  const elementRef = useRef(null)
  const formatted = money(value)
  const previous = useRef({ formatted, value: Number(value) || 0 })

  useEffect(() => {
    if (previous.current.formatted === formatted) return
    previous.current = { formatted, value: Number(value) || 0 }

    const element = elementRef.current
    if (!element?.animate) return
    element.getAnimations?.().forEach((animation) => animation.cancel())
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    element.animate(
      [
        { backgroundColor: 'rgba(232, 163, 61, 0)' },
        { backgroundColor: 'rgba(232, 163, 61, 0.18)', offset: 0.25 },
        { backgroundColor: 'rgba(232, 163, 61, 0)' },
      ],
      { duration: reduceMotion ? 500 : 700, easing: 'ease-out' }
    )
  }, [formatted, value])

  const direccion = Number(value) >= previous.current.value ? 1 : -1
  const caracteres = Array.from(formatted)
  let digitosRestantes = caracteres.filter((caracter) => /\d/.test(caracter)).length

  return (
    <span
      ref={elementRef}
      aria-label={formatted}
      className={`inline-flex rounded-md px-1 -mx-1 tabular-nums ${className}`}
    >
      <span aria-hidden="true" className="inline-flex whitespace-pre">
        {caracteres.map((caracter, index) => {
          if (!/\d/.test(caracter)) {
            return <span key={`literal-${index}-${caracter}`}>{caracter}</span>
          }
          const place = digitosRestantes - 1
          digitosRestantes -= 1
          return <DigitoRodante key={`digito-${place}`} digit={caracter} direction={direccion} />
        })}
      </span>
    </span>
  )
}

function DigitoRodante({ digit, direction }) {
  const [position, setPosition] = useState(20 + Number(digit))
  const [recentering, setRecentering] = useState(false)
  const previousDigit = useRef(digit)

  useLayoutEffect(() => {
    const currentDigit = Number(previousDigit.current)
    const nextDigit = Number(digit)
    previousDigit.current = digit
    if (currentDigit === nextDigit) return

    setPosition((rawPosition) => {
      // La tira tiene 50 digitos y se recentra al terminar cada transicion.
      // Si transitionend no llega (pestaña en segundo plano, varias
      // actualizaciones seguidas), la posicion se salia de la tira y el
      // numero quedaba en blanco o desactualizado: se recentra aqui.
      const currentPosition =
        rawPosition < 10 || rawPosition > 39 ? 20 + (((rawPosition % 10) + 10) % 10) : rawPosition
      const displayedDigit = currentPosition % 10
      const steps =
        direction >= 0
          ? (nextDigit - displayedDigit + 10) % 10
          : -((displayedDigit - nextDigit + 10) % 10)
      return currentPosition + steps
    })
  }, [digit, direction])

  function recentrar(event) {
    if (event.propertyName !== 'transform') return
    requestAnimationFrame(() => {
      setRecentering(true)
      setPosition(20 + Number(digit))
      requestAnimationFrame(() => setRecentering(false))
    })
  }

  return (
    <span className="inline-block h-[1em] min-w-[0.62em] overflow-hidden text-center align-bottom">
      <span
        onTransitionEnd={recentrar}
        className={`flex flex-col leading-none ${recentering ? 'transition-none' : 'transition-[transform] duration-[420ms] ease-out'}`}
        style={{ transform: `translateY(-${position}em)` }}
      >
        {Array.from({ length: 50 }, (_, index) => (
          <span key={index} className="h-[1em] shrink-0">
            {index % 10}
          </span>
        ))}
      </span>
    </span>
  )
}

// Solo los ultimos 7 (GET /shifts ya los limita): el historial completo,
// con filtros y paginas, vive en /caja/turnos.
function TurnosAnterioresCard({ turnos, onVer, onVerTodos }) {
  return (
    <section className="card p-5">
      <h2 className="font-semibold mb-3 flex items-center gap-2">
        <Icon.undo width={18} height={18} className="text-muted" />
        Turnos anteriores
      </h2>
      {turnos.length === 0 ? (
        <p className="text-sm text-muted">Todavía no hay turnos cerrados.</p>
      ) : (
        <div>
          {turnos.map((t) => {
            const efectivo = (t.counts || []).find((c) => c.method === 'EFECTIVO')
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => onVer(t.id)}
                className="w-full flex items-center gap-3 py-3 px-2 -mx-2 rounded-xl text-left transition-colors hover:bg-raised border-b border-edge/60 last:border-0"
              >
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium">{formatFechaCorta(t.closedAt)}</p>
                  <p className="text-xs text-muted truncate">
                    {formatHora(t.openedAt)} - {formatHora(t.closedAt)}
                  </p>
                </div>
                <div className="text-right shrink-0">
                  <p className="text-sm font-semibold">{money(t.sales?.totalVentas || 0)}</p>
                  {efectivo && (
                    <p className={`text-xs font-semibold ${diffColor(efectivo.difference)}`}>
                      {efectivo.difference === 0 ? 'Cuadrado' : money(efectivo.difference)}
                    </p>
                  )}
                </div>
                <Icon.chevronLeft width={16} height={16} className="rotate-180 text-muted shrink-0" />
              </button>
            )
          })}
          <button type="button" onClick={onVerTodos} className="btn-ghost w-full mt-3 text-sm">
            Ver todos los turnos
          </button>
        </div>
      )}
    </section>
  )
}

// Abrir caja pide PIN igual que cerrarla: la base la declara quien esta
// parado en la barra en ese momento, no necesariamente quien tiene la
// sesion abierta en el dispositivo (un celular de caja se queda logueado
// con una cuenta todo el dia, pero se turnan varios ADMIN/CAJERO en el).
function AbrirTurnoModal({ onCancel, onAbrir }) {
  const [base, setBase] = useState('')
  const {
    pin,
    setPin,
    valido: pinValido,
    verificando: verificandoPin,
    error: pinError,
    bloqueado: pinBloqueado,
    segundosRestantes: pinSegundosRestantes,
  } = usePinVerificado()
  const [saving, setSaving] = useState(false)
  const completo = base !== '' && pinValido

  async function confirmar() {
    setSaving(true)
    try {
      await onAbrir(Number(base) || 0, pin)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4" onClick={onCancel}>
      <div onClick={(e) => e.stopPropagation()} className="card w-full max-w-sm p-5 space-y-4">
        <div>
          <h2 className="text-lg font-bold mb-1">Abrir caja</h2>
          <p className="text-sm text-muted">
            Declara la base inicial en efectivo con la que arranca la caja y el PIN de quien la abre, para que quede
            registrado.
          </p>
        </div>
        <div>
          <label className="label text-center">Base inicial (efectivo)</label>
          <BigMoneyInput value={base} onChange={setBase} />
        </div>
        <PinField
          pin={pin}
          onChange={setPin}
          verificando={verificandoPin}
          error={pinError}
          bloqueado={pinBloqueado}
          segundosRestantes={pinSegundosRestantes}
          label="PIN de quien abre"
          autoFocus
        />
        <div className="flex gap-3 pt-1">
          <button onClick={onCancel} className="btn-ghost flex-1">
            Cancelar
          </button>
          <button onClick={confirmar} disabled={!completo || saving} className="btn-primary flex-1">
            {saving ? 'Abriendo…' : 'Abrir turno'}
          </button>
        </div>
      </div>
    </div>
  )
}

// Si la ultima venta de este turno fue hace mas de 8 horas, lo mas probable
// es que nadie lo cerro al terminar la jornada anterior: seguir sumando ahi
// mezclaria la venta de dos dias distintos en un solo cuadre.
function AvisoTurnoViejoModal({ onSi, onNo }) {
  return (
    <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4" onClick={onNo}>
      <div onClick={(e) => e.stopPropagation()} className="card w-full max-w-sm p-5 space-y-4">
        <h2 className="text-lg font-bold">¿Turno de otro día?</h2>
        <p className="text-sm text-muted">
          La última venta de este turno fue hace más de 8 horas. ¿Quieres cerrar esa caja y abrir una nueva?
        </p>
        <div className="flex gap-3 pt-1">
          <button onClick={onNo} className="btn-ghost flex-1">
            No, seguir igual
          </button>
          <button onClick={onSi} className="btn-primary flex-1">
            Sí, cerrar y abrir
          </button>
        </div>
      </div>
    </div>
  )
}

function EgresoModal({ onCancel, onAgregar }) {
  const [type, setType] = useState('GASTO')
  const [amount, setAmount] = useState('')
  const [reason, setReason] = useState('')
  const [saving, setSaving] = useState(false)

  async function confirmar() {
    if (!amount || !reason.trim()) return
    setSaving(true)
    try {
      await onAgregar({ type, amount: Number(amount), reason: reason.trim() })
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4" onClick={onCancel}>
      <div onClick={(e) => e.stopPropagation()} className="card w-full max-w-sm p-5 space-y-4">
        <h2 className="text-lg font-bold">Registrar egreso</h2>
        <div className="flex gap-2">
          <button type="button" onClick={() => setType('GASTO')} className={tipoClass(type === 'GASTO')}>
            Gasto
          </button>
          <button type="button" onClick={() => setType('RETIRO')} className={tipoClass(type === 'RETIRO')}>
            Retiro
          </button>
        </div>
        <div>
          <label className="label">Motivo</label>
          <input
            className="field"
            placeholder="Ej: hielo, pago domicilio"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
        </div>
        <div>
          <label className="label">Monto</label>
          <MoneyInput className="field" value={amount} onChange={setAmount} />
        </div>
        <div className="flex gap-3 pt-1">
          <button onClick={onCancel} className="btn-ghost flex-1">
            Cancelar
          </button>
          <button onClick={confirmar} disabled={!amount || !reason.trim() || saving} className="btn-primary flex-1">
            {saving ? 'Guardando…' : 'Agregar'}
          </button>
        </div>
      </div>
    </div>
  )
}

function tipoClass(active) {
  return `h-10 px-3 rounded-xl text-xs font-semibold border transition-colors flex-1 ${
    active ? 'bg-amber text-night border-amber' : 'bg-surface text-muted border-edge hover:text-ink'
  }`
}

// Primera pregunta al cerrar turno con cuentas todavia abiertas: cobrarlas
// ya mismo (una por una, hasta que no quede ninguna) o dejarlas para quien
// reciba el siguiente turno. Ninguna de las dos bloquea el cierre; solo
// cambia si el cuadre de este turno incluye esa plata o no.
function ElegirCierreModal({ cantidad, onCobrarlas, onPasarlas, onCancel }) {
  return (
    <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4" onClick={onCancel}>
      <div onClick={(e) => e.stopPropagation()} className="card w-full max-w-sm p-5 space-y-4">
        <h2 className="text-lg font-bold">
          {cantidad === 1 ? 'Hay una cuenta abierta' : `Hay ${cantidad} cuentas abiertas`}
        </h2>
        <p className="text-sm text-muted">
          {cantidad === 1
            ? 'Esa mesa todavía no se ha cobrado. ¿Qué quieres hacer con ella antes de cerrar el turno?'
            : 'Esas mesas todavía no se han cobrado. ¿Qué quieres hacer con ellas antes de cerrar el turno?'}
        </p>
        <div className="space-y-2.5 pt-1">
          <button onClick={onCobrarlas} className="btn-primary w-full">
            {cantidad === 1 ? 'Cobrarla ahora' : 'Cobrarlas ahora, una por una'}
          </button>
          <button onClick={onPasarlas} className="btn-ghost w-full">
            Pasarlas al siguiente turno
          </button>
          <p className="text-xs text-muted text-center pt-1">
            El cuadre de este turno solo va a sumar lo que ya se cobró; lo que quede abierto se liquida cuando se
            cierre, en el turno que esté abierto en ese momento.
          </p>
        </div>
        <button onClick={onCancel} className="text-xs text-muted hover:text-ink w-full text-center">
          Cancelar
        </button>
      </div>
    </div>
  )
}

// Paso 1 del cierre: conteo ciego, el cajero cuenta sin ver lo esperado (eso
// solo aparece despues, al confirmar -- ver ConfirmarCierreModal). Los inputs
// nacen en 0, nunca vacios, para que "no toque nada" se lea como "esta
// vacio de verdad", no como un campo que el cajero se saltó por error.
function CuadreModal({ initial, onCancel, onContinuar, onAgregarEgreso }) {
  const [counts, setCounts] = useState(
    initial || Object.fromEntries([...METHODS.map((m) => [m.key, '0']), ['EGRESOS', '0']])
  )

  function actualizar(key, v) {
    setCounts((prev) => ({ ...prev, [key]: v === '' ? '0' : v }))
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4" onClick={onCancel}>
      <div onClick={(e) => e.stopPropagation()} className="card w-full max-w-md p-5 space-y-4">
        <h2 className="text-lg font-bold">Cuadre de caja</h2>
        <p className="text-sm text-muted">
          Cuenta cada medio de pago tal cual lo tienes, sin mirar lo esperado. El sistema te muestra la diferencia en
          el siguiente paso, antes de cerrar.
        </p>
        <div className="space-y-3">
          {METHODS.map((m) => (
            <div key={m.key}>
              <label className="label">{m.label}</label>
              <MoneyInput className="field" value={counts[m.key]} onChange={(v) => actualizar(m.key, v)} />
            </div>
          ))}
        </div>
        <div className="pt-3 border-t border-edge">
          <label className="label">Egresos (recibos en mano)</label>
          <p className="text-xs text-muted mb-2">
            Suma los recibos de gastos y retiros que tengas físicamente. El sistema la cruza contra lo que quedó
            registrado en el turno.
          </p>
          <MoneyInput className="field" value={counts.EGRESOS} onChange={(v) => actualizar('EGRESOS', v)} />
        </div>
        <button
          type="button"
          onClick={onAgregarEgreso}
          className="text-xs font-semibold text-muted hover:text-amberText flex items-center gap-1.5"
        >
          <Icon.plus width={13} height={13} />
          ¿Falta un gasto o retiro por registrar? Agrégalo aquí
        </button>
        <div className="flex gap-3 pt-1">
          <button onClick={onCancel} className="btn-ghost flex-1">
            Cancelar
          </button>
          <button onClick={() => onContinuar(counts)} className="btn-primary flex-1">
            Revisar cierre
          </button>
        </div>
      </div>
    </div>
  )
}

// Paso 2: ahora si se ve esperado vs. contado (CuadreResumen), con los
// descuadres resaltados si los hay, y aqui se pide el PIN que de verdad
// cierra el turno. Volver atras no borra lo contado (ver countsDraft en
// Caja()).
function ConfirmarCierreModal({ counts, baseCash, sales, totalEgresos, onAtras, onCancel, onConfirm, onAgregarEgreso }) {
  const {
    pin,
    setPin,
    valido: pinValido,
    verificando: verificandoPin,
    error: pinError,
    bloqueado: pinBloqueado,
    segundosRestantes: pinSegundosRestantes,
  } = usePinVerificado()
  const [saving, setSaving] = useState(false)

  // Guarda defensiva: entre el click en "Cerrar turno" y que el padre
  // desmonte este modal (ver cerrarTurno en Caja()), puede colarse un render
  // con counts/sales ya en su valor post-cierre. No hay nada util que mostrar
  // ahi, mejor no reventar. Va despues de los hooks: nunca se saltan.
  if (!counts || !sales) return null

  const comparacion = [
    ...METHODS.map((m) => {
      const expected = esperadoPorMetodo(m.key, { baseCash, sales, totalEgresos })
      const counted = Number(counts[m.key]) || 0
      return { method: m.key, expected, counted, difference: counted - expected }
    }),
    {
      method: 'EGRESOS',
      expected: totalEgresos,
      counted: Number(counts.EGRESOS) || 0,
      difference: (Number(counts.EGRESOS) || 0) - totalEgresos,
    },
  ]
  const hayDescuadre = comparacion.some((c) => c.difference !== 0)

  async function confirmar() {
    setSaving(true)
    try {
      await onConfirm(Object.fromEntries(comparacion.map((c) => [c.method, c.counted])), pin)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4" onClick={onCancel}>
      <div onClick={(e) => e.stopPropagation()} className="card w-full max-w-md p-5 space-y-4">
        <h2 className="text-lg font-bold">Confirmar cierre de turno</h2>
        {hayDescuadre ? (
          <p className="text-sm font-semibold text-ocupada border border-ocupada/30 bg-ocupada/10 rounded-xl px-3 py-2.5">
            Hay descuadres entre lo esperado y lo contado. Revísalos antes de cerrar.
          </p>
        ) : (
          <p className="text-sm font-semibold text-libre border border-libre/30 bg-libre/10 rounded-xl px-3 py-2.5">
            Todo cuadrado, sin diferencias.
          </p>
        )}
        <CuadreResumen counts={comparacion} />
        <button
          type="button"
          onClick={onAgregarEgreso}
          className="text-xs font-semibold text-muted hover:text-amberText flex items-center gap-1.5"
        >
          <Icon.plus width={13} height={13} />
          ¿Falta un gasto o retiro por registrar? Agrégalo aquí
        </button>
        <PinField
          pin={pin}
          onChange={setPin}
          verificando={verificandoPin}
          error={pinError}
          bloqueado={pinBloqueado}
          segundosRestantes={pinSegundosRestantes}
          label="PIN de quien cierra"
        />
        <div className="flex gap-3 pt-1">
          <button onClick={onAtras} className="btn-ghost flex-1">
            Atrás
          </button>
          <button onClick={confirmar} disabled={!pinValido || saving} className="btn-primary flex-1">
            {saving ? 'Cerrando…' : 'Cerrar turno'}
          </button>
        </div>
      </div>
    </div>
  )
}

function diffColor(diff) {
  if (diff === 0) return 'text-libre'
  return diff > 0 ? 'text-reservada' : 'text-ocupada'
}

function formatFechaCorta(iso) {
  if (!iso) return ''
  return new Date(iso).toLocaleDateString('es-CO', { weekday: 'short', day: '2-digit', month: 'short' })
}

function formatFechaHora(iso) {
  return `${formatFechaCorta(iso)} ${formatHora(iso)}`
}

function formatHora(iso) {
  if (!iso) return ''
  return new Date(iso).toLocaleTimeString('es-CO', { hour: 'numeric', minute: '2-digit' })
}
