import { Router } from 'express'
import bcrypt from 'bcryptjs'
import { prisma } from '../lib/prisma.js'
import { requireRole } from '../middleware/auth.js'
import { requireModule } from '../middleware/modules.js'
import { tienePermiso } from '../middleware/permissions.js'
import { pinLimitExcedido, pinIncorrecto } from '../middleware/rateLimit.js'
import { verificarPin } from '../lib/pin.js'
import { avisarTenant, avisarSplit, expulsarDelSplit, terminarSplit } from '../lib/realtime.js'
import { calcularCostos } from '../lib/costos.js'
import { resolverCuentaPago } from '../lib/cuentaPago.js'
import {
  etiquetaCuenta,
  liberarMesa,
  repartirDescuentoPorUtilidad,
  turnoParaCobrar,
  revocarQr,
} from '../lib/cuentas.js'
import {
  calcularEstado,
  cargarDivision,
  cifrarToken,
  descifrarToken,
  hashSecreto,
  limpiarApodo,
  nuevoSecreto,
  VIGENCIA_QR_MS,
  QR_Y_FIAR_PAUSADOS,
} from '../lib/division.js'
import { ErrorDivision, asignarLinea, repartirIguales, limpiarSubcuenta, asignarRestanteAlUltimo, crearPersonas } from '../lib/divisionOps.js'

// --- Division de cuenta (caja) -------------------------------------------------
// Modulo opcional por tenant (Tenant.moduloDivisionCuenta, solo plataforma).
// Caja tiene control total: reparte, corrige lo que armaron por QR, cobra cada
// parte y fia. Mostrar el QR lo puede hacer cualquier rol (la mesera lo
// ensena en su celular); repartir y cobrar es de quien maneja caja.

export const divisionRoutes = Router()
divisionRoutes.use('/orders/:id/division', requireModule('moduloDivisionCuenta'))
const puedeCobrar = requireRole('ADMIN', 'CAJERO')
const METODOS_CONTADO = ['EFECTIVO', 'TRANSFERENCIA', 'NEQUI', 'DATAFONO']

// Cuenta abierta del tenant con todo lo que la division necesita.
async function cuentaAbierta(req, res) {
  const order = await cargarDivision(prisma, req.params.id, req.auth.tenantId)
  if (!order) {
    res.status(404).json({ error: 'Cuenta no encontrada' })
    return null
  }
  if (order.status !== 'OPEN') {
    res.status(400).json({ error: 'Esta cuenta ya está cerrada' })
    return null
  }
  return order
}

function estadoParaCaja(order) {
  return {
    ...calcularEstado(order),
    modo: order.divisionModo,
    mesa: order.table?.number ?? null,
    invitados: order.splitGuests.map((g) => ({ id: g.id, apodo: g.apodo, joinedAt: g.joinedAt })),
    qr: {
      activo: Boolean(order.splitTokenHash) && order.splitTokenExpiresAt > new Date(),
      venceEn: order.splitTokenExpiresAt,
    },
  }
}

async function responderEstado(req, res, orderId = req.params.id) {
  const order = await cargarDivision(prisma, orderId, req.auth.tenantId)
  res.json(estadoParaCaja(order))
}

// Envuelve una escritura de la division: transaccion + errores claros + aviso
// en vivo a caja y a los celulares.
async function escribir(req, res, fn) {
  const order = await cuentaAbierta(req, res)
  if (!order) return
  try {
    await prisma.$transaction((tx) => fn(tx, order))
  } catch (err) {
    if (err instanceof ErrorDivision) return res.status(err.status).json({ error: err.message })
    throw err
  }
  avisarSplit(req.auth.tenantId, order.id)
  await responderEstado(req, res, order.id)
}

divisionRoutes.get('/orders/:id/division', async (req, res) => {
  const order = await cuentaAbierta(req, res)
  if (order) res.json(estadoParaCaja(order))
})

divisionRoutes.post('/orders/:id/division/iguales', puedeCobrar, (req, res) =>
  escribir(req, res, (tx, order) => repartirIguales(tx, { order, personas: req.body?.personas }))
)

divisionRoutes.post('/orders/:id/division/personas', puedeCobrar, (req, res) =>
  escribir(req, res, (tx, order) => crearPersonas(tx, { order, personas: req.body?.personas }))
)

