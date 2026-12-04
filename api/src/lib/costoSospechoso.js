import { prisma } from './prisma.js'
import { costoDeReceta } from './costos.js'
import { factorConversion, sinConversionFija } from './unidades.js'

// Alerta de costo sospechoso (nov-2026). Nacio de la Piña de Bohemia: quedo
// "se compra por gramo a $9.300" cuando era por kilo, y la Soda de Piña
// ($12.000) paso a costar $561.298 en ingredientes. Nadie lo noto porque el
// aviso de "receta a perdida" solo vivia en el editor de esa receta, y el
// error se cometio en otra pantalla (insumo / compra).
//
// No usa un umbral fijo por unidad ("mas de $200/g"): la vainilla cuesta
// eso de verdad, y en unidades cualquier numero es plausible. Compara contra
// lo unico que si es universal: el precio al que se vende lo que lo usa. Si
// el nuevo costo hace que una receta (o la propia presentacion) cueste mas
// de lo que se cobra, casi siempre es un error de unidad o de precio.
// Es un aviso con confirmacion, nunca un bloqueo: igual que el stock.
//
// `insumos`: Map insumoId -> costo nuevo por unidadInventario.
// `variants`: Map variantId -> costo nuevo por unidad.
// Devuelve solo lo que el cambio deja a perdida Y empeora: si una receta ya
// estaba a perdida y el cambio la abarata, no se le molesta al operador.
export async function productosAPerdida(tenantId, { insumos = new Map(), variants = new Map() }) {
  if (insumos.size === 0 && variants.size === 0) return []
  const variantIds = [...variants.keys()]

  const variantesNuevas = variantIds.length
    ? await prisma.variant.findMany({
        where: { id: { in: variantIds }, active: true, product: { tenantId, deletedAt: null, active: true } },
        include: { product: { select: { id: true, name: true } } },
      })
    : []
  const productIdsDeVariantes = [...new Set(variantesNuevas.map((v) => v.productId))]

  const resultado = []

  // La presentacion misma se vende: una cerveza cargada a $90.000 por
  // unidad (precio de la canasta) ya sale a perdida sin pasar por receta.
  for (const v of variantesNuevas) {
    const nuevo = variants.get(v.id)
    if (nuevo > Number(v.price) && nuevo > Number(v.cost)) {
      resultado.push({
        nombre: `${v.product.name} · ${v.name}`,
        precio: Number(v.price),
        costoAntes: Number(v.cost),
        costoDespues: nuevo,
      })
    }
  }

  const recetas = await prisma.recipe.findMany({
    where: {
      product: { tenantId, deletedAt: null, active: true },
      items: {
        some: {
          OR: [
            ...(insumos.size ? [{ insumoId: { in: [...insumos.keys()] } }] : []),
            ...(variantIds.length ? [{ variantId: { in: variantIds } }] : []),
            ...(productIdsDeVariantes.length ? [{ sourceProductId: { in: productIdsDeVariantes } }] : []),
          ],
        },
      },
    },
    include: {
      product: { select: { name: true } },
      items: { include: { insumo: true, variant: true, sourceProduct: { include: { variants: true } } } },
    },
  })

  const conCosto = (v) => (v && variants.has(v.id) ? { ...v, cost: variants.get(v.id) } : v)
  for (const r of recetas) {
    const costoAntes = costoDeReceta(r.items)
    const simulados = r.items.map((ing) => ({
      ...ing,
      insumo:
        ing.insumo && insumos.has(ing.insumo.id)
          ? { ...ing.insumo, costoUnidadInventario: insumos.get(ing.insumo.id) }
          : ing.insumo,
      variant: conCosto(ing.variant),
      sourceProduct: ing.sourceProduct && { ...ing.sourceProduct, variants: ing.sourceProduct.variants.map(conCosto) },
    }))
    const costoDespues = costoDeReceta(simulados)
    const precio = Number(r.price)
    if (costoDespues > precio && costoDespues > costoAntes + 0.5) {
      resultado.push({ nombre: r.product.name, precio, costoAntes, costoDespues })
    }
  }

  return resultado.sort((a, b) => b.costoDespues - b.precio - (a.costoDespues - a.precio))
}

