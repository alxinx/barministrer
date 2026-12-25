import bcrypt from 'bcryptjs'
import { Router } from 'express'
import { prisma } from '../lib/prisma.js'
import { requireAlguno, requirePermission } from '../middleware/permissions.js'
import { resolverCuentaPago } from '../lib/cuentaPago.js'
import { avisarTenant } from '../lib/realtime.js'
import { DIAS_MORA, INCLUDE_CARTERA, estadoCartera } from '../lib/cartera.js'

export const customerRoutes = Router()
const puedeGestionar = requirePermission('gestionaClientes')
// Fiar al cobrar obliga a buscar al cliente, crearlo si es nuevo y ponerle
// PIN: quien cobra lo necesita aunque no entre al modulo de clientes.
const gestionaOCobra = requireAlguno(['gestionaClientes', 'cobra'])
// Caja y Cajas y bancos muestran de quien es cada abono.
const puedeConsultar = requireAlguno(['gestionaClientes', 'cobra', 'manejaCaja', 'gestionaCajasBancos'])

function saldo(customer) {
  const cargos = customer.charges.reduce((sum, c) => sum + Number(c.amount), 0)
  const pagos = customer.payments.reduce((sum, p) => sum + Number(p.amount), 0)
  return cargos - pagos
}

// El PIN del cliente (hash e intentos) nunca sale del servidor: el frontend
// solo necesita saber si tiene uno.
export function sinSecretos({ pinHash, pinIntentos, pinBloqueadoHasta, ...c }) {
  return { ...c, tienePin: Boolean(pinHash) }
}

function conSaldo(customer) {
  return { ...sinSecretos(customer), balance: saldo(customer) }
}

// --- Listado y detalle ------------------------------------------------------

customerRoutes.get('/customers', gestionaOCobra, async (req, res) => {
  const { search } = req.query
  const customers = await prisma.customer.findMany({
    where: {
      tenantId: req.auth.tenantId,
      ...(search && {
        OR: [
          { firstName: { contains: String(search) } },
          { lastName: { contains: String(search) } },
          { alias: { contains: String(search) } },
          { idNumber: { contains: String(search) } },
        ],
      }),
    },
    include: INCLUDE_CARTERA,
    orderBy: { firstName: 'asc' },
  })
  res.json(
    customers.map(({ charges, payments, ...c }) => ({ ...sinSecretos(c), payments, ...estadoCartera({ charges, payments }) }))
  )
})

// Resumen de cobranza: las tarjetas de arriba en /clientes y el numerito
// rojo de "Clientes" en el menu lateral (clientes con mas de DIAS_MORA dias
// de mora). Va antes de /customers/:id para que Express no lo tome por un id.
customerRoutes.get('/customers/cobranza', puedeGestionar, async (req, res) => {
  const customers = await prisma.customer.findMany({
    where: { tenantId: req.auth.tenantId },
    select: { id: true, firstName: true, lastName: true, whatsapp: true, ...INCLUDE_CARTERA },
    orderBy: { firstName: 'asc' },
  })
  let porRecaudar = 0
  let deudores = 0
  const enMora = []
  for (const c of customers) {
    const estado = estadoCartera(c)
    if (estado.balance <= 0) continue
    porRecaudar += estado.balance
    deudores += 1
    if (estado.enMora) {
      enMora.push({
        id: c.id,
        firstName: c.firstName,
        lastName: c.lastName,
        whatsapp: c.whatsapp,
        ...estado,
      })
    }
  }
  enMora.sort((a, b) => b.diasMora - a.diasMora)
  res.json({ diasMora: DIAS_MORA, porRecaudar, deudores, enMora })
})

customerRoutes.get('/customers/:id', puedeConsultar, async (req, res) => {
  const customer = await prisma.customer.findFirst({
    where: { id: req.params.id, tenantId: req.auth.tenantId },
    include: {
      charges: {
        include: {
          createdBy: { select: { id: true, name: true } },
          order: { select: { id: true, closedAt: true, table: { select: { number: true } } } },
        },
        orderBy: { createdAt: 'desc' },
      },
      payments: { include: { createdBy: { select: { id: true, name: true } } }, orderBy: { createdAt: 'desc' } },
    },
  })
  if (!customer) return res.status(404).json({ error: 'Cliente no encontrado' })
  res.json(conSaldo(customer))
})