divisionRoutes.post('/orders/:id/division/asignar', puedeCobrar, (req, res) => {
  const { orderItemId, subAccountIds, cantidad } = req.body || {}
  if (subAccountIds !== undefined && !Array.isArray(subAccountIds)) {
    return res.status(400).json({ error: 'Elige a quién le toca' })
  }
  return escribir(req, res, (tx, order) => asignarLinea(tx, { order, orderItemId, subAccountIds: subAccountIds || [], cantidad }))
})

divisionRoutes.post('/orders/:id/division/subcuentas', puedeCobrar, (req, res) => {
  const label = limpiarApodo(req.body?.label)
  return escribir(req, res, async (tx, order) => {
    if (order.divisionModo === 'IGUALES') throw new ErrorDivision(400, 'La cuenta está en partes iguales')
    const abiertas = order.subAccounts.length
    if (abiertas >= 30) throw new ErrorDivision(400, 'Máximo 30 personas por cuenta')
    await tx.subAccount.create({
      data: { tenantId: order.tenantId, orderId: order.id, label: label || `Persona ${abiertas + 1}`, origin: 'CAJA' },
    })
  })
})

divisionRoutes.patch('/orders/:id/division/subcuentas/:sid', puedeCobrar, (req, res) => {
  const label = limpiarApodo(req.body?.label)
  if (!label) return res.status(400).json({ error: 'Escribe un nombre' })
  return escribir(req, res, async (tx, order) => {
    const { count } = await tx.subAccount.updateMany({
      where: { id: req.params.sid, orderId: order.id, status: 'OPEN' },
      data: { label, version: { increment: 1 } },
    })
    if (!count) throw new ErrorDivision(400, 'Esa persona ya pagó o no existe')
  })
})

// Lo que quedo sin dueño despues de que pagaron los demas va a la ultima
// persona (o a una nueva). Lo pide la pantalla de caja al abrirse.
divisionRoutes.post('/orders/:id/division/completar', puedeCobrar, (req, res) =>
  escribir(req, res, (tx, order) => asignarRestanteAlUltimo(tx, { orderId: order.id, tenantId: order.tenantId }))
)

// Empezar de nuevo con una persona: se le quita todo lo asignado, pero
// sigue en la lista para volver a repartirle.
divisionRoutes.post('/orders/:id/division/subcuentas/:sid/limpiar', puedeCobrar, (req, res) =>
  escribir(req, res, (tx, order) => limpiarSubcuenta(tx, { order, subAccountId: req.params.sid }))
)

// Quitar a una persona (no pagada): lo suyo vuelve a quedar sin dueño.
divisionRoutes.delete('/orders/:id/division/subcuentas/:sid', puedeCobrar, (req, res) =>
  escribir(req, res, async (tx, order) => {
    const { count } = await tx.subAccount.updateMany({
      where: { id: req.params.sid, orderId: order.id, status: 'OPEN' },
      data: { status: 'CANCELLED', version: { increment: 1 } },
    })
    if (!count) throw new ErrorDivision(400, 'Esa persona ya pagó o no existe')
    await tx.subAccountItem.deleteMany({ where: { subAccountId: req.params.sid } })
  })
)

// Deshacer la division entera (solo si nadie ha pagado todavia).
divisionRoutes.delete('/orders/:id/division', puedeCobrar, (req, res) =>
  escribir(req, res, async (tx, order) => {
    if (order.subAccounts.some((s) => s.status !== 'OPEN')) {
      throw new ErrorDivision(400, 'Alguien ya pagó su parte: la división no se puede deshacer')
    }
    const ids = order.subAccounts.map((s) => s.id)
    await tx.subAccountItem.deleteMany({ where: { subAccountId: { in: ids } } })
    await tx.subAccount.updateMany({ where: { id: { in: ids } }, data: { status: 'CANCELLED' } })
    await tx.order.update({ where: { id: order.id }, data: { divisionModo: null } })
  })
)

