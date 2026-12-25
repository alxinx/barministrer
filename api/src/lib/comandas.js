// Cuanto tiempo entre un producto y el siguiente para tratarlos como dos
// pedidos distintos. Corto separaria una sola ronda que el cajero registra de
// a poco; largo le juntaria a la cocina lo de ahora con lo de hace rato.
export const MINUTOS_ENTRE_PEDIDOS = 10

/**
 * Lineas que van en la proxima comanda: el pedido mas viejo que falta por
 * imprimir. Se corta en el primer salto de mas de MINUTOS_ENTRE_PEDIDOS entre
 * una linea y la siguiente. `items` llega ordenado por orderedAt.
 */
export function primerPedido(items) {
  const corte = items.findIndex(
    (it, i) => i > 0 && new Date(it.orderedAt) - new Date(items[i - 1].orderedAt) > MINUTOS_ENTRE_PEDIDOS * 60_000
  )
  return corte === -1 ? items : items.slice(0, corte)
}
