import { Router } from 'express'
import { prisma } from '../lib/prisma.js'
import { requireRole } from '../middleware/auth.js'
import { requirePermission } from '../middleware/permissions.js'
import { pinLimitExcedido, pinIncorrecto } from '../middleware/rateLimit.js'
import { verificarPin } from '../lib/pin.js'
import { subirImagenProducto } from '../lib/r2.js'
import { costoDeReceta } from '../lib/costos.js'
import { esCantidadEnMedios } from '../lib/unidades.js'
import { tituloInteligente } from '../lib/texto.js'
import { calcularRotacionSemanal, rangoSemanasCompletas } from '../lib/rotacion.js'
import { sumarDias } from '../lib/fechas.js'
import { avisarTenant } from '../lib/realtime.js'

export const catalogRoutes = Router()
const adminOnly = requirePermission('cajeroEditaCatalogo')
const soloAdminReal = requireRole('ADMIN')

// --- Categorias ------------------------------------------------------------

catalogRoutes.get('/categories', async (req, res) => {
  const categories = await prisma.category.findMany({
    where: { tenantId: req.auth.tenantId },
    orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
  })
  res.json(categories)
})

catalogRoutes.post('/categories', adminOnly, async (req, res) => {
  const { name, parentId, color, allowsPour, sortOrder } = req.body || {}
  if (!name?.trim()) return res.status(400).json({ error: 'La categoria necesita un nombre' })

  // Una subcategoria hereda allowsPour del padre: si el padre permite venta por
  // ml, cualquier hija nueva entra automaticamente y no se queda por fuera en
  // silencio.
  let inherited = Boolean(allowsPour)
  if (parentId) {
    const parent = await prisma.category.findFirst({
      where: { id: parentId, tenantId: req.auth.tenantId },
    })
    if (!parent) return res.status(400).json({ error: 'La categoria padre no existe' })
    inherited = allowsPour === undefined ? parent.allowsPour : Boolean(allowsPour)
  }

  const category = await prisma.category.create({
    data: {
      tenantId: req.auth.tenantId,
      name: name.trim(),
      parentId: parentId || null,
      color: color || '#E8A33D',
      allowsPour: inherited,
      sortOrder: sortOrder ?? 0,
    },
  })
  res.status(201).json(category)
})

catalogRoutes.patch('/categories/:id', adminOnly, async (req, res) => {
  const { name, color, allowsPour, active, sortOrder } = req.body || {}
  const existing = await prisma.category.findFirst({
    where: { id: req.params.id, tenantId: req.auth.tenantId },
  })
  if (!existing) return res.status(404).json({ error: 'Categoria no encontrada' })

  const category = await prisma.category.update({
    where: { id: existing.id },
    data: {
      ...(name !== undefined && { name: name.trim() }),
      ...(color !== undefined && { color }),
      ...(allowsPour !== undefined && { allowsPour: Boolean(allowsPour) }),
      ...(active !== undefined && { active: Boolean(active) }),
      ...(sortOrder !== undefined && { sortOrder }),
    },
  })
  res.json(category)
})

// Borrar de verdad, no solo desactivar: para cuando una categoria se creo mal
// y no debe quedar ni como historial. Si todavia tiene subcategorias o
// productos, hay que moverlos o borrarlos primero (o solo desactivarla).
catalogRoutes.delete('/categories/:id', adminOnly, async (req, res) => {
  const existing = await prisma.category.findFirst({
    where: { id: req.params.id, tenantId: req.auth.tenantId },
  })
  if (!existing) return res.status(404).json({ error: 'Categoria no encontrada' })

  const [hijas, productos] = await Promise.all([
    prisma.category.count({ where: { parentId: existing.id } }),
    prisma.product.count({ where: { categoryId: existing.id } }),
  ])
  if (hijas > 0) {
    return res.status(400).json({ error: 'Esta categoría tiene subcategorías; bórralas primero' })
  }
  if (productos > 0) {
    return res.status(400).json({ error: 'Esta categoría todavía tiene productos; muévelos o bórralos primero' })
  }

  await prisma.category.delete({ where: { id: existing.id } })
  res.status(204).end()
})

