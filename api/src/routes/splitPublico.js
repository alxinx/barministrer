import { Router } from 'express'
import rateLimit from 'express-rate-limit'
import { prisma } from '../lib/prisma.js'
import { avisarSplit, avisarEncargados } from '../lib/realtime.js'
import {
  calcularEstado,
  cargarDivision,
  hashSecreto,
  limpiarApodo,
  nuevoSecreto,
  resolverInvitado,
  resolverTokenSplit,
  QR_Y_FIAR_PAUSADOS,
} from '../lib/division.js'
import { ErrorDivision, reclamar, soltar } from '../lib/divisionOps.js'

// --- Vista publica del QR de division de cuenta -------------------------------
// La UNICA parte del API sin sesion. Reglas:
//  - Cada request valida el token de nuevo (resolverTokenSplit): vencido,
//    cuenta cerrada, turno cerrado o modulo apagado -> 410.
//  - Lo que sale es una lista blanca: nombre del bar, mesa, productos con su
//    precio, quien tiene que (por apodo) y totales. Nunca ids de subcuentas,
//    usuarios, clientes, costos, pagos ni otras mesas.
//  - Lo que entra se valida aqui. El celular nunca manda montos: solo "quiero
//    este producto" o "ya no"; el servidor calcula todo.
//  - Desde aqui no se puede fiar, descontar, cambiar precios ni agregar
//    productos.

export const splitPublicoRoutes = Router()

// Limite por cuenta+IP (no solo por IP): una mesa no le gasta el cupo a otra.
const clave = (req) => `${hashSecreto(req.params.token || '')}:${req.ip}`
const limiteGeneral = rateLimit({ windowMs: 60_000, max: 120, keyGenerator: clave, standardHeaders: true, legacyHeaders: false })
const limiteEscritura = rateLimit({ windowMs: 60_000, max: 40, keyGenerator: clave, standardHeaders: true, legacyHeaders: false })
const limiteUnirse = rateLimit({ windowMs: 15 * 60_000, max: 10, keyGenerator: clave, standardHeaders: true, legacyHeaders: false })
const limitePedirCaja = rateLimit({ windowMs: 5 * 60_000, max: 3, keyGenerator: clave, standardHeaders: true, legacyHeaders: false })

const MAX_INVITADOS = 20

splitPublicoRoutes.use('/:token', limiteGeneral, async (req, res, next) => {
  // Nada de esto se guarda en cache de ningun intermediario ni se indexa.
  res.set('Cache-Control', 'no-store')
  res.set('X-Robots-Tag', 'noindex, nofollow')
  res.set('Referrer-Policy', 'no-referrer')
  // Pausado: hasta los QR ya impresos o enviados quedan muertos.
  if (QR_Y_FIAR_PAUSADOS) return res.status(410).json({ error: 'Este enlace ya no está activo. Pide uno nuevo en caja.', motivo: 'pausado' })
  const { order, error } = await resolverTokenSplit(req.params.token)
  if (error) {
    return res.status(410).json({ error: 'Este enlace ya no está activo. Pide uno nuevo en caja.', motivo: error })
  }
  req.split = { orderId: order.id, tenantId: order.tenantId }
  next()
})

async function invitadoDe(req) {
  return resolverInvitado(req.split.orderId, req.get('x-invitado'))
}

// Lo unico que ve el celular.
function vistaPublica(order, estado, invitado) {
  const porId = new Map(estado.subcuentas.map((s) => [s.id, s]))
  const miSub = invitado ? estado.subcuentas.find((s) => s.guestId === invitado.id && s.status === 'OPEN') : null
  return {
    bar: order.tenant.name,
    // En partes iguales el celular solo ve cuanto le toca a cada uno: no
    // hay productos que reclamar.
    modo: order.divisionModo,
    mesa: order.table?.number ?? null,
    total: estado.total,
    pendiente: estado.pendiente,
    descuento: estado.descuento,
    propina: estado.propina,
    items: estado.items.map((i) => ({
      id: i.id,
      nombre: i.nombre,
      presentacion: i.presentacion,
      imagen: i.imagen,
      cantidad: i.cantidad,
      precio: i.precio,
      total: i.total,
      libre: i.libre.n / i.libre.d,
      montoLibre: i.montoLibre,
      duenos: i.shares.map((sh) => {
        const sub = porId.get(sh.subAccountId)
        return {
          apodo: sub?.label ?? '',
          monto: sh.monto,
          fraccion: `${sh.num}/${sh.den}`,
          pagado: sh.congelada,
          tuyo: Boolean(miSub && sh.subAccountId === miSub.id),
        }
      }),
    })),
    personas: estado.subcuentas
      .filter((s) => s.subtotal > 0 || s.status !== 'OPEN')
      .map((s) => ({ apodo: s.label, total: s.total, pagado: s.status !== 'OPEN', tuyo: Boolean(miSub && s.id === miSub.id) })),
    yo: invitado
      ? {
          apodo: invitado.apodo,
          subtotal: miSub?.subtotal ?? 0,
          descuento: miSub?.descuento ?? 0,
          propina: miSub?.propina ?? 0,
          total: miSub?.total ?? 0,
          pagado: !miSub && estado.subcuentas.some((s) => s.guestId === invitado.id && s.status !== 'OPEN'),
        }
      : null,
  }
}