// --- Crear y editar ----------------------------------------------------------
// Cualquiera que gestione clientes puede crearlos y editar sus datos basicos,
// pero habilitar credito (y su tope) es una decision de confianza: solo ADMIN.
customerRoutes.post('/customers', gestionaOCobra, async (req, res) => {
  const { firstName, lastName, alias, idNumber, email, whatsapp, creditEnabled, creditLimit } = req.body || {}
  if (!firstName?.trim()) return res.status(400).json({ error: 'El cliente necesita un nombre' })
  if ((creditEnabled !== undefined || creditLimit !== undefined) && req.auth.role !== 'ADMIN') {
    return res.status(403).json({ error: 'Solo el administrador puede habilitar crédito' })
  }

  try {
    const customer = await prisma.customer.create({
      data: {
        tenantId: req.auth.tenantId,
        firstName: firstName.trim(),
        lastName: lastName?.trim() || null,
        alias: alias?.trim() || null,
        idNumber: idNumber?.trim() || null,
        email: email?.trim() || null,
        whatsapp: whatsapp?.trim() || null,
        creditEnabled: Boolean(creditEnabled),
        creditLimit: creditLimit ?? null,
      },
      include: { charges: true, payments: true },
    })
    res.status(201).json(conSaldo(customer))
  } catch (err) {
    if (err.code === 'P2002') return res.status(400).json({ error: 'Ya existe un cliente con esa cédula' })
    throw err
  }
})

customerRoutes.patch('/customers/:id', puedeGestionar, async (req, res) => {
  const existing = await prisma.customer.findFirst({
    where: { id: req.params.id, tenantId: req.auth.tenantId },
  })
  if (!existing) return res.status(404).json({ error: 'Cliente no encontrado' })

  const { firstName, lastName, alias, idNumber, email, whatsapp, creditEnabled, creditLimit, active } =
    req.body || {}
  if ((creditEnabled !== undefined || creditLimit !== undefined) && req.auth.role !== 'ADMIN') {
    return res.status(403).json({ error: 'Solo el administrador puede cambiar el crédito' })
  }

  try {
    const customer = await prisma.customer.update({
      where: { id: existing.id },
      data: {
        ...(firstName !== undefined && { firstName: firstName.trim() }),
        ...(lastName !== undefined && { lastName: lastName?.trim() || null }),
        ...(alias !== undefined && { alias: alias?.trim() || null }),
        ...(idNumber !== undefined && { idNumber: idNumber?.trim() || null }),
        ...(email !== undefined && { email: email?.trim() || null }),
        ...(whatsapp !== undefined && { whatsapp: whatsapp?.trim() || null }),
        ...(creditEnabled !== undefined && { creditEnabled: Boolean(creditEnabled) }),
        ...(creditLimit !== undefined && { creditLimit: creditLimit ?? null }),
        ...(active !== undefined && { active: Boolean(active) }),
      },
      include: { charges: true, payments: true },
    })
    res.json(conSaldo(customer))
  } catch (err) {
    if (err.code === 'P2002') return res.status(400).json({ error: 'Ya existe un cliente con esa cédula' })
    throw err
  }
})

// --- Fiado: cargos y pagos ---------------------------------------------------

customerRoutes.post('/customers/:id/charges', puedeGestionar, async (req, res) => {
  const customer = await prisma.customer.findFirst({
    where: { id: req.params.id, tenantId: req.auth.tenantId },
  })
  if (!customer) return res.status(404).json({ error: 'Cliente no encontrado' })
  if (!customer.creditEnabled) {
    return res.status(400).json({ error: 'Este cliente no tiene crédito habilitado' })
  }

  const { amount, description } = req.body || {}
  if (!amount || Number(amount) <= 0) return res.status(400).json({ error: 'El consumo necesita un monto mayor a cero' })
  if (!description?.trim()) return res.status(400).json({ error: 'Describe qué consumió' })

  const charge = await prisma.customerCharge.create({
    data: {
      tenantId: req.auth.tenantId,
      customerId: customer.id,
      amount,
      description: description.trim(),
      createdById: req.auth.userId,
    },
    include: { createdBy: { select: { id: true, name: true } } },
  })
  res.status(201).json(charge)
})

