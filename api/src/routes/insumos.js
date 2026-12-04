import { Router } from 'express'
import { prisma } from '../lib/prisma.js'
import { requirePermission } from '../middleware/permissions.js'
import { requireRole } from '../middleware/auth.js'
import { pinLimitExcedido, pinIncorrecto } from '../middleware/rateLimit.js'
import { verificarPin } from '../lib/pin.js'
import { costoDeReceta } from '../lib/costos.js'
import { avisarTenant } from '../lib/realtime.js'
import { subirImagenInsumo } from '../lib/r2.js'
import { UNIDADES, factorConversion, sinConversionFija } from '../lib/unidades.js'
import { calcularCostoUnidadInventario } from '../lib/costeo.js'
import { productosAPerdida, cambioValorInventario, responderCostoSospechoso } from '../lib/costoSospechoso.js'
import { tituloInteligente } from '../lib/texto.js'

export const insumoRoutes = Router()
// Mismo permiso que ya protege /productos/inventario: un insumo es materia
// prima de bodega, no catalogo de venta (eso es cajeroEditaCatalogo).
const adminOnly = requirePermission('cajeroGestionaInventario')
// Suspender/eliminar un insumo: ADMIN real + PIN, nunca delegable al cajero
// aunque tenga cajeroGestionaInventario (decision de Alejo, nov-2026) --
// mismo criterio que suspender/eliminar un producto en catalog.js.
const soloAdminReal = requireRole('ADMIN')

// --- Unidades (catalogo fijo) -----------------------------------------------

insumoRoutes.get('/insumos/unidades', (req, res) => {
  res.json(UNIDADES)
})

// --- Categorias de insumos ---------------------------------------------------
// Lista plana a proposito (sin padre/hija como Category) y separada del
// catalogo de productos: nunca se mezclan.

insumoRoutes.get('/insumo-categorias', async (req, res) => {
  const categorias = await prisma.insumoCategoria.findMany({
    where: { tenantId: req.auth.tenantId },
    orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
  })
  res.json(categorias)
})

insumoRoutes.post('/insumo-categorias', adminOnly, async (req, res) => {
  const { name } = req.body || {}
  if (!name?.trim()) return res.status(400).json({ error: 'La categoría necesita un nombre' })
  const categoria = await prisma.insumoCategoria.create({
    data: { tenantId: req.auth.tenantId, name: name.trim() },
  })
  res.status(201).json(categoria)
})

// --- Proveedores -------------------------------------------------------------
// Minimo viable: solo nombre. "Compras y proveedores" (ordenes de compra,
// historial) es una pantalla propia que todavia no existe.

insumoRoutes.get('/proveedores', async (req, res) => {
  // ?todos=1 incluye los inactivos: sin esto, desactivar un proveedor desde
  // /proveedores lo hacia desaparecer de esa misma pantalla sin forma de
  // volver a encontrarlo para reactivarlo. El uso normal (InsumoForm al
  // vuelo) sigue sin mandar el parametro, mismo comportamiento de siempre.
  const { todos } = req.query
  const proveedores = await prisma.proveedor.findMany({
    where: { tenantId: req.auth.tenantId, ...(todos === '1' ? {} : { active: true }) },
    orderBy: { name: 'asc' },
  })
  res.json(proveedores)
})

