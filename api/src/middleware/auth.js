import jwt from 'jsonwebtoken'
import { prisma } from '../lib/prisma.js'
import { SELECT_PERMISOS_TENANT, permisosEfectivos } from '../lib/permisos.js'

// Sin JWT_SECRET el servidor no arranca, nunca firma con un valor por
// defecto: ese fallback era un secreto publico (cualquiera pudo leer este
// archivo) con el que se podia forjar un token de ADMIN de cualquier tenant.
// Mejor que la app truene a que funcione mal en silencio.
const SECRET = process.env.JWT_SECRET
if (!SECRET) {
  throw new Error('Falta JWT_SECRET en el entorno. Definelo antes de arrancar la API.')
}

const SELECT_SESION = {
  id: true,
  tenantId: true,
  role: true,
  name: true,
  active: true,
  permisos: true,
  tenant: { select: { active: true, ...SELECT_PERMISOS_TENANT } },
}

function authDe(user) {
  return {
    userId: user.id,
    tenantId: user.tenantId,
    role: user.role,
    name: user.name,
    permisos: permisosEfectivos(user, user.tenant),
  }
}

export function signToken(user) {
  return jwt.sign(
    { sub: user.id, tenantId: user.tenantId, role: user.role, name: user.name },
    SECRET,
    { expiresIn: '12h' }
  )
}

// Mismo verify que requireAuth, para autenticar la conexion de websocket con
// el mismo token de sesion en vez de inventar un segundo mecanismo de login.
export async function verifyToken(token) {
  const payload = jwt.verify(token, SECRET)
  const user = await prisma.user.findUnique({
    where: { id: payload.sub },
    select: SELECT_SESION,
  })
  if (!user?.active || !user.tenant.active || user.tenantId !== payload.tenantId) {
    throw new Error('La sesion expiro. Vuelve a entrar.')
  }
  return authDe(user)
}

/**
 * Inyecta req.auth = { userId, tenantId, role, name, permisos } desde el estado actual de la
 * cuenta. El tenant del token debe coincidir; ni el cliente ni un claim viejo
 * pueden cambiar el tenant o conservar un rol que ya fue retirado.
 *
 * Tambien revisa que el usuario (y su tenant) sigan activos: el token dura
 * hasta 12h, y desactivar a alguien (empleado que sale, sospecha de PIN)
 * tiene que cortarle el acceso de una, no dejarlo entrar con la sesion vieja
 * hasta que el token expire solo.
 */
export async function requireAuth(req, res, next) {
  const header = req.headers.authorization || ''
  const token = header.startsWith('Bearer ') ? header.slice(7) : null
  if (!token) return res.status(401).json({ error: 'Falta el token de sesion' })

  let payload
  try {
    payload = jwt.verify(token, SECRET)
  } catch {
    return res.status(401).json({ error: 'La sesion expiro. Vuelve a entrar.' })
  }

  try {
    const user = await prisma.user.findUnique({
      where: { id: payload.sub },
      select: SELECT_SESION,
    })
    if (!user?.active || !user.tenant.active || user.tenantId !== payload.tenantId) {
      return res.status(401).json({ error: 'La sesion expiro. Vuelve a entrar.' })
    }
    req.auth = authDe(user)
    next()
  } catch (error) {
    next(error)
  }
}

export function requireRole(...roles) {
  return (req, res, next) => {
    if (!roles.includes(req.auth.role)) {
      return res.status(403).json({ error: 'Tu rol no permite esta accion' })
    }
    next()
  }
}

// Token de PlatformAdmin, separado del de tenant: lleva type: 'platform' y
// ningun tenantId, para que no haya forma de confundirlo con una sesion de
// bar. Un token de tenant nunca trae ese campo, asi que requirePlatformAuth
// lo rechaza solo con esta condicion sin tener que tocar requireAuth.
export function signPlatformToken(admin) {
  return jwt.sign({ sub: admin.id, type: 'platform', name: admin.name }, SECRET, { expiresIn: '12h' })
}

export async function requirePlatformAuth(req, res, next) {
  const header = req.headers.authorization || ''
  const token = header.startsWith('Bearer ') ? header.slice(7) : null
  if (!token) return res.status(401).json({ error: 'Falta el token de sesion' })

  try {
    const payload = jwt.verify(token, SECRET)
    if (payload.type !== 'platform') return res.status(401).json({ error: 'Sesion invalida' })

    const admin = await prisma.platformAdmin.findUnique({
      where: { id: payload.sub },
      select: { active: true },
    })
    if (!admin?.active) return res.status(401).json({ error: 'La sesion expiro. Vuelve a entrar.' })

    req.platformAuth = { adminId: payload.sub, name: payload.name }
    next()
  } catch {
    res.status(401).json({ error: 'La sesion expiro. Vuelve a entrar.' })
  }
}