// Costo por unidadInventario que implica UNA linea de compra de insumo, como
// si todo el insumo pasara a costar eso. Es el peor caso a proposito: el
// ponderado real (recalcularCostoPonderadoInsumo) lo diluye con los lotes
// que ya hay, y "1 gramo a $9.300" tiene que saltar aunque haya existencia
// vieja bien costeada que lo esconda. Mismo criterio de conversion que
// cantidadConvertida: el peso real declarado si lo hay, si no el promedio.
export function costoUnidadDeLinea(item, insumo) {
  const cantidad = Number(item.cantidad)
  const precio = Number(item.precioUnitario)
  if (!(cantidad > 0) || !(precio > 0)) return null
  let factor
  if (sinConversionFija(insumo.unidadCompra, insumo.unidadInventario)) {
    const real = Number(item.cantidadInventarioReal)
    factor = real > 0 ? real / cantidad : Number(insumo.cantidadPromedioPorUnidad) || null
  } else {
    factor = factorConversion(insumo.unidadCompra, insumo.unidadInventario)
  }
  return factor ? precio / factor : null
}

// Segundo criterio del mismo aviso (dic-2026): cuanto mueve el cambio el
// valor TOTAL del inventario del bar. El de recetas a perdida no alcanza:
// la Piña de Bohemia infló el inventario de ~$2M a ~$7,4M, y un insumo que
// todavia no esta en ninguna receta no lo dispara nunca. Tampoco sirve un
// umbral por insumo (x3 en un insumo de $5.000 es ruido); lo que el dueño
// ve y le duele es el total. Mira en las dos direcciones: un costo dividido
// por 1000 esconde plata igual que uno multiplicado la inventa.
const UMBRAL_CAMBIO_INVENTARIO = 0.2 // 20% del valor total del inventario

// Mismo calculo que el "Valor del inventario" de AgregarInventario.jsx:
// stock (sin negativos) x costo, productos e insumos.
async function valorInventario(tenantId) {
  const [insumos, variantes] = await Promise.all([
    prisma.insumo.findMany({
      where: { tenantId, deletedAt: null },
      select: { stock: true, costoUnidadInventario: true },
    }),
    prisma.variant.findMany({
      where: { product: { tenantId, deletedAt: null } },
      select: { stock: true, cost: true },
    }),
  ])
  return (
    insumos.reduce((s, i) => s + Math.max(0, Number(i.stock)) * Number(i.costoUnidadInventario || 0), 0) +
    variantes.reduce((s, v) => s + Math.max(0, v.stock) * Number(v.cost || 0), 0)
  )
}

// Devuelve { antes, despues } si el nuevo costo de un insumo mueve el valor
// del inventario al menos UMBRAL_CAMBIO_INVENTARIO, o null. Un bar con
// inventario en $0 (recien montado, nada costeado) no avisa: poner el
// primer costo no es sospechoso, es configurar.
export async function cambioValorInventario(tenantId, { stock, costoAntes, costoDespues }) {
  const delta = Math.max(0, Number(stock)) * (Number(costoDespues) - Number(costoAntes))
  if (delta === 0) return null
  const antes = await valorInventario(tenantId)
  if (antes <= 0 || Math.abs(delta) < antes * UMBRAL_CAMBIO_INVENTARIO) return null
  return { antes, despues: antes + delta }
}

// Respuesta comun para insumos y compras: el cliente muestra la lista y, si
// el operador confirma, reenvia con confirmarCostos: true (mismo patron que
// EXCEDE_SALDO en cajasBancos.js). `inventario` es opcional: { antes, despues }.
export function responderCostoSospechoso(res, productos, inventario = null) {
  return res.status(409).json({ error: 'COSTO_SOSPECHOSO', productos, inventario })
}