catalogRoutes.get('/products/:id/indicators', async (req, res) => {
  const product = await prisma.product.findFirst({
    where: { id: req.params.id, tenantId: req.auth.tenantId, deletedAt: null },
    select: {
      id: true,
      kind: true,
      recipe: {
        select: {
          id: true,
          items: {
            where: { OR: [{ insumoId: { not: null } }, { variantId: { not: null } }] },
            select: {
              qty: true,
              insumo: { select: { stock: true } },
              variant: { select: { stock: true } },
            },
          },
        },
      },
    },
  })
  if (!product || product.kind !== 'PREPARED' || !product.recipe) {
    return res.status(404).json({ error: 'La receta no existe' })
  }

  const tenant = await prisma.tenant.findUnique({
    where: { id: req.auth.tenantId },
    select: { timezone: true },
  })
  const timezone = tenant?.timezone || 'America/Bogota'
  const rango = rangoSemanasCompletas(timezone)
  const ingredientesConStock = product.recipe.items.filter((item) => item.qty > 0)
  const recetasDisponibles = ingredientesConStock.length
    ? Math.max(
        0,
        Math.min(
          ...ingredientesConStock.map((item) =>
            Math.floor(Number(item.insumo?.stock ?? item.variant?.stock ?? 0) / item.qty)
          )
        )
      )
    : null
  const ventas = await prisma.orderItem.findMany({
    where: {
      tenantId: req.auth.tenantId,
      productId: product.id,
      status: 'ACTIVE',
      order: {
        tenantId: req.auth.tenantId,
        status: 'CLOSED',
        closedAt: { gte: rango.desde, lt: rango.hasta },
      },
    },
    select: { qty: true, order: { select: { closedAt: true } } },
  })
  const indicadores = calcularRotacionSemanal(
    ventas.map((venta) => ({ fecha: venta.order.closedAt, cantidad: venta.qty })),
    timezone,
    rango.desdeFecha,
    rango.hastaFecha,
    recetasDisponibles ?? 0
  )

  res.json({
    ...indicadores,
    recetasDisponibles,
    coberturaDias: recetasDisponibles == null ? null : indicadores.coberturaDias,
    periodo: { desde: rango.desdeFecha, hasta: sumarDias(rango.hastaFecha, -1) },
    semanas: 8,
  })
})

// --- Productos -------------------------------------------------------------

catalogRoutes.get('/products', async (req, res) => {
  const { categoryId, search } = req.query
  const products = await prisma.product.findMany({
    where: {
      tenantId: req.auth.tenantId,
      deletedAt: null,
      ...(categoryId && { categoryId: String(categoryId) }),
      ...(search && {
        OR: [
          { name: { contains: String(search) } },
          { category: { name: { contains: String(search) } } },
          // Una subcategoria ("Michelada" dentro de "Cerveza") tambien debe
          // encontrarse buscando el nombre de su categoria padre: el
          // operador piensa en "cerveza", no en el nombre exacto de la
          // subcategoria donde quedo el producto.
          { category: { parent: { name: { contains: String(search) } } } },
        ],
      }),
    },
    include: {
      category: {
        select: {
          id: true,
          name: true,
          color: true,
          allowsPour: true,
          active: true,
          parent: { select: { name: true } },
        },
      },
      variants: { orderBy: { sortOrder: 'asc' } },
      recipe: {
        include: {
          items: {
            include: {
              sourceProduct: { select: { id: true, name: true } },
              variant: {
                // cost: sin el, una receta con un producto como ingrediente
                // (michelada = 1 cerveza) calculaba ese ingrediente en $0.
                select: {
                  id: true,
                  name: true,
                  stock: true,
                  stockMinimo: true,
                  cost: true,
                  product: { select: { id: true, name: true, imageUrl: true } },
                },
              },
              insumo: {
                select: {
                  id: true,
                  name: true,
                  stock: true,
                  stockMinimo: true,
                  costoCompra: true,
                  costoUnidadInventario: true,
                  unidadCompra: true,
                  unidadInventario: true,
                  cantidadPromedioPorUnidad: true,
                },
              },
            },
          },
        },
      },
    },
    orderBy: { name: 'asc' },
  })

  // Un producto solo esta disponible si el y su categoria estan activos.
  // Se calcula, nunca se guarda: asi desactivar una categoria no pisa el estado
  // individual de cada producto. El costo de una receta tambien se calcula
  // siempre en el servidor (nunca confiar solo en el frontend): el front lo
  // usa para mostrar margen/costo sin tener que recalcularlo el mismo.
  res.json(
    products.map((p) => ({
      ...p,
      available: p.active && p.category.active,
      ...(p.kind === 'PREPARED' && { costoReceta: costoDeReceta(p.recipe?.items) }),
    }))
  )
})

