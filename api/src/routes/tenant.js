import { Router } from 'express'
import { prisma } from '../lib/prisma.js'
import { requireRole } from '../middleware/auth.js'
import { subirLogo } from '../lib/r2.js'

export const tenantRoutes = Router()

// Ver y editar los datos del bar y los permisos especiales es configuracion
// pura: siempre ADMIN real, nunca delegable. Delegar esto permitiria que un
// cajero con un permiso puntual se otorgara mas permisos a si mismo.
const soloAdmin = requireRole('ADMIN')

// logoUrl no va aqui: solo se asigna desde POST /tenant/logo, que lo sube a
// R2 primero. Aceptarlo aqui como texto suelto dejaria guardar cualquier URL
// externa sin pasar por esa subida.
const CAMPOS_DATOS = ['name', 'address', 'legalName', 'taxId', 'taxRegime', 'receiptFooter']
const CAMPOS_PERMISOS = [
  'cajeroEditaCatalogo',
  'cajeroGestionaInventario',
  'cajeroPagaCompras',
  'cajeroAjustaStock',
  'cajeroGestionaDistribucion',
  'cajeroGestionaUsuarios',
  'cajeroAplicaDescuentos',
]
const CAMPOS_BOOLEANOS = [...CAMPOS_PERMISOS, 'propinaPorDefecto']

tenantRoutes.get('/tenant', soloAdmin, async (req, res) => {
  const tenant = await prisma.tenant.findUnique({ where: { id: req.auth.tenantId } })
  res.json(tenant)
})

const TEMAS = ['OSCURO', 'SEPIA', 'CLARO_LIMA', 'OSCURO_OBSIDIANA']

tenantRoutes.patch('/tenant', soloAdmin, async (req, res) => {
  const data = {}
  for (const campo of [...CAMPOS_DATOS, ...CAMPOS_BOOLEANOS]) {
    if (req.body[campo] === undefined) continue
    data[campo] = CAMPOS_BOOLEANOS.includes(campo) ? Boolean(req.body[campo]) : req.body[campo]
  }
  if (data.name !== undefined) {
    if (!data.name.trim()) return res.status(400).json({ error: 'El negocio necesita un nombre' })
    data.name = data.name.trim()
  }
  if (data.receiptFooter !== undefined) {
    // Opcional de verdad: vacio se guarda como null, no hay texto de
    // relleno que forzar (la linea de marca fija -ver web/src/lib/brand.js-
    // sale siempre de todos modos, sin pasar por este campo).
    data.receiptFooter = (data.receiptFooter || '').trim() || null
  }
  if (req.body.theme !== undefined) {
    if (!TEMAS.includes(req.body.theme)) return res.status(400).json({ error: 'Ese tema no existe' })
    data.theme = req.body.theme
  }
  if (req.body.propinaPorcentaje !== undefined) {
    // Vacio/null apaga la propina del todo (el switch ni aparece en el
    // cierre de cuenta), no solo la deja en 0 -- distinguir "no configurada"
    // de "configurada en 0%" no tiene ningun uso real.
    const valor = req.body.propinaPorcentaje
    if (valor === null || valor === '') {
      data.propinaPorcentaje = null
    } else if (Number.isNaN(Number(valor)) || Number(valor) < 0 || Number(valor) > 100) {
      return res.status(400).json({ error: 'La propina debe ser un porcentaje entre 0 y 100' })
    } else {
      data.propinaPorcentaje = Number(valor)
    }
  }

  const tenant = await prisma.tenant.update({ where: { id: req.auth.tenantId }, data })
  res.json(tenant)
})

// El navegador ya redujo la imagen a 200x70 max y la convirtio a webp (ver
// web/src/lib/image.js); aqui solo se decodifica el data URI y se sube a R2.
// Nunca se guarda el archivo en la base de datos, solo la URL resultante.
tenantRoutes.post('/tenant/logo', soloAdmin, async (req, res) => {
  const { image } = req.body || {}
  const match = /^data:image\/webp;base64,(.+)$/.exec(image || '')
  if (!match) return res.status(400).json({ error: 'El logo debe venir en formato webp' })

  const buffer = Buffer.from(match[1], 'base64')
  if (buffer.length > 300_000) {
    return res.status(400).json({ error: 'El logo quedo mas grande de lo esperado, intenta con otra imagen' })
  }

  const logoUrl = await subirLogo(req.auth.tenantId, buffer)
  const tenant = await prisma.tenant.update({ where: { id: req.auth.tenantId }, data: { logoUrl } })
  res.json(tenant)
})
