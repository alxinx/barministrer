import { Router } from 'express'
import bcrypt from 'bcryptjs'
import { prisma } from '../lib/prisma.js'
import { Prisma } from '@prisma/client'
import { requirePermission } from '../middleware/permissions.js'
import { SELECT_PERMISOS_TENANT, cubre, permisosEfectivos } from '../lib/permisos.js'
import { desconectarUsuario } from '../lib/realtime.js'

export const userRoutes = Router()

const adminOnly = requirePermission('gestionaUsuarios')
const ROLES = ['ADMIN', 'CAJERO', 'MESERO']

// Nunca se devuelve passwordHash/pinHash: son hashes, pero no hay razon para
// que salgan de la API. tienePin le dice al frontend si ya hay PIN configurado
// sin revelar el hash.
function toPublic(u) {
  return {
    id: u.id,
    name: u.name,
    email: u.email,
    role: u.role,
    active: u.active,
    tienePin: Boolean(u.pinHash),
    createdAt: u.createdAt,
  }
}

function pinInvalido(pin) {
  return pin !== undefined && pin !== null && pin !== '' && !/^\d{5}$/.test(String(pin))
}

// Quien gestiona usuarios por delegacion no puede tocar ni crear una cuenta con
// permisos que el mismo no tiene: le bastaria ponerle una clave nueva y entrar
// con ella para saltarse lo que el dueno no le dio.
async function excedeSuAlcance(auth, cuenta) {
  if (auth.role === 'ADMIN') return false
  const tenant = await prisma.tenant.findUnique({ where: { id: auth.tenantId }, select: SELECT_PERMISOS_TENANT })
  return !cubre(auth.permisos, permisosEfectivos(cuenta, tenant))
}
const FUERA_DE_ALCANCE = 'Esa cuenta tiene permisos que tú no tienes: solo el administrador la puede gestionar'

// Gestionar usuarios es configuracion: solo ADMIN, igual que catalogo,
// inventario y distribucion.
userRoutes.get('/users', adminOnly, async (req, res) => {
  const users = await prisma.user.findMany({
    where: { tenantId: req.auth.tenantId },
    orderBy: { name: 'asc' },
  })
  res.json(users.map(toPublic))
})

userRoutes.post('/users', adminOnly, async (req, res) => {
  const { name, email, password, role, pin } = req.body || {}
  if (!name?.trim() || !email?.trim() || !password) {
    return res.status(400).json({ error: 'Nombre, correo y clave son obligatorios' })
  }
  if (!ROLES.includes(role)) return res.status(400).json({ error: 'El rol no es valido' })
  if (password.length < 6) return res.status(400).json({ error: 'La clave debe tener minimo 6 caracteres' })
  if (pinInvalido(pin)) return res.status(400).json({ error: 'El PIN debe tener exactamente 5 digitos' })
  // El permiso delegado deja gestionar MESERO/CAJERO, no crear otro admin:
  // eso seria escalar su propio acceso con un permiso que el dueno le dio
  // para otra cosa.
  if (role === 'ADMIN' && req.auth.role !== 'ADMIN') {
    return res.status(403).json({ error: 'Solo un administrador puede crear otro administrador' })
  }
  if (await excedeSuAlcance(req.auth, { role })) return res.status(403).json({ error: FUERA_DE_ALCANCE })

  try {
    const user = await prisma.user.create({
      data: {
        tenantId: req.auth.tenantId,
        name: name.trim(),
        email: email.toLowerCase().trim(),
        passwordHash: await bcrypt.hash(password, 10),
        pinHash: pin ? await bcrypt.hash(String(pin), 10) : null,
        role,
      },
    })
    res.status(201).json(toPublic(user))
  } catch (e) {
    if (e.code === 'P2002') return res.status(409).json({ error: 'Ya existe un usuario con ese correo' })
    throw e
  }
})

userRoutes.patch('/users/:id', adminOnly, async (req, res) => {
  const user = await prisma.user.findFirst({ where: { id: req.params.id, tenantId: req.auth.tenantId } })
  if (!user) return res.status(404).json({ error: 'Usuario no encontrado' })

  const { name, email, role, active, password, pin } = req.body || {}
  if (role !== undefined && !ROLES.includes(role)) {
    return res.status(400).json({ error: 'El rol no es valido' })
  }
  if (password !== undefined && password !== '' && password.length < 6) {
    return res.status(400).json({ error: 'La clave debe tener minimo 6 caracteres' })
  }
  if (pinInvalido(pin)) return res.status(400).json({ error: 'El PIN debe tener exactamente 5 digitos' })
  // Mismo limite que al crear: el permiso delegado no alcanza para tocar una
  // cuenta de administrador ni para convertir a alguien en uno.
  if (req.auth.role !== 'ADMIN' && (user.role === 'ADMIN' || role === 'ADMIN')) {
    return res.status(403).json({ error: 'Solo un administrador puede gestionar cuentas de administrador' })
  }
  const cambiaRol = role !== undefined && role !== user.role
  if ((await excedeSuAlcance(req.auth, user)) || (cambiaRol && (await excedeSuAlcance(req.auth, { role })))) {
    return res.status(403).json({ error: FUERA_DE_ALCANCE })
  }

  // No dejar el bar sin ningun admin activo: seria un candado que nadie puede
  // abrir, ni siquiera para revertir el propio cambio.
  const dejaDeSerAdmin = user.role === 'ADMIN' && ((role && role !== 'ADMIN') || active === false)
  if (dejaDeSerAdmin) {
    const otrosAdmins = await prisma.user.count({
      where: { tenantId: req.auth.tenantId, role: 'ADMIN', active: true, id: { not: user.id } },
    })
    if (otrosAdmins === 0) {
      return res.status(400).json({ error: 'Debe quedar al menos un administrador activo' })
    }
  }

  const data = {}
  if (name !== undefined) data.name = name.trim()
  if (email !== undefined) data.email = email.toLowerCase().trim()
  if (role !== undefined) data.role = role
  // Los ajustes personales se pensaron para el rol anterior: en el nuevo
  // arranca con los permisos de ese rol.
  if (cambiaRol) data.permisos = Prisma.DbNull
  if (active !== undefined) data.active = Boolean(active)
  if (password) data.passwordHash = await bcrypt.hash(password, 10)
  if (pin !== undefined) data.pinHash = pin ? await bcrypt.hash(String(pin), 10) : null

  try {
    const updated = await prisma.user.update({ where: { id: user.id }, data })
    if ((active !== undefined && active !== user.active) || cambiaRol) {
      await desconectarUsuario(user.tenantId, user.id)
    }
    res.json(toPublic(updated))
  } catch (e) {
    if (e.code === 'P2002') return res.status(409).json({ error: 'Ya existe un usuario con ese correo' })
    throw e
  }
})
