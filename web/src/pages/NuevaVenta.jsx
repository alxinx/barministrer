import { useEffect, useMemo, useRef, useState } from 'react'
import { api, money } from '../lib/api'
import { getSocket } from '../lib/socket'
import { useAuth } from '../context/AuthContext'
import { useShift } from '../context/ShiftContext'
import FloorPlan from '../components/FloorPlan'
import BigMoneyInput from '../components/BigMoneyInput'
import PinField from '../components/PinField'
import { usePinVerificado } from '../hooks/usePinVerificado'
import CerrarCuentaModal from '../components/CerrarCuentaModal'
import DevolverModal from '../components/DevolverModal'
import ConfirmModal from '../components/ConfirmModal'
import VincularClienteModal from '../components/VincularClienteModal'
import VaciarMostradorModal from '../components/VaciarMostradorModal'
import MostradorVencidoModal from '../components/MostradorVencidoModal'
import { mostradorVencido } from '../lib/mesa'
import TableContextMenu from '../components/TableContextMenu'
import TrasladarMesaModal from '../components/TrasladarMesaModal'
import HistorialMesaModal from '../components/HistorialMesaModal'
import ReciboModal from '../components/ReciboModal'
import ComandaModal from '../components/ComandaModal'
import ReimprimirComandaModal from '../components/ReimprimirComandaModal'
import DivisionCuenta from '../components/DivisionCuenta'
import QrDivisionModal from '../components/QrDivisionModal'
import { QR_Y_FIAR_PAUSADOS } from '../lib/division'
import { Icon, zoneIcon } from '../components/Icons'
import { puede } from '../lib/permisos'
import { recetaEnStockMinimo, unidadesDisponibles } from '../lib/recetas'
import { useRecargaEnVivo, AREAS_MERCANCIA } from '../hooks/useRecargaEnVivo'

const estados = [
  { key: 'AVAILABLE', label: 'Disponible', dot: 'bg-libre' },
  { key: 'RESERVED', label: 'Reservada', dot: 'bg-reservada' },
  { key: 'OCCUPIED', label: 'Ocupada', dot: 'bg-ocupada' },
  { key: 'CLOSED', label: 'Cerrada', dot: 'bg-muted' },
]

