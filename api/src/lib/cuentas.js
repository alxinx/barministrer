import { prisma } from './prisma.js'
import { terminarSplit } from './realtime.js'

// Piezas del cierre de una cuenta que comparten el cobro normal
// (routes/orders.js) y el cobro por subcuentas (routes/division.js): una sola
// version de cada regla.

// Nombre de la cuenta para textos (movimientos, fiados, conceptos): "mesa 07"
// o "mostrador" si es una venta sin mesa (Order.tableId null).
export function etiquetaCuenta(order) {
  return order.table ? `mesa ${order.table.number}` : 'mostrador'
}

// Una venta de mostrador es express (un pan, una gaseosa para llevar): a los
// 10 minutos de abierta ya no puede seguir en mostrador. Desde ahi el API no
// le deja agregar mas productos y la pantalla obliga a cobrarla, vaciarla o
// pasarla a una mesa. Decision de Alejo (nov-2026).
export const MOSTRADOR_MAX_MS = 10 * 60 * 1000

export function mostradorVencido(order, ahora = Date.now()) {
  return !order.tableId && ahora - new Date(order.openedAt).getTime() > MOSTRADOR_MAX_MS
}

// Al cerrar: la mesa queda libre y sus fusiones temporales se sueltan (la
// fusion dura lo que dura la cuenta, nunca mas). Mostrador no tiene mesa.
export async function liberarMesa(tx, tableId) {
  if (!tableId) return
  await tx.barTable.update({ where: { id: tableId }, data: { status: 'AVAILABLE' } })
  await tx.barTable.updateMany({ where: { groupId: tableId }, data: { groupId: null, status: 'AVAILABLE' } })
}

// El descuento se reparte segun la utilidad de cada linea (precio - costo):
// el producto que mas margen deja absorbe mas. Negativa cuenta como 0 (una
// linea ya vendida a perdida no "gana" descuento encima).
export async function repartirDescuentoPorUtilidad(tx, itemsActivos, discountAmount, costos) {
  const utilidades = itemsActivos.map((i) => ({
    id: i.id,
    utilidad: Math.max(0, Number(i.price) * i.qty - (costos.porItem.get(i.id) || 0)),
  }))
  const totalUtilidad = utilidades.reduce((s, u) => s + u.utilidad, 0)
  for (const u of utilidades) {
    const parte = totalUtilidad > 0 ? discountAmount * (u.utilidad / totalUtilidad) : 0
    await tx.orderItem.update({ where: { id: u.id }, data: { discountAmount: parte } })
  }
}

// El turno en que se abrio la cuenta puede ya estar cerrado (se dejo pasar al
// siguiente). Entonces se liquida contra el turno abierto ahora: es el que va
// a tener esa plata en el cajon para su cuadre. null = no hay turno abierto.
export async function turnoParaCobrar(tenantId, shiftId) {
  if (!shiftId) return null
  const deApertura = await prisma.shift.findUnique({ where: { id: shiftId } })
  if (deApertura?.status !== 'CLOSED') return shiftId
  const abierto = await prisma.shift.findFirst({ where: { tenantId, status: 'OPEN' } })
  return abierto?.id ?? null
}

/**
 * Mata el QR de division de una cuenta (cerrada, vaciada, trasladada,
 * regenerada o turno cerrado) y desconecta los celulares. Se llama DESPUES de
 * confirmar la transaccion: si la transaccion falla, el QR sigue vivo.
 */
export async function revocarQr(orderId) {
  await prisma.order.updateMany({
    where: { id: orderId, splitTokenHash: { not: null } },
    data: { splitTokenHash: null, splitTokenExpiresAt: null, splitTokenCifrado: null },
  })
  terminarSplit(orderId)
}