// Descuento, propina y tipo de factura: son de TODA la cuenta y se reparten
// segun lo que consumio cada uno. Se fijan antes del primer pago: despues ya
// no se mueven, porque quien pago y se fue no puede quedar con otro numero.
divisionRoutes.patch('/orders/:id/division/ajustes', puedeCobrar, async (req, res) => {
  const order = await cuentaAbierta(req, res)
  if (!order) return
  const estado = calcularEstado(order)
  if (estado.hayPagos) return res.status(400).json({ error: 'Alguien ya pagó su parte: descuento, propina y factura ya no se cambian' })

  const { facturaPorPersona, propina, descuento, pin } = req.body || {}
  const data = {}
  if (facturaPorPersona !== undefined) data.facturaPorPersona = Boolean(facturaPorPersona)

  let descuentoNuevo = Math.round(Number(order.discountAmount) || 0)
  if (descuento !== undefined) {
    descuentoNuevo = Math.round(Number(descuento))
    if (!Number.isFinite(descuentoNuevo) || descuentoNuevo < 0 || descuentoNuevo > estado.itemsTotal) {
      return res.status(400).json({ error: 'El descuento no puede ser negativo ni mayor a la cuenta' })
    }
    if (descuentoNuevo > 0) {
      if (!(await tienePermiso(req.auth, 'cajeroAplicaDescuentos'))) {
        return res.status(403).json({ error: 'Tu rol no puede aplicar descuentos' })
      }
      const costos = await calcularCostos(order.items, req.auth.tenantId)
      if (estado.itemsTotal - descuentoNuevo < costos.total) {
        return res.status(400).json({ error: 'Ese descuento deja la cuenta en pérdida' })
      }
      // Descuento = accion sensible: PIN real del encargado, siempre.
      if (await pinLimitExcedido(req, res)) return
      const encargado = await verificarPin(req.auth.tenantId, pin)
      if (!encargado) return pinIncorrecto(req, res)
      data.discountAppliedById = encargado.id
    } else {
      data.discountAppliedById = null
    }
    data.discountAmount = descuentoNuevo
  }
  if (propina !== undefined || descuento !== undefined) {
    const activa = propina !== undefined ? Boolean(propina) : Number(order.tipAmount) > 0
    const porcentaje = Number(order.tenant.propinaPorcentaje) || 0
    data.tipAmount = activa && porcentaje > 0 ? Math.round(((estado.itemsTotal - descuentoNuevo) * porcentaje) / 100) : 0
  }

  await prisma.order.update({ where: { id: order.id }, data })
  avisarSplit(req.auth.tenantId, order.id)
  await responderEstado(req, res)
})

// --- Cobrar o fiar la parte de una persona -------------------------------------

// Lo que le toca pagar a una subcuenta AHORA. La ultima en pagar absorbe el
// residuo del redondeo de descuento y propina: la suma de todas las partes
// cuadra exacto con la cuenta.
function parteACobrar(estado, subId) {
  const sub = estado.subcuentas.find((s) => s.id === subId)
  if (!sub || sub.status !== 'OPEN') return null
  const otrasAbiertas = estado.subcuentas.filter((s) => s.id !== subId && s.status === 'OPEN' && s.subtotal > 0)
  const esUltima = estado.completa && otrasAbiertas.length === 0
  const congeladas = estado.subcuentas.filter((s) => s.status === 'PAID' || s.status === 'CREDIT')
  const descuento = esUltima ? estado.descuento - congeladas.reduce((s, c) => s + c.descuento, 0) : sub.descuento
  const propina = esUltima ? estado.propina - congeladas.reduce((s, c) => s + c.propina, 0) : sub.propina
  return { sub, descuento, propina, total: sub.subtotal - descuento + propina }
}