export default function NuevaVenta() {
  const { session } = useAuth()
  const puedeCobrar = puede(session, 'cobra')
  const puedeDevolver = puede(session, 'devuelveProductos')
  const puedeAprobar = puede(session, 'apruebaPrePedidos')
  const puedeAbrirTurno = puede(session, 'manejaCaja')
  const puedeDescuento = puede(session, 'aplicaDescuentos')
  const [zones, setZones] = useState([])
  const [activeZone, setActiveZone] = useState(null)
  const [table, setTable] = useState(null)
  const [order, setOrder] = useState(null) // cuenta abierta de la mesa, si hay
  const [products, setProducts] = useState([])
  const [search, setSearch] = useState('')
  const { shift, setShift, reload: recargarTurno } = useShift() // compartido con Caja; ShiftContext lo mantiene fresco
  const [avisoVisto, setAvisoVisto] = useState(false)
  const [abriendoTurno, setAbriendoTurno] = useState(false)
  const [cerrando, setCerrando] = useState(false)
  const [devolviendo, setDevolviendo] = useState(null) // item a devolver
  const [eliminandoPrePedido, setEliminandoPrePedido] = useState(null) // item PENDING a quitar, a confirmar
  const [borrandoPrePedido, setBorrandoPrePedido] = useState(false)
  const [vinculando, setVinculando] = useState(false) // modal de cliente de la mesa
  const [clienteDetalle, setClienteDetalle] = useState(null) // saldo real del cliente vinculado
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [justSent, setJustSent] = useState(false) // confirmacion en la tarjeta, no un aviso aparte
  const [popular, setPopular] = useState([]) // [{productId, qty}] mas pedido en la zona activa
  const [menu, setMenu] = useState(null) // {table, x, y} del clic derecho sobre una mesa
  const [seleccionMultiple, setSeleccionMultiple] = useState(() => new Set()) // mesas elegidas para fusionar
  const [menuMultiple, setMenuMultiple] = useState(null) // {tableIds, x, y} del clic derecho sobre la seleccion
  const [fusionando, setFusionando] = useState(false)
  const [trasladando, setTrasladando] = useState(null) // {order, fromTableId} en traslado
  const [historial, setHistorial] = useState(null) // mesa cuyo historial se esta viendo
  const [comandas, setComandas] = useState(null) // comandas de cocina a imprimir, una por pedido
  const [eligiendoComanda, setEligiendoComanda] = useState(false) // cual reimprimir, si hay varias
  const [imprimiendoComanda, setImprimiendoComanda] = useState(false)
  const [recibo, setRecibo] = useState(null) // {order, splitCount} de la ultima cuenta cerrada, para la tirilla
  const [prePedidos, setPrePedidos] = useState([]) // cola de pre-pedidos esperando que el admin los envie
  const [enviandoPrePedido, setEnviandoPrePedido] = useState(false)
  const [ahora, setAhora] = useState(() => Date.now()) // tick para refrescar "hace Xm" sin recargar nada
  const [vuelos, setVuelos] = useState([]) // clones animados "volando" del producto tocado a la cuenta
  const [hayMasEnviados, setHayMasEnviados] = useState(false) // la cuenta desbordo sus 3 filas visibles, hay mas abajo
  const [hayMasArribaEnviados, setHayMasArribaEnviados] = useState(false) // se hizo scroll: quedaron productos tapados arriba

  // abrirVincular crea la cuenta antes de saber si el usuario de verdad va a
  // asociar un cliente; si en ese tiempo ya cambio de mesa, esta referencia es
  // lo que permite notar que la mesa activa ya no es la misma.
  const tableRef = useRef(null)
  useEffect(() => {
    tableRef.current = table
  }, [table])

  // Mismo truco que tableRef: agregarProducto encola sus llamadas (ver mas
  // abajo) y necesita leer la cuenta MAS RECIENTE en cada paso de la cola,
  // no la que habia cuando se definio el closure.
  const ordenRef = useRef(null)
  useEffect(() => {
    ordenRef.current = order
  }, [order])
  const colaAgregarRef = useRef(Promise.resolve())

  const enviadosRef = useRef(null)

  // Tarjeta de destino del "vuelo" al agregar un producto.
  const cuentaCardRef = useRef(null)

  // Cuando la columna de la cuenta crece (muchas lineas de pedido), el
  // encabezado con el numero de mesa se encoge al hacer scroll para que no se
  // coma tanto espacio util. Sin scroll (poco contenido) se queda grande,
  // como manda la UI: el numero de mesa es el heroe.
  const panelRef = useRef(null)
  const [panelCompacto, setPanelCompacto] = useState(false)
  // Ventas de mostrador que quedaron abiertas sin cobrar (ej. el cliente fue
  // a buscar plata): se pueden retomar desde el boton de mostrador.
  const [mostradorAbiertas, setMostradorAbiertas] = useState([])
  const [vaciando, setVaciando] = useState(false)
  const [dividiendo, setDividiendo] = useState(false)
  // Accion elegida en el aviso de mostrador vencido ({orderId, accion}): se
  // abre esa venta y, apenas carga, su modal de cobrar o vaciar.
  const [accionMostrador, setAccionMostrador] = useState(null)
  const [qrDivision, setQrDivision] = useState(false)
  useEffect(() => {
    const el = panelRef.current
    if (!el) return
    function onScroll() {
      setPanelCompacto(el.scrollTop > 24)
    }
    el.addEventListener('scroll', onScroll)
    return () => el.removeEventListener('scroll', onScroll)
  }, [table?.id])

  useEffect(() => {
    api('/zones').then((z) => {
      setZones(z)
      setActiveZone(z[0]?.id || null)
    })
    api('/products').then(setProducts)
    // Al entrar se confirma con el servidor si el turno sigue abierto: pudo
    // cerrarse desde otro equipo mientras se estaba en otra pantalla.
    recargarTurno().catch(() => {})
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // El stock del catalogo ("Agotado") cambia con cada venta, devolucion,
  // compra o merma, de este equipo o de otro: se vuelve a pedir al servidor.
  useRecargaEnVivo(() => api('/products').then(setProducts), { areas: AREAS_MERCANCIA })

  function cargarMostrador() {
    if (!puedeCobrar) return
    api('/orders/open')
      .then((abiertas) => setMostradorAbiertas(abiertas.filter((o) => !o.tableId)))
      .catch(() => {})
  }
  useEffect(cargarMostrador, [puedeCobrar])
  useRecargaEnVivo(cargarMostrador, { areas: ['orders', 'shifts'], activo: puedeCobrar })

  // El numerito de "ocupadas" sobre cada zona es de todo el equipo, no solo
  // de quien lo mira: si otra persona abre o cierra una mesa desde su propio
  // celular, esto se entera por socket en vez de obligar a refrescar la
  // pagina para que el plano deje de mentir.
  useEffect(() => {
    const socket = getSocket()
    function onMesasActualizadas() {
      recargarZonas()
    }
    socket.on('mesas:actualizadas', onMesasActualizadas)
    return () => socket.off('mesas:actualizadas', onMesasActualizadas)
  }, [])

  // Busca la zona de la mesa por su zoneId, no por la pestana activa: al
  // liquidar desde el menu contextual la mesa puede ser de otra zona distinta
  // a la que se esta viendo.
  const tableLabel = table?.mostrador
    ? 'Mostrador'
    : table
    ? `Mesa ${table.number}${zones.find((z) => z.id === table.zoneId)?.name ? ` · ${zones.find((z) => z.id === table.zoneId).name}` : ''}`
    : ''

  // Quien aprueba pre-pedidos ve la cola: trae lo que ya estaba esperando al entrar (el socket solo avisa
  // de lo que pasa despues de conectarse) y se suscribe a lo que llegue o se
  // resuelva en vivo.
  useEffect(() => {
    if (!puedeAprobar) {
      setPrePedidos([]) // le quitaron el permiso con la pantalla abierta
      return
    }
    api('/orders/pending').then(setPrePedidos).catch(() => {})

    const socket = getSocket()
    function onNuevo(p) {
      setPrePedidos((prev) => {
        const existente = prev.find((x) => x.orderId === p.orderId)
        if (!existente) return [...prev, p]
        // Otra ronda sobre la misma cuenta: se junta con la que ya esperaba.
        const meseras = [...new Set([...existente.meseras, ...p.meseras])]
        return prev.map((x) => (x.orderId === p.orderId ? { ...x, meseras } : x))
      })
    }
    function onEnviado({ orderId }) {
      setPrePedidos((prev) => prev.filter((p) => p.orderId !== orderId))
    }
    socket.on('pre-pedido:nuevo', onNuevo)
    socket.on('pre-pedido:enviado', onEnviado)
    // Mismo efecto que "enviado" sobre la cola: si ya no queda nada
    // pendiente en esa mesa, el aviso desaparece igual.
    socket.on('pre-pedido:cancelado', onEnviado)
    return () => {
      socket.off('pre-pedido:nuevo', onNuevo)
      socket.off('pre-pedido:enviado', onEnviado)
      socket.off('pre-pedido:cancelado', onEnviado)
    }
  }, [puedeAprobar])

  // Refresca el "hace Xm" de la cola sin depender de que llegue otro evento.
  useEffect(() => {
    if (!puedeAprobar || prePedidos.length === 0) return
    const id = setInterval(() => setAhora(Date.now()), 30_000)
    return () => clearInterval(id)
  }, [puedeAprobar, prePedidos.length])

  // El aviso de mostrador vencido necesita su propio reloj: no depende de
  // que haya pre-pedidos en cola.
  useEffect(() => {
    if (mostradorAbiertas.length === 0) return
    setAhora(Date.now())
    const id = setInterval(() => setAhora(Date.now()), 30_000)
    return () => clearInterval(id)
  }, [mostradorAbiertas.length])

  // Cambiar de mesa o de zona es cambiar de contexto: la busqueda de la mesa
  // anterior no tiene por que seguir filtrando la de esta.
  useEffect(() => {
    setSearch('')
    if (table?.mostrador) {
      if (table.orderId) api(`/orders/${table.orderId}`).then(setOrder)
      else setOrder(null)
    } else if (table) api(`/orders/by-table/${table.id}`).then(setOrder)
    else setOrder(null)
  }, [table?.id])

  useEffect(() => {
    setSearch('')
    if (activeZone) api(`/products/popular?zoneId=${activeZone}`).then(setPopular)
  }, [activeZone])

  // El saldo real (deuda previa) vive en el modulo de clientes, no en la
  // cuenta: hay que traerlo aparte para avisar si se esta acercando al tope.
  useEffect(() => {
    if (order?.customer?.id) api(`/customers/${order.customer.id}`).then(setClienteDetalle)
    else setClienteDetalle(null)
  }, [order?.customer?.id])

  const zone = zones.find((z) => z.id === activeZone)
  // Toda venta va atada a un turno: sin uno abierto no hay donde registrarla,
  // asi que no se deja ni intentar el envio.
  const turnoAbierto = Boolean(shift)
  // Una mesa cerrada no recibe pedidos: hay que abrirla primero.
  const mesaCerrada = table?.status === 'CLOSED'

  // Alerta de credito: lo que ya debe de antes + lo que lleva en esta cuenta,
  // contra el 90% de su limite. Sin limite (sin tope) no hay nada que avisar.
  const alertaCredito = useMemo(() => {
    if (!clienteDetalle?.creditEnabled || !clienteDetalle.creditLimit) return null
    const limite = Number(clienteDetalle.creditLimit)
    const proyectado = Number(clienteDetalle.balance) + (order?.total || 0)
    if (proyectado < limite * 0.9) return null
    return { proyectado, limite }
  }, [clienteDetalle, order?.total])

  // Sugeridos: los que mas se piden en ESTA zona van primero (la barra no pide
  // lo mismo que el salon). Sin historial todavia, se quedan en el orden del
  // catalogo en vez de desaparecer.
  const sugeridos = useMemo(() => {
    const term = search.trim().toLowerCase()
    const rango = new Map(popular.map((p, i) => [p.productId, i]))
    return products
      .filter((p) => p.available && (p.kind === 'PREPARED' ? p.recipe : p.variants.some((v) => v.active)))
      .filter(
        (p) =>
          !term ||
          p.name.toLowerCase().includes(term) ||
          p.category?.name.toLowerCase().includes(term) ||
          p.category?.parent?.name.toLowerCase().includes(term)
      )
      .sort((a, b) => (rango.get(a.id) ?? Infinity) - (rango.get(b.id) ?? Infinity))
      .slice(0, 8)
  }, [products, search, popular])

  // En mostrador vende quien cobra, aunque no tome pedidos de mesa.
  const puedePedir = puede(session, 'tomaPedidos') || Boolean(table?.mostrador && puedeCobrar)
  const itemsActivos = order?.items?.filter((i) => i.status === 'ACTIVE') || []
  // Preparados de cocina ya aprobados que la cocina todavia no tiene en papel
  // (mismo filtro que POST /orders/:id/comanda).
  const paraComanda = itemsActivos.filter(
    (i) => i.product?.kind === 'PREPARED' && i.product.recipe?.preparaEnCocina && i.comandaNumber == null
  )
  // Comandas que ya salieron en esta cuenta, la mas reciente primero.
  const comandasImpresas = [...new Set(itemsActivos.map((i) => i.comandaNumber).filter((n) => n != null))]
    .sort((a, b) => b - a)
    .map((numero) => ({ numero, items: itemsActivos.filter((i) => i.comandaNumber === numero) }))
  const hayComanda = paraComanda.length > 0 || comandasImpresas.length > 0
  let textoComanda = `${comandasImpresas.length} impresas`
  if (paraComanda.length) textoComanda = `${paraComanda.reduce((n, i) => n + i.qty, 0)} para cocina`
  else if (comandasImpresas.length === 1) textoComanda = `#${comandasImpresas[0].numero}`
  const itemsPendientes = order?.items?.filter((i) => i.status === 'PENDING') || []
  // Al operador le importa lo ultimo que mando a la barra, no lo primero: la
  // API devuelve order.items en orden cronologico (lo necesita el recibo y el
  // historial), asi que aca se invierte solo para esta lista.
  const itemsEnviados = (order?.items?.filter((i) => i.status !== 'PENDING') || []).slice().reverse()

  // Indicadores de "hay mas arriba/abajo" del recuadro de la cuenta (pre-pedido
  // + enviados, alto fijo -- ver el comentario en el JSX).
  useEffect(() => {
    const el = enviadosRef.current
    if (!el) {
      setHayMasEnviados(false)
      setHayMasArribaEnviados(false)
      return
    }
    const check = () => {
      setHayMasEnviados(el.scrollHeight - el.scrollTop - el.clientHeight > 1)
      setHayMasArribaEnviados(el.scrollTop > 1)
    }
    check()
    el.addEventListener('scroll', check)
    return () => el.removeEventListener('scroll', check)
  }, [itemsEnviados, itemsPendientes])

  const pendingTableIds = useMemo(() => new Set(prePedidos.map((p) => p.tableId)), [prePedidos])
  const elapsedByTable = useMemo(
    () => Object.fromEntries(prePedidos.map((p) => [p.tableId, `hace ${minutosDesde(p.since, ahora)}m`])),
    [prePedidos, ahora]
  )

  // Mesas fusionadas temporalmente en la zona activa (principal y satelites):
  // solo para pintar el link visual, la cuenta compartida ya la resuelve el
  // backend sin que esto importe.
  const linkedIds = useMemo(() => {
    const ids = new Set()
    for (const t of zone?.tables || []) {
      if (t.groupId) {
        ids.add(t.id)
        ids.add(t.groupId)
      }
    }
    return ids
  }, [zone])

  async function recargarZonas() {
    setZones(await api('/zones'))
  }

  function show(err) {
    setError(err.message)
    setTimeout(() => setError(''), 4000)
  }
  function notify(msg) {
    setNotice(msg)
    setTimeout(() => setNotice(''), 2500)
  }

  // Vuelo visual del producto tocado hasta la tarjeta de "Cuenta de la mesa":
  // nada de estado real, solo un clon que recorre la distancia y desaparece,
  // para que agregar no se sienta invisible cuando hay que bajar a ver la
  // cuenta. sourceEl es el boton tocado (no el evento: con varios taps
  // seguidos un SyntheticEvent reciclado ya no sirve para medir posicion).
  function lanzarVuelo(product, sourceEl) {
    if (!sourceEl || !cuentaCardRef.current) return
    const from = sourceEl.getBoundingClientRect()
    const to = cuentaCardRef.current.getBoundingClientRect()
    const id = `${Date.now()}-${Math.random()}`
    setVuelos((prev) => [
      ...prev,
      {
        id,
        imageUrl: product.imageUrl,
        color: product.category.color,
        inicial: product.name.slice(0, 2).toUpperCase(),
        fromX: from.left + from.width / 2 - 18,
        fromY: from.top + from.height / 2 - 18,
        toX: to.left + 24,
        toY: to.top + 24,
      },
    ])
    setTimeout(() => setVuelos((prev) => prev.filter((v) => v.id !== id)), 550)
  }

  async function abrirTurnoInline(baseCash, pin) {
    const nuevo = await api('/shifts', { method: 'POST', body: { baseCash, pin } })
    setShift(nuevo)
  }

  // Tocar un producto lo manda a la cuenta de una, sin paso intermedio: si la
  // mesa no tiene cuenta abierta se crea, si ya tiene se suma. Cada toque
  // queda como su propia linea (nunca se fusiona con un toque anterior del
  // mismo producto) para que "devolver sin justificar" (ver DevolverModal)
  // corrija ese toque puntual sin arrastrar los demas. Los toques se
  // encolan: si llegan varios seguidos antes de que el primero responda, se
  // procesan en orden en vez de competir por crear la cuenta dos veces.
  function agregarProducto(product, sourceEl) {
    lanzarVuelo(product, sourceEl)
    if (!tableRef.current) return

    // Sin turno abierto no hay a donde mandar el pedido: se ofrece abrir
    // caja en vez de intentar y fallar (igual que el candado de
    // SinTurnoOverlay, pero disparado por el primer toque de un producto).
    if (!turnoAbierto) {
      if (puedeAbrirTurno) setAbriendoTurno(true)
      else show({ message: 'No hay un turno abierto. Avísale al cajero que abra caja.' })
      return
    }

    let item
    if (product.kind === 'PREPARED') {
      if (!product.recipe) return
      item = { productId: product.id, qty: 1 }
    } else {
      const variant = product.variants.find((v) => v.active)
      if (!variant) return
      item = { variantId: variant.id, qty: 1 }
    }

    const mesaId = tableRef.current.id
    colaAgregarRef.current = colaAgregarRef.current.then(async () => {
      if (tableRef.current?.id !== mesaId) return // cambio de mesa mientras esperaba su turno en la cola
      setError('')
      try {
        let actual = ordenRef.current
        if (!actual) {
          actual = await crearCuenta(tableRef.current)
          ordenRef.current = actual
          setOrder(actual)
        }
        const actualizada = await api(`/orders/${actual.id}/items`, { method: 'POST', body: { items: [item] } })
        ordenRef.current = actualizada
        setOrder(actualizada)
        setJustSent(true)
        setTimeout(() => setJustSent(false), 1300)
        recargarZonas()
      } catch (err) {
        // err.queued = true: el agente offline encoló la operación, no es un
        // fallo real — se muestra en ámbar (notify) en vez de rojo (show).
        if (err.queued) notify(err.message)
        else show(err)
      }
    })
  }

  // El admin aprueba el pre-pedido que dejo la mesera: recien ahi los items
  // pasan a activos, suman al total y quedan listos para la barra.
  async function enviarPrePedido() {
    setEnviandoPrePedido(true)
    setError('')
    try {
      const actualizada = await api(`/orders/${order.id}/send`, { method: 'POST' })
      setOrder(actualizada)
      recargarZonas()
    } catch (err) {
      if (err.queued) notify(err.message)
      else show(err)
    } finally {
      setEnviandoPrePedido(false)
    }
  }

  // Numera y marca en el servidor lo que va a cocina, y recien con esa
  // respuesta imprime: asi el numero del papel es el mismo que quedo
  // guardado y la siguiente comanda no repite estas lineas. El servidor da una
  // comanda por pedido: se repite hasta que no quede nada pendiente.
  async function imprimirComandas() {
    setImprimiendoComanda(true)
    setError('')
    const nuevas = []
    try {
      let nueva
      do {
        nueva = await api(`/orders/${order.id}/comanda`, { method: 'POST' })
        nuevas.push(nueva)
      } while (nueva.pendientes > 0)
    } catch (err) {
      show(err)
    } finally {
      // Aunque una falle, las que ya se numeraron tienen que salir en papel.
      if (nuevas.length) {
        setComandas(nuevas)
        api(`/orders/${order.id}`).then(setOrder).catch(show)
      }
      setImprimiendoComanda(false)
    }
  }

  // Vuelve a sacar una comanda ya numerada (se acabo el papel, se perdio): el
  // mismo numero, sin gastar uno nuevo. Se arma con la cuenta recien pedida,
  // no con la que esta en pantalla: si otro equipo devolvio un plato, la
  // cocina no debe recibirlo de nuevo.
  async function reimprimirComanda(numero) {
    setEligiendoComanda(false)
    setImprimiendoComanda(true)
    setError('')
    try {
      const actual = await api(`/orders/${order.id}`)
      setOrder(actual)
      const items = actual.items.filter((i) => i.status === 'ACTIVE' && i.comandaNumber === numero)
      if (!items.length) {
        setError(`Todos los productos de la comanda #${numero} ya se devolvieron: no hay nada que reimprimir`)
        return
      }
      setComandas([
        {
          numero,
          reimpresion: true,
          mesa: actual.table?.number ?? null, // null = mostrador
          createdAt: new Date(),
          impresoPor: session?.user.name || null,
          items,
        },
      ])
    } catch (err) {
      show(err)
    } finally {
      setImprimiendoComanda(false)
    }
  }

  // Un solo boton para la cocina: lo nuevo va primero; sin nada nuevo,
  // reimprime (y solo pregunta cual si hay mas de una).
  function tocarComanda() {
    if (paraComanda.length) imprimirComandas()
    else if (comandasImpresas.length === 1) reimprimirComanda(comandasImpresas[0].numero)
    else setEligiendoComanda(true)
  }

  function manejarDevuelto() {
    setDevolviendo(null)
    api(`/orders/${order.id}`).then(setOrder)
  }

  // Quitar una linea del pre-pedido antes de enviarla a la barra: todavia es
  // un borrador, por eso solo pide confirmar (sin PIN ni motivo, a
  // diferencia de devolver algo ya servido).
  async function eliminarPrePedido() {
    if (!eliminandoPrePedido) return
    setBorrandoPrePedido(true)
    try {
      const actualizada = await api(`/orders/${order.id}/items/${eliminandoPrePedido.id}`, { method: 'DELETE' })
      setOrder(actualizada)
      setEliminandoPrePedido(null)
    } catch (err) {
      if (err.queued) notify(err.message)
      else show(err)
    } finally {
      setBorrandoPrePedido(false)
    }
  }

  // Abre la cuenta de la mesa elegida, o una venta de mostrador nueva (sin
  // mesa). La de mostrador queda anotada en el contexto para que, si el
  // cajero se va a otra mesa y vuelve, se retome esa misma cuenta.
  async function crearCuenta(contexto) {
    if (!contexto.mostrador) return api('/orders', { method: 'POST', body: { tableId: contexto.id } })
    const nueva = await api('/orders', { method: 'POST', body: { mostrador: true } })
    setTable((prev) => (prev?.id === contexto.id ? { ...prev, orderId: nueva.id } : prev))
    cargarMostrador()
    return nueva
  }

  // Cada clic es un cliente distinto: un contexto nuevo, sin cuenta hasta
  // que se toque el primer producto (asi un clic por error no deja una
  // cuenta vacia abierta).
  function abrirMostrador(orderId = null) {
    setTable({
      id: orderId ? `mostrador-${orderId}` : `mostrador-nueva-${Date.now()}`,
      mostrador: true,
      number: 'Mostrador',
      status: 'OCCUPIED',
      orderId,
    })
  }

  // Ventas de mostrador de mas de 10 minutos: se atienden una por una. El
  // aviso no tapa un cobro, una devolucion o un traslado que el cajero ya
  // tenga abierto: aparece apenas termine.
  const mostradorVencidas = mostradorAbiertas.filter((o) => mostradorVencido(o, ahora))
  const ocupadoEnOtroModal = cerrando || dividiendo || vaciando || trasladando || recibo || accionMostrador
  const vencidaActual = !ocupadoEnOtroModal ? mostradorVencidas[0] : null

  function resolverVencida(o, accion) {
    if (accion === 'mesa') return setTrasladando({ order: o, fromTableId: null })
    setAccionMostrador({ orderId: o.id, accion })
    if (table?.mostrador && table.orderId === o.id && order?.id === o.id) return
    abrirMostrador(o.id)
  }

  useEffect(() => {
    if (!accionMostrador || order?.id !== accionMostrador.orderId) return
    if (accionMostrador.accion === 'cobrar') setCerrando(true)
    else setVaciando(true)
    setAccionMostrador(null)
  }, [accionMostrador, order?.id])

  const moduloDivision = Boolean(session?.tenant?.moduloDivisionCuenta)
  const cuentaDividida = moduloDivision && (order?.subAccounts?.length ?? 0) > 0

  // "Cerrar cuenta" de una cuenta que ya se esta dividiendo va directo a la
  // division: el cobro normal ya no aplica si alguien pago su parte.
  function abrirCobro() {
    if (cuentaDividida) setDividiendo(true)
    else setCerrando(true)
  }

  // Cuando la ultima persona paga, la cuenta se cierra sola en el servidor:
  // aqui solo se muestra la factura y se libera la pantalla.
  async function divisionCerrada() {
    const cerrada = await api(`/orders/${order.id}`)
    setDividiendo(false)
    setRecibo({ order: cerrada, splitCount: 1 })
    setOrder(null)
    setTable(null)
    recargarZonas()
    cargarMostrador()
  }

  // Vaciar deja la venta de mostrador sin efecto (los productos vuelven al
  // inventario): se cierra el panel como al cobrar, pero sin tirilla.
  function vaciarMostrador() {
    setVaciando(false)
    setOrder(null)
    setTable(null)
    cargarMostrador()
  }

  async function cerrarCuenta(payload) {
    const cerrada = await api(`/orders/${order.id}/close`, { method: 'POST', body: payload })
    setCerrando(false)
    setRecibo({ order: cerrada, splitCount: payload.splitCount || 1 })
    setOrder(null)
    setTable(null)
    recargarZonas()
    cargarMostrador()
  }

  // Doble clic en la tarjeta de la mesa: si todavia no hay cuenta abierta, se
  // abre una (vacia) para poder asociarle un cliente desde ya, antes incluso
  // de pedir algo.
  async function abrirVincular() {
    if (!table || mesaCerrada) return
    const tableIdAlAbrir = table.id
    if (!order) {
      try {
        const nueva = await crearCuenta(table)
        recargarZonas()
        // Si mientras se creaba la cuenta el usuario ya selecciono otra mesa,
        // no le metemos encima el estado ni el modal de la mesa anterior.
        if (tableRef.current?.id !== tableIdAlAbrir) return
        setOrder(nueva)
      } catch (err) {
        if (err.queued) notify(err.message)
        else show(err)
        return
      }
    }
    setVinculando(true)
  }

  function manejarVinculado(actualizada) {
    setOrder(actualizada)
    setVinculando(false)
    // El plano pinta el nombre del cliente desde zones.tables, no desde
    // `order`: sin esto quedaba desactualizado hasta el proximo evento que
    // disparara recargarZonas (otro pedido, por ejemplo).
    recargarZonas()
  }

  // Saltar desde la cola de pre-pedidos directo a la mesa que lo mando,
  // aunque este en otra zona.
  function irAMesa(p) {
    setActiveZone(p.zoneId)
    const z = zones.find((zz) => zz.id === p.zoneId)
    const t = z?.tables.find((tt) => tt.id === p.tableId)
    if (t) setTable(t)
  }

  // Clic derecho sobre una mesa: acciones rapidas sin tener que entrar primero
  // a la cuenta. Cambiar el estado es operacion, cualquier rol puede hacerlo.
  async function cambiarEstadoMesa(t, status) {
    try {
      await api(`/tables/${t.id}`, { method: 'PATCH', body: { status } })
      recargarZonas()
      setTable((prev) => (prev?.id === t.id ? { ...prev, status } : prev))
    } catch (err) {
      if (err.queued) notify(err.message)
      else show(err)
    }
  }

  // Una mesa cerrada no recibe pedidos hasta que se abre de nuevo.
  function abrirMesa(t) {
    return cambiarEstadoMesa(t, 'AVAILABLE')
  }

  async function liquidarDesdeMenu(t) {
    try {
      const actual = await api(`/orders/by-table/${t.id}`)
      if (!actual) return show({ message: 'Esa mesa no tiene una cuenta abierta' })
      setTable(t)
      setOrder(actual)
      if (moduloDivision && actual.subAccounts?.length) setDividiendo(true)
      else setCerrando(true)
    } catch (err) {
      show(err)
    }
  }

  async function abrirTraslado(t) {
    try {
      const actual = await api(`/orders/by-table/${t.id}`)
      if (!actual) return show({ message: 'Esa mesa no tiene una cuenta abierta' })
      setTrasladando({ order: actual, fromTableId: t.id })
    } catch (err) {
      show(err)
    }
  }

  function manejarTrasladado() {
    const eraLaMesaActual =
      table?.id === trasladando?.fromTableId || (table?.mostrador && table.orderId === trasladando?.order.id)
    setTrasladando(null)
    cargarMostrador()
    if (eraLaMesaActual) {
      setTable(null)
      setOrder(null)
    }
    notify('Cuenta trasladada')
    recargarZonas()
  }

  // --- Fusionar mesas temporalmente (cuenta grande repartida en varias) ----
  // Ctrl+clic o arrastrar un recuadro va armando este set; clic derecho sobre
  // alguna de las elegidas abre el menu para confirmar. Separarlas de nuevo
  // no hace falta: se sueltan solas al cerrar esa cuenta (ver backend).
  function alternarSeleccionMultiple(id) {
    setSeleccionMultiple((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  function elegirRango(ids) {
    setSeleccionMultiple(new Set(ids))
  }

  function abrirMenuMultiple(ids, e) {
    if (ids.length < 2) return
    setMenuMultiple({ tableIds: ids, x: e.clientX, y: e.clientY })
  }

  async function fusionarMesas(tableIds) {
    setFusionando(true)
    try {
      await api('/tables/group', { method: 'POST', body: { tableIds } })
      setSeleccionMultiple(new Set())
      notify('Mesas fusionadas')
      recargarZonas()
    } catch (err) {
      show(err)
    } finally {
      setFusionando(false)
    }
  }

  async function separarMesas(tableIds) {
    setFusionando(true)
    try {
      await api('/tables/ungroup', { method: 'POST', body: { tableIds } })
      setSeleccionMultiple(new Set())
      setMenuMultiple(null)
      notify('Mesas separadas')
      recargarZonas()
    } catch (err) {
      show(err)
    } finally {
      setFusionando(false)
    }
  }

  // Si todo lo seleccionado ya es la MISMA fusion activa, el clic derecho
  // ofrece separarlas en vez de fusionarlas de nuevo (lo cual fallaria igual
  // del lado del servidor, pero asi el menu dice lo que de verdad va a pasar).
  function esMismaFusionActiva(ids) {
    const mesas = ids.map((id) => zone?.tables.find((t) => t.id === id)).filter(Boolean)
    if (mesas.length !== ids.length) return false
    const anclas = new Set(mesas.map((t) => t.groupId || t.id))
    if (anclas.size !== 1) return false
    const anclaId = [...anclas][0]
    const miembros = zone.tables.filter((t) => t.id === anclaId || t.groupId === anclaId).length
    return miembros >= 2
  }

  const menuItemsMultiple = menuMultiple
    ? esMismaFusionActiva(menuMultiple.tableIds)
      ? [
          {
            label: fusionando ? 'Separando…' : `Separar ${menuMultiple.tableIds.length} mesas de la fusión`,
            disabled: fusionando,
            onClick: () => separarMesas(menuMultiple.tableIds),
          },
        ]
      : [
          {
            label: fusionando ? 'Fusionando…' : `Fusionar ${menuMultiple.tableIds.length} mesas`,
            disabled: fusionando,
            onClick: () => fusionarMesas(menuMultiple.tableIds),
          },
        ]
    : []

  const menuItems = menu
    ? [
        // Cerrada no deja hacer nada mas hasta abrirla: por eso va primero y
        // suelta el resto de opciones (reservar, ocupar) mientras tanto.
        ...(menu.table.status === 'CLOSED'
          ? [{ label: 'Abrir mesa', onClick: () => abrirMesa(menu.table) }, { divider: true }]
          : []),
        {
          label: menu.table.status === 'RESERVED' ? 'Quitar reserva' : 'Reservar',
          disabled: menu.table.status === 'CLOSED',
          onClick: () =>
            cambiarEstadoMesa(menu.table, menu.table.status === 'RESERVED' ? 'AVAILABLE' : 'RESERVED'),
        },
        {
          label: menu.table.status === 'OCCUPIED' ? 'Marcar disponible' : 'Marcar ocupada',
          disabled: menu.table.status === 'CLOSED',
          onClick: () =>
            cambiarEstadoMesa(menu.table, menu.table.status === 'OCCUPIED' ? 'AVAILABLE' : 'OCCUPIED'),
        },
        {
          label: menu.table.status === 'CLOSED' ? 'Ya está cerrada' : 'Cerrada',
          disabled: menu.table.status === 'CLOSED',
          onClick: () => cambiarEstadoMesa(menu.table, 'CLOSED'),
        },
        { divider: true },
        {
          label: 'Liquidar cuenta',
          disabled: !puedeCobrar || menu.table.status !== 'OCCUPIED',
          onClick: () => liquidarDesdeMenu(menu.table),
        },
        {
          label: 'Trasladar cuenta a otra mesa',
          disabled: menu.table.status !== 'OCCUPIED',
          onClick: () => abrirTraslado(menu.table),
        },
        ...(linkedIds.has(menu.table.id)
          ? [{ label: 'Separar de la fusión', onClick: () => separarMesas([menu.table.id]) }]
          : []),
        { divider: true },
        {
          label: 'Historial',
          onClick: () => setHistorial(menu.table),
        },
      ]
    : []

  return (
    <div className="p-5 md:p-7 max-w-[1500px] mx-auto">
      {vuelos.map((v) => (
        <span
          key={v.id}
          aria-hidden
          className="fixed z-50 top-0 left-0 w-9 h-9 rounded-lg grid place-items-center overflow-hidden
                     text-[11px] font-bold text-night pointer-events-none animate-vuelo-agregar"
          style={{
            '--vuelo-from': `translate(${v.fromX}px, ${v.fromY}px)`,
            '--vuelo-to': `translate(${v.toX}px, ${v.toY}px) scale(0.35)`,
            background: !v.imageUrl ? v.color : undefined,
          }}
        >
          {v.imageUrl ? <img src={v.imageUrl} alt="" className="w-full h-full object-contain" /> : v.inicial}
        </span>
      ))}

      <header className="mb-6">
        <h1 className="text-2xl font-bold">POS y pedidos</h1>
      </header>

      {error && (
        <p className="mb-4 text-sm text-ocupada border border-ocupada/30 bg-ocupada/10 rounded-xl px-3 py-2.5">
          {error}
        </p>
      )}
      {notice && (
        <p className="mb-4 text-sm text-amberText border border-amber/30 bg-amber/10 rounded-xl px-3 py-2.5">
          {notice}
        </p>
      )}

      {shift !== undefined && !turnoAbierto && !avisoVisto && (
        <SinTurnoOverlay
          puedeAbrirTurno={puedeAbrirTurno}
          onDismiss={() => setAvisoVisto(true)}
          onAbrir={abrirTurnoInline}
        />
      )}

      {abriendoTurno && (
        <AbrirTurnoModal onCancel={() => setAbriendoTurno(false)} onAbrir={abrirTurnoInline} />
      )}

      <div className="grid xl:grid-cols-[1fr_380px] gap-5 items-start">
        {/* min-w-0: sin esto, un grid item no encoge por debajo del ancho
            intrinseco de su contenido (el plano, con su aspect-ratio), y en
            pantallas anchas eso empuja la columna derecha fuera de la
            pantalla en vez de dejar que el plano se achique. */}
        <section className="min-w-0">
          <div className="flex gap-2 flex-wrap mb-4">
            {zones.map((z) => {
              const I = zoneIcon[z.icon] || Icon.tables
              const abiertas = z.tables.filter((t) => t.status === 'OCCUPIED').length
              return (
                <button
                  key={z.id}
                  onClick={() => {
                    setActiveZone(z.id)
                    setSeleccionMultiple(new Set())
                  }}
                  className={`relative flex items-center gap-2 h-11 px-4 rounded-xl text-sm font-semibold border transition-colors ${
                    z.id === activeZone
                      ? 'bg-amber text-night border-amber'
                      : 'bg-surface text-muted border-edge hover:text-ink'
                  }`}
                >
                  <I />
                  {z.name}
                  {abiertas > 0 && (
                    // text-white fijo, no text-ink: en el tema sepia ink es
                    // casi negro y se pierde contra el rojo de fondo.
                    <span
                      className="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full bg-ocupada text-white
                                 text-[10px] font-bold grid place-items-center border-2 border-night"
                    >
                      {abiertas}
                    </span>
                  )}
                </button>
              )
            })}
            {puedeCobrar && (
              <BotonMostrador
                activo={Boolean(table?.mostrador)}
                abiertas={mostradorAbiertas}
                onNueva={() => abrirMostrador()}
                onRetomar={(o) => abrirMostrador(o.id)}
              />
            )}
          </div>

          <FloorPlan
            zone={zone}
            selectedId={table?.id}
            onSelect={(_kind, item) => setTable(item)}
            // El clic derecho (reservar, cerrar, liquidar, fusionar) es para
            // quien administra el salon, no para quien solo toma pedidos: la
            // mesera sigue abriendo mesas con clic normal, pero no le
            // aparece el menu de contexto ni la seleccion multiple.
            onContextMenu={puedeAprobar || puedeCobrar ? (t, e) => setMenu({ table: t, x: e.clientX, y: e.clientY }) : undefined}
            pendingIds={puedeAprobar ? pendingTableIds : undefined}
            elapsedByTable={puedeAprobar ? elapsedByTable : undefined}
            multiSelectable={puedeAprobar || puedeCobrar}
            selectedIds={seleccionMultiple}
            onToggleSelect={alternarSeleccionMultiple}
            onSelectRange={elegirRango}
            onMultiContextMenu={abrirMenuMultiple}
            linkedIds={linkedIds}
          />

          <div className="flex items-center gap-4 flex-wrap mt-4 text-xs text-muted">
            {estados.map((e) => (
              <span key={e.key} className="flex items-center gap-1.5">
                <span className={`w-2 h-2 rounded-full ${e.dot}`} />
                {e.label}
              </span>
            ))}
            {seleccionMultiple.size > 0 && (
              <span className="flex items-center gap-2 ml-auto text-amberText font-semibold">
                {seleccionMultiple.size} mesa{seleccionMultiple.size > 1 ? 's' : ''} seleccionada
                {seleccionMultiple.size > 1 ? 's' : ''} · clic derecho para fusionar
                <button
                  type="button"
                  onClick={() => setSeleccionMultiple(new Set())}
                  className="text-muted hover:text-ink underline font-normal"
                >
                  limpiar
                </button>
              </span>
            )}
          </div>
        </section>

        <aside className="space-y-4">
          {puedeAprobar && prePedidos.length > 0 && (
            <section className="card p-4 space-y-2.5 border-warning/40 animate-pre-pedido-buzz">
              <h2 className="font-semibold flex items-center gap-2">
                <Icon.bell width={18} height={18} className="text-warningText" />
                Pre-pedidos esperando envío
              </h2>
              {prePedidos.map((p) => {
                // Entre mas lleva esperando, mas urgente se ve: de un tono
                // casi negro a rojo en 5 minutos (el CSS hace el crawl solo,
                // sincronizado con animationDelay negativo), y pasado ese
                // punto se cambia el brillo suave por la variante
                // estroboscopica para que sea imposible no notarla.
                const antiguedad = antiguedadMs(p.since, ahora)
                const esCritico = antiguedad >= PRE_PEDIDO_CRITICO_MS
                return (
                  <button
                    key={p.orderId}
                    type="button"
                    onClick={() => irAMesa(p)}
                    style={!esCritico ? { animationDelay: `-${antiguedad}ms` } : undefined}
                    className={`w-full flex items-center gap-3 border rounded-xl px-3 py-2.5 text-left transition-colors
                                ${
                                  esCritico
                                    ? 'border-2 border-ocupada animate-pre-pedido-critico'
                                    : 'border-2 animate-pre-pedido-urgencia'
                                }`}
                  >
                    {/* Chip en superficie del tema con borde y numero en el
                        rojo del tema: 4.8:1 o mas en los 4 temas. */}
                    <span className="w-10 h-10 rounded-xl bg-surface border-2 border-ocupada grid place-items-center text-ocupada text-lg font-bold shrink-0">
                      {p.tableNumber}
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-semibold text-ink truncate">
                        {p.zoneName} · {p.meseras.join(', ') || 'Sin registrar'}
                      </p>
                      <p className="text-xs font-medium text-muted">hace {minutosDesde(p.since, ahora)}m</p>
                    </div>
                  </button>
                )
              })}
            </section>
          )}

          {/* Debajo de "xl" (donde el plano y la cuenta dejan de ir lado a
              lado) tocar una mesa despliega esto como un panel desde la
              derecha, en vez de empujarlo mas abajo: evita que el operador
              tenga que bajar para ver que puede pedir. El punto de quiebre es
              xl (1280px), no el lg (1024px) de Tailwind: entre esos dos el
              plano se sentia apretado por la columna fija de 380px -- mejor
              que el menu solo aparezca al tocar una mesa hasta que de verdad
              sobre espacio para los dos lado a lado. */}
          {table && (
            <div className="xl:hidden fixed inset-0 z-30 bg-black/60" onClick={() => setTable(null)} />
          )}
          <div
            ref={panelRef}
            className={`fixed inset-y-0 right-0 z-40 w-full max-w-[480px] bg-canvas p-4 overflow-y-auto shadow-2xl
                         space-y-4 transition-transform duration-300
                         ${table ? 'translate-x-0' : 'translate-x-full'}
                         xl:static xl:translate-x-0 xl:z-auto xl:w-auto xl:max-w-none xl:bg-transparent
                         xl:p-0 xl:shadow-none xl:space-y-4`}
          >
            <button
              type="button"
              onClick={() => setTable(null)}
              className="xl:hidden flex items-center gap-1.5 text-sm text-muted hover:text-ink"
            >
              <Icon.chevronLeft width={16} height={16} />
              Volver al plano
            </button>

          {!table && (
            <div className="card p-4">
              <p className="text-sm text-muted">
                Toca una mesa del plano para abrir su cuenta
                {puedeCobrar ? ', o usa “Venta de mostrador” si es para llevar.' : '.'}
              </p>
            </div>
          )}

          {table && mesaCerrada && (
            <div className="card p-4 text-center space-y-3" onDoubleClick={abrirVincular}>
              <div className="flex items-baseline justify-between gap-3">
                <p className="font-semibold truncate">{zone?.name}</p>
                <span className="font-extrabold text-amberText text-mesa shrink-0">{table.number}</span>
              </div>
              <p className="text-sm text-muted">
                Esta mesa está cerrada. Ábrela para poder agregar pedidos.
              </p>
              <button onClick={() => abrirMesa(table)} className="btn-primary w-full">
                Abrir mesa
              </button>
            </div>
          )}

          {table && !mesaCerrada && (
          <>
          <div
            ref={cuentaCardRef}
            className={`card select-none sticky top-0 z-10 transition-[padding] duration-200 ${
              panelCompacto ? 'p-2' : 'p-4'
            } ${justSent ? 'animate-card-confirm' : ''}`}
            onDoubleClick={abrirVincular}
          >
            {/* Una sola tarjeta: titulo + numero de mesa fusionados en el
                encabezado (antes eran dos tarjetas separadas, desperdiciaban
                espacio vertical). El numero sigue siendo el heroe -- se
                encoge igual que antes al hacer scroll con contenido largo. */}
            <div className="flex items-baseline justify-between gap-3 mb-3">
              <div className="min-w-0">
                <h2 className="font-semibold flex items-center gap-2 truncate">
                  {table.mostrador ? 'Venta de mostrador' : 'Cuenta de la mesa'}
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation()
                      abrirVincular()
                    }}
                    title={order?.customer ? 'Cambiar cliente de la mesa' : 'Asignar cliente a la mesa'}
                    className="relative inline-flex items-center justify-center w-6 h-6 rounded-full
                               bg-amber/15 text-amberText hover:bg-amber/25 transition-colors shrink-0"
                  >
                    <Icon.users width={13} height={13} />
                    <span className="absolute -right-1 -bottom-1 w-3.5 h-3.5 rounded-full bg-amber text-night grid place-items-center">
                      <Icon.plus width={8} height={8} strokeWidth={2.4} />
                    </span>
                  </button>
                  {justSent && (
                    <span className="inline-flex items-center justify-center w-5 h-5 rounded-full bg-libre/15 animate-check-pop shrink-0">
                      <svg viewBox="0 0 24 24" className="w-3 h-3">
                        <path
                          d="M5 13l4 4L19 7"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="3"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          pathLength="1"
                          strokeDasharray="1"
                          strokeDashoffset="1"
                          className="text-libre animate-check-draw"
                        />
                      </svg>
                    </span>
                  )}
                </h2>
                {!panelCompacto &&
                  (order?.openedBy ? (
                    <p className="text-xs text-muted mt-0.5">
                      Abrió {order.openedBy.name} · {formatHora(order.openedAt)}
                    </p>
                  ) : (
                    <p className="text-xs text-muted mt-0.5">
                      {table.mostrador
                        ? 'Para llevar, sin ocupar mesa'
                        : `${table.seats} puestos · Doble clic para asociar un cliente`}
                    </p>
                  ))}
              </div>
              {table.mostrador ? (
                <span
                  className={`rounded-xl bg-amber/15 text-amberText grid place-items-center shrink-0 transition-all duration-200 ${
                    panelCompacto ? 'w-8 h-8' : 'w-14 h-14'
                  }`}
                  aria-hidden="true"
                >
                  <Icon.receipt width={panelCompacto ? 16 : 28} height={panelCompacto ? 16 : 28} />
                </span>
              ) : (
                <span
                  className={`font-extrabold text-amberText transition-all duration-200 shrink-0 ${
                    panelCompacto ? 'text-xl' : 'text-mesa'
                  }`}
                >
                  {table.number}
                </span>
              )}
            </div>

            {order?.customer && (
              <p className="text-sm text-muted mb-3">
                A nombre de{' '}
                <span className="text-ink font-semibold">
                  {order.customer.firstName} {order.customer.lastName}
                </span>
                {order.customer.alias && ` (${order.customer.alias})`}
              </p>
            )}

            {alertaCredito && (
              <p className="mb-3 text-sm text-reservada border border-reservada/30 bg-reservada/10 rounded-xl px-3 py-2.5">
                {order.customer.firstName} va en {money(alertaCredito.proyectado)} de su límite de{' '}
                {money(alertaCredito.limite)} ({Math.round((alertaCredito.proyectado / alertaCredito.limite) * 100)}%
                entre lo que debe y lo que lleva aquí).
              </p>
            )}

            {/* Altura FIJA desde que se abre la mesa, este vacia o llena: la
                tarjeta es sticky y "Productos sugeridos" va justo debajo, asi
                que cualquier cambio de alto aqui movia el producto que se
                acababa de tocar (el primer producto la hacia crecer ~200px y
                el operador tenia que volver a bajar para darle otra vez). Por
                eso pre-pedido y enviados comparten un solo recuadro con scroll
                interno, y el total y los botones de abajo estan siempre. */}
            <div className="relative mb-4">
              <div ref={enviadosRef} className="h-36 overflow-y-auto scroll-smooth pr-1 space-y-2.5">
                {itemsPendientes.length === 0 && itemsEnviados.length === 0 && (
                  <p className="h-full grid place-items-center text-center text-sm text-muted px-4">
                    Nada agregado todavía. Toca un producto de abajo para empezar el pedido.
                  </p>
                )}

                {itemsPendientes.length > 0 && (
                  <div className="space-y-2.5 bg-warning/10 border border-warning/40 rounded-xl p-3">
                    <p className="text-xs font-semibold text-warningText flex items-center gap-1.5">
                      <Icon.bell width={14} height={14} />
                      Pre-pedido de {[...new Set(itemsPendientes.map((i) => i.createdBy?.name).filter(Boolean))].join(', ') || 'la mesera'}
                    </p>
                    {itemsPendientes.map((it) => (
                      <div key={it.id} className="flex items-center gap-3">
                        <ItemThumb item={it} />
                        <div className="min-w-0 flex-1">
                          <p className="text-sm font-medium truncate">
                            {it.name}
                            {it.variantName ? ` · ${it.variantName}` : ''}
                            {it.qty > 1 ? ` ×${it.qty}` : ''}
                          </p>
                          <p className="text-xs text-muted">
                            {formatHora(it.orderedAt)} · {money(it.price)}
                          </p>
                        </div>
                        {(puedePedir || puedeAprobar) && (
                          <button
                            type="button"
                            onClick={() => setEliminandoPrePedido(it)}
                            aria-label={`Eliminar ${it.name} del pre-pedido`}
                            className="text-muted hover:text-ocupada shrink-0 p-1"
                          >
                            <Icon.trash width={16} height={16} />
                          </button>
                        )}
                      </div>
                    ))}
                    {puedeAprobar ? (
                      <button
                        onClick={enviarPrePedido}
                        disabled={enviandoPrePedido}
                        className="btn-primary w-full mt-1"
                      >
                        {enviandoPrePedido ? 'Enviando…' : 'Enviar pre-pedido a la barra'}
                      </button>
                    ) : (
                      <p className="text-xs text-warningText/80">Esperando que el administrador o cajero lo envíe a la barra.</p>
                    )}
                  </div>
                )}

                {itemsEnviados.length > 0 && (
                  <ul className="space-y-2.5">
                    {itemsEnviados.map((it) => (
                      <li key={it.id} className="flex items-center gap-3">
                        <ItemThumb item={it} />
                        <div className="min-w-0 flex-1">
                          <p className={`text-sm font-medium truncate ${it.status === 'VOIDED' ? 'line-through text-muted' : ''}`}>
                            {it.name}
                            {it.variantName ? ` · ${it.variantName}` : ''}
                            {it.qty > 1 ? ` ×${it.qty}` : ''}
                          </p>
                          <p className="text-xs text-muted">
                            {formatHora(it.orderedAt)} · {money(it.price)}
                            {it.status === 'VOIDED' && ` · Devuelto: ${it.voidReason}`}
                          </p>
                          {it.status === 'ACTIVE' && (
                            // Se achica de llena a vacia en 60s: mientras se
                            // vea, el operador todavia puede devolver este
                            // item sin PIN ni motivo (ver DevolverModal).
                            <div className="h-1 rounded-full bg-raised overflow-hidden mt-1.5 max-w-24">
                              <div
                                className="h-full bg-libre animate-devolucion-gracia"
                                style={{ animationDelay: `-${Date.now() - new Date(it.orderedAt).getTime()}ms` }}
                              />
                            </div>
                          )}
                        </div>
                        {it.status === 'ACTIVE' && puedeDevolver && (
                          <button
                            onClick={() => setDevolviendo(it)}
                            className="text-xs font-semibold text-ocupada hover:underline shrink-0"
                          >
                            Devolver
                          </button>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              {hayMasArribaEnviados && (
                <div className="pointer-events-none absolute top-0 inset-x-0 h-7 bg-gradient-to-b from-surface to-transparent rounded-t-xl" />
              )}
              {hayMasEnviados && (
                <div className="pointer-events-none absolute bottom-0 inset-x-0 h-7 bg-gradient-to-t from-surface to-transparent rounded-b-xl" />
              )}
              {hayMasArribaEnviados && (
                <button
                  type="button"
                  onClick={() => enviadosRef.current?.scrollBy({ top: -100, behavior: 'smooth' })}
                  aria-label="Ver productos anteriores"
                  className="absolute top-0.5 left-1/2 -translate-x-1/2 w-7 h-7 rounded-full bg-amber text-night
                             shadow-lg shadow-amber/50 grid place-items-center animate-bounce"
                >
                  <Icon.chevronDown width={16} height={16} className="rotate-180" />
                </button>
              )}
              {hayMasEnviados && (
                <button
                  type="button"
                  onClick={() => enviadosRef.current?.scrollBy({ top: 100, behavior: 'smooth' })}
                  aria-label="Ver más productos enviados"
                  className="absolute bottom-0.5 left-1/2 -translate-x-1/2 w-7 h-7 rounded-full bg-amber text-night
                             shadow-lg shadow-amber/50 grid place-items-center animate-bounce"
                >
                  <Icon.chevronDown width={16} height={16} />
                </button>
              )}
            </div>
            <div className="flex items-baseline justify-between pt-4 border-t border-edge">
              <span className="text-muted text-sm">Total</span>
              <span className="font-semibold">{money(order?.total || 0)}</span>
            </div>

            {/* Los botones de abajo se muestran siempre (deshabilitados mientras
                no hay nada que cobrar/dividir/vaciar): si aparecieran con el
                primer producto, la tarjeta creceria y moveria el catalogo. */}
            {moduloDivision && !QR_Y_FIAR_PAUSADOS && (
              // Cualquier rol: la mesera tambien le enseña el QR a la mesa.
              <button
                type="button"
                onClick={() => setQrDivision(true)}
                disabled={!order || itemsActivos.length === 0}
                className="btn-ghost h-11 w-full mt-2 text-sm"
              >
                <Icon.grid width={16} height={16} />
                QR para dividir la cuenta
              </button>
            )}
            {puedeCobrar && (
              // La comanda aparece AL LADO (misma altura), no debajo: asi la
              // tarjeta no crece ni mueve el catalogo cuando entra un plato.
              <div className="flex gap-2 mt-2">
                <button
                  onClick={abrirCobro}
                  disabled={!order || itemsActivos.length === 0}
                  className={`btn-ghost h-14 flex-1 min-w-0 border-ocupada/60 hover:bg-ocupada/10 ${
                    hayComanda ? 'flex-col !gap-0 leading-tight' : ''
                  }`}
                >
                  <span className="flex items-center gap-2">
                    <Icon.receipt width={18} height={18} className="text-ocupada" />
                    <span className="font-bold text-ink">Cerrar cuenta</span>
                  </span>
                  <span className="text-ocupada font-semibold ml-1">{money(order?.total || 0)}</span>
                </button>
                {hayComanda && (
                  <button
                    type="button"
                    onClick={tocarComanda}
                    disabled={imprimiendoComanda}
                    className="btn-ghost h-14 flex-1 min-w-0 flex-col !gap-0 leading-tight border-amber/60 hover:bg-amber/10"
                  >
                    <span className="flex items-center gap-2">
                      <Icon.printer width={18} height={18} className="text-amber" />
                      <span className="font-bold text-ink uppercase text-sm">
                        {paraComanda.length ? 'Imprimir comanda' : 'Reimprimir comanda'}
                      </span>
                    </span>
                    <span className="text-amber text-xs font-semibold">
                      {textoComanda}
                    </span>
                  </button>
                )}
              </div>
            )}
            {table.mostrador && (
              // Para cuando el cliente al final no se lleva nada: deja la
              // venta sin efecto en vez de cobrarla en cero o dejarla abierta.
              <button
                type="button"
                onClick={() => setVaciando(true)}
                disabled={!order}
                className="btn-ghost h-11 w-full mt-2 text-muted hover:text-ocupada"
              >
                <Icon.trash width={16} height={16} />
                Vaciar venta
              </button>
            )}
          </div>

          <div className="card p-4">
            <h2 className="font-semibold mb-3">Productos sugeridos</h2>
            {!puedePedir && (
              <p className="text-sm text-muted mb-3">No tienes permiso para tomar pedidos. Pídeselo al administrador.</p>
            )}
            <div className="relative mb-3">
              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted">
                <Icon.search />
              </span>
              <input
                className="field pl-10"
                placeholder="Buscar producto"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
            <div className="grid grid-cols-2 gap-2">
              {sugeridos.map((p) => {
                const v = p.kind === 'STOCK' ? p.variants.find((x) => x.active) : null
                const price = p.kind === 'PREPARED' ? p.recipe.price : v.price
                // Agotado es un aviso, nunca un bloqueo: cualquier rol lo sigue
                // pudiendo agregar (si llega a faltar en la barra se marca
                // sobreconsumo, no se pierde la venta). Un shot por ml no tiene
                // stock propio todavia (ver CLAUDE.md), pero una receta armada
                // con presentaciones (ej. sanduche de jamon y pan) si tiene
                // stock real por ingrediente.
                const quedanReceta = p.kind === 'PREPARED' ? unidadesDisponibles(p.recipe?.items) : null
                // Lo que queda, igual para los dos: un producto sellado cuenta
                // su stock; una receta, las veces que alcanza a armarse.
                const quedan = v ? v.stock : quedanReceta
                const agotado = quedan !== null && quedan <= 0
                // En su stock minimo: el numero parpadea para que caja lo note
                // y pida a tiempo. Producto: su propio minimo; receta: el de
                // cualquiera de sus ingredientes.
                const enMinimo =
                  !agotado &&
                  (v
                    ? v.stockMinimo != null && v.stock <= v.stockMinimo
                    : p.kind === 'PREPARED' && recetaEnStockMinimo(p.recipe?.items))
                // Excepcion puntual al "nunca bloquear": solo si esta receta
                // quedo marcada con permiteVentaSinStock=false (ver Recetas >
                // "Permitir vender sin stock de insumo"). El backend tambien
                // lo valida (ver POST /orders/:id/items); esto solo evita el
                // viaje al servidor para avisarlo.
                const bloqueado = !puedePedir || (agotado && p.kind === 'PREPARED' && p.recipe?.permiteVentaSinStock === false)
                return (
                  <button
                    key={p.id}
                    onClick={(e) => !bloqueado && agregarProducto(p, e.currentTarget)}
                    disabled={bloqueado}
                    title={puedePedir && bloqueado ? 'No hay stock suficiente para preparar este producto' : undefined}
                    style={{ borderColor: agotado ? undefined : p.category.color }}
                    className={`grupo-cenefa flex items-center gap-2.5 text-left p-2.5 rounded-xl border
                               hover:bg-surface transition-colors ${
                                 agotado ? 'bg-ocupada/10 border-ocupada' : 'bg-raised'
                               } ${bloqueado ? 'opacity-50 cursor-not-allowed hover:bg-ocupada/10' : ''}`}
                  >
                    <span
                      className="w-10 h-10 rounded-lg grid place-items-center shrink-0 overflow-hidden"
                      style={!p.imageUrl ? { background: agotado ? undefined : p.category.color } : undefined}
                    >
                      {p.imageUrl ? (
                        <img src={p.imageUrl} alt="" loading="lazy" className="w-full h-full object-contain" />
                      ) : (
                        <span className={`font-bold text-xs ${agotado ? 'text-ocupada' : 'text-night'}`}>
                          {p.name.slice(0, 2).toUpperCase()}
                        </span>
                      )}
                    </span>
                    <div className="min-w-0 flex-1">
                      <NombreCenefa text={p.name} className="text-sm font-semibold leading-tight" />
                      <p className="text-xs text-muted mt-0.5 truncate">
                        {p.kind === 'PREPARED' ? (p.recipe?.items?.some((i) => i.ml) ? 'Shot' : 'Receta') : v.name}
                        {v?.volumeMl ? ` · ${v.volumeMl} ml` : ''}
                      </p>
                      {/* Lo que queda va en la linea del precio, a la derecha:
                          asi nunca lo corta un nombre de presentacion largo. */}
                      <p className="flex items-baseline justify-between gap-2 mt-1">
                        <span className="text-sm font-bold">{money(price)}</span>
                        {agotado ? (
                          <span className="text-xs text-ocupada font-semibold shrink-0">
                            {bloqueado ? 'Sin stock' : 'Agotado'}
                          </span>
                        ) : quedan !== null ? (
                          <span
                            className={`text-xs tabular-nums shrink-0 ${estiloQuedan(quedan, enMinimo)}`}
                            title={enMinimo ? 'En su stock mínimo: hay que pedir 😨' : undefined}
                          >
                            {quedan} und.
                          </span>
                        ) : null}
                      </p>
                    </div>
                  </button>
                )
              })}
            </div>
          </div>
          </>
          )}
          </div>
        </aside>
      </div>

      {cerrando && (
        <CerrarCuentaModal
          orderId={order.id}
          total={order.total}
          customer={order.customer}
          saldoCliente={clienteDetalle?.balance ?? 0}
          puedeDescuento={puedeDescuento}
          tableLabel={tableLabel}
          items={order.items}
          tenant={session?.tenant}
          onClose={() => setCerrando(false)}
          onConfirm={cerrarCuenta}
          onDividir={() => {
            setCerrando(false)
            setDividiendo(true)
          }}
        />
      )}

      {dividiendo && order && (
        <DivisionCuenta
          orderId={order.id}
          tenant={session?.tenant}
          puedeCobrar={puedeCobrar}
          puedeDescuento={puedeDescuento}
          onVolver={() => {
            setDividiendo(false)
            api(`/orders/${order.id}`).then(setOrder)
            if (!cuentaDividida) setCerrando(true)
          }}
          onSalir={() => {
            setDividiendo(false)
            api(`/orders/${order.id}`).then(setOrder)
          }}
          onCerrada={divisionCerrada}
        />
      )}

      {qrDivision && order && (
        <QrDivisionModal
          orderId={order.id}
          mesa={table?.mostrador ? null : table?.number}
          tenant={session?.tenant}
          puedeImprimir={puedeCobrar}
          onClose={() => setQrDivision(false)}
        />
      )}

      {vinculando && order && (
        <VincularClienteModal order={order} onClose={() => setVinculando(false)} onVinculado={manejarVinculado} />
      )}

      {devolviendo && (
        <DevolverModal
          item={devolviendo}
          role={session?.user.role}
          onCancel={() => setDevolviendo(null)}
          onDevuelto={manejarDevuelto}
        />
      )}

      {eliminandoPrePedido && (
        <ConfirmModal
          title="Eliminar del pre-pedido"
          message={`"${eliminandoPrePedido.name}${
            eliminandoPrePedido.variantName ? ` · ${eliminandoPrePedido.variantName}` : ''
          }" todavía no se envió a la barra. Se quita de la cuenta, no se puede deshacer.`}
          confirmLabel={borrandoPrePedido ? 'Eliminando…' : 'Eliminar'}
          onCancel={() => setEliminandoPrePedido(null)}
          onConfirm={eliminarPrePedido}
        />
      )}

      {menu && <TableContextMenu x={menu.x} y={menu.y} items={menuItems} onClose={() => setMenu(null)} />}

      {menuMultiple && (
        <TableContextMenu
          x={menuMultiple.x}
          y={menuMultiple.y}
          items={menuItemsMultiple}
          onClose={() => setMenuMultiple(null)}
        />
      )}

      {trasladando && (
        <TrasladarMesaModal
          order={trasladando.order}
          fromTableId={trasladando.fromTableId}
          zones={zones}
          onClose={() => setTrasladando(null)}
          onTrasladado={manejarTrasladado}
        />
      )}

      {historial && (
        <HistorialMesaModal
          tableId={historial.id}
          tableNumber={historial.number}
          onClose={() => setHistorial(null)}
        />
      )}

      {vaciando && order && (
        <VaciarMostradorModal
          order={order}
          role={session?.user.role}
          onCancel={() => setVaciando(false)}
          onVaciada={vaciarMostrador}
        />
      )}

      {vencidaActual && (
        <MostradorVencidoModal
          key={vencidaActual.id}
          order={vencidaActual}
          pendientes={mostradorVencidas.length - 1}
          onCobrar={() => resolverVencida(vencidaActual, 'cobrar')}
          onMesa={() => resolverVencida(vencidaActual, 'mesa')}
          onVaciar={() => resolverVencida(vencidaActual, 'vaciar')}
        />
      )}

      {eligiendoComanda && (
        <ReimprimirComandaModal
          comandas={comandasImpresas}
          onElegir={reimprimirComanda}
          onCancel={() => setEligiendoComanda(false)}
        />
      )}

      {comandas && <ComandaModal comandas={comandas} tenant={session?.tenant} onClose={() => setComandas(null)} />}

      {recibo && (
        <ReciboModal
          order={recibo.order}
          splitCount={recibo.splitCount}
          tenant={session?.tenant}
          onClose={() => setRecibo(null)}
        />
      )}
    </div>
  )
}

// Miniatura de un item ya en el pedido (pendiente o enviado): la foto real
// del producto si existe, o las iniciales si no. El item congelado no
// guarda el color de la categoria, asi que el respaldo es neutro.
// Venta de mostrador: vender para llevar sin ocupar una mesa. Grande y a la
// vista junto a las zonas. Si quedaron ventas de mostrador abiertas sin
// cobrar, despliega la lista para retomarlas en vez de abrir otra.
function BotonMostrador({ activo, abiertas, onNueva, onRetomar }) {
  const [abierto, setAbierto] = useState(false)
  const ref = useRef(null)

  useEffect(() => {
    if (!abierto) return
    const fuera = (e) => {
      if (!ref.current?.contains(e.target)) setAbierto(false)
    }
    const esc = (e) => e.key === 'Escape' && setAbierto(false)
    document.addEventListener('mousedown', fuera)
    document.addEventListener('keydown', esc)
    return () => {
      document.removeEventListener('mousedown', fuera)
      document.removeEventListener('keydown', esc)
    }
  }, [abierto])

  function alTocar() {
    if (abiertas.length === 0) onNueva()
    else setAbierto((v) => !v)
  }

  return (
    <div ref={ref} className="relative ml-auto">
      <button
        type="button"
        onClick={alTocar}
        aria-expanded={abiertas.length > 0 ? abierto : undefined}
        className={`relative flex items-center gap-2 h-11 px-4 rounded-xl text-sm font-bold border-2 transition-colors ${
          activo
            ? 'bg-amber text-night border-amber'
            : 'bg-amber/10 text-amberText border-amber/60 hover:bg-amber/20 hover:border-amber'
        }`}
      >
        <Icon.receipt width={18} height={18} />
        Venta de mostrador
        {abiertas.length > 0 && (
          <span
            className="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full bg-ocupada text-white
                       text-[10px] font-bold grid place-items-center border-2 border-night"
            aria-label={`${abiertas.length} sin cobrar`}
          >
            {abiertas.length}
          </span>
        )}
      </button>

      {abierto && (
        <div className="absolute right-0 top-full mt-2 z-30 w-72 card p-2 shadow-2xl space-y-1">
          <button
            type="button"
            onClick={() => {
              setAbierto(false)
              onNueva()
            }}
            className="w-full flex items-center gap-2 h-11 px-3 rounded-xl bg-amber text-night text-sm font-bold"
          >
            <Icon.plus width={16} height={16} />
            Nueva venta de mostrador
          </button>
          <p className="px-2 pt-2 pb-1 text-[11px] font-semibold text-muted uppercase tracking-wider">Sin cobrar</p>
          {abiertas.map((o) => (
            <button
              key={o.id}
              type="button"
              onClick={() => {
                setAbierto(false)
                onRetomar(o)
              }}
              className="w-full flex items-center justify-between gap-3 px-3 py-2 rounded-xl text-sm hover:bg-raised text-left"
            >
              <span className="min-w-0">
                <span className="block font-medium truncate">
                  {o.customer ? `${o.customer.firstName} ${o.customer.lastName || ''}`.trim() : 'Mostrador'}
                </span>
                <span className="block text-xs text-muted">
                  {formatHora(o.openedAt)} · {o.openedBy?.name}
                </span>
              </span>
              <span className="font-semibold text-amberText shrink-0">{money(o.total)}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

function ItemThumb({ item }) {
  return (
    <span className="w-9 h-9 rounded-lg shrink-0 grid place-items-center overflow-hidden bg-raised border border-edge text-[11px] font-bold text-muted">
      {item.product?.imageUrl ? (
        <img src={item.product.imageUrl} alt="" loading="lazy" className="w-full h-full object-contain" />
      ) : (
        item.name.slice(0, 2).toUpperCase()
      )}
    </span>
  )
}

// Nombre de producto sugerido mas largo que la tarjeta: en vez de dejarlo
// cortado con "...", se desliza como una cenefa al pasar el cursor para que
// se pueda leer completo sin agrandar la tarjeta. Mide una sola vez si el
// texto de verdad se pasa de su caja (si no, se queda con el truncado normal
// y ni siquiera monta la animacion).
function NombreCenefa({ text, className }) {
  const cajaRef = useRef(null)
  const textoRef = useRef(null)
  const [desborda, setDesborda] = useState(false)
  const [duracion, setDuracion] = useState(1.5)

  useEffect(() => {
    function medir() {
      const caja = cajaRef.current
      const texto = textoRef.current
      if (!caja || !texto) return
      // texto es un <span> inline: scrollWidth no sirve ahi (los elementos
      // inline reportan 0), por eso el ancho real sale de getBoundingClientRect.
      const anchoTexto = texto.getBoundingClientRect().width
      const sobra = anchoTexto - caja.clientWidth
      setDesborda(sobra > 2)
      // Velocidad fija (px/seg), no duracion fija: un nombre largo no se debe
      // sentir mas lento que uno corto, los dos cruzan a la misma velocidad.
      if (sobra > 2) setDuracion(Math.max(1, (anchoTexto + 24) / 90))
    }
    // La fuente (Archivo, self-hosteada) carga con font-display:swap: medir
    // apenas monta usa todavia la fuente de reemplazo, mas angosta, y puede
    // decir "cabe" cuando en realidad no cabe con la fuente real. document
    // .fonts.ready espera a que ya este puesta la de verdad antes de medir.
    medir()
    document.fonts?.ready.then(medir)
  }, [text])

  if (!desborda) {
    return (
      <p ref={cajaRef} className={`${className} truncate`}>
        <span ref={textoRef}>{text}</span>
      </p>
    )
  }

  return (
    <p ref={cajaRef} className={`${className} overflow-hidden whitespace-nowrap`}>
      <span className="cenefa-pista inline-flex gap-6" style={{ animationDuration: `${duracion}s` }}>
        <span ref={textoRef}>{text}</span>
        <span aria-hidden="true">{text}</span>
      </span>
    </p>
  )
}

function formatHora(iso) {
  if (!iso) return ''
  return new Date(iso).toLocaleTimeString('es-CO', { hour: '2-digit', minute: '2-digit' })
}

function minutosDesde(iso, ahora) {
  return Math.max(0, Math.round((ahora - new Date(iso).getTime()) / 60000))
}

// Ventana de "negro a rojo" del pre-pedido sin enviar: a los 5 minutos ya
// esta critico. El crawl de color lo hace el CSS solo (animation-delay
// negativo = lo que ya lleva esperando), esto solo decide cuando saltar a
// la variante estroboscopica.
const PRE_PEDIDO_CRITICO_MS = 5 * 60 * 1000
function antiguedadMs(iso, ahora) {
  return Math.min(PRE_PEDIDO_CRITICO_MS, Math.max(0, ahora - new Date(iso).getTime()))
}

function SinTurnoOverlay({ puedeAbrirTurno, onDismiss, onAbrir }) {
  const [showForm, setShowForm] = useState(false)

  return (
    <div className="fixed inset-0 z-50 backdrop-blur-md bg-night/50 flex items-center justify-center p-4">
      <div className="flex flex-col items-center gap-3 text-center max-w-xs">
        <button
          onClick={() => puedeAbrirTurno && setShowForm(true)}
          disabled={!puedeAbrirTurno}
          className="w-20 h-20 rounded-full bg-raised border border-edge shadow-xl grid place-items-center
                     text-4xl transition-transform disabled:cursor-default enabled:hover:scale-105"
        >
          🔒
        </button>
        <div>
          <h2 className="text-lg font-bold">No hay un turno abierto</h2>
          <p className="text-sm text-muted mt-1">
            {puedeAbrirTurno
              ? 'Toca el candado para abrir caja y enviar pedidos.'
              : 'Avísale al cajero que abra caja antes de enviar pedidos.'}
          </p>
        </div>
        <button onClick={onDismiss} className="text-xs font-semibold text-muted hover:text-ink underline mt-1">
          Seguir sin turno
        </button>
      </div>

      {showForm && <AbrirTurnoModal onCancel={() => setShowForm(false)} onAbrir={onAbrir} />}
    </div>
  )
}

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
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const completo = base !== '' && pinValido

  async function confirmar() {
    setSaving(true)
    setError('')
    try {
      await onAbrir(Number(base) || 0, pin)
      onCancel()
    } catch (err) {
      setError(err.message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="fixed inset-0 z-[60] bg-black/60 flex items-center justify-center p-4" onClick={onCancel}>
      <div onClick={(e) => e.stopPropagation()} className="card w-full max-w-sm p-6 space-y-4">
        <h2 className="text-lg font-bold">Abrir caja</h2>
        <p className="text-sm text-muted">
          Declara la base inicial en efectivo y el PIN de quien abre, para que quede registrado.
        </p>

        {error && (
          <p className="text-sm text-ocupada border border-ocupada/30 bg-ocupada/10 rounded-xl px-3 py-2.5">
            {error}
          </p>
        )}

        <div>
          <label className="label text-center">Base inicial (efectivo)</label>
          <BigMoneyInput value={base} onChange={setBase} autoFocus />
        </div>
        <PinField
          pin={pin}
          onChange={setPin}
          verificando={verificandoPin}
          error={pinError}
          bloqueado={pinBloqueado}
          segundosRestantes={pinSegundosRestantes}
          label="PIN de quien abre"
        />
        <div className="flex gap-3">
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

// Color del "N und." de un producto sugerido: en su stock minimo parpadea;
// con 3 o menos (sin minimo configurado) solo se pinta en ambar.
function estiloQuedan(quedan, enMinimo) {
  if (enMinimo) return 'text-warningText font-bold parpadeo-stock-minimo'
  if (quedan <= 3) return 'text-warningText font-semibold'
  return 'text-muted'
}
