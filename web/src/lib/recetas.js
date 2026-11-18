// Disponibilidad de una receta con ingredientes que tienen stock propio
// (presentacion por unidad, ej. pan de molde, o insumo, ej. cebolla/queso):
// cuantas veces se puede armar con el stock actual, limitado por el
// ingrediente que se acabe primero. Null si la receta no tiene ningun
// ingrediente con stock (solo ml, o ninguno todavia) -- ahi no hay nada que
// contar, a diferencia de ml (que ademas ni tiene stock propio: ver
// CLAUDE.md, OpenContainer no existe todavia).
export function unidadesDisponibles(recipeItems) {
  const conStock = (recipeItems || []).filter((i) => (i.variantId || i.insumoId) && i.qty)
  if (!conStock.length) return null
  return Math.min(
    ...conStock.map((i) => Math.floor((Number(i.variantId ? i.variant?.stock : i.insumo?.stock) || 0) / i.qty))
  )
}

// Espejo de esCantidadEnMedios (api/src/lib/unidades.js): un insumo va en
// unidades o medias unidades (0.5, 1, 2.5), nunca 0.3. Quien valida de verdad
// es el servidor; esto solo avisa antes de enviar.
export function esCantidadEnMedios(valor) {
  const n = Number(valor)
  return Number.isFinite(n) && Number.isInteger(n * 2)
}

// Un ingrediente con stock propio esta en su minimo (o por debajo): la
// receta se va a quedar sin poder armarse pronto. Sin minimo configurado no
// avisa nada.
export function recetaEnStockMinimo(recipeItems) {
  return (recipeItems || []).some((i) => {
    const fuente = i.variantId ? i.variant : i.insumoId ? i.insumo : null
    if (!fuente || fuente.stockMinimo == null) return false
    return Number(fuente.stock) <= Number(fuente.stockMinimo)
  })
}