// Congela la parte (montos por linea + totales) y, si con esto ya no queda
// nada sin pagar, cierra la cuenta entera: factura, descuento por utilidad,
// mesa libre. Todo dentro de la misma transaccion del pago.
async function congelarYQuizasCerrar(tx, { order, parte, status, encargadoId, shiftId, extra = {} }) {
  const { count } = await tx.subAccount.updateMany({
    where: { id: parte.sub.id, orderId: order.id, status: 'OPEN' },
    data: { version: { increment: 1 } },
  })
  if (!count) throw new ErrorDivision(409, 'Esta parte ya fue cobrada')

  // Recalcular DENTRO de la transaccion: si alguien reclamo o solto algo entre
  // que caja vio el monto y confirmo, el total ya no es el mismo -> 409.
  const fresca = await cargarDivision(tx, order.id, order.tenantId)
  const parteFresca = parteACobrar(calcularEstado(fresca), parte.sub.id)
  if (!parteFresca || parteFresca.total !== parte.total) {
    throw new ErrorDivision(409, `Lo de ${parte.sub.label} cambió mientras cobrabas. Revisa el nuevo valor.`)
  }

  for (const linea of parteFresca.sub.lineas) {
    await tx.subAccountItem.update({ where: { id: linea.shareId }, data: { amount: linea.monto } })
  }
  let invoiceNumber = null
  if (order.facturaPorPersona && status === 'PAID') {
    const tenant = await tx.tenant.update({ where: { id: order.tenantId }, data: { lastInvoiceNumber: { increment: 1 } } })
    invoiceNumber = tenant.lastInvoiceNumber
  }
  await tx.subAccount.update({
    where: { id: parte.sub.id },
    data: {
      status,
      subtotal: parteFresca.sub.subtotal,
      discountShare: parteFresca.descuento,
      tipShare: parteFresca.propina,
      paidAt: new Date(),
      closedById: encargadoId,
      invoiceNumber,
      ...extra,
    },
  })

  const despues = calcularEstado(await cargarDivision(tx, order.id, order.tenantId))
  const quedaPorCobrar = despues.subcuentas.some((s) => s.status === 'OPEN' && s.subtotal > 0)
  if (!despues.completa || quedaPorCobrar) {
    await asignarRestanteAlUltimo(tx, { orderId: order.id, tenantId: order.tenantId })
    return false
  }

  // Todo pagado: la cuenta se cierra sola y la mesa queda libre.
  await tx.subAccount.updateMany({ where: { orderId: order.id, status: 'OPEN' }, data: { status: 'CANCELLED' } })
  let numeroCuenta = null
  if (!order.facturaPorPersona) {
    const tenant = await tx.tenant.update({ where: { id: order.tenantId }, data: { lastInvoiceNumber: { increment: 1 } } })
    numeroCuenta = tenant.lastInvoiceNumber
  }
  await tx.order.update({
    where: { id: order.id },
    data: { status: 'CLOSED', closedAt: new Date(), closedById: encargadoId, invoiceNumber: numeroCuenta, shiftId },
  })
  if (despues.descuento > 0) {
    const costos = await calcularCostos(fresca.items, order.tenantId)
    await repartirDescuentoPorUtilidad(tx, fresca.items, despues.descuento, costos)
  }
  await liberarMesa(tx, order.tableId)
  return true
}

async function prepararCobro(req, res) {
  const order = await cuentaAbierta(req, res)
  if (!order) return null
  const parte = parteACobrar(calcularEstado(order), req.params.sid)
  if (!parte) {
    res.status(400).json({ error: 'Esa persona ya pagó o no existe en esta cuenta' })
    return null
  }
  if (parte.sub.subtotal <= 0) {
    res.status(400).json({ error: `${parte.sub.label} no tiene productos asignados` })
    return null
  }
  // El celular/pantalla manda el total que vio: si no coincide con el que
  // calcula el servidor, algo cambio y no se cobra a ciegas.
  if (Math.round(Number(req.body?.total)) !== parte.total) {
    res.status(409).json({ error: `Lo de ${parte.sub.label} cambió: ahora son ${parte.total}. Revisa antes de cobrar.` })
    return null
  }
  const shiftId = await turnoParaCobrar(req.auth.tenantId, order.shiftId)
  if (!shiftId) {
    res.status(400).json({ error: 'No hay un turno abierto. Abre caja antes de cobrar.' })
    return null
  }
  return { order, parte, shiftId }
}

async function despuesDeCobrar(req, res, { order, cerrada, shiftId }) {
  if (cerrada) {
    await revocarQr(order.id)
    avisarTenant(req.auth.tenantId, 'mesas:actualizadas', {})
  } else {
    avisarSplit(req.auth.tenantId, order.id)
  }
  avisarTenant(req.auth.tenantId, 'turno:actualizado', { shiftId })
  const final = await cargarDivision(prisma, order.id, req.auth.tenantId)
  res.json({ ...estadoParaCaja(final), cerrada })
}