// Una receta (producto PREPARED: sanduche, cafe, shot...) es una lista de
// ingredientes. El mecanismo actual es (c) N unidades-de-inventario de un
// Insumo (Inventario > Recetas y preparaciones, costo real por insumo). Los
// otros dos son legado de antes de que existiera Insumo: (a) ml de una marca
// que vive en una categoria que vende por trago, (b) unidades de una
// presentacion sellada. Una receta puede empezar vacia (sin ingredientes
// todavia): se valida solo lo que venga.
async function validarIngredientes(tenantId, items) {
  for (const item of items || []) {
    if (item.insumoId) {
      if (!item.qty || Number(item.qty) <= 0) return 'Cada ingrediente necesita su cantidad'
      if (!esCantidadEnMedios(item.qty)) {
        return 'La cantidad de un insumo va en unidades o medias unidades (ej. 0.5, 1, 2.5)'
      }
      const insumo = await prisma.insumo.findFirst({ where: { id: item.insumoId, tenantId } })
      if (!insumo) return 'Un insumo de la receta ya no existe'
      // Suspendido si pasa: una receta que ya lo tenia lo conserva (ver
      // insumos.js); el selector de ingredientes es el que no lo ofrece.
      if (insumo.deletedAt) return `"${insumo.name}" fue eliminado: quítalo de la receta`
    } else if (item.variantId) {
      // Presentacion sellada: siempre unidades enteras (ver CLAUDE.md).
      if (!Number.isInteger(Number(item.qty)) || Number(item.qty) < 1) {
        return 'Cada ingrediente por unidades necesita una cantidad entera'
      }
      const variant = await prisma.variant.findFirst({
        where: { id: item.variantId, product: { tenantId } },
      })
      if (!variant) return 'Una presentacion de la receta ya no existe'
    } else if (item.sourceProductId && item.ml) {
      const source = await prisma.product.findFirst({
        where: { id: item.sourceProductId, tenantId, deletedAt: null },
        include: { category: true },
      })
      if (!source) return 'El producto de origen del ingrediente no existe'
      if (!source.category.allowsPour) {
        return `"${source.name}" no esta en una categoria que vende por ml, no puede ser ingrediente de un trago`
      }
    } else {
      return 'Cada ingrediente necesita un insumo con su cantidad'
    }
  }
  return null
}

function datosIngrediente(i) {
  if (i.insumoId) return { insumoId: i.insumoId, qty: Number(i.qty) }
  return i.variantId
    ? { variantId: i.variantId, qty: Number(i.qty) }
    : { sourceProductId: i.sourceProductId, ml: Number(i.ml) }
}

// El navegador ya redujo la imagen (max 800px, ~200KB) y la convirtio a
// webp; aqui solo se decodifica y se sube a R2, carpeta global "productos/"
// (no por tenant: una foto de marca comercial se comparte entre bares).
catalogRoutes.post('/products/image', adminOnly, async (req, res) => {
  const { image } = req.body || {}
  const match = /^data:image\/webp;base64,(.+)$/.exec(image || '')
  if (!match) return res.status(400).json({ error: 'La imagen debe venir en formato webp' })

  const buffer = Buffer.from(match[1], 'base64')
  if (buffer.length > 300_000) {
    return res.status(400).json({ error: 'La imagen quedo mas grande de lo esperado, intenta con otra' })
  }

  const imageUrl = await subirImagenProducto(buffer)
  res.status(201).json({ imageUrl })
})

