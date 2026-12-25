import { Router } from 'express'
import { prisma } from '../lib/prisma.js'
import { requireAlguno, requirePermission, tienePermiso } from '../middleware/permissions.js'
import { pinLimitExcedido, pinIncorrecto } from '../middleware/rateLimit.js'
import { verificarPin, verificarPinPropio } from '../lib/pin.js'
import { avisarEncargados, avisarTenant } from '../lib/realtime.js'
import { calcularCostos } from '../lib/costos.js'
import { resolverCuentaPago } from '../lib/cuentaPago.js'
import { consumirInsumoFIFO, restaurarInsumoFIFO } from '../lib/consumoInsumo.js'
import { etiquetaCuenta, liberarMesa, repartirDescuentoPorUtilidad, turnoParaCobrar, revocarQr, mostradorVencido } from '../lib/cuentas.js'
import { avisarSplit } from '../lib/realtime.js'
import { primerPedido } from '../lib/comandas.js'
import { asignarRestanteAlUltimo } from '../lib/divisionOps.js'

export const orderRoutes = Router()
// De fabrica, cobrar y aprobar pre-pedidos es de admin y cajero, no de mesera
// (ver lib/permisos.js).
const puedeCerrar = requirePermission('cobra')
const puedeGestionarPrePedidos = requirePermission('apruebaPrePedidos')

// En mostrador vende quien cobra, aunque no tome pedidos de mesa.
function puedePedir(auth, esMostrador) {
  return tienePermiso(auth, 'tomaPedidos') || (esMostrador && tienePermiso(auth, 'cobra'))
}
const SIN_PERMISO_PEDIR = 'No tienes permiso para tomar pedidos. Pídeselo al administrador.'