divisionRoutes.post('/orders/:id/division/subcuentas/:sid/cobrar', puedeCobrar, async (req, res) => {
  const { payments, pin } = req.body || {}
  if (!Array.isArray(payments) || !payments.length || payments.length > 6) {
    return res.status(400).json({ error: 'Elige cómo paga' })
  }
  if (!pin) return res.status(400).json({ error: 'Escribe el código de empleado para cobrar' })
  const listo = await prepararCobro(req, res)
  if (!listo) return
  const { order, parte, shiftId } = listo

  // Fiado nunca por aqui: tiene su propia ruta con el PIN del cliente.
  for (const p of payments) {
    if (!METODOS_CONTADO.includes(p.method)) return res.status(400).json({ error: 'Medio de pago no válido' })
    if (!(Number(p.amount) > 0)) return res.status(400).json({ error: 'Cada pago necesita un monto' })
    if (p.method === 'EFECTIVO' && p.tendered !== undefined && Number(p.tendered) < Number(p.amount)) {
      return res.status(400).json({ error: 'Lo que entregó no puede ser menor a lo que paga' })
    }
  }
  const suma = payments.reduce((s, p) => s + Math.round(Number(p.amount)), 0)
  if (suma !== parte.total) return res.status(400).json({ error: `Los pagos suman ${suma} y le toca ${parte.total}` })

  const cuentas = await Promise.all(payments.map((p) => resolverCuentaPago(req.auth.tenantId, p.method, p.cuentaFinancieraId)))
  if (payments.some((p, i) => p.cuentaFinancieraId && !cuentas[i])) {
    return res.status(400).json({ error: 'Esa cuenta de pago no es válida' })
  }

  if (await pinLimitExcedido(req, res)) return
  const encargado = await verificarPin(req.auth.tenantId, pin)
  if (!encargado) return pinIncorrecto(req, res)

  let cerrada
  try {
    cerrada = await prisma.$transaction(async (tx) => {
      for (let i = 0; i < payments.length; i++) {
        const p = payments[i]
        const amount = Math.round(Number(p.amount))
        const tendered = p.method === 'EFECTIVO' ? Math.round(Number(p.tendered ?? amount)) : null
        const referencia = p.referencia?.toString().trim().slice(0, 60) || null
        const pago = await tx.orderPayment.create({
          data: {
            tenantId: req.auth.tenantId,
            orderId: order.id,
            subAccountId: parte.sub.id,
            method: p.method,
            amount,
            tendered,
            change: tendered !== null ? tendered - amount : null,
            cuentaFinancieraId: cuentas[i]?.id,
            referencia,
          },
        })
        if (cuentas[i]) {
          await tx.movimientoFinanciero.create({
            data: {
              tenantId: req.auth.tenantId,
              cuentaId: cuentas[i].id,
              tipo: 'INGRESO',
              valor: amount,
              concepto: `Venta ${etiquetaCuenta(order)} · ${parte.sub.label}${referencia ? ` · Comprobante ${referencia}` : ''}`,
              createdById: req.auth.userId,
              orderPaymentId: pago.id,
            },
          })
        }
      }
      return congelarYQuizasCerrar(tx, { order, parte, status: 'PAID', encargadoId: encargado.id, shiftId })
    })
  } catch (err) {
    if (err instanceof ErrorDivision) return res.status(err.status).json({ error: err.message })
    throw err
  }
  await despuesDeCobrar(req, res, { order, cerrada, shiftId })
})

// --- Fiado de una parte ---------------------------------------------------------
// Nunca desde el QR. En caja: se elige al cliente, el CLIENTE escribe su PIN
// (que nadie se haga pasar por el) y quien cobra pone su codigo. Si el
// cliente no tiene credito o esto pasa su cupo, se permite igual (decision
// del encargado, como en el cierre normal) y ese codigo queda como quien
// autorizo.

const MAX_INTENTOS_CLIENTE = 5
const BLOQUEO_CLIENTE_MS = 15 * 60 * 1000