async function responder(req, res, invitado) {
  const order = await cargarDivision(prisma, req.split.orderId, req.split.tenantId)
  res.json(vistaPublica(order, calcularEstado(order), invitado))
}

splitPublicoRoutes.get('/:token', async (req, res) => {
  await responder(req, res, await invitadoDe(req))
})

// Entrar con un apodo. Devuelve una llave que el celular guarda en memoria de
// la pestaña; con ella se identifica en cada reclamo. En la base solo queda
// su hash.
splitPublicoRoutes.post('/:token/unirse', limiteUnirse, async (req, res) => {
  const apodo = limpiarApodo(req.body?.apodo)
  if (!apodo) return res.status(400).json({ error: 'Escribe tu nombre o apodo' })
  const conectados = await prisma.splitGuest.count({ where: { orderId: req.split.orderId, expulsadoAt: null } })
  if (conectados >= MAX_INVITADOS) return res.status(429).json({ error: 'Esta mesa ya tiene demasiadas personas conectadas' })

  const llave = nuevoSecreto()
  const order = await cargarDivision(prisma, req.split.orderId, req.split.tenantId)
  // La persona (subcuenta) se le crea recien cuando toma su primer
  // producto: entrar a mirar no la mete en la division.
  const invitado = await prisma.splitGuest.create({
    data: { tenantId: order.tenantId, orderId: order.id, apodo, keyHash: hashSecreto(llave) },
  })
  avisarSplit(req.split.tenantId, req.split.orderId)
  res.status(201).json({ clave: llave, apodo: invitado.apodo })
})

async function escribirComoInvitado(req, res, fn) {
  const invitado = await invitadoDe(req)
  if (!invitado) return res.status(401).json({ error: 'Vuelve a entrar con tu nombre' })
  const order = await cargarDivision(prisma, req.split.orderId, req.split.tenantId)
  try {
    await prisma.$transaction((tx) => fn(tx, order, invitado))
  } catch (err) {
    if (err instanceof ErrorDivision) return res.status(err.status).json({ error: err.message })
    throw err
  }
  avisarSplit(req.split.tenantId, req.split.orderId)
  await responder(req, res, invitado)
}

splitPublicoRoutes.post('/:token/reclamar', limiteEscritura, (req, res) =>
  escribirComoInvitado(req, res, (tx, order, guest) =>
    reclamar(tx, { order, guest, orderItemId: req.body?.orderItemId, modo: req.body?.modo })
  )
)

splitPublicoRoutes.post('/:token/soltar', limiteEscritura, (req, res) =>
  escribirComoInvitado(req, res, (tx, order, guest) => soltar(tx, { order, guest, orderItemId: req.body?.orderItemId }))
)

// "Ya voy a pagar": solo avisa a caja. No cambia nada en la cuenta.
splitPublicoRoutes.post('/:token/pagar-en-caja', limitePedirCaja, async (req, res) => {
  const invitado = await invitadoDe(req)
  if (!invitado) return res.status(401).json({ error: 'Vuelve a entrar con tu nombre' })
  const order = await prisma.order.findUnique({ where: { id: req.split.orderId }, select: { table: { select: { number: true } } } })
  avisarEncargados(req.split.tenantId, 'division:pide-caja', {
    orderId: req.split.orderId,
    apodo: invitado.apodo,
    mesa: order.table?.number ?? null,
  })
  res.json({ ok: true })
})