const ITEM_INCLUDE = {
  createdBy: { select: { id: true, name: true } },
  voidedBy: { select: { id: true, name: true } },
  // recipe.ingredientesRecuperables: para que DevolverModal sepa si ofrecer
  // "¿ya se empezo a preparar?" al anular (ver POST .../void).
  // kind + recipe.preparaEnCocina: la pantalla de venta decide con esto si
  // hay algo para la comanda de cocina (ver POST /orders/:id/comanda).
  product: {
    select: { imageUrl: true, kind: true, recipe: { select: { ingredientesRecuperables: true, preparaEnCocina: true } } },
  },
}
const ORDER_INCLUDE = {
  items: { include: ITEM_INCLUDE, orderBy: { orderedAt: 'asc' } },
  // cuentaFinanciera: para que la factura muestre a cual banco/billetera
  // real entro cada pago (ver ReciboModal.jsx), no solo el metodo generico.
  payments: { orderBy: { createdAt: 'asc' }, include: { cuentaFinanciera: { select: { nombre: true } } } },
  openedBy: { select: { id: true, name: true } },
  closedBy: { select: { id: true, name: true } },
  table: { select: { id: true, number: true, zoneId: true } },
  customer: {
    select: {
      id: true,
      firstName: true,
      lastName: true,
      alias: true,
      idNumber: true,
      whatsapp: true,
      creditEnabled: true,
      creditLimit: true,
    },
  },
  // Cuenta dividida: quien pago que. La pantalla decide si "Cerrar cuenta"
  // abre la division, y la factura imprime lo de cada persona por separado.
  subAccounts: {
    where: { status: { not: 'CANCELLED' } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: {
      id: true,
      label: true,
      status: true,
      subtotal: true,
      discountShare: true,
      tipShare: true,
      invoiceNumber: true,
      customer: { select: { firstName: true, lastName: true } },
      items: { select: { shareNum: true, shareDen: true, amount: true, orderItem: { select: { name: true, variantName: true, qty: true } } } },
    },
  },
}

function total(order) {
  return order.items
    .filter((i) => i.status === 'ACTIVE')
    .reduce((sum, i) => sum + Number(i.price) * i.qty, 0)
}

// Movimientos de stock por venta (SALE, resta) o devolucion (VOID_RESTORE,
// suma), agrupados por variante para no crear un movimiento por cada linea
// repetida. Nunca valida que el stock no quede negativo: el stock es un
// aviso para el operador, no un bloqueo de venta. Recibe tx porque corre
// siempre dentro de la misma transaccion que el consumo de insumos (ver
// aplicarConsumoInsumos) y la mutacion del OrderItem.
function stockOpsPorVariante(tx, tenantId, userId, porVariante, type, note) {
  const signo = type === 'SALE' ? -1 : 1
  const ops = []
  for (const [variantId, qty] of porVariante) {
    ops.push(
      tx.variant.update({ where: { id: variantId }, data: { stock: { [signo < 0 ? 'decrement' : 'increment']: qty } } }),
      tx.stockMovement.create({
        data: { tenantId, variantId, type, qty: signo * qty, note, createdById: userId },
      })
    )
  }
  return ops
}

// Consumo/reposicion de insumos por venta o devolucion, agrupado por insumo
// igual que stockOpsPorVariante -- pero a diferencia de ese caso, un insumo
// SI necesita saber de que lote sale o a cual vuelve (ver consumoInsumo.js:
// FIFO al vender, orden inverso aproximado al devolver), asi que no es un
// par de operaciones planas sino una funcion que lee antes de escribir.
async function aplicarConsumoInsumos(tx, { tenantId, porInsumo, tipo, note, createdById }) {
  const fn = tipo === 'SALE' ? consumirInsumoFIFO : restaurarInsumoFIFO
  for (const [insumoId, qty] of porInsumo) {
    await fn(tx, { tenantId, insumoId, qty, note, createdById })
  }
}

// Un producto PREPARED puede tener ingredientes por unidades (variantId+qty,
// ej. 2 lonjas de jamon) o por insumo (insumoId+qty, ej. cebolla/queso en su
// unidadInventario): ambos tienen stock real y se descuentan igual que una
// presentacion vendida directa, sumando a los mapas que stockOpsPorVariante/
// aplicarConsumoInsumos ya saben mover. Los ingredientes por ml (sourceProductId)
// no descuentan nada todavia: el OpenContainer que los respalda no existe
// (ver CLAUDE.md).
async function sumarIngredientesPorUnidad(porVariante, porInsumo, productId, cantidadVendida) {
  const recipe = await prisma.recipe.findUnique({
    where: { productId },
    include: { items: { where: { OR: [{ variantId: { not: null } }, { insumoId: { not: null } }] } } },
  })
  for (const item of recipe?.items || []) {
    if (item.variantId) {
      porVariante.set(item.variantId, (porVariante.get(item.variantId) || 0) + item.qty * cantidadVendida)
    } else if (item.insumoId) {
      porInsumo.set(item.insumoId, (porInsumo.get(item.insumoId) || 0) + item.qty * cantidadVendida)
    }
  }
}

// Excepcion puntual al "nunca bloquear una venta" del resto del dominio (ver
// CLAUDE.md): solo aplica si la receta quedo marcada con
// permiteVentaSinStock=false (ver Recipe.permiteVentaSinStock, quien edita
// la receta lo decide de antemano, no el cajero al momento de vender).
// Null si alcanza o si la receta no restringe; si no alcanza, el mensaje
// accionable con el ingrediente exacto que falta.
async function ingredienteFaltante(productId, cantidadVendida) {
  const recipe = await prisma.recipe.findUnique({
    where: { productId },
    include: {
      items: {
        where: { OR: [{ variantId: { not: null } }, { insumoId: { not: null } }] },
        include: {
          variant: { select: { name: true, stock: true, product: { select: { name: true } } } },
          insumo: { select: { name: true, stock: true } },
        },
      },
    },
  })
  if (!recipe || recipe.permiteVentaSinStock) return null

  for (const item of recipe.items) {
    const disponible = Number((item.variantId ? item.variant?.stock : item.insumo?.stock) ?? 0)
    const necesita = item.qty * cantidadVendida
    if (disponible < necesita) {
      const nombre = item.variant ? `${item.variant.product.name} (${item.variant.name})` : item.insumo?.name
      return `No hay suficiente ${nombre || 'un ingrediente'} para preparar este producto`
    }
  }
  return null
}

// Ronda tarde en una cuenta dividida donde ya pagaron todos menos uno: lo
// nuevo le queda a esa persona (o a una nueva). Si la cuenta no se esta
// dividiendo, no hace nada.
async function completarDivision(orderId, tenantId) {
  const [pagadas, cuenta] = await Promise.all([
    prisma.subAccount.count({ where: { orderId, status: { in: ['PAID', 'CREDIT'] } } }),
    prisma.order.findUnique({ where: { id: orderId }, select: { divisionModo: true } }),
  ])
  if (!pagadas && cuenta?.divisionModo !== 'IGUALES') return
  try {
    await prisma.$transaction((tx) => asignarRestanteAlUltimo(tx, { orderId, tenantId }))
  } catch (err) {
    // Nunca frena la venta: si choca con otro cambio en ese instante, el
    // producto queda sin dueño y la pantalla de caja lo completa al abrirse.
    console.warn('[division] no se pudo asignar la ronda tarde:', err.message)
  }
}

// --- Mas pedidos por zona ----------------------------------------------------
// Lo que mas se pide varia de un sector a otro (la barra no pide lo mismo que
// el salon). Suma las cantidades activas de cada producto, filtrando por la
// zona de la mesa si se pide una.
orderRoutes.get('/products/popular', async (req, res) => {
  const { zoneId } = req.query
  const items = await prisma.orderItem.groupBy({
    by: ['productId'],
    where: {
      tenantId: req.auth.tenantId,
      status: 'ACTIVE',
      productId: { not: null },
      ...(zoneId && { order: { table: { zoneId: String(zoneId) } } }),
    },
    _sum: { qty: true },
    orderBy: { _sum: { qty: 'desc' } },
    take: 20,
  })
  res.json(items.map((i) => ({ productId: i.productId, qty: i._sum.qty })))
})

// A nombre de quien va la cuenta. Null quita el cliente asociado.
orderRoutes.patch('/orders/:id/customer', async (req, res) => {
  const order = await prisma.order.findFirst({ where: { id: req.params.id, tenantId: req.auth.tenantId } })
  if (!order) return res.status(404).json({ error: 'Cuenta no encontrada' })
  if (order.status !== 'OPEN') return res.status(400).json({ error: 'Esta cuenta ya esta cerrada' })

  const { customerId } = req.body || {}
  if (customerId) {
    const customer = await prisma.customer.findFirst({ where: { id: customerId, tenantId: req.auth.tenantId } })
    if (!customer) return res.status(400).json({ error: 'Ese cliente no existe' })
  }

  await prisma.order.update({ where: { id: order.id }, data: { customerId: customerId || null } })

  // El plano pinta el nombre del cliente sobre la mesa (ver /zones): sin
  // este aviso, otras pantallas no se enteran hasta el proximo evento que
  // ya estuviera por su cuenta refrescando el plano.
  avisarTenant(req.auth.tenantId, 'mesas:actualizadas', {})

  const actualizada = await prisma.order.findFirst({ where: { id: order.id }, include: ORDER_INCLUDE })
  res.json({ ...actualizada, total: total(actualizada) })
})

// Trasladar la cuenta abierta a otra mesa: el cliente se cambio de puesto pero
// el pedido sigue siendo el mismo, no se abre uno nuevo. La mesa destino debe
// estar libre porque fusionar dos cuentas no esta soportado.
orderRoutes.patch('/orders/:id/table', async (req, res) => {
  const order = await prisma.order.findFirst({ where: { id: req.params.id, tenantId: req.auth.tenantId } })
  if (!order) return res.status(404).json({ error: 'Cuenta no encontrada' })
  if (order.status !== 'OPEN') return res.status(400).json({ error: 'Esta cuenta ya esta cerrada' })

  const { tableId } = req.body || {}
  if (!tableId) return res.status(400).json({ error: 'Elige la mesa destino' })
  if (tableId === order.tableId) return res.status(400).json({ error: 'Esa es la misma mesa' })

  const destino = await prisma.barTable.findFirst({ where: { id: tableId, tenantId: req.auth.tenantId } })
  if (!destino) return res.status(400).json({ error: 'La mesa destino no existe' })
  if (destino.status !== 'AVAILABLE') return res.status(400).json({ error: 'La mesa destino no esta disponible' })

  await prisma.$transaction([
    prisma.order.update({ where: { id: order.id }, data: { tableId: destino.id } }),
    prisma.barTable.update({ where: { id: destino.id }, data: { status: 'OCCUPIED' } }),
    // Una venta de mostrador (sin mesa) tambien se puede pasar a una mesa si
    // el cliente se termina sentando; en ese caso no hay mesa de origen que
    // soltar.
    ...(order.tableId
      ? [
          prisma.barTable.update({ where: { id: order.tableId }, data: { status: 'AVAILABLE' } }),
          // Si la mesa de origen tenia satelites fusionados, se mudan con la
          // cuenta: siguen apuntando a donde quedo la cuenta, no a donde ya
          // no hay nada.
          prisma.barTable.updateMany({ where: { groupId: order.tableId }, data: { groupId: destino.id } }),
        ]
      : []),
  ])

  avisarTenant(req.auth.tenantId, 'mesas:actualizadas', {})

  const actualizada = await prisma.order.findFirst({ where: { id: order.id }, include: ORDER_INCLUDE })
  res.json({ ...actualizada, total: total(actualizada) })
})

// --- Cuenta de la mesa -------------------------------------------------------

orderRoutes.get('/orders/by-table/:tableId', async (req, res) => {
  const table = await prisma.barTable.findFirst({ where: { id: req.params.tableId, tenantId: req.auth.tenantId } })
  if (!table) return res.status(404).json({ error: 'Mesa no encontrada' })
  // Una mesa fusionada temporalmente no tiene cuenta propia: la cuenta vive
  // en la principal, aunque se haya pedido parado en la satelite.
  const order = await prisma.order.findFirst({
    where: { tableId: table.groupId || table.id, tenantId: req.auth.tenantId, status: 'OPEN' },
    include: ORDER_INCLUDE,
  })
  res.json(order ? { ...order, total: total(order) } : null)
})

// Historial de la mesa: cuentas ya cerradas, para consultar que paso antes sin
// inventar un log de estados aparte (ya queda registrado en cada Order).
orderRoutes.get('/orders/history/:tableId', async (req, res) => {
  const table = await prisma.barTable.findFirst({ where: { id: req.params.tableId, tenantId: req.auth.tenantId } })
  if (!table) return res.status(404).json({ error: 'Mesa no encontrada' })

  const orders = await prisma.order.findMany({
    where: { tableId: table.id, tenantId: req.auth.tenantId, status: 'CLOSED' },
    include: ORDER_INCLUDE,
    orderBy: { closedAt: 'desc' },
    take: 20,
  })
  res.json(orders.map((o) => ({ ...o, total: total(o) })))
})

// La cola de pre-pedidos esperando aprobacion, para cuando el admin entra o
// recarga: los eventos de socket solo avisan de lo que pasa despues de
// conectarse, esto es lo que ya esta pendiente en ese momento. Va antes de
// /orders/:id para que "pending" no se confunda con un id de cuenta.
orderRoutes.get('/orders/pending', puedeGestionarPrePedidos, async (req, res) => {
  const items = await prisma.orderItem.findMany({
    where: { tenantId: req.auth.tenantId, status: 'PENDING' },
    include: {
      createdBy: { select: { id: true, name: true } },
      order: {
        select: {
          id: true,
          tableId: true,
          table: { select: { number: true, zoneId: true, zone: { select: { name: true } } } },
        },
      },
    },
    orderBy: { orderedAt: 'asc' },
  })

  const porOrden = new Map()
  for (const it of items) {
    const existente = porOrden.get(it.orderId)
    if (!existente) {
      porOrden.set(it.orderId, {
        orderId: it.orderId,
        tableId: it.order.tableId,
        tableNumber: it.order.table?.number ?? 'Mostrador',
        zoneId: it.order.table?.zoneId ?? null,
        zoneName: it.order.table?.zone.name ?? '',
        since: it.orderedAt,
        meseras: new Set([it.createdBy?.name].filter(Boolean)),
      })
    } else if (it.createdBy?.name) {
      existente.meseras.add(it.createdBy.name)
    }
  }

  res.json([...porOrden.values()].map((o) => ({ ...o, meseras: [...o.meseras] })))
})

// Todas las cuentas abiertas del bar (cualquier mesa), para la pantalla de
// cierre de turno: ahi se decide si se cobran todas antes de cerrar o se
// dejan pasar al siguiente turno.
orderRoutes.get('/orders/open', requireAlguno(['cobra', 'manejaCaja']), async (req, res) => {
  const orders = await prisma.order.findMany({
    where: { tenantId: req.auth.tenantId, status: 'OPEN' },
    include: ORDER_INCLUDE,
    orderBy: { openedAt: 'asc' },
  })
  res.json(orders.map((o) => ({ ...o, total: total(o) })))
})

orderRoutes.get('/orders/:id', async (req, res) => {
  const order = await prisma.order.findFirst({
    where: { id: req.params.id, tenantId: req.auth.tenantId },
    include: ORDER_INCLUDE,
  })
  if (!order) return res.status(404).json({ error: 'Cuenta no encontrada' })
  res.json({ ...order, total: total(order) })
})

// Costo de la cuenta activa, para que el modal de cierre pueda avisar en vivo
// si un descuento la deja en perdida antes de confirmar. Solo lo necesita
// quien va a cobrar/aplicar el descuento.
orderRoutes.get('/orders/:id/cost', puedeCerrar, async (req, res) => {
  const order = await prisma.order.findFirst({
    where: { id: req.params.id, tenantId: req.auth.tenantId },
    include: { items: true },
  })
  if (!order) return res.status(404).json({ error: 'Cuenta no encontrada' })
  const { total: cost } = await calcularCostos(order.items, req.auth.tenantId)
  res.json({ cost })
})

// Abrir cuenta: toda venta va atada a un turno, asi que sin uno abierto no
// hay donde registrarla. Si la mesa ya tiene una cuenta abierta, se reutiliza
// en vez de abrir otra: todo se va sumando a la misma hasta que se cobre.
orderRoutes.post('/orders', async (req, res) => {
  const { tableId: tableIdPedida, mostrador } = req.body || {}

  // Venta de mostrador: cuenta sin mesa. Siempre nueva (dos clientes en el
  // mostrador son dos cuentas) y solo para quien puede cobrar -- la mesera
  // no cobra, asi que una venta para llevar suya quedaria colgada.
  if (mostrador) {
    if (!tienePermiso(req.auth, 'cobra')) {
      return res.status(403).json({ error: 'Solo quien puede cobrar hace ventas de mostrador' })
    }
    const shift = await prisma.shift.findFirst({ where: { tenantId: req.auth.tenantId, status: 'OPEN' } })
    if (!shift) return res.status(400).json({ error: 'No hay un turno abierto. Abre caja antes de vender.' })
    const order = await prisma.order.create({
      data: { tenantId: req.auth.tenantId, tableId: null, shiftId: shift.id, openedById: req.auth.userId },
      include: ORDER_INCLUDE,
    })
    return res.status(201).json({ ...order, total: total(order) })
  }

  if (!puedePedir(req.auth, false)) return res.status(403).json({ error: SIN_PERMISO_PEDIR })
  if (!tableIdPedida) return res.status(400).json({ error: 'Elige una mesa' })

  const tablaPedida = await prisma.barTable.findFirst({ where: { id: tableIdPedida, tenantId: req.auth.tenantId } })
  if (!tablaPedida) return res.status(400).json({ error: 'La mesa no existe' })
  // Pedir parado en una mesa fusionada temporalmente abre/usa la cuenta de la
  // principal, no una propia: asi "mesa 22" y "mesa 21" fusionadas siempre
  // terminan en la misma cuenta sin que la mesera tenga que saberlo.
  const tableId = tablaPedida.groupId || tablaPedida.id

  const existente = await prisma.order.findFirst({
    where: { tableId, tenantId: req.auth.tenantId, status: 'OPEN' },
    include: ORDER_INCLUDE,
  })
  if (existente) return res.json({ ...existente, total: total(existente) })

  const shift = await prisma.shift.findFirst({ where: { tenantId: req.auth.tenantId, status: 'OPEN' } })
  if (!shift) return res.status(400).json({ error: 'No hay un turno abierto. Abre caja antes de enviar pedidos.' })

  const order = await prisma.order.create({
    data: { tenantId: req.auth.tenantId, tableId, shiftId: shift.id, openedById: req.auth.userId },
    include: ORDER_INCLUDE,
  })
  await prisma.barTable.update({ where: { id: tableId }, data: { status: 'OCCUPIED' } })
  avisarTenant(req.auth.tenantId, 'mesas:actualizadas', {})
  res.status(201).json({ ...order, total: total(order) })
})

// Agregar una ronda de productos. El precio se congela aqui: si el catalogo
// cambia despues, esta cuenta no se mueve.
//
// Quien la registra importa: si no es el admin, queda como PENDING (un
// pre-pedido) en vez de ACTIVE. No suma al total ni llega a la barra todavia
// -- el admin tiene que aprobarlo y enviarlo (POST /orders/:id/send) cuando
// la mesera llegue a confirmarlo. Esto es decision del dueno del bar.
// Suspender/eliminar un producto (o apagar su categoria o su presentacion)
// "lo saca de todos los pedidos de inmediato": eso tiene que valer en el
// servidor, no solo porque la pantalla ya no lo muestra -- un celular con el
// catalogo cargado desde antes seguiria vendiendolo. Mismo criterio que
// `available` en GET /products (producto.active && categoria.active), mas
// eliminado y presentacion apagada. No es la regla de "nunca bloquear una
// venta": esa es sobre stock; esto es algo que el dueño apago a proposito.
// Solo aplica a lo NUEVO: lo que ya estaba en una cuenta o en un pre-pedido
// antes de suspender se respeta (ya se pidio), por eso no se revisa en
// /send, en devoluciones ni al dividir.
function motivoNoDisponible(product, variant) {
  if (product.deletedAt) return `"${product.name}" fue eliminado del catálogo. Quítalo del pedido.`
  if (!product.active) return `"${product.name}" está suspendido y ya no se vende. Quítalo del pedido.`
  if (product.category && !product.category.active) {
    return `La categoría "${product.category.name}" está apagada: "${product.name}" ya no se vende. Quítalo del pedido.`
  }
  if (variant && !variant.active) {
    return `La presentación "${variant.name}" de "${product.name}" ya no se vende. Quítala del pedido.`
  }
  return null
}

orderRoutes.post('/orders/:id/items', async (req, res) => {
  const order = await prisma.order.findFirst({
    where: { id: req.params.id, tenantId: req.auth.tenantId },
    include: { table: { select: { number: true, zoneId: true, zone: { select: { name: true } } } } },
  })
  if (!order) return res.status(404).json({ error: 'Cuenta no encontrada' })
  if (order.status !== 'OPEN') return res.status(400).json({ error: 'Esta cuenta ya esta cerrada' })
  if (!puedePedir(req.auth, !order.tableId)) return res.status(403).json({ error: SIN_PERMISO_PEDIR })
  if (mostradorVencido(order)) {
    return res.status(400).json({
      error: 'Esta venta de mostrador lleva más de 10 minutos: ya no puede seguir en mostrador. Cóbrala, vacíala o pásala a una mesa.',
    })
  }

  const { items } = req.body || {}
  if (!Array.isArray(items) || !items.length) {
    return res.status(400).json({ error: 'Agrega al menos un producto' })
  }

  // En mostrador el cajero esta vendiendo y cobrando ahi mismo: no hay
  // pre-pedido que aprobar (el pre-pedido existe para lo que anota la mesera).
  const directo = req.auth.role === 'ADMIN' || (!order.tableId && tienePermiso(req.auth, 'cobra'))
  const status = directo ? 'ACTIVE' : 'PENDING'
  const notaVenta = order.tableId ? 'Venta directa (admin)' : 'Venta de mostrador'
  const data = []
  const porVariante = new Map() // solo se llena si queda ACTIVE: un pre-pedido todavia no llego a la barra
  const porInsumo = new Map()
  for (const it of items) {
    const qty = Number(it.qty) || 1
    if (it.variantId) {
      const variant = await prisma.variant.findFirst({
        where: { id: it.variantId, product: { tenantId: req.auth.tenantId } },
        include: { product: { include: { category: true } } },
      })
      if (!variant) return res.status(400).json({ error: 'Una presentacion del pedido ya no existe' })
      const noDisponible = motivoNoDisponible(variant.product, variant)
      if (noDisponible) return res.status(400).json({ error: noDisponible })
      data.push({
        tenantId: req.auth.tenantId,
        orderId: order.id,
        variantId: variant.id,
        productId: variant.productId,
        name: variant.product.name,
        variantName: variant.name,
        price: variant.price,
        qty,
        status,
        createdById: req.auth.userId,
      })
      if (status === 'ACTIVE') {
        porVariante.set(variant.id, (porVariante.get(variant.id) || 0) + qty)
      }
    } else if (it.productId) {
      const product = await prisma.product.findFirst({
        where: { id: it.productId, tenantId: req.auth.tenantId },
        include: { recipe: true, category: true },
      })
      if (!product?.recipe) return res.status(400).json({ error: 'Ese producto ya no existe' })
      const noDisponible = motivoNoDisponible(product)
      if (noDisponible) return res.status(400).json({ error: noDisponible })
      if (status === 'ACTIVE') {
        const faltante = await ingredienteFaltante(product.id, qty)
        if (faltante) return res.status(400).json({ error: faltante })
      }
      data.push({
        tenantId: req.auth.tenantId,
        orderId: order.id,
        productId: product.id,
        name: product.name,
        variantName: null,
        price: product.recipe.price,
        qty,
        status,
        createdById: req.auth.userId,
      })
      if (status === 'ACTIVE') {
        await sumarIngredientesPorUnidad(porVariante, porInsumo, product.id, qty)
      }
    } else {
      return res.status(400).json({ error: 'Cada producto necesita una presentacion o un shot' })
    }
  }

  // Llega a la barra ACTIVE solo si lo crea el admin directo; el pre-pedido
  // (PENDING) no descuenta nada todavia, eso pasa recien en /send. Nunca se
  // bloquea por falta de stock -- si queda en negativo, queda en negativo.
  await prisma.$transaction(async (tx) => {
    await tx.orderItem.createMany({ data })
    await Promise.all(stockOpsPorVariante(tx, req.auth.tenantId, req.auth.userId, porVariante, 'SALE', notaVenta))
    await aplicarConsumoInsumos(tx, {
      tenantId: req.auth.tenantId,
      porInsumo,
      tipo: 'SALE',
      note: notaVenta,
      createdById: req.auth.userId,
    })
  })
  avisarTenant(req.auth.tenantId, 'inventario:actualizado', {})
  const updated = await prisma.order.findFirst({ where: { id: order.id }, include: ORDER_INCLUDE })

  if (status === 'PENDING') {
    // Misma forma que GET /orders/pending: el frontend guarda ambos en la
    // misma lista y no deberia importarle si llego por fetch o por socket.
    avisarEncargados(req.auth.tenantId, 'pre-pedido:nuevo', {
      orderId: order.id,
      tableId: order.tableId,
      tableNumber: order.table?.number ?? 'Mostrador',
      zoneId: order.table?.zoneId ?? null,
      zoneName: order.table?.zone.name ?? '',
      since: new Date().toISOString(),
      meseras: [req.auth.name],
    })
  }

  // "Ultima ronda": si la mesa esta dividiendo por QR, los celulares ven el
  // producto nuevo en vivo como pendiente por asignar.
  if (status === 'ACTIVE') {
    await completarDivision(order.id, req.auth.tenantId)
    avisarSplit(req.auth.tenantId, order.id)
  }
  res.status(201).json({ ...updated, total: total(updated) })
})

// Admin o cajero aprueban el pre-pedido que dejo la mesera: los items PENDING
// de esta cuenta pasan a ACTIVE (ahi si llegan a la barra y suman al total).
orderRoutes.post('/orders/:id/send', puedeGestionarPrePedidos, async (req, res) => {
  const order = await prisma.order.findFirst({ where: { id: req.params.id, tenantId: req.auth.tenantId } })
  if (!order) return res.status(404).json({ error: 'Cuenta no encontrada' })
  if (order.status !== 'OPEN') return res.status(400).json({ error: 'Esta cuenta ya esta cerrada' })

  const pendientes = await prisma.orderItem.findMany({
    where: { orderId: order.id, tenantId: req.auth.tenantId, status: 'PENDING' },
  })
  if (!pendientes.length) return res.status(400).json({ error: 'Esta mesa no tiene un pre-pedido esperando envio' })

  const porVariante = new Map()
  const porInsumo = new Map()
  const porProductoPreparado = new Map()
  for (const it of pendientes) {
    if (it.variantId) porVariante.set(it.variantId, (porVariante.get(it.variantId) || 0) + it.qty)
    else if (it.productId) porProductoPreparado.set(it.productId, (porProductoPreparado.get(it.productId) || 0) + it.qty)
  }
  for (const [productId, qty] of porProductoPreparado) {
    const faltante = await ingredienteFaltante(productId, qty)
    if (faltante) return res.status(400).json({ error: faltante })
    await sumarIngredientesPorUnidad(porVariante, porInsumo, productId, qty)
  }

  // Recien aqui el pre-pedido llega de verdad a la barra: aqui se descuenta,
  // no al crearlo (eso solo es borrador de la mesera).
  await prisma.$transaction(async (tx) => {
    await tx.orderItem.updateMany({
      where: { orderId: order.id, tenantId: req.auth.tenantId, status: 'PENDING' },
      // orderedAt se reescribe aqui a proposito: el minuto de gracia para
      // devolver sin justificar (ver /void) debe contar desde que el pedido
      // de verdad llega a la barra, no desde que la mesera lo toco -- pudo
      // haber quedado esperando aprobacion varios minutos.
      data: { status: 'ACTIVE', orderedAt: new Date() },
    })
    await Promise.all(stockOpsPorVariante(tx, req.auth.tenantId, req.auth.userId, porVariante, 'SALE', 'Pre-pedido enviado a la barra'))
    await aplicarConsumoInsumos(tx, {
      tenantId: req.auth.tenantId,
      porInsumo,
      tipo: 'SALE',
      note: 'Pre-pedido enviado a la barra',
      createdById: req.auth.userId,
    })
  })
  avisarTenant(req.auth.tenantId, 'inventario:actualizado', {})

  const updated = await prisma.order.findFirst({ where: { id: order.id }, include: ORDER_INCLUDE })
  avisarEncargados(req.auth.tenantId, 'pre-pedido:enviado', { orderId: order.id })
  await completarDivision(order.id, req.auth.tenantId)
  avisarSplit(req.auth.tenantId, order.id)
  res.json({ ...updated, total: total(updated) })
})

// Quitar una linea de un pre-pedido ANTES de que se envie a la barra:
// todavia es un borrador, no hace falta el PIN ni el motivo que pide
// devolver algo ya servido -- eso es para lo que de verdad se pidio. Solo
// acepta items PENDING; uno ya ACTIVE se devuelve con /void, nunca se borra
// de verdad (ahi si queda el rastro).
// Comanda de cocina: lo PREPARED con receta marcada preparaEnCocina (un shot
// o un coctel se sirven en la barra), ya aprobado (ACTIVE), que todavia no
// salio en ninguna comanda. Un pre-pedido (PENDING) no va: aun no llega a la barra,
// y si se rechaza la cocina habria preparado algo que nadie va a cobrar.
// Numero y marca de las lineas en la misma transaccion, con increment
// atomico (igual que la factura): dos toques a la vez no sacan la misma
// linea en dos comandas ni repiten numero.
// Una llamada = una comanda = un pedido: si lo pendiente viene de pedidos
// separados en el tiempo (ver primerPedido) sale solo el mas viejo, y
// `pendientes` le dice a la pantalla cuantas lineas faltan para que vuelva a
// llamar.
orderRoutes.post('/orders/:id/comanda', requireAlguno(['apruebaPrePedidos', 'cobra']), async (req, res) => {
  const order = await prisma.order.findFirst({
    where: { id: req.params.id, tenantId: req.auth.tenantId },
    include: { table: { select: { number: true } } },
  })
  if (!order) return res.status(404).json({ error: 'Cuenta no encontrada' })
  if (order.status !== 'OPEN') return res.status(400).json({ error: 'Esta cuenta ya esta cerrada' })

  const resultado = await prisma.$transaction(async (tx) => {
    const filtro = {
      orderId: order.id,
      tenantId: req.auth.tenantId,
      status: 'ACTIVE',
      comandaNumber: null,
      product: { kind: 'PREPARED', recipe: { preparaEnCocina: true } },
    }
    const sinImprimir = await tx.orderItem.findMany({ where: filtro, orderBy: [{ orderedAt: 'asc' }, { id: 'asc' }] })
    if (!sinImprimir.length) return null
    const items = primerPedido(sinImprimir)
    const tenant = await tx.tenant.update({
      where: { id: req.auth.tenantId },
      data: { lastComandaNumber: { increment: 1 } },
    })
    const numero = tenant.lastComandaNumber
    // Solo los ids leidos arriba, y todavia en null: si otro toque los marco
    // entremedio, count no coincide y se aborta en vez de duplicar.
    const { count } = await tx.orderItem.updateMany({
      where: { id: { in: items.map((i) => i.id) }, comandaNumber: null },
      data: { comandaNumber: numero },
    })
    if (count !== items.length) throw new Error('COMANDA_CONCURRENTE')
    return { numero, items, pendientes: sinImprimir.length - items.length }
  }).catch((e) => {
    if (e.message === 'COMANDA_CONCURRENTE') return 'concurrente'
    throw e
  })

  if (resultado === 'concurrente') return res.status(409).json({ error: 'Otra persona acaba de imprimir esta comanda' })
  if (!resultado) return res.status(400).json({ error: 'No hay productos nuevos para enviar a cocina en esta cuenta' })

  res.json({
    numero: resultado.numero,
    mesa: order.table?.number ?? null, // null = mostrador
    createdAt: new Date(),
    impresoPor: req.auth.name || null,
    pendientes: resultado.pendientes,
    items: resultado.items.map((i) => ({ id: i.id, name: i.name, qty: i.qty, orderedAt: i.orderedAt })),
  })
})

orderRoutes.delete('/orders/:id/items/:itemId', requireAlguno(['tomaPedidos', 'apruebaPrePedidos']), async (req, res) => {
  const order = await prisma.order.findFirst({ where: { id: req.params.id, tenantId: req.auth.tenantId } })
  if (!order) return res.status(404).json({ error: 'Cuenta no encontrada' })
  if (order.status !== 'OPEN') return res.status(400).json({ error: 'Esta cuenta ya esta cerrada' })

  const item = await prisma.orderItem.findFirst({ where: { id: req.params.itemId, orderId: order.id } })
  if (!item) return res.status(404).json({ error: 'Producto no encontrado en esta cuenta' })
  if (item.status !== 'PENDING') {
    return res.status(400).json({ error: 'Ese producto ya se envio a la barra; para quitarlo usa Devolver' })
  }

  await prisma.orderItem.delete({ where: { id: item.id } })

  // Si era la ultima linea pendiente, el aviso de "pre-pedido esperando" en
  // el panel de los encargados tiene que desaparecer igual que cuando se
  // envia -- ya no hay nada que aprobar en esta mesa.
  const quedanPendientes = await prisma.orderItem.count({ where: { orderId: order.id, status: 'PENDING' } })
  if (quedanPendientes === 0) {
    avisarEncargados(req.auth.tenantId, 'pre-pedido:cancelado', { orderId: order.id })
  }

  const updated = await prisma.order.findFirst({ where: { id: order.id }, include: ORDER_INCLUDE })
  res.json({ ...updated, total: total(updated) })
})

// Minuto de gracia: deshacer un toque reciente es corregir un error al
// toque, no devolver algo que ya se sirvio -- no pide motivo ni PIN, sin
// importar el rol. orderedAt es el ancla (para un pre-pedido aprobado, POST
// /orders/:id/send lo reescribe al momento de la aprobacion, no se queda en
// cuando la mesera lo toco).
const GRACIA_DEVOLUCION_MS = 60_000

// Devolver un producto. Pasado el minuto de gracia hace falta justificar:
// el admin nunca necesita PIN (ya tiene autoridad plena), pero cajero y
// mesero si, con su PROPIO PIN -- no el de un encargado -- para que quede
// registrado quien lo autorizo sin depender de que haya un admin presente.
// No se borra, queda marcado como devuelto con quien lo autorizo.
orderRoutes.patch('/orders/:id/items/:itemId/void', requirePermission('devuelveProductos'), async (req, res) => {
  const order = await prisma.order.findFirst({ where: { id: req.params.id, tenantId: req.auth.tenantId } })
  if (!order) return res.status(404).json({ error: 'Cuenta no encontrada' })
  if (order.status !== 'OPEN') return res.status(400).json({ error: 'Esta cuenta ya esta cerrada' })

  const item = await prisma.orderItem.findFirst({ where: { id: req.params.itemId, orderId: order.id } })
  if (!item) return res.status(404).json({ error: 'Producto no encontrado en esta cuenta' })
  if (item.status === 'VOIDED') return res.status(400).json({ error: 'Ese producto ya estaba devuelto' })

  // Cuenta dividida: si alguien ya pago o fio este producto, devolverlo
  // dejaria su pago sin respaldo. Primero se corrige esa subcuenta.
  const parteCongelada = await prisma.subAccountItem.findFirst({
    where: { orderItemId: item.id, subAccount: { status: { in: ['PAID', 'CREDIT'] } } },
    select: { subAccount: { select: { label: true } } },
  })
  if (parteCongelada) {
    return res.status(400).json({ error: `${parteCongelada.subAccount.label} ya pagó este producto: no se puede devolver` })
  }

  const { pin, reason, qty: qtyBody, confirmaSinPreparar } = req.body || {}

  // Si no mandan cantidad, se devuelve la linea completa (comportamiento de
  // siempre). Si mandan menos que el total, es una correccion de envio: "se
  // pidieron 3, llegaron 4" sin tener que devolver las 4 para volver a
  // mandar 3.
  const qtyDevuelta = qtyBody === undefined ? item.qty : Number(qtyBody)
  if (!Number.isInteger(qtyDevuelta) || qtyDevuelta < 1 || qtyDevuelta > item.qty) {
    return res.status(400).json({ error: `La cantidad a devolver debe ser un numero entre 1 y ${item.qty}` })
  }

  const dentroDeGracia = Date.now() - new Date(item.orderedAt).getTime() < GRACIA_DEVOLUCION_MS

  let autorId
  if (dentroDeGracia) {
    autorId = req.auth.userId
  } else if (req.auth.role === 'ADMIN') {
    if (!reason?.trim()) return res.status(400).json({ error: 'Explica por que se devuelve' })
    autorId = req.auth.userId
  } else {
    if (!reason?.trim()) return res.status(400).json({ error: 'Explica por que se devuelve' })
    // Solo se limita aqui, no toda la ruta: cuenta no encontrada o item ya
    // devuelto no tiene nada que ver con un PIN mal escrito y no tiene por
    // que competir por la misma cuota (ver pinLimiter en middleware/rateLimit.js).
    if (await pinLimitExcedido(req, res)) return
    const propio = await verificarPinPropio(req.auth.tenantId, req.auth.userId, pin)
    if (!propio) return pinIncorrecto(req, res)
    autorId = propio.id
  }
  const motivo = reason?.trim() || 'Sin justificar (dentro del minuto de gracia)'

  // Solo repone stock si ya estaba ACTIVE: si seguia PENDING nunca se le
  // habia restado nada (eso pasa al enviar, no al crear el pre-pedido).
  const porVariante = new Map()
  const porInsumo = new Map()
  // Solo tiene sentido en un preparado (item.productId): null en STOCK, que
  // siempre repone sin esta decision (ver mas abajo).
  let ingredientesRepuestos = null
  if (item.status === 'ACTIVE') {
    if (item.variantId) {
      porVariante.set(item.variantId, qtyDevuelta)
    } else if (item.productId) {
      // Un preparado (shot, sanduche...) solo repone sus ingredientes si la
      // receta quedo marcada como ingredientesRecuperables (ver
      // Recipe.ingredientesRecuperables, decision del ADMIN de antemano, no
      // del cajero en este momento): por defecto el ingrediente ya se gasto
      // al prepararlo y anular el cobro no lo trae de vuelta al inventario.
      //
      // Dos excepciones puntuales, ambas registradas (nunca silenciosas):
      // (a) dentroDeGracia: en ese minuto es virtualmente imposible que la
      //     barra ya haya preparado nada, repone sin pedir nada mas.
      // (b) confirmaSinPreparar, solo fuera del minuto de gracia: quien
      //     anula ya esta obligado a escribir un motivo (y, si no es admin,
      //     su propio PIN) -- aqui ademas confirma de forma explicita que
      //     pregunto en cocina/barra y todavia no se habia iniciado. Queda
      //     su autoria en voidedById y el motivo en voidReason: es la misma
      //     responsabilidad que ya asume al justificar cualquier devolucion
      //     tardia, no un atajo sin rastro. Ver
      //     Recipe.ingredientesRecuperables y GET /shifts/:id/prepared-voids,
      //     que filtra por este resultado real, no por la receta.
      const recipe = await prisma.recipe.findUnique({
        where: { productId: item.productId },
        select: { ingredientesRecuperables: true },
      })
      const excepcionPuntual = dentroDeGracia || (!dentroDeGracia && Boolean(confirmaSinPreparar))
      ingredientesRepuestos = Boolean(recipe?.ingredientesRecuperables) || excepcionPuntual
      if (ingredientesRepuestos) {
        await sumarIngredientesPorUnidad(porVariante, porInsumo, item.productId, qtyDevuelta)
      }
    }
  }
  let updated
  await prisma.$transaction(async (tx) => {
    if (qtyDevuelta === item.qty) {
      updated = await tx.orderItem.update({
        where: { id: item.id },
        data: {
          status: 'VOIDED',
          voidedAt: new Date(),
          voidReason: motivo,
          voidedById: autorId,
          ingredientesRepuestos,
        },
        include: ITEM_INCLUDE,
      })
    } else {
      // Se devuelve solo una parte: la linea original se queda con lo que no
      // se devolvio y la porcion devuelta queda aparte, como una linea VOIDED
      // propia -- asi no se pierde el rastro de cuanto y por que se devolvio.
      await tx.orderItem.update({ where: { id: item.id }, data: { qty: item.qty - qtyDevuelta } })
      updated = await tx.orderItem.create({
        data: {
          tenantId: req.auth.tenantId,
          orderId: item.orderId,
          variantId: item.variantId,
          productId: item.productId,
          name: item.name,
          variantName: item.variantName,
          price: item.price,
          qty: qtyDevuelta,
          status: 'VOIDED',
          orderedAt: item.orderedAt,
          createdById: item.createdById,
          voidedAt: new Date(),
          voidReason: motivo,
          voidedById: autorId,
          ingredientesRepuestos,
        },
        include: ITEM_INCLUDE,
      })
    }
    await Promise.all(stockOpsPorVariante(tx, req.auth.tenantId, autorId, porVariante, 'VOID_RESTORE', `Devuelto: ${motivo}`))
    await aplicarConsumoInsumos(tx, {
      tenantId: req.auth.tenantId,
      porInsumo,
      tipo: 'SALE_VOID',
      note: `Devuelto: ${motivo}`,
      createdById: autorId,
    })
  })
  // Devuelto entero: ya no le toca a nadie en la division.
  if (qtyDevuelta === item.qty) await prisma.subAccountItem.deleteMany({ where: { orderItemId: item.id } })
  avisarTenant(req.auth.tenantId, 'inventario:actualizado', {})
  if (order.shiftId) avisarTenant(req.auth.tenantId, 'turno:actualizado', { shiftId: order.shiftId })
  avisarSplit(req.auth.tenantId, order.id)
  res.json(updated)
})

// --- Vaciar venta de mostrador ---------------------------------------------
// Vaciar una venta de mostrador: el cliente al final no se llevo nada.
// Mismas reglas que devolver un producto (PATCH .../void): dentro del minuto
// de gracia no pide nada; despues pide motivo, y al cajero ademas su PIN --
// vaciar una venta ya registrada es anular plata, no un borrador. Los
// productos quedan VOIDED (con rastro) y la cuenta CANCELLED: no es factura
// ni cuenta como venta. Si nunca se agrego nada, la cuenta vacia se borra.
orderRoutes.post('/orders/:id/vaciar', puedeCerrar, async (req, res) => {
  const order = await prisma.order.findFirst({
    where: { id: req.params.id, tenantId: req.auth.tenantId },
    include: { items: true },
  })
  if (!order) return res.status(404).json({ error: 'Cuenta no encontrada' })
  if (order.tableId) return res.status(400).json({ error: 'Solo se puede vaciar una venta de mostrador' })
  if (order.status !== 'OPEN') return res.status(400).json({ error: 'Esta venta ya estaba cerrada' })

  const activos = order.items.filter((i) => i.status === 'ACTIVE')
  const yaDevueltos = order.items.some((i) => i.status === 'VOIDED')

  if (!activos.length && !yaDevueltos) {
    await prisma.$transaction([
      prisma.orderItem.deleteMany({ where: { orderId: order.id } }),
      prisma.order.delete({ where: { id: order.id } }),
    ])
    return res.json({ vaciada: true })
  }

  const { pin, reason, confirmaSinPreparar } = req.body || {}
  const dentroDeGracia = activos.every((i) => Date.now() - new Date(i.orderedAt).getTime() < GRACIA_DEVOLUCION_MS)
  let autorId = req.auth.userId
  if (!dentroDeGracia) {
    if (!reason?.trim()) return res.status(400).json({ error: 'Explica por que se vacia la venta' })
    if (req.auth.role !== 'ADMIN') {
      if (await pinLimitExcedido(req, res)) return
      const propio = await verificarPinPropio(req.auth.tenantId, req.auth.userId, pin)
      if (!propio) return pinIncorrecto(req, res)
      autorId = propio.id
    }
  }
  const motivo = reason?.trim() || 'No se llevaron nada (dentro del minuto de gracia)'

  // Reposicion igual que una devolucion: sellados siempre; un preparado
  // solo si su receta es recuperable, si va dentro del minuto de gracia, o
  // si quien vacia confirma que no se alcanzo a preparar (queda su autoria y
  // el motivo, igual que en PATCH .../void -- ver su comentario largo).
  const porVariante = new Map()
  const porInsumo = new Map()
  const repuestosPorItem = new Map()
  for (const it of activos) {
    if (it.variantId) {
      porVariante.set(it.variantId, (porVariante.get(it.variantId) || 0) + it.qty)
      continue
    }
    if (!it.productId) continue
    const recipe = await prisma.recipe.findUnique({
      where: { productId: it.productId },
      select: { ingredientesRecuperables: true },
    })
    const repone = Boolean(recipe?.ingredientesRecuperables) || dentroDeGracia || Boolean(confirmaSinPreparar)
    repuestosPorItem.set(it.id, repone)
    if (repone) await sumarIngredientesPorUnidad(porVariante, porInsumo, it.productId, it.qty)
  }

  await prisma.$transaction(async (tx) => {
    await tx.orderItem.deleteMany({ where: { orderId: order.id, status: 'PENDING' } })
    for (const it of activos) {
      await tx.orderItem.update({
        where: { id: it.id },
        data: {
          status: 'VOIDED',
          voidedAt: new Date(),
          voidReason: motivo,
          voidedById: autorId,
          ingredientesRepuestos: repuestosPorItem.has(it.id) ? repuestosPorItem.get(it.id) : null,
        },
      })
    }
    await Promise.all(stockOpsPorVariante(tx, req.auth.tenantId, autorId, porVariante, 'VOID_RESTORE', `Mostrador vaciado: ${motivo}`))
    await aplicarConsumoInsumos(tx, {
      tenantId: req.auth.tenantId,
      porInsumo,
      tipo: 'SALE_VOID',
      note: `Mostrador vaciado: ${motivo}`,
      createdById: autorId,
    })
    await tx.order.update({
      where: { id: order.id },
      data: { status: 'CANCELLED', closedAt: new Date(), closedById: autorId },
    })
  })
  avisarTenant(req.auth.tenantId, 'inventario:actualizado', {})
  if (order.shiftId) avisarTenant(req.auth.tenantId, 'turno:actualizado', { shiftId: order.shiftId })
  await revocarQr(order.id)
  res.json({ vaciada: true })
})

// --- Cerrar cuenta (cobrar) --------------------------------------------------
// Dos caminos: pago real (uno o varios medios, con cambio si es en efectivo)
// o cortesia (no cobra nada, pero queda como un gasto del turno con motivo).
orderRoutes.post('/orders/:id/close', puedeCerrar, async (req, res) => {
  const order = await prisma.order.findFirst({ where: { id: req.params.id, tenantId: req.auth.tenantId }, include: ORDER_INCLUDE })
  if (!order) return res.status(404).json({ error: 'Cuenta no encontrada' })
  if (order.status !== 'OPEN') return res.status(400).json({ error: 'Esta cuenta ya esta cerrada' })

  // El turno en que se abrio esta cuenta puede ya estar cerrado (se dejo
  // pasar al siguiente turno al cerrar caja, en vez de cobrarla antes). Si es
  // asi, se liquida contra el turno que esta abierto ahora: es el que de
  // verdad va a tener esta plata en el cajon para su propio cuadre.
  const shiftId = await turnoParaCobrar(req.auth.tenantId, order.shiftId)
  if (order.shiftId && !shiftId) {
    return res.status(400).json({ error: 'No hay un turno abierto. Abre caja antes de cobrar esta cuenta.' })
  }

  // Cuenta dividida con alguien que ya pago o fio su parte: el cierre normal
  // cobraria todo de nuevo. Se termina desde la division, persona por persona.
  const partesCongeladas = await prisma.subAccount.count({
    where: { orderId: order.id, status: { in: ['PAID', 'CREDIT'] } },
  })
  if (partesCongeladas > 0) {
    return res.status(400).json({ error: 'Esta cuenta está dividida y alguien ya pagó su parte: cobra el resto desde Dividir cuenta' })
  }

  const cuenta = total(order)
  const { courtesy, payments, pin } = req.body || {}
  const discountAmount = Number(req.body?.discountAmount) || 0
  // Propina: nunca en una cortesia (no se cobra nada), solo en el cobro
  // normal. No es una accion sensible (ver CerrarCuentaModal) -- no exige PIN
  // fresco, por eso no se valida aqui arriba junto al descuento/fiado.
  const tipAmount = courtesy ? 0 : Math.max(0, Number(req.body?.tip) || 0)

  if (courtesy && !shiftId) return res.status(400).json({ error: 'Esta cuenta no tiene un turno asociado' })

  // Codigo de empleado: se pide siempre para cerrar una cuenta -- cobro o
  // cortesia -- no solo cuando hay descuento o fiado fuera de cupo como
  // antes. Identifica a quien de verdad esta parado cerrando, sin depender
  // de la cuenta con la que haya quedado logueado el dispositivo (puede
  // seguir logueado todo el dia, ver nota de apertura de turno). Se valida
  // aqui arriba, antes de las reglas de descuento/pagos que siguen abajo,
  // para no gastar un intento de PIN por un error que no tiene nada que ver
  // con el PIN (monto mal armado, medio invalido, etc. se revisan primero
  // en cada rama).
  if (!pin) return res.status(400).json({ error: 'Escribe el código de empleado para cerrar la cuenta' })

  if (courtesy) {
    if (await pinLimitExcedido(req, res)) return
    const encargado = await verificarPin(req.auth.tenantId, pin)
    if (!encargado) return pinIncorrecto(req, res)

    await prisma.$transaction(async (tx) => {
      // El consecutivo se asigna aqui, no antes: mientras la cuenta sigue
      // abierta no es una factura todavia. El increment es atomico (una fila
      // de Tenant), asi que dos cierres a la vez nunca repiten numero.
      const tenant = await tx.tenant.update({
        where: { id: req.auth.tenantId },
        data: { lastInvoiceNumber: { increment: 1 } },
      })
      await tx.order.update({
        where: { id: order.id },
        data: {
          status: 'CLOSED',
          closedAt: new Date(),
          closedById: encargado.id,
          isCourtesy: true,
          invoiceNumber: tenant.lastInvoiceNumber,
          shiftId,
        },
      })
      await tx.shiftExpense.create({
        data: {
          tenantId: req.auth.tenantId,
          shiftId,
          type: 'GASTO',
          amount: cuenta,
          reason: 'Pago a proveedor oficial',
          authorizedById: encargado.id,
        },
      })
      await liberarMesa(tx, order.tableId)
    })
  } else {
    if (!Array.isArray(payments) || !payments.length) {
      return res.status(400).json({ error: 'Elige cómo se paga la cuenta' })
    }

    // El descuento edita directamente "lo que se va a cobrar", no un
    // porcentaje: el cajero escribe el nuevo valor y esto es la diferencia
    // contra el total de los items (que nunca se toca, sigue siendo la foto
    // real de lo que se pidio).
    let montoFinal = cuenta
    let costos = null
    if (discountAmount > 0) {
      if (discountAmount > cuenta) {
        return res.status(400).json({ error: 'El descuento no puede ser mayor al valor de la cuenta' })
      }
      if (!tienePermiso(req.auth, 'aplicaDescuentos')) {
        return res.status(403).json({ error: 'Tu rol no puede aplicar descuentos' })
      }
      costos = await calcularCostos(order.items, req.auth.tenantId)
      montoFinal = cuenta - discountAmount
      if (montoFinal < costos.total) {
        return res.status(400).json({ error: 'Ese descuento deja la cuenta en pérdida' })
      }
    }
    montoFinal += tipAmount

    const sumaPagos = payments.reduce((s, p) => s + (Number(p.amount) || 0), 0)
    if (sumaPagos !== montoFinal) {
      return res.status(400).json({ error: `Los pagos suman ${sumaPagos} y la cuenta es ${montoFinal}` })
    }
    for (const p of payments) {
      if (!['EFECTIVO', 'TRANSFERENCIA', 'NEQUI', 'DATAFONO', 'CREDITO'].includes(p.method)) {
        return res.status(400).json({ error: 'Medio de pago no valido' })
      }
      if (p.method === 'EFECTIVO' && p.tendered !== undefined && Number(p.tendered) < Number(p.amount)) {
        return res.status(400).json({ error: 'Lo que entregó el cliente no puede ser menor a lo que paga' })
      }
    }

    // Si el operador eligio un banco/billetera real (modulo de Cajas y
    // bancos), cada pago se resuelve contra su cuenta antes de la
    // transaccion: nunca confiar en que el id que llego del cliente es
    // valido. El metodo que se cuenta en el cuadre sigue siendo el generico
    // (ver resolverCuentaPago) -- esto solo liga el pago a la cuenta real.
    const cuentasPorPago = await Promise.all(
      payments.map((p) => resolverCuentaPago(req.auth.tenantId, p.method, p.cuentaFinancieraId))
    )
    for (let i = 0; i < payments.length; i++) {
      if (payments[i].cuentaFinancieraId && !cuentasPorPago[i]) {
        return res.status(400).json({ error: 'Esa cuenta de pago no es válida' })
      }
    }

    // Credito: no entra a caja, se carga como deuda al cliente vinculado a la
    // cuenta. Sin credito habilitado, o si este fiado deja el saldo por
    // encima del cupo, no se bloquea del todo -es decision del encargado, no
    // del codigo- pero el cierre ya pide el codigo de empleado de todos
    // modos (ver arriba): sinCreditoHabilitado/excedeLimite solo deciden si
    // ese mismo codigo tambien queda anotado como quien autorizo el fiado.
    const montoCredito = payments
      .filter((p) => p.method === 'CREDITO')
      .reduce((s, p) => s + (Number(p.amount) || 0), 0)
    let sinCreditoHabilitado = false
    let excedeLimite = false
    if (montoCredito > 0) {
      if (!order.customer) return res.status(400).json({ error: 'Esta cuenta necesita un cliente vinculado para fiar' })

      const [cargos, abonos] = await Promise.all([
        prisma.customerCharge.aggregate({ where: { customerId: order.customer.id }, _sum: { amount: true } }),
        prisma.customerPayment.aggregate({ where: { customerId: order.customer.id }, _sum: { amount: true } }),
      ])
      const saldoActual = Number(cargos._sum.amount || 0) - Number(abonos._sum.amount || 0)
      const limite = order.customer.creditLimit !== null ? Number(order.customer.creditLimit) : null
      sinCreditoHabilitado = !order.customer.creditEnabled
      excedeLimite = limite !== null && saldoActual + montoCredito > limite
    }

    // Codigo de empleado, una sola vez para todo el cierre (descuento, fiado
    // fuera de cupo, o un cobro normal): ya se exigio que viniera en el
    // body arriba, aqui se verifica de verdad contra el PIN real.
    if (await pinLimitExcedido(req, res)) return
    const encargado = await verificarPin(req.auth.tenantId, pin)
    if (!encargado) return pinIncorrecto(req, res)
    const discountEncargadoId = discountAmount > 0 ? encargado.id : null
    const creditoEncargadoId = sinCreditoHabilitado || excedeLimite ? encargado.id : null

    await prisma.$transaction(async (tx) => {
      const tenant = await tx.tenant.update({
        where: { id: req.auth.tenantId },
        data: { lastInvoiceNumber: { increment: 1 } },
      })
      await tx.order.update({
        where: { id: order.id },
        data: {
          status: 'CLOSED',
          closedAt: new Date(),
          closedById: encargado.id,
          invoiceNumber: tenant.lastInvoiceNumber,
          discountAmount,
          tipAmount,
          shiftId,
          ...(discountAmount > 0 && { discountAppliedById: discountEncargadoId }),
        },
      })
      if (discountAmount > 0) {
        // Se reparte segun la utilidad de cada linea (precio - costo): el
        // producto que mas margen deja absorbe mas del descuento. Negativa se
        // trata como 0 para repartir (una linea ya vendida a perdida no debe
        // "ganar" descuento encima), pero sigue contando en costos.total para
        // el chequeo de perdida de arriba.
        await repartirDescuentoPorUtilidad(tx, order.items.filter((i) => i.status === 'ACTIVE'), discountAmount, costos)
      }
      // Create (no createMany): createMany no devuelve las filas creadas en
      // MySQL, y aqui si hace falta el id de vuelta -- el movimiento
      // financiero que puede colgar de este pago lo necesita para poder
      // reimprimir despues la factura real desde Cajas y bancos (ver
      // orderPaymentId en MovimientoFinanciero). Son como mucho un par de
      // pagos partidos, no hay costo real en hacerlo uno por uno.
      for (let i = 0; i < payments.length; i++) {
        const p = payments[i]
        const amount = Number(p.amount)
        const tendered = p.method === 'EFECTIVO' ? Number(p.tendered ?? amount) : null
        const cuenta = cuentasPorPago[i]
        const referencia = p.referencia?.toString().trim() || null
        const orderPayment = await tx.orderPayment.create({
          data: {
            tenantId: req.auth.tenantId,
            orderId: order.id,
            method: p.method,
            amount,
            tendered,
            change: tendered !== null ? tendered - amount : null,
            cuentaFinancieraId: cuenta?.id,
            referencia,
          },
        })
        if (cuenta) {
          await tx.movimientoFinanciero.create({
            data: {
              tenantId: req.auth.tenantId,
              cuentaId: cuenta.id,
              tipo: 'INGRESO',
              valor: amount,
              concepto: referencia
                ? `Venta ${etiquetaCuenta(order)} · Comprobante ${referencia}`
                : `Venta ${etiquetaCuenta(order)}`,
              createdById: req.auth.userId,
              orderPaymentId: orderPayment.id,
            },
          })
        }
      }
      await liberarMesa(tx, order.tableId)
      if (montoCredito > 0) {
        await tx.customerCharge.create({
          data: {
            tenantId: req.auth.tenantId,
            customerId: order.customer.id,
            orderId: order.id,
            amount: montoCredito,
            description: `Fiado - ${etiquetaCuenta(order)}`,
            createdById: req.auth.userId,
            authorizedById: creditoEncargadoId,
          },
        })
      }
    })
  }

  // Una division a medio armar (nadie habia pagado) queda sin efecto: la
  // cuenta se cobro entera.
  await prisma.subAccount.updateMany({ where: { orderId: order.id, status: 'OPEN' }, data: { status: 'CANCELLED' } })
  await revocarQr(order.id)
  avisarTenant(req.auth.tenantId, 'mesas:actualizadas', {})
  avisarTenant(req.auth.tenantId, 'turno:actualizado', { shiftId })

  const cerrada = await prisma.order.findFirst({ where: { id: order.id }, include: ORDER_INCLUDE })
  res.json({ ...cerrada, total: total(cerrada) })
})