catalogRoutes.post('/products', adminOnly, async (req, res) => {
  const { name, categoryId, kind = 'STOCK', description, imageUrl, variants = [], recipe, pin } = req.body || {}
  if (!name?.trim()) return res.status(400).json({ error: 'El producto necesita un nombre' })
  if (!categoryId) return res.status(400).json({ error: 'Elige una categoria' })

  const category = await prisma.category.findFirst({
    where: { id: categoryId, tenantId: req.auth.tenantId },
  })
  if (!category) return res.status(400).json({ error: 'La categoria no existe' })

  // Un producto y una receta comparten el mismo catalogo (ver /productos, que
  // los lista juntos por categoria): el nombre no se puede repetir entre
  // ellos, sin importar mayus/minusculas ni espacios de mas. tituloInteligente
  // ya normaliza eso antes de guardar, asi que comparar contra el mismo
  // resultado alcanza.
  const nombreNormalizado = tituloInteligente(name.trim())
  const duplicado = await prisma.product.findFirst({
    where: { tenantId: req.auth.tenantId, deletedAt: null, name: nombreNormalizado },
  })
  if (duplicado) {
    return res.status(400).json({ error: `Ya existe un producto llamado "${nombreNormalizado}"` })
  }

  if (kind === 'PREPARED') {
    // El precio de venta de una receta es su unico precio (Recipe.price): no
    // hay un Product.price aparte que se pueda desincronizar. Los
    // ingredientes son opcionales al crear -- "Nueva receta" crea el
    // producto primero y los agrega despues, en la pestaña de Receta y costos.
    if (recipe?.price === undefined || recipe?.price === null) {
      return res.status(400).json({ error: 'El precio de venta es obligatorio' })
    }
    const error = await validarIngredientes(req.auth.tenantId, recipe.items)
    if (error) return res.status(400).json({ error })

    // Si los ingredientes de esta receta se pueden recuperar al anular (ver
    // POST /orders/:id/items/:itemId/void) es una decision de inventario mas
    // sensible que el resto de la receta -- solo el ADMIN real la toca, ni
    // siquiera un cajero con cajeroEditaCatalogo delegado (a diferencia del
    // resto de este formulario, que si es delegable).
    if (recipe.ingredientesRecuperables !== undefined && req.auth.role !== 'ADMIN') {
      return res
        .status(403)
        .json({ error: 'Solo un administrador puede definir si los ingredientes de esta receta se pueden recuperar' })
    }

    // Cualquier cambio a una receta (crearla, editar ingredientes, precio,
    // etc.) pide PIN de un encargado -- decision de Alejo (nov-2026): la
    // receta define el costo real y lo que se descuenta de inventario en
    // cada venta, asi que se protege igual que merma o anular una compra.
    if (!pin?.toString().trim()) return res.status(400).json({ error: 'Escribe el PIN del encargado' })
    if (await pinLimitExcedido(req, res)) return
    const encargado = await verificarPin(req.auth.tenantId, pin)
    if (!encargado) return pinIncorrecto(req, res)

    const product = await prisma.product.create({
      data: {
        tenantId: req.auth.tenantId,
        categoryId,
        name: tituloInteligente(name.trim()),
        kind,
        description: description?.trim() || null,
        imageUrl: imageUrl || null,
        recipe: {
          create: {
            price: recipe.price,
            ingredientesRecuperables: Boolean(recipe.ingredientesRecuperables),
            ...(recipe.permiteVentaSinStock !== undefined && {
              permiteVentaSinStock: Boolean(recipe.permiteVentaSinStock),
            }),
            ...(recipe.preparaEnCocina !== undefined && { preparaEnCocina: Boolean(recipe.preparaEnCocina) }),
            items: { create: (recipe.items || []).map(datosIngrediente) },
          },
        },
      },
      include: {
        category: true,
        recipe: { include: { items: { include: { sourceProduct: true, variant: true, insumo: true } } } },
      },
    })
    return res.status(201).json({ ...product, costoReceta: costoDeReceta(product.recipe?.items) })
  }

  if (!Array.isArray(variants)) {
    return res.status(400).json({ error: 'Las presentaciones del producto no son válidas' })
  }
  const stocksIniciales = variants.map((variant) => Number(variant.stock ?? 0))
  if (stocksIniciales.some((stock) => !Number.isSafeInteger(stock) || stock < 0 || stock > 2147483647)) {
    return res.status(400).json({ error: 'El stock inicial debe ser un número entero igual o mayor a cero' })
  }
  const tieneStockInicial = stocksIniciales.some((stock) => stock > 0)
  if (tieneStockInicial && req.auth.role !== 'ADMIN') {
    return res.status(403).json({ error: 'Solo un administrador puede registrar el stock inicial del producto' })
  }

  // Crear cualquier producto pide confirmar con el PIN de un encargado
  // (decision de Alejo) -- la ruta ya exige cajeroEditaCatalogo, esto solo
  // identifica quien lo autorizo, igual que ya pasa al crear una receta.
  if (!pin?.toString().trim()) return res.status(400).json({ error: 'Escribe el PIN del encargado para crear el producto' })
  if (await pinLimitExcedido(req, res)) return
  const encargado = await verificarPin(req.auth.tenantId, pin)
  if (!encargado) return pinIncorrecto(req, res)
  const responsableStockInicialId = tieneStockInicial ? encargado.id : null

  // Si la categoria permite venta por ml, cada presentacion debe declarar su
  // volumen: sin eso el sistema no sabe cuantos shots salen al abrirla.
  if (category.allowsPour) {
    const missing = variants.find((v) => !v.volumeMl)
    if (missing) {
      return res.status(400).json({
        error: `La presentacion "${missing.name}" necesita su volumen en ml para poder vender shots`,
      })
    }
  }

  const product = await prisma.$transaction(async (tx) => {
    const created = await tx.product.create({
      data: {
        tenantId: req.auth.tenantId,
        categoryId,
        name: tituloInteligente(name.trim()),
        kind,
        imageUrl: imageUrl || null,
        variants: {
          create: variants.map((v, i) => ({
            name: v.name,
            price: v.price ?? 0,
            cost: v.cost ?? 0,
            volumeMl: v.volumeMl ?? null,
            stock: stocksIniciales[i],
            stockMinimo: v.stockMinimo ? Number(v.stockMinimo) : null,
            sortOrder: i,
          })),
        },
      },
      include: { variants: true, category: true },
    })
    const movimientos = created.variants
      .filter((variant) => variant.stock > 0)
      .map((variant) => ({
        tenantId: req.auth.tenantId,
        variantId: variant.id,
        type: 'ADJUSTMENT',
        qty: variant.stock,
        note: 'Stock inicial registrado al crear el producto',
        createdById: responsableStockInicialId,
      }))
    if (movimientos.length) await tx.stockMovement.createMany({ data: movimientos })
    return created
  })
  if (tieneStockInicial) avisarTenant(req.auth.tenantId, 'inventario:actualizado', {})
  res.status(201).json(product)
})

