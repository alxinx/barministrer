// Nombre de una cuenta para mostrar e imprimir: "Mesa 07" o "Mostrador".
// Una venta de mostrador es una cuenta sin mesa (Order.tableId null): alguien
// que compra para llevar sin ocupar una mesa.
export function etiquetaCuenta(order) {
  return order?.table ? `Mesa ${order.table.number}` : 'Mostrador'
}
