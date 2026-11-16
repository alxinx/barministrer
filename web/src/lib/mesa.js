// Nombre de una cuenta para mostrar e imprimir: "Mesa 07" o "Mostrador".
// Una venta de mostrador es una cuenta sin mesa (Order.tableId null): alguien
// que compra para llevar sin ocupar una mesa.
// Espejo de MOSTRADOR_MAX_MS del API (api/src/lib/cuentas.js): a los 10
// minutos una venta de mostrador ya no puede seguir en mostrador. Quien
// bloquea de verdad es el servidor (no deja agregar productos).
export const MOSTRADOR_MAX_MS = 10 * 60 * 1000

export function mostradorVencido(order, ahora = Date.now()) {
  return Boolean(order) && !order.tableId && ahora - new Date(order.openedAt).getTime() > MOSTRADOR_MAX_MS
}

export function etiquetaCuenta(order) {
  return order?.table ? `Mesa ${order.table.number}` : 'Mostrador'
}