catalogRoutes.patch('/products/:id', adminOnly, async (req, res) => {
  const { name, categoryId, description, imageUrl, recipe, pin } = req.body || {}
  const existing = await prisma.product.findFirst({
    where: { id: req.params.id, tenantId: req.auth.tenantId },
    include: { recipe: true },
  })
  if (!existing) return res.status(404).json({ error: 'Producto no encontrado' })

  if (name !== undefined) {
    const nombreNormalizado = tituloInteligente(name.trim())
    if (!nombreNormalizado) return res.status(400).json({ error: 'El producto necesita un nombre' })
    const duplicado = await prisma.product.findFirst({
      where: { tenantId: req.auth.tenantId, deletedAt: null, name: nombreNormalizado, NOT: { id: existing.id } },
    })
    if (duplicado) {
      return res.status(400).json({ error: `Ya existe un producto llamado "${nombreNormalizado}"` })
    }
  }

  // Cualquier cambio a una receta -- ingredientes, precio, o solo el nombre/
  // categoria desde /productos (ver ProductoForm.jsx > "este producto tiene
  // receta") -- pide PIN. Mismo criterio que crearla (ver POST /products).
  if (existing.kind === 'PREPARED') {
    if (!pin?.toString().trim()) return res.status(400).json({ error: 'Escribe el PIN del encargado' })
    if (await pinLimitExcedido(req, res)) return
    const encargado = await verificarPin(req.auth.tenantId, pin)
    if (!encargado) return pinIncorrecto(req, res)
  }

  if (recipe) {
    if (existing.kind !== 'PREPARED') {
      return res.status(400).json({ error: 'Solo una receta tiene ingredientes para editar' })
    }
    // Igual que al crearla (ver POST /products): cambiar si los ingredientes
    // se pueden recuperar al anular es solo del ADMIN real, ni siquiera con
    // cajeroEditaCatalogo delegado.
    if (recipe.ingredientesRecuperables !== undefined && req.auth.role !== 'ADMIN') {
      return res
        .status(403)
        .json({ error: 'Solo un administrador puede definir si los ingredientes de esta receta se pueden recuperar' })
    }
    // recipe.items solo se toca si de verdad viene en el body: la pestaña de
    // "Informacion general" guarda nombre/categoria/precio sin mandar items,
    // y si aqui se reemplazara igual (deleteMany + create []) borraria la
    // composicion completa sin que el usuario lo haya pedido.
    if (recipe.items !== undefined) {
      const error = await validarIngredientes(req.auth.tenantId, recipe.items)
      if (error) return res.status(400).json({ error })

      await prisma.recipeItem.deleteMany({ where: { recipeId: existing.recipe.id } })
      await prisma.recipe.update({
        where: { id: existing.recipe.id },
        data: {
          ...(recipe.price !== undefined && { price: recipe.price }),
          ...(recipe.ingredientesRecuperables !== undefined && {
            ingredientesRecuperables: Boolean(recipe.ingredientesRecuperables),
          }),
          ...(recipe.permiteVentaSinStock !== undefined && {
            permiteVentaSinStock: Boolean(recipe.permiteVentaSinStock),
          }),
          ...(recipe.preparaEnCocina !== undefined && { preparaEnCocina: Boolean(recipe.preparaEnCocina) }),
          items: { create: recipe.items.map(datosIngrediente) },
        },
      })
    } else if (
      recipe.price !== undefined ||
      recipe.ingredientesRecuperables !== undefined ||
      recipe.permiteVentaSinStock !== undefined ||
      recipe.preparaEnCocina !== undefined
    ) {
      await prisma.recipe.update({
        where: { id: existing.recipe.id },
        data: {
          ...(recipe.price !== undefined && { price: recipe.price }),
          ...(recipe.ingredientesRecuperables !== undefined && {
            ingredientesRecuperables: Boolean(recipe.ingredientesRecuperables),
          }),
          ...(recipe.permiteVentaSinStock !== undefined && {
            permiteVentaSinStock: Boolean(recipe.permiteVentaSinStock),
          }),
          ...(recipe.preparaEnCocina !== undefined && { preparaEnCocina: Boolean(recipe.preparaEnCocina) }),
        },
      })
    }
  }

  const product = await prisma.product.update({
    where: { id: existing.id },
    data: {
      ...(name !== undefined && { name: tituloInteligente(name.trim()) }),
      ...(categoryId !== undefined && { categoryId }),
      ...(description !== undefined && { description: description?.trim() || null }),
      ...(imageUrl !== undefined && { imageUrl }),
    },
    include: {
      variants: true,
      category: true,
      recipe: { include: { items: { include: { sourceProduct: true, variant: true, insumo: true } } } },
    },
  })
  res.json({ ...product, ...(product.kind === 'PREPARED' && { costoReceta: costoDeReceta(product.recipe?.items) }) })
})