async function verificarPinCliente(customer, pin) {
  if (!customer.pinHash) return { error: `${customer.firstName} no tiene PIN. Asígnale uno desde su ficha.`, status: 400 }
  if (customer.pinBloqueadoHasta && customer.pinBloqueadoHasta > new Date()) {
    return { error: `El PIN de ${customer.firstName} está bloqueado por intentos fallidos. Intenta más tarde.`, status: 423 }
  }
  if (!/^\d{4}$/.test(String(pin ?? ''))) return { error: 'El PIN del cliente son 4 dígitos', status: 400 }
  if (await bcrypt.compare(String(pin), customer.pinHash)) {
    if (customer.pinIntentos) await prisma.customer.update({ where: { id: customer.id }, data: { pinIntentos: 0 } })
    return {}
  }
  const intentos = customer.pinIntentos + 1
  const bloquear = intentos >= MAX_INTENTOS_CLIENTE
  await prisma.customer.update({
    where: { id: customer.id },
    data: bloquear
      ? { pinIntentos: 0, pinBloqueadoHasta: new Date(Date.now() + BLOQUEO_CLIENTE_MS) }
      : { pinIntentos: intentos },
  })
  return {
    error: bloquear
      ? `PIN incorrecto. El PIN de ${customer.firstName} quedó bloqueado 15 minutos.`
      : `PIN del cliente incorrecto (${MAX_INTENTOS_CLIENTE - intentos} intentos más)`,
    status: 401,
  }
}

divisionRoutes.post('/orders/:id/division/subcuentas/:sid/fiar', puedeCobrar, async (req, res) => {
  if (QR_Y_FIAR_PAUSADOS) return res.status(403).json({ error: 'Fiar una parte está desactivado por ahora. Cobra la parte o fía la cuenta completa.' })
  const { customerId, clientePin, pin } = req.body || {}
  if (typeof customerId !== 'string') return res.status(400).json({ error: 'Elige a quién se le fía' })
  if (!pin) return res.status(400).json({ error: 'Escribe el código de empleado' })
  const listo = await prepararCobro(req, res)
  if (!listo) return
  const { order, parte, shiftId } = listo

  const customer = await prisma.customer.findFirst({ where: { id: customerId, tenantId: req.auth.tenantId, active: true } })
  if (!customer) return res.status(404).json({ error: 'Cliente no encontrado' })

  const pinCliente = await verificarPinCliente(customer, clientePin)
  if (pinCliente.error) return res.status(pinCliente.status).json({ error: pinCliente.error })

  if (await pinLimitExcedido(req, res)) return
  const encargado = await verificarPin(req.auth.tenantId, pin)
  if (!encargado) return pinIncorrecto(req, res)

  const [cargos, abonos] = await Promise.all([
    prisma.customerCharge.aggregate({ where: { customerId: customer.id }, _sum: { amount: true } }),
    prisma.customerPayment.aggregate({ where: { customerId: customer.id }, _sum: { amount: true } }),
  ])
  const saldo = Number(cargos._sum.amount || 0) - Number(abonos._sum.amount || 0)
  const limite = customer.creditLimit !== null ? Number(customer.creditLimit) : null
  const fueraDeCupo = !customer.creditEnabled || (limite !== null && saldo + parte.total > limite)

  const detalle = parte.sub.lineas
    .map((l) => {
      const item = order.items.find((i) => i.id === l.orderItemId)
      const fr = l.num === l.den ? `${item.qty} ×` : `${l.num}/${l.den} de ${item.qty} ×`
      return `${fr} ${item.name}${item.variantName ? ` ${item.variantName}` : ''}`
    })
    .join(', ')

  let cerrada
  try {
    cerrada = await prisma.$transaction(async (tx) => {
      await tx.customerCharge.create({
        data: {
          tenantId: req.auth.tenantId,
          customerId: customer.id,
          orderId: order.id,
          subAccountId: parte.sub.id,
          amount: parte.total,
          description: `Fiado - ${etiquetaCuenta(order)} · ${detalle}`.slice(0, 190),
          createdById: req.auth.userId,
          authorizedById: fueraDeCupo ? encargado.id : null,
        },
      })
      // Mismo registro de pago que el cierre normal (metodo CREDITO): asi el
      // cuadre y los reportes ven el fiado igual que siempre.
      await tx.orderPayment.create({
        data: {
          tenantId: req.auth.tenantId,
          orderId: order.id,
          subAccountId: parte.sub.id,
          method: 'CREDITO',
          amount: parte.total,
        },
      })
      return congelarYQuizasCerrar(tx, {
        order,
        parte,
        status: 'CREDIT',
        encargadoId: encargado.id,
        shiftId,
        extra: { customerId: customer.id },
      })
    })
  } catch (err) {
    if (err instanceof ErrorDivision) return res.status(err.status).json({ error: err.message })
    throw err
  }
  await despuesDeCobrar(req, res, { order, cerrada, shiftId })
})

