import { Router } from 'express'
import bcrypt from 'bcryptjs'
import { prisma } from '../lib/prisma.js'
import { signToken, requireAuth } from '../middleware/auth.js'
import { loginLimiter, pinLimitExcedido, pinIncorrecto } from '../middleware/rateLimit.js'
import { verificarPin, verificarPinPropio } from '../lib/pin.js'
import { permisosEfectivos } from '../lib/permisos.js'

export const authRoutes = Router()

// Los permisos ya resueltos van en la sesion: el frontend los usa para decidir
// que mostrar. Son booleanos sobre el propio alcance de quien entra.
function userPublic(user) {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    permisos: permisosEfectivos(user, user.tenant),
  }
}

// Los datos de factura (direccion, NIT, pie de pagina) van aqui, no solo en
// GET /tenant (que es solo-admin): mesera y cajero imprimen tirillas y las
// necesitan igual que el admin.
function tenantPublic(tenant) {
  return {
    id: tenant.id,
    name: tenant.name,
    timezone: tenant.timezone,
    logoUrl: tenant.logoUrl,
    address: tenant.address,
    legalName: tenant.legalName,
    taxId: tenant.taxId,
    taxRegime: tenant.taxRegime,
    receiptFooter: tenant.receiptFooter,
    propinaPorcentaje: tenant.propinaPorcentaje,
    propinaPorDefecto: tenant.propinaPorDefecto,
    theme: tenant.theme,
    moduloCajasBancos: tenant.moduloCajasBancos,
    moduloCompras: tenant.moduloCompras,
    moduloDivisionCuenta: tenant.moduloDivisionCuenta,
    permiteEliminarProductos: tenant.permiteEliminarProductos,
    permiteEliminarRecetas: tenant.permiteEliminarRecetas,
  }
}

authRoutes.post('/login', loginLimiter, async (req, res) => {
  const { email, password } = req.body || {}
  if (!email || !password) {
    return res.status(400).json({ error: 'Escribe tu correo y tu clave' })
  }

  const user = await prisma.user.findUnique({
    where: { email: String(email).toLowerCase().trim() },
    include: { tenant: true },
  })

  // Mismo mensaje para usuario inexistente y clave mala: no revelamos cuales
  // correos estan registrados.
  const ok = user && user.active && (await bcrypt.compare(password, user.passwordHash))
  if (!ok) return res.status(401).json({ error: 'Correo o clave incorrectos' })
  if (!user.tenant.active) return res.status(403).json({ error: 'Este bar esta inactivo' })

  res.json({
    token: signToken(user),
    user: userPublic(user),
    tenant: tenantPublic(user.tenant),
  })
})

// Verificacion en vivo mientras se escribe el PIN: el frontend la llama al
// completar los 5 digitos para habilitar el boton de la accion ANTES de
// mandarla (anular, descuento, fiado, merma, suspender producto, abrir/
// cerrar turno), en vez de dejar que la persona se entere de que esta mal
// hasta despues de confirmar. No ejecuta ninguna accion ni gasta una cuota
// aparte: pasa por el mismo pinLimiter/pinIncorrecto que esas rutas, asi que
// cuenta contra los mismos 3 intentos / 10 minutos (ver middleware/rateLimit.js).
authRoutes.post('/verify-pin', requireAuth, async (req, res) => {
  const { pin, soloUsuarioActual = false } = req.body || {}
  if (!pin?.toString().trim()) return res.status(400).json({ error: 'Escribe el PIN' })

  if (await pinLimitExcedido(req, res)) return
  const encargado = soloUsuarioActual
    ? await verificarPinPropio(req.auth.tenantId, req.auth.userId, pin)
    : await verificarPin(req.auth.tenantId, pin)
  if (!encargado) return pinIncorrecto(req, res)

  res.json({ ok: true, name: encargado.name })
})

authRoutes.get('/me', requireAuth, async (req, res) => {
  const user = await prisma.user.findUnique({
    where: { id: req.auth.userId },
    include: { tenant: true },
  })
  if (!user) return res.status(401).json({ error: 'Sesion invalida' })
  res.json({
    user: userPublic(user),
    tenant: tenantPublic(user.tenant),
  })
})