insumoRoutes.post('/proveedores', adminOnly, async (req, res) => {
  const {
    name,
    nombreComercial,
    tipoIdentificacion,
    numeroIdentificacion,
    contacto,
    telefono,
    whatsapp,
    email,
    direccion,
    ciudad,
    observaciones,
    condicionPago,
    diasCredito,
  } = req.body || {}
  if (!name?.trim()) return res.status(400).json({ error: 'El proveedor necesita un nombre' })
  if (tipoIdentificacion && !['NIT', 'CEDULA'].includes(tipoIdentificacion)) {
    return res.status(400).json({ error: 'El tipo de identificación no es válido' })
  }
  if (condicionPago && !['CONTADO', 'CREDITO'].includes(condicionPago)) {
    return res.status(400).json({ error: 'La condición de pago no es válida' })
  }

  try {
    const proveedor = await prisma.proveedor.create({
      data: {
        tenantId: req.auth.tenantId,
        name: name.trim(),
        nombreComercial: nombreComercial?.trim() || null,
        tipoIdentificacion: tipoIdentificacion || null,
        numeroIdentificacion: numeroIdentificacion?.toString().trim() || null,
        contacto: contacto?.trim() || null,
        telefono: telefono?.trim() || null,
        whatsapp: whatsapp?.trim() || null,
        email: email?.trim() || null,
        direccion: direccion?.trim() || null,
        ciudad: ciudad?.trim() || null,
        observaciones: observaciones?.trim() || null,
        ...(condicionPago && { condicionPago }),
        diasCredito: condicionPago === 'CREDITO' && diasCredito ? Number(diasCredito) : null,
      },
    })
    res.status(201).json(proveedor)
  } catch (e) {
    if (e.code === 'P2002') {
      const target = String(e.meta?.target || '')
      if (target.includes('numeroIdentificacion')) {
        return res.status(409).json({ error: 'Ya hay un proveedor con ese número de identificación' })
      }
      return res.status(409).json({ error: 'Ya existe un proveedor con ese nombre' })
    }
    throw e
  }
})

// --- Imagen de insumo --------------------------------------------------------
// El navegador ya redujo la imagen (max 800px, ~200KB) y la convirtio a
// webp; aqui solo se decodifica y se sube a R2, carpeta "insumos/".

insumoRoutes.post('/insumos/image', adminOnly, async (req, res) => {
  const { image } = req.body || {}
  const match = /^data:image\/webp;base64,(.+)$/.exec(image || '')
  if (!match) return res.status(400).json({ error: 'La imagen debe venir en formato webp' })

  const buffer = Buffer.from(match[1], 'base64')
  if (buffer.length > 300_000) {
    return res.status(400).json({ error: 'La imagen quedo mas grande de lo esperado, intenta con otra' })
  }

  const imageUrl = await subirImagenInsumo(buffer)
  res.status(201).json({ imageUrl })
})

// --- Insumos -------------------------------------------------------------

insumoRoutes.get('/insumos', async (req, res) => {
  const { categoriaId, proveedorId, search } = req.query
  // Suspendidos SI vienen (active=false): /insumos los muestra para poder
  // reactivarlos, y cada selector (Compras, Recetas) los filtra. Eliminados
  // nunca: solo plataforma los ve.
  const insumos = await prisma.insumo.findMany({
    where: {
      tenantId: req.auth.tenantId,
      deletedAt: null,
      ...(categoriaId && { categoriaId: String(categoriaId) }),
      ...(proveedorId && { proveedorId: String(proveedorId) }),
      ...(search && { name: { contains: String(search) } }),
    },
    include: { categoria: true, proveedor: true },
    orderBy: { name: 'asc' },
  })
  res.json(insumos)
})

// La unidad de compra y la de inventario tienen que ser de la misma
// magnitud (las dos de peso, las dos de volumen, o las dos "unidad") -- a
// menos que sea el caso especial de sinConversionFija (se compra por unidad
// o por paquete pero no hay un tamano fijo real, ej. lechugas por unidad o
// pan por paquete, y recetas en gramos/unidad): ese combo se permite aparte.
export function validarUnidades(unidadInventario, unidadCompra) {
  if (factorConversion(unidadCompra, unidadInventario) !== null) return null
  if (sinConversionFija(unidadCompra, unidadInventario)) return null
  return 'La unidad de compra y la unidad de inventario deben ser de la misma magnitud (ambas de peso, ambas de volumen, o ambas "unidad")'
}

// Caso sinConversionFija: sin conversion fija real (cada unidad o paquete
// trae una cantidad distinta), asi que el promedio se declara a mano y es
// obligatorio -- se usa para costear la receta y sugerir el total al
// registrar la compra (la cantidad real de cada compra se declara aparte,
// ver compras.js).
export function validarCantidadPromedio(unidadInventario, unidadCompra, cantidadPromedioPorUnidad) {
  if (!sinConversionFija(unidadCompra, unidadInventario)) return null
  const valor = Number(cantidadPromedioPorUnidad)
  if (!cantidadPromedioPorUnidad || !Number.isFinite(valor) || valor <= 0) {
    return `Como compras por ${unidadCompra} pero cuentas en otra unidad, escribe cuánto trae en promedio cada ${unidadCompra}`
  }
  return null
}