// --- QR -------------------------------------------------------------------------

function urlPublica(req, token) {
  // Origen de la pantalla que lo pide (la misma app web que sirve /split), con
  // respaldo en .env. Nunca se arma con datos del body.
  const origen = process.env.PUBLIC_WEB_URL || req.get('origin') || ''
  return `${origen.replace(/\/$/, '')}/split/${token}`
}

// Mostrar el QR: si ya hay uno vivo, se reutiliza (no saca a nadie). Con
// { regenerar: true } se mata el anterior y se desconecta a todos.
divisionRoutes.post('/orders/:id/division/qr', async (req, res) => {
  if (QR_Y_FIAR_PAUSADOS) return res.status(403).json({ error: 'El QR para dividir la cuenta está desactivado por ahora' })
  const order = await cuentaAbierta(req, res)
  if (!order) return
  const shift = order.shiftId ? await prisma.shift.findUnique({ where: { id: order.shiftId } }) : null
  if (shift?.status !== 'OPEN') return res.status(400).json({ error: 'La caja de esta cuenta ya cerró' })

  const vivo = order.splitTokenHash && order.splitTokenExpiresAt > new Date() && order.splitTokenCifrado
  if (vivo && !req.body?.regenerar) {
    const token = descifrarToken(order.splitTokenCifrado)
    if (token && hashSecreto(token) === order.splitTokenHash) {
      return res.json({ url: urlPublica(req, token), venceEn: order.splitTokenExpiresAt })
    }
  }

  const token = nuevoSecreto()
  const venceEn = new Date(Date.now() + VIGENCIA_QR_MS)
  await prisma.order.update({
    where: { id: order.id },
    data: { splitTokenHash: hashSecreto(token), splitTokenCifrado: cifrarToken(token), splitTokenExpiresAt: venceEn },
  })
  if (order.splitTokenHash) terminarSplit(order.id)
  avisarTenant(req.auth.tenantId, 'division:actualizada', { orderId: order.id })
  res.json({ url: urlPublica(req, token), venceEn })
})

divisionRoutes.delete('/orders/:id/division/qr', puedeCobrar, async (req, res) => {
  const order = await cuentaAbierta(req, res)
  if (!order) return
  await revocarQr(order.id)
  await responderEstado(req, res)
})

// Sacar a alguien que entro por el QR (un intruso, alguien de otra mesa): su
// llave deja de servir, sale de la sala y lo que habia reclamado se libera.
divisionRoutes.post('/orders/:id/division/invitados/:gid/expulsar', puedeCobrar, async (req, res) => {
  const order = await cuentaAbierta(req, res)
  if (!order) return
  const guest = order.splitGuests.find((g) => g.id === req.params.gid)
  if (!guest) return res.status(404).json({ error: 'Esa persona ya no está conectada' })
  await prisma.$transaction(async (tx) => {
    await tx.splitGuest.update({ where: { id: guest.id }, data: { expulsadoAt: new Date() } })
    const abiertas = await tx.subAccount.findMany({ where: { orderId: order.id, guestId: guest.id, status: 'OPEN' } })
    const ids = abiertas.map((s) => s.id)
    await tx.subAccountItem.deleteMany({ where: { subAccountId: { in: ids } } })
    await tx.subAccount.updateMany({ where: { id: { in: ids } }, data: { status: 'CANCELLED' } })
  })
  await expulsarDelSplit(order.id, guest.id)
  avisarSplit(req.auth.tenantId, order.id)
  await responderEstado(req, res)
})