// Suspender/reactivar es mas sensible que editar nombre o precio: saca el
// producto de todos los pedidos de inmediato. Por eso no entra por el
// adminOnly delegable (cajeroEditaCatalogo) sino que exige el rol ADMIN real
// del token, mas el PIN de un encargado, igual que anular un item o un
// descuento al cerrar.
catalogRoutes.patch('/products/:id/suspend', soloAdminReal, async (req, res) => {
  const { active, pin } = req.body || {}
  if (typeof active !== 'boolean') {
    return res.status(400).json({ error: 'Falta indicar si se suspende o se reactiva' })
  }
  if (!pin?.toString().trim()) return res.status(400).json({ error: 'Escribe el PIN' })

  const existing = await prisma.product.findFirst({
    where: { id: req.params.id, tenantId: req.auth.tenantId },
  })
  if (!existing) return res.status(404).json({ error: 'Producto no encontrado' })

  // Solo se limita aqui, no toda la ruta: producto no encontrado no tiene
  // nada que ver con un PIN mal escrito (ver pinLimiter en middleware/rateLimit.js).
  if (await pinLimitExcedido(req, res)) return
  const encargado = await verificarPin(req.auth.tenantId, pin)
  if (!encargado) return pinIncorrecto(req, res)

  const product = await prisma.product.update({
    where: { id: existing.id },
    data: { active },
    include: {
      variants: true,
      category: true,
      recipe: { include: { items: { include: { sourceProduct: true, variant: true, insumo: true } } } },
    },
  })
  res.json({ ...product, ...(product.kind === 'PREPARED' && { costoReceta: costoDeReceta(product.recipe?.items) }) })
})

