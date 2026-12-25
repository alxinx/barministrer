import { Router } from 'express'
import { Prisma } from '@prisma/client'
import { prisma } from '../lib/prisma.js'
import { requireRole } from '../middleware/auth.js'
import {
  ROLES_CONFIGURABLES,
  SELECT_PERMISOS_TENANT,
  esPermiso,
  permisosDeRol,
} from '../lib/permisos.js'
import { refrescarPermisos } from '../lib/realtime.js'

export const permisosRoutes = Router()

// Siempre ADMIN real, nunca delegable: quien pudiera entrar aqui se daria a si
// mismo cualquier otro permiso.
const soloAdmin = requireRole('ADMIN')

async function estadoPermisos(db, tenantId) {
  const [tenant, usuarios] = await Promise.all([
    db.tenant.findUnique({ where: { id: tenantId }, select: SELECT_PERMISOS_TENANT }),
    db.user.findMany({
      where: { tenantId, active: true, role: { in: ROLES_CONFIGURABLES } },
      select: { id: true, name: true, role: true, permisos: true },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    }),
  ])
  return {
    roles: Object.fromEntries(ROLES_CONFIGURABLES.map((role) => [role, permisosDeRol(role, tenant)])),
    // `permisos` aqui es solo lo ajustado a mano; lo demas lo hereda del rol.
    usuarios: usuarios.map((u) => ({ ...u, permisos: u.permisos || {} })),
  }
}

// Los ajustes viven en un JSON: se lee, se cambia una clave y se vuelve a
// guardar. Con la fila del bar bloqueada, dos interruptores tocados seguidos
// no se pisan entre si.
function conBarBloqueado(tenantId, cambio) {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM Tenant WHERE id = ${tenantId} FOR UPDATE`
    await cambio(tx)
    return estadoPermisos(tx, tenantId)
  })
}

async function responder(req, res, estado) {
  await refrescarPermisos(req.auth.tenantId)
  res.json(estado)
}

function cambioInvalido({ permiso, valor }) {
  return !esPermiso(permiso) || typeof valor !== 'boolean'
}

permisosRoutes.get('/permisos', soloAdmin, async (req, res) => {
  res.json(await estadoPermisos(prisma, req.auth.tenantId))
})

permisosRoutes.patch('/permisos/rol/:role', soloAdmin, async (req, res) => {
  const { role } = req.params
  const { permiso, valor } = req.body || {}
  if (!ROLES_CONFIGURABLES.includes(role)) return res.status(400).json({ error: 'Ese rol no se puede configurar' })
  if (cambioInvalido({ permiso, valor })) return res.status(400).json({ error: 'Ese permiso no existe' })

  const estado = await conBarBloqueado(req.auth.tenantId, async (tx) => {
    const { permisosRol } = await tx.tenant.findUnique({
      where: { id: req.auth.tenantId },
      select: { permisosRol: true },
    })
    await tx.tenant.update({
      where: { id: req.auth.tenantId },
      data: { permisosRol: { ...permisosRol, [role]: { ...permisosRol?.[role], [permiso]: valor } } },
    })
  })
  await responder(req, res, estado)
})

async function buscarUsuario(req, res) {
  const user = await prisma.user.findFirst({
    where: { id: req.params.id, tenantId: req.auth.tenantId },
    select: { id: true, role: true },
  })
  if (!user) {
    res.status(404).json({ error: 'Usuario no encontrado' })
    return null
  }
  if (!ROLES_CONFIGURABLES.includes(user.role)) {
    res.status(400).json({ error: 'Un administrador ya tiene todos los permisos' })
    return null
  }
  return user
}

permisosRoutes.patch('/permisos/usuario/:id', soloAdmin, async (req, res) => {
  const { permiso, valor } = req.body || {}
  if (cambioInvalido({ permiso, valor })) return res.status(400).json({ error: 'Ese permiso no existe' })
  const user = await buscarUsuario(req, res)
  if (!user) return

  const estado = await conBarBloqueado(req.auth.tenantId, async (tx) => {
    const [tenant, { permisos }] = await Promise.all([
      tx.tenant.findUnique({ where: { id: req.auth.tenantId }, select: SELECT_PERMISOS_TENANT }),
      tx.user.findUnique({ where: { id: user.id }, select: { permisos: true } }),
    ])
    const propios = { ...permisos, [permiso]: valor }
    // Igual al rol no es un ajuste: se quita, para que siga al rol si el
    // dueno lo cambia despues.
    if (permisosDeRol(user.role, tenant)[permiso] === valor) delete propios[permiso]
    await tx.user.update({
      where: { id: user.id },
      data: { permisos: Object.keys(propios).length ? propios : Prisma.DbNull },
    })
  })
  await responder(req, res, estado)
})

// Volver a los permisos del rol.
permisosRoutes.delete('/permisos/usuario/:id', soloAdmin, async (req, res) => {
  const user = await buscarUsuario(req, res)
  if (!user) return
  const estado = await conBarBloqueado(req.auth.tenantId, (tx) =>
    tx.user.update({ where: { id: user.id }, data: { permisos: Prisma.DbNull } })
  )
  await responder(req, res, estado)
})