insumoRoutes.post('/insumos', adminOnly, async (req, res) => {
  const {
    name,
    categoriaId,
    codigoInterno,
    description,
    imageUrl,
    unidadInventario,
    unidadCompra,
    stockMinimo,
    ubicacion,
    costoCompra,
    proveedorId,
    cantidadPromedioPorUnidad,
  } = req.body || {}

  if (!name?.trim()) return res.status(400).json({ error: 'El insumo necesita un nombre' })
  if (!categoriaId) return res.status(400).json({ error: 'Elige una categoría' })
  if (!unidadInventario || !unidadCompra) {
    return res.status(400).json({ error: 'Elige la unidad de inventario y la unidad de compra' })
  }
  const errorUnidad = validarUnidades(unidadInventario, unidadCompra)
  if (errorUnidad) return res.status(400).json({ error: errorUnidad })
  const errorPromedio = validarCantidadPromedio(unidadInventario, unidadCompra, cantidadPromedioPorUnidad)
  if (errorPromedio) return res.status(400).json({ error: errorPromedio })

  const categoria = await prisma.insumoCategoria.findFirst({
    where: { id: categoriaId, tenantId: req.auth.tenantId },
  })
  if (!categoria) return res.status(400).json({ error: 'La categoría no existe' })

  if (proveedorId) {
    const proveedor = await prisma.proveedor.findFirst({ where: { id: proveedorId, tenantId: req.auth.tenantId } })
    if (!proveedor) return res.status(400).json({ error: 'El proveedor no existe' })
  }

  // El nombre es unico por bar en la base (eliminados incluidos: el borrado
  // es suave), asi que se avisa en español antes de que reviente el indice.
  const mismoNombre = await prisma.insumo.findFirst({
    where: { tenantId: req.auth.tenantId, name: tituloInteligente(name.trim()) },
    select: { deletedAt: true, active: true },
  })
  if (mismoNombre) {
    return res.status(409).json({
      error: mismoNombre.deletedAt
        ? 'Ya hubo un insumo con ese nombre y fue eliminado. Pide a soporte que lo restaure, o usa otro nombre.'
        : mismoNombre.active
          ? 'Ya existe un insumo con ese nombre'
          : 'Ya existe un insumo suspendido con ese nombre: reactívalo desde Insumos en vez de crear otro',
    })
  }

  const insumo = await prisma.insumo.create({
    data: {
      tenantId: req.auth.tenantId,
      categoriaId,
      name: tituloInteligente(name.trim()),
      codigoInterno: codigoInterno?.trim() || null,
      description: description?.trim() || null,
      imageUrl: imageUrl || null,
      unidadInventario,
      unidadCompra,
      stockMinimo: stockMinimo ? Number(stockMinimo) : null,
      ubicacion: ubicacion?.trim() || null,
      costoCompra: costoCompra ?? 0,
      costoUnidadInventario: calcularCostoUnidadInventario({
        costoCompra,
        unidadCompra,
        unidadInventario,
        cantidadPromedioPorUnidad,
      }),
      cantidadPromedioPorUnidad: sinConversionFija(unidadCompra, unidadInventario)
        ? Number(cantidadPromedioPorUnidad)
        : null,
      proveedorId: proveedorId || null,
      createdById: req.auth.userId,
    },
    include: { categoria: true, proveedor: true },
  })
  res.status(201).json(insumo)
})