// Cuantas facturas (cuentas ya cobradas) tienen al menos una linea de este
// producto. Se pregunta ANTES de eliminar, para que quien elimina sepa el
// alcance. Ojo: eliminar es borrado suave (deletedAt) y cada linea de factura
// guarda su propio nombre y precio congelados, asi que esas facturas se
// siguen viendo e imprimiendo igual -- lo que cambia es que el producto ya
// no existe en el catalogo para relacionarlas.
catalogRoutes.get('/products/:id/facturas-vinculadas', soloAdminReal, async (req, res) => {
  const existing = await prisma.product.findFirst({
    where: { id: req.params.id, tenantId: req.auth.tenantId, deletedAt: null },
    select: { id: true },
  })
  if (!existing) return res.status(404).json({ error: 'Producto no encontrado' })

  const facturas = await prisma.order.count({
    where: { tenantId: req.auth.tenantId, status: 'CLOSED', items: { some: { productId: existing.id, status: 'ACTIVE' } } },
  })
  res.json({ facturas })
})

// Eliminar es mas drastico que suspender: desaparece del todo de /productos,
// no solo de la venta (ver deletedAt en schema.prisma) -- por eso exige
// ademas que la plataforma le haya prendido permiteEliminarProductos a este
// tenant, encima del rol ADMIN real + PIN que ya pide suspender. Nunca es un
// DELETE de verdad (ver comentario en el modelo); solo plataforma puede
// restaurarlo despues (POST /tenants/:id/productos-eliminados/:productId/restaurar
// en platform.js).
//
// Recetas (PREPARED) y productos sellados tienen interruptores separados
// (permiteEliminarRecetas / permiteEliminarProductos): plataforma puede
// habilitar uno sin el otro.
catalogRoutes.delete('/products/:id', soloAdminReal, async (req, res) => {
  const { pin } = req.body || {}
  if (!pin?.toString().trim()) return res.status(400).json({ error: 'Escribe el PIN' })

  const existing = await prisma.product.findFirst({
    where: { id: req.params.id, tenantId: req.auth.tenantId, deletedAt: null },
  })
  if (!existing) return res.status(404).json({ error: 'Producto no encontrado' })

  const esReceta = existing.kind === 'PREPARED'
  const tenant = await prisma.tenant.findUnique({
    where: { id: req.auth.tenantId },
    select: { permiteEliminarProductos: true, permiteEliminarRecetas: true },
  })
  if (esReceta ? !tenant?.permiteEliminarRecetas : !tenant?.permiteEliminarProductos) {
    return res.status(403).json({
      error: `Este bar no tiene habilitado eliminar ${esReceta ? 'recetas' : 'productos'}. Solo puedes suspenderlo.`,
    })
  }

  if (await pinLimitExcedido(req, res)) return
  const encargado = await verificarPin(req.auth.tenantId, pin)
  if (!encargado) return pinIncorrecto(req, res)

  await prisma.product.update({
    where: { id: existing.id },
    data: { deletedAt: new Date(), deletedById: encargado.id, active: false },
  })
  res.status(204).end()
})