const METODOS_ABONO = ['EFECTIVO', 'NEQUI', 'TRANSFERENCIA', 'DATAFONO']

// El abono es dinero real entrando a caja, no una venta: por eso necesita un
// turno abierto donde contarlo (igual que cualquier otro cobro) y un medio de
// pago, para que el cuadre de ese medio en el cierre lo tenga en cuenta.
customerRoutes.post('/customers/:id/payments', puedeGestionar, async (req, res) => {
  const customer = await prisma.customer.findFirst({
    where: { id: req.params.id, tenantId: req.auth.tenantId },
  })
  if (!customer) return res.status(404).json({ error: 'Cliente no encontrado' })

  const { amount, method, note, cuentaFinancieraId } = req.body || {}
  if (!amount || Number(amount) <= 0) return res.status(400).json({ error: 'El pago necesita un monto mayor a cero' })
  if (!METODOS_ABONO.includes(method)) return res.status(400).json({ error: 'Elige el medio de pago del abono' })

  const shift = await prisma.shift.findFirst({ where: { tenantId: req.auth.tenantId, status: 'OPEN' } })
  if (!shift) {
    return res.status(400).json({ error: 'No hay un turno de caja abierto. Abre turno antes de registrar el abono.' })
  }

  // Igual que al cerrar una venta: si eligieron un banco/billetera real del
  // modulo de Cajas y bancos, el abono tambien queda como ingreso en esa
  // cuenta (ver resolverCuentaPago). El metodo que cuenta en el cuadre sigue
  // siendo el generico de siempre.
  const cuenta = await resolverCuentaPago(req.auth.tenantId, method, cuentaFinancieraId)
  if (cuentaFinancieraId && !cuenta) return res.status(400).json({ error: 'Esa cuenta de pago no es válida' })

  const payment = await prisma.$transaction(async (tx) => {
    const payment = await tx.customerPayment.create({
      data: {
        tenantId: req.auth.tenantId,
        customerId: customer.id,
        shiftId: shift.id,
        amount,
        method,
        note: note?.trim() || null,
        createdById: req.auth.userId,
        cuentaFinancieraId: cuenta?.id,
      },
      include: { createdBy: { select: { id: true, name: true } } },
    })
    if (cuenta) {
      await tx.movimientoFinanciero.create({
        data: {
          tenantId: req.auth.tenantId,
          cuentaId: cuenta.id,
          tipo: 'INGRESO',
          valor: Number(amount),
          concepto: `Abono de ${customer.firstName}`,
          createdById: req.auth.userId,
          customerPaymentId: payment.id,
        },
      })
    }
    return payment
  })
  avisarTenant(req.auth.tenantId, 'turno:actualizado', { shiftId: shift.id })
  res.status(201).json(payment)
})

// --- PIN del cliente (fiado de una parte en una cuenta dividida) --------------
// Lo escribe el propio cliente en la pantalla de caja. 4 digitos, guardado con
// bcrypt. Asignarlo o cambiarlo desbloquea el PIN si estaba bloqueado.
customerRoutes.put('/customers/:id/pin', gestionaOCobra, async (req, res) => {
  const pin = String(req.body?.pin ?? '')
  if (!/^\d{4}$/.test(pin)) return res.status(400).json({ error: 'El PIN del cliente son 4 dígitos' })
  const customer = await prisma.customer.findFirst({ where: { id: req.params.id, tenantId: req.auth.tenantId } })
  if (!customer) return res.status(404).json({ error: 'Cliente no encontrado' })
  await prisma.customer.update({
    where: { id: customer.id },
    data: { pinHash: await bcrypt.hash(pin, 10), pinIntentos: 0, pinBloqueadoHasta: null },
  })
  res.json({ ok: true, tienePin: true })
})