insumoRoutes.patch('/insumos/:id', adminOnly, async (req, res) => {
  const existing = await prisma.insumo.findFirst({
    where: { id: req.params.id, tenantId: req.auth.tenantId, deletedAt: null },
  })
  if (!existing) return res.status(404).json({ error: 'Insumo no encontrado' })

  const {
    name,
    categoriaId,
    codigoInterno,
    description,
    imageUrl,
    unidadInventario,
    unidadCompra,
    stockMinimo,
    ubicacion,
    costoCompra,
    proveedorId,
    cantidadPromedioPorUnidad,
    confirmarCostos,
    // `active` ya no entra por aqui: suspender exige ADMIN real + PIN, ver
    // PATCH /insumos/:id/suspend. Si llega, se ignora.
  } = req.body || {}

  const efectivoInv = unidadInventario ?? existing.unidadInventario
  const efectivoCompra = unidadCompra ?? existing.unidadCompra
  if (unidadInventario !== undefined || unidadCompra !== undefined) {
    const errorUnidad = validarUnidades(efectivoInv, efectivoCompra)
    if (errorUnidad) return res.status(400).json({ error: errorUnidad })
  }
  const efectivoPromedio =
    cantidadPromedioPorUnidad !== undefined ? cantidadPromedioPorUnidad : existing.cantidadPromedioPorUnidad
  const errorPromedio = validarCantidadPromedio(efectivoInv, efectivoCompra, efectivoPromedio)
  if (errorPromedio) return res.status(400).json({ error: errorPromedio })

  // Cambiar unidades con historia (nov-2026, nacio de la Piña de Bohemia):
  // cada compra guarda cantidad y precio en la unidadCompra que el insumo
  // tenia ESE dia, sin decir cual. Cambiar la unidad sin tocar esas lineas
  // hace que "1 kg a $9.300" se relea como "1 g a $9.300" y el inventario
  // salte x1000 -- y como cada venta recalcula el ponderado desde los lotes,
  // corregir el costo a mano no dura. Por eso:
  // - unidadInventario: bloqueada si ya hay movimientos o recetas. Cambiarla
  //   obligaria a reescribir stock, lotes, movimientos y cada receta.
  // - unidadCompra entre unidades equivalentes (kg<->g, L<->ml): se permite
  //   y se convierten las compras guardadas en la misma transaccion, asi el
  //   valor de cada compra y el costo no se mueven.
  // - unidadCompra sin conversion exacta (kg<->unidad, unidad<->paquete):
  //   bloqueada si hay compras; "1 kg" no tiene equivalente exacto en piñas.
  const cambiaInventario = unidadInventario !== undefined && unidadInventario !== existing.unidadInventario
  const cambiaCompra = unidadCompra !== undefined && unidadCompra !== existing.unidadCompra
  if (cambiaInventario) {
    const [movimientos, recetas] = await Promise.all([
      prisma.insumoMovement.count({ where: { insumoId: existing.id } }),
      prisma.recipeItem.count({ where: { insumoId: existing.id } }),
    ])
    if (movimientos || recetas) {
      return res.status(400).json({
        error: `No se puede cambiar la unidad de inventario de "${existing.name}": ya tiene ${
          movimientos ? 'movimientos de inventario' : 'recetas que lo usan'
        } en ${existing.unidadInventario}, y quedarían leídos en la unidad nueva. Si quedó mal creado, crea un insumo nuevo con la unidad correcta.`,
      })
    }
  }
  let lotesAConvertir = []
  let factorCambioCompra = null // cuantas unidades nuevas hay en 1 unidad vieja (kg -> g = 1000)
  if (cambiaCompra) {
    lotesAConvertir = await prisma.compraItem.findMany({
      where: { insumoId: existing.id },
      select: { id: true, cantidad: true, precioUnitario: true },
    })
    if (lotesAConvertir.length) {
      factorCambioCompra = factorConversion(existing.unidadCompra, unidadCompra)
      if (!factorCambioCompra) {
        return res.status(400).json({
          error: `"${existing.name}" ya tiene compras registradas por ${existing.unidadCompra}, y pasar a ${unidadCompra} no tiene una conversión exacta. Solo se puede cambiar entre unidades equivalentes (kilogramo y gramo, litro y mililitro). Si quedó mal creado, crea un insumo nuevo con la unidad correcta.`,
        })
      }
    }
  }

  // El formulario siempre reenvia el costo que ya tenia: si el operador
  // cambio solo la unidad, ese costo sigue expresado en la unidad vieja y
  // se convierte igual que las compras. Si escribio otro costo, manda el suyo
  // (y si es disparatado, lo ataja el aviso de valor de inventario de abajo).
  const costoSinTocar = costoCompra === undefined || Number(costoCompra) === Number(existing.costoCompra)
  let efectivoCosto = costoCompra !== undefined ? costoCompra : existing.costoCompra
  if (factorCambioCompra && costoSinTocar) efectivoCosto = Number(existing.costoCompra) / factorCambioCompra
  const costoUnidadInventario = calcularCostoUnidadInventario({
    costoCompra: efectivoCosto,
    unidadCompra: efectivoCompra,
    unidadInventario: efectivoInv,
    cantidadPromedioPorUnidad: efectivoPromedio,
  })

  // Si cambia de unidades y deja de ser el caso especial, el promedio viejo
  // ya no significa nada -- se limpia solo, sin que el cliente tenga que
  // acordarse de mandarlo en null.
  let dataCantidadPromedio
  if (cantidadPromedioPorUnidad !== undefined) {
    dataCantidadPromedio = cantidadPromedioPorUnidad ? Number(cantidadPromedioPorUnidad) : null
  } else if ((unidadInventario !== undefined || unidadCompra !== undefined) && !sinConversionFija(efectivoCompra, efectivoInv)) {
    dataCantidadPromedio = null
  }

  if (categoriaId !== undefined) {
    const categoria = await prisma.insumoCategoria.findFirst({
      where: { id: categoriaId, tenantId: req.auth.tenantId },
    })
    if (!categoria) return res.status(400).json({ error: 'La categoría no existe' })
  }
  if (proveedorId) {
    const proveedor = await prisma.proveedor.findFirst({ where: { id: proveedorId, tenantId: req.auth.tenantId } })
    if (!proveedor) return res.status(400).json({ error: 'El proveedor no existe' })
  }

  // Un insumo nuevo no esta en ninguna receta todavia, por eso solo se
  // revisa al editar. Ver lib/costoSospechoso.js.
  const tocaCosto =
    costoCompra !== undefined ||
    unidadCompra !== undefined ||
    unidadInventario !== undefined ||
    cantidadPromedioPorUnidad !== undefined
  if (tocaCosto && !confirmarCostos) {
    const costoAntes = Number(existing.costoUnidadInventario || 0)
    const productos =
      costoUnidadInventario > costoAntes
        ? await productosAPerdida(req.auth.tenantId, { insumos: new Map([[existing.id, costoUnidadInventario]]) })
        : []
    const inventario = await cambioValorInventario(req.auth.tenantId, {
      stock: existing.stock,
      costoAntes,
      costoDespues: costoUnidadInventario,
    })
    if (productos.length || inventario) return responderCostoSospechoso(res, productos, inventario)
  }

  const conversionCompra = factorCambioCompra
    ? lotesAConvertir.map((lote) =>
        prisma.compraItem.update({
          where: { id: lote.id },
          data: {
            cantidad: Number(lote.cantidad) * factorCambioCompra,
            precioUnitario: Number(lote.precioUnitario) / factorCambioCompra,
          },
        })
      )
    : []

  const [insumo] = await prisma.$transaction([
    prisma.insumo.update({
      where: { id: existing.id },
      data: {
        ...(name !== undefined && { name: tituloInteligente(name.trim()) }),
        ...(categoriaId !== undefined && { categoriaId }),
        ...(codigoInterno !== undefined && { codigoInterno: codigoInterno?.trim() || null }),
        ...(description !== undefined && { description: description?.trim() || null }),
        ...(imageUrl !== undefined && { imageUrl: imageUrl || null }),
        ...(unidadInventario !== undefined && { unidadInventario }),
        ...(unidadCompra !== undefined && { unidadCompra }),
        ...(stockMinimo !== undefined && { stockMinimo: stockMinimo ? Number(stockMinimo) : null }),
        ...(ubicacion !== undefined && { ubicacion: ubicacion?.trim() || null }),
        ...((costoCompra !== undefined || factorCambioCompra) && { costoCompra: efectivoCosto }),
        ...((costoCompra !== undefined ||
          unidadCompra !== undefined ||
          unidadInventario !== undefined ||
          cantidadPromedioPorUnidad !== undefined) && { costoUnidadInventario }),
        ...(dataCantidadPromedio !== undefined && { cantidadPromedioPorUnidad: dataCantidadPromedio }),
        ...(proveedorId !== undefined && { proveedorId: proveedorId || null }),
      },
      include: { categoria: true, proveedor: true },
    }),
    ...conversionCompra,
  ])
  res.json(insumo)
})