// --- Presentaciones --------------------------------------------------------

catalogRoutes.post('/products/:id/variants', adminOnly, async (req, res) => {
  const product = await prisma.product.findFirst({
    where: { id: req.params.id, tenantId: req.auth.tenantId },
    include: { category: true, variants: true },
  })
  if (!product) return res.status(404).json({ error: 'Producto no encontrado' })

  const { name, price, cost, volumeMl, stockMinimo } = req.body || {}
  if (!name?.trim()) return res.status(400).json({ error: 'La presentacion necesita un nombre' })
  if (product.category.allowsPour && !volumeMl) {
    return res.status(400).json({ error: 'Esta presentacion necesita su volumen en ml' })
  }

  const variant = await prisma.variant.create({
    data: {
      productId: product.id,
      name: name.trim(),
      price: price ?? 0,
      cost: cost ?? 0,
      volumeMl: volumeMl ?? null,
      stockMinimo: stockMinimo ? Number(stockMinimo) : null,
      sortOrder: product.variants.length,
    },
  })
  res.status(201).json(variant)
})

catalogRoutes.patch('/variants/:id', adminOnly, async (req, res) => {
  const variant = await prisma.variant.findFirst({
    where: { id: req.params.id, product: { tenantId: req.auth.tenantId } },
  })
  if (!variant) return res.status(404).json({ error: 'Presentacion no encontrada' })

  const { name, price, cost, volumeMl, stockMinimo, active } = req.body || {}
  const updated = await prisma.variant.update({
    where: { id: variant.id },
    data: {
      ...(name !== undefined && { name: name.trim() }),
      ...(price !== undefined && { price }),
      ...(cost !== undefined && { cost }),
      ...(volumeMl !== undefined && { volumeMl }),
      ...(stockMinimo !== undefined && { stockMinimo: stockMinimo ? Number(stockMinimo) : null }),
      ...(active !== undefined && { active: Boolean(active) }),
    },
  })
  res.json(updated)
})

// Borra la presentacion de verdad. Si es ingrediente de algun shot se
// rechaza: borrarla igual dejaria la receta apuntando a nada (SET NULL en la
// base), sellando un shot roto en silencio. El historial de inventario de la
// presentacion (StockMovement) sí se pierde: es la cuenta de borrar de verdad.
catalogRoutes.delete('/variants/:id', adminOnly, async (req, res) => {
  const variant = await prisma.variant.findFirst({
    where: { id: req.params.id, product: { tenantId: req.auth.tenantId } },
  })
  if (!variant) return res.status(404).json({ error: 'Presentacion no encontrada' })

  const enReceta = await prisma.recipeItem.findFirst({ where: { variantId: variant.id } })
  if (enReceta) {
    return res.status(400).json({ error: 'Esta presentacion es ingrediente de un shot. Quitala de esa receta antes de borrarla.' })
  }

  await prisma.variant.delete({ where: { id: variant.id } })
  res.status(204).end()
})
