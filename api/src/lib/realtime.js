import { Server } from 'socket.io'
import jwt from 'jsonwebtoken'
import { verifyToken } from '../middleware/auth.js'
import { resolverTokenSplit, resolverInvitado } from './division.js'

let io = null

// Pre-pedidos y cuentas divididas: los ve en vivo quien aprueba pedidos o
// cobra (de fabrica admin y cajero, no la mesera). Cada socket se une al cuarto
// de su propio tenant, nunca al de otro, segun los permisos leidos de la base.
function salaEncargados(tenantId) {
  return `tenant:${tenantId}:encargados`
}

// El plano de mesas (y su numerito de "ocupadas" por zona) lo mira cualquier
// rol, no solo admin/cajero: una mesera necesita ver en vivo que otra mesera
// abrio o cerro una mesa sin tener que refrescar la pagina.
function salaTenant(tenantId) {
  return `tenant:${tenantId}`
}

function ubicarEnSalaEncargados(socket, { tenantId, permisos }) {
  const sala = salaEncargados(tenantId)
  if (permisos.apruebaPrePedidos || permisos.cobra) socket.join(sala)
  else socket.leave(sala)
}

export function initRealtime(httpServer, corsOrigins) {
  // Mismo origen permitido que el API REST (ver server.js): un socket
  // abierto a cualquier origen es una puerta de mas, aunque siga exigiendo
  // el token de sesion para conectar.
  io = new Server(httpServer, { cors: { origin: corsOrigins } })

  io.use(async (socket, next) => {
    try {
      const auth = await verifyToken(socket.handshake.auth?.token)
      socket.data.auth = auth
      socket.data.exp = jwt.decode(socket.handshake.auth.token)?.exp ?? null
      next()
    } catch {
      next(new Error('No autorizado'))
    }
  })

  io.on('connection', (socket) => {
    socket.join(salaTenant(socket.data.auth.tenantId))
    ubicarEnSalaEncargados(socket, socket.data.auth)
    // Un socket nunca vive mas que su sesion: al vencer el token se corta, y
    // para reconectarse tiene que traer uno vigente (el handshake lo valida
    // de nuevo, con el tenant y el rol actuales de la cuenta).
    if (socket.data.exp) {
      const restante = Math.min(socket.data.exp * 1000 - Date.now(), 2_147_000_000)
      const corte = setTimeout(() => socket.disconnect(true), Math.max(restante, 0))
      socket.on('disconnect', () => clearTimeout(corte))
    }
  })

  iniciarCanalSplit()
  return io
}

// --- Canal publico del QR de division de cuenta ------------------------------
// Namespace aparte ('/split'): el canal del personal (arriba) exige sesion y
// este no, asi que nunca comparten middleware ni salas. Es SOLO de salida:
// el servidor avisa que algo cambio y el celular vuelve a pedir el estado por
// REST (donde se valida y se filtra todo). No se escucha ningun evento que
// mande el celular -- cualquier cosa que emita se ignora.
const salaSplit = (orderId) => `split:${orderId}`

function iniciarCanalSplit() {
  const canal = io.of('/split')
  canal.use(async (socket, next) => {
    try {
      const { token, clave } = socket.handshake.auth || {}
      const { order, error } = await resolverTokenSplit(token)
      if (error) return next(new Error(error))
      socket.data.orderId = order.id
      const invitado = clave ? await resolverInvitado(order.id, clave) : null
      socket.data.guestId = invitado?.id ?? null
      next()
    } catch {
      next(new Error('invalido'))
    }
  })
  canal.on('connection', (socket) => {
    socket.join(salaSplit(socket.data.orderId))
    // Cada socket de esta sala vive como mucho lo que vive el token: si la
    // cuenta se cierra, se avisa y se corta desde terminarSplit().
  })
}

export async function desconectarUsuario(tenantId, userId) {
  if (!io) return
  const sockets = await io.in(salaTenant(tenantId)).fetchSockets()
  await Promise.all(sockets.filter((socket) => socket.data.auth?.userId === userId).map((socket) => socket.disconnect(true)))
}

/**
 * Cambiaron los permisos de un rol o de alguien: cada socket ya conectado pasa
 * a la sala que le toca ahora, y las pantallas abiertas vuelven a pedir la
 * sesion (menu y botones se ajustan sin volver a entrar).
 */
export async function refrescarPermisos(tenantId) {
  if (!io) return
  const sockets = await io.in(salaTenant(tenantId)).fetchSockets()
  await Promise.all(
    sockets.map(async (socket) => {
      try {
        ubicarEnSalaEncargados(socket, await verifyToken(socket.handshake.auth?.token))
      } catch {
        socket.disconnect(true) // sesion vencida o cuenta desactivada
      }
    })
  )
  avisarTenant(tenantId, 'tenant:actualizado', {})
}

export function desconectarTenant(tenantId) {
  io?.in(salaTenant(tenantId)).disconnectSockets(true)
}

export function avisarEncargados(tenantId, event, payload) {
  io?.to(salaEncargados(tenantId)).emit(event, payload)
}

export function avisarTenant(tenantId, event, payload) {
  io?.to(salaTenant(tenantId)).emit(event, payload)
}

/** Avisa a los celulares de esa cuenta (y a caja) que el reparto cambio. */
export function avisarSplit(tenantId, orderId, event = 'order_items_updated', payload = {}) {
  io?.of('/split').to(salaSplit(orderId)).emit(event, payload)
  io?.to(salaEncargados(tenantId)).emit('division:actualizada', { orderId })
}

/** QR muerto (cuenta cerrada, turno cerrado, regenerado): avisa y desconecta. */
export function terminarSplit(orderId) {
  if (!io) return
  const sala = io.of('/split').to(salaSplit(orderId))
  sala.emit('session_terminated', {})
  io.of('/split').in(salaSplit(orderId)).disconnectSockets(true)
}

/** Saca a un invitado puntual de la sala (expulsado desde caja). */
export async function expulsarDelSplit(orderId, guestId) {
  if (!io) return
  const sockets = await io.of('/split').in(salaSplit(orderId)).fetchSockets()
  for (const s of sockets) {
    if (s.data.guestId === guestId) {
      s.emit('session_terminated', { expulsado: true })
      s.disconnect(true)
    }
  }
}