// --- Suspender / eliminar ----------------------------------------------------
// Que pasa con las recetas (decision de Alejo, nov-2026): siguen vendiendose
// en los dos casos, pero antes de confirmar se le muestra al operador cuales
// cambian y como queda su costo.
//  - Suspender: el insumo sale de Compras y de "agregar ingrediente", pero
//    se QUEDA en las recetas que ya lo tienen (siguen descontandolo y su
//    costo no cambia). Para "ya no lo compramos por ahora".
//  - Eliminar: sale de las recetas (su costo baja) y desaparece de /insumos.
//    Borrado suave: kardex, compras y movimientos siguen ahi, y plataforma
//    lo puede restaurar -- pero vuelve sin las recetas, eso no se rehace.
//    Como el costo de una venta se calcula con la receta ACTUAL (ver
//    lib/costos.js), sacarlo de una receta tambien baja el costo de las
//    ventas pasadas en los reportes.

async function recetasQueLoUsan(tenantId, insumoId) {
  const recetas = await prisma.recipe.findMany({
    where: { product: { tenantId, deletedAt: null }, items: { some: { insumoId } } },
    include: {
      product: { select: { id: true, name: true, active: true } },
      items: { include: { insumo: true, variant: true, sourceProduct: { include: { variants: true } } } },
    },
    orderBy: { product: { name: 'asc' } },
  })
  return recetas.map((r) => ({
    productId: r.product.id,
    nombre: r.product.name,
    activa: r.product.active,
    precio: Number(r.price),
    costoActual: costoDeReceta(r.items),
    costoSinInsumo: costoDeReceta(r.items.filter((i) => i.insumoId !== insumoId)),
  }))
}

insumoRoutes.get('/insumos/:id/impacto', soloAdminReal, async (req, res) => {
  const insumo = await prisma.insumo.findFirst({
    where: { id: req.params.id, tenantId: req.auth.tenantId, deletedAt: null },
    select: { id: true, stock: true, unidadInventario: true },
  })
  if (!insumo) return res.status(404).json({ error: 'Insumo no encontrado' })
  res.json({ stock: insumo.stock, unidadInventario: insumo.unidadInventario, recetas: await recetasQueLoUsan(req.auth.tenantId, insumo.id) })
})

insumoRoutes.patch('/insumos/:id/suspend', soloAdminReal, async (req, res) => {
  const { active, pin } = req.body || {}
  if (typeof active !== 'boolean') return res.status(400).json({ error: 'Falta indicar si se suspende o se reactiva' })
  if (!pin?.toString().trim()) return res.status(400).json({ error: 'Escribe el PIN' })

  const existing = await prisma.insumo.findFirst({
    where: { id: req.params.id, tenantId: req.auth.tenantId, deletedAt: null },
  })
  if (!existing) return res.status(404).json({ error: 'Insumo no encontrado' })

  if (await pinLimitExcedido(req, res)) return
  const encargado = await verificarPin(req.auth.tenantId, pin)
  if (!encargado) return pinIncorrecto(req, res)

  const insumo = await prisma.insumo.update({
    where: { id: existing.id },
    data: { active },
    include: { categoria: true, proveedor: true },
  })
  avisarTenant(req.auth.tenantId, 'inventario:actualizado', {})
  res.json(insumo)
})

insumoRoutes.delete('/insumos/:id', soloAdminReal, async (req, res) => {
  const { pin } = req.body || {}
  if (!pin?.toString().trim()) return res.status(400).json({ error: 'Escribe el PIN' })

  const existing = await prisma.insumo.findFirst({
    where: { id: req.params.id, tenantId: req.auth.tenantId, deletedAt: null },
  })
  if (!existing) return res.status(404).json({ error: 'Insumo no encontrado' })

  if (await pinLimitExcedido(req, res)) return
  const encargado = await verificarPin(req.auth.tenantId, pin)
  if (!encargado) return pinIncorrecto(req, res)

  // Todo junto: un insumo eliminado que siguiera en una receta seguiria
  // descontando stock de algo que ya no existe en /insumos.
  const [recetas] = await prisma.$transaction([
    prisma.recipeItem.deleteMany({ where: { insumoId: existing.id, recipe: { product: { tenantId: req.auth.tenantId } } } }),
    prisma.listaCompraItem.deleteMany({ where: { insumoId: existing.id, tenantId: req.auth.tenantId } }),
    prisma.insumo.update({
      where: { id: existing.id },
      data: { deletedAt: new Date(), deletedById: encargado.id, active: false },
    }),
  ])
  avisarTenant(req.auth.tenantId, 'inventario:actualizado', {})
  res.json({ ingredientesQuitados: recetas.count })
})
