import { fraccion, restar, sumar, UNO, CERO, esCero, cargarDivision, calcularEstado } from './division.js'

// --- Division de cuenta: escrituras -------------------------------------------
// Todo pasa dentro de una transaccion interactiva. Cada linea que se toca se
// "bloquea" subiendo su version con un updateMany condicionado: si otro
// celular (o caja) la modifico entre la lectura y la escritura, el update
// afecta 0 filas y la operacion se cancela con 409. Asi dos personas nunca
// pueden quedarse con la misma cerveza al mismo segundo.

export class ErrorDivision extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

const CONGELADA = ['PAID', 'CREDIT']

// En partes iguales la cuenta se reparte sola y exacta: a nadie se le carga
// un producto a mano (ni desde caja ni desde el QR). Validado aqui, no en la
// pantalla.
function exigirPorConsumo(order) {
  if (order.divisionModo === 'IGUALES') {
    throw new ErrorDivision(400, 'La cuenta está en partes iguales: no se le cargan productos a una persona')
  }
}

async function leerLinea(tx, orderId, orderItemId) {
  if (typeof orderItemId !== 'string' || orderItemId.length > 64) throw new ErrorDivision(400, 'Producto no valido')
  const item = await tx.orderItem.findFirst({
    where: { id: orderItemId, orderId, status: 'ACTIVE' },
    include: { shares: { include: { subAccount: { select: { id: true, status: true } } } } },
  })
  if (!item) throw new ErrorDivision(404, 'Ese producto ya no está en la cuenta')
  const vivas = item.shares.filter((sh) => sh.subAccount.status !== 'CANCELLED')
  return {
    item,
    abiertas: vivas.filter((sh) => sh.subAccount.status === 'OPEN'),
    congeladas: vivas.filter((sh) => CONGELADA.includes(sh.subAccount.status)),
  }
}

async function bloquearLinea(tx, item) {
  const { count } = await tx.orderItem.updateMany({
    where: { id: item.id, version: item.version },
    data: { version: { increment: 1 } },
  })
  if (count === 0) throw new ErrorDivision(409, 'Alguien más acaba de cambiar ese producto. Revisa y vuelve a intentar.')
}

// La subcuenta tambien se bloquea: si se esta cobrando en ese instante, el
// cobro la paso a PAID y aqui ya no se deja tocar.
async function bloquearSubcuenta(tx, subAccountId, orderId) {
  const { count } = await tx.subAccount.updateMany({
    where: { id: subAccountId, orderId, status: 'OPEN' },
    data: { version: { increment: 1 } },
  })
  if (count === 0) throw new ErrorDivision(409, 'Esa cuenta ya fue cobrada o ya no existe')
}

// Separa `cantidad` unidades de una linea en una linea nueva (sin dueños),
// para poder darle una cerveza de las 5 a cada uno. Mismo patron que la
// devolucion parcial: la linea original se queda con el resto.
async function separarUnidades(tx, item, cantidad) {
  await tx.orderItem.update({ where: { id: item.id }, data: { qty: item.qty - cantidad } })
  return tx.orderItem.create({
    data: {
      tenantId: item.tenantId,
      orderId: item.orderId,
      variantId: item.variantId,
      productId: item.productId,
      name: item.name,
      variantName: item.variantName,
      price: item.price,
      qty: cantidad,
      status: 'ACTIVE',
      orderedAt: item.orderedAt,
      createdById: item.createdById,
    },
  })
}

const libreDe = (congeladas) =>
  restar(UNO, congeladas.reduce((f, sh) => sumar(f, fraccion(sh.shareNum, sh.shareDen)), CERO))

async function repartirEntre(tx, { tenantId, orderItemId, libre, subAccountIds }) {
  if (!subAccountIds.length || esCero(libre)) return
  const parte = fraccion(libre.n, libre.d * subAccountIds.length)
  await tx.subAccountItem.createMany({
    data: subAccountIds.map((subAccountId) => ({
      tenantId,
      subAccountId,
      orderItemId,
      shareNum: parte.n,
      shareDen: parte.d,
      amount: 0, // el monto real lo calcula calcularEstado; se congela al cobrar
    })),
  })
}

/**
 * Caja asigna `cantidad` unidades de una linea a una o varias subcuentas (a
 * partes iguales entre ellas). subAccountIds vacio = quitarle el dueño.
 * cantidad null = la linea entera.
 */
export async function asignarLinea(tx, { order, orderItemId, subAccountIds, cantidad }) {
  exigirPorConsumo(order)
  const { item, abiertas, congeladas } = await leerLinea(tx, order.id, orderItemId)
  const ids = [...new Set(subAccountIds || [])]
  if (ids.length > 30) throw new ErrorDivision(400, 'Demasiadas personas para un solo producto')
  for (const id of ids) {
    if (typeof id !== 'string' || !order.subAccounts.some((s) => s.id === id && s.status === 'OPEN')) {
      throw new ErrorDivision(400, 'Esa persona ya pagó o no existe en esta cuenta')
    }
  }
  const unidades = cantidad == null ? item.qty : Number(cantidad)
  if (!Number.isInteger(unidades) || unidades < 1 || unidades > item.qty) {
    throw new ErrorDivision(400, `La cantidad debe estar entre 1 y ${item.qty}`)
  }

  await bloquearLinea(tx, item)
  let destino = item
  if (unidades < item.qty) {
    if (congeladas.length) throw new ErrorDivision(400, 'Ese producto ya está pagado en parte: no se puede separar')
    destino = await separarUnidades(tx, item, unidades)
  } else {
    await tx.subAccountItem.deleteMany({ where: { id: { in: abiertas.map((sh) => sh.id) } } })
  }
  for (const id of ids) await bloquearSubcuenta(tx, id, order.id)
  await repartirEntre(tx, {
    tenantId: order.tenantId,
    orderItemId: destino.id,
    libre: destino === item ? libreDe(congeladas) : UNO,
    subAccountIds: ids,
  })
}

/**
 * Partes iguales: lo que no esta pagado se reparte 1/N en N subcuentas
 * nuevas. Las subcuentas abiertas anteriores se anulan (la division se
 * rehace); las pagadas o fiadas no se tocan.
 */
export async function repartirIguales(tx, { order, personas }) {
  const n = Number(personas)
  if (!Number.isInteger(n) || n < 2 || n > 30) throw new ErrorDivision(400, 'Divide entre 2 y 30 personas')

  const abiertas = order.subAccounts.filter((s) => s.status === 'OPEN').map((s) => s.id)
  if (abiertas.length) {
    await tx.subAccountItem.deleteMany({ where: { subAccountId: { in: abiertas } } })
    await tx.subAccount.updateMany({ where: { id: { in: abiertas } }, data: { status: 'CANCELLED' } })
  }
  const pagadas = order.subAccounts.filter((s) => CONGELADA.includes(s.status)).length
  await tx.order.update({ where: { id: order.id }, data: { divisionModo: 'IGUALES' } })
  const nuevas = []
  for (let i = 1; i <= n; i++) {
    nuevas.push(
      await tx.subAccount.create({
        data: { tenantId: order.tenantId, orderId: order.id, label: `Persona ${pagadas + i}`, origin: 'CAJA' },
      })
    )
  }
  for (const item of order.items) {
    const { item: linea, congeladas } = await leerLinea(tx, order.id, item.id)
    await bloquearLinea(tx, linea)
    await repartirEntre(tx, {
      tenantId: order.tenantId,
      orderItemId: linea.id,
      libre: libreDe(congeladas),
      subAccountIds: nuevas.map((s) => s.id),
    })
  }
}

/** Subcuenta abierta del invitado; si no tiene (se rehizo la division), se crea. */
export async function subcuentaDeInvitado(tx, { order, guest }) {
  const existente = await tx.subAccount.findFirst({ where: { orderId: order.id, guestId: guest.id, status: 'OPEN' } })
  if (existente) return existente
  return tx.subAccount.create({
    data: { tenantId: order.tenantId, orderId: order.id, label: guest.apodo, origin: 'QR', guestId: guest.id },
  })
}

/**
 * Invitado del QR reclama un producto:
 *  - 'unidad': se queda con UNA unidad libre (si la linea trae varias, se
 *    separa). Solo si esa unidad no tiene dueño.
 *  - 'compartir': se suma a quienes ya la tienen; lo que no esta pagado se
 *    reparte en partes iguales entre todos.
 */
export async function reclamar(tx, { order, guest, orderItemId, modo }) {
  exigirPorConsumo(order)
  if (modo !== 'unidad' && modo !== 'compartir') throw new ErrorDivision(400, 'Accion no valida')
  const sub = await subcuentaDeInvitado(tx, { order, guest })
  const { item, abiertas, congeladas } = await leerLinea(tx, order.id, orderItemId)
  if (abiertas.some((sh) => sh.subAccountId === sub.id)) throw new ErrorDivision(400, 'Ya tienes este producto')

  await bloquearLinea(tx, item)
  await bloquearSubcuenta(tx, sub.id, order.id)

  if (modo === 'unidad') {
    if (abiertas.length || congeladas.length) throw new ErrorDivision(409, 'Ese producto ya lo tomó alguien. Puedes compartirlo.')
    const destino = item.qty > 1 ? await separarUnidades(tx, item, 1) : item
    await repartirEntre(tx, { tenantId: order.tenantId, orderItemId: destino.id, libre: UNO, subAccountIds: [sub.id] })
    return
  }

  // compartir: solo una unidad suelta (una botella, una picada), no "5 cervezas"
  if (item.qty > 1) throw new ErrorDivision(400, 'Toma una unidad primero; para compartir elige un solo producto')
  if (!abiertas.length) throw new ErrorDivision(400, 'Nadie lo ha tomado todavía: tómalo')
  await tx.subAccountItem.deleteMany({ where: { id: { in: abiertas.map((sh) => sh.id) } } })
  await repartirEntre(tx, {
    tenantId: order.tenantId,
    orderItemId: item.id,
    libre: libreDe(congeladas),
    subAccountIds: [...abiertas.map((sh) => sh.subAccountId), sub.id],
  })
}

/** El invitado suelta SU parte; si quedan otros, lo libre se reparte entre ellos. */
export async function soltar(tx, { order, guest, orderItemId }) {
  exigirPorConsumo(order)
  const sub = await tx.subAccount.findFirst({ where: { orderId: order.id, guestId: guest.id, status: 'OPEN' } })
  if (!sub) throw new ErrorDivision(400, 'No tienes productos por soltar')
  const { item, abiertas, congeladas } = await leerLinea(tx, order.id, orderItemId)
  const propia = abiertas.find((sh) => sh.subAccountId === sub.id)
  if (!propia) throw new ErrorDivision(400, 'Ese producto no es tuyo')

  await bloquearLinea(tx, item)
  await bloquearSubcuenta(tx, sub.id, order.id)
  const otros = abiertas.filter((sh) => sh.id !== propia.id)
  await tx.subAccountItem.deleteMany({ where: { id: { in: abiertas.map((sh) => sh.id) } } })
  await repartirEntre(tx, {
    tenantId: order.tenantId,
    orderItemId: item.id,
    libre: libreDe(congeladas),
    subAccountIds: otros.map((sh) => sh.subAccountId),
  })
}

/** Borra todo lo asignado a una persona (no pagada): vuelve a quedar sin dueño. */
export async function limpiarSubcuenta(tx, { order, subAccountId }) {
  exigirPorConsumo(order)
  await bloquearSubcuenta(tx, subAccountId, order.id)
  const shares = await tx.subAccountItem.findMany({ where: { subAccountId }, select: { orderItemId: true } })
  for (const { orderItemId } of shares) {
    const { item } = await leerLinea(tx, order.id, orderItemId)
    await bloquearLinea(tx, item)
  }
  await tx.subAccountItem.deleteMany({ where: { subAccountId } })
}

/**
 * Cuando ya pagaron todos menos uno, lo que queda sin dueño es de esa
 * persona: se le asigna solo, sin que caja tenga que tocar cada producto.
 * Si ya no queda nadie abierto y sobra algo (llego una ronda tarde), se crea
 * una persona nueva con eso. Caja siempre puede agregar otra persona y
 * repartir distinto.
 */
export async function asignarRestanteAlUltimo(tx, { orderId, tenantId }) {
  const order = await cargarDivision(tx, orderId, tenantId)
  const estado = calcularEstado(order)
  if (estado.completa) return
  const abiertas = order.subAccounts.filter((s) => s.status === 'OPEN')

  // Partes iguales: lo que llegue sin dueño (una ronda tarde) se reparte
  // igual entre los que todavia no han pagado.
  if (order.divisionModo === 'IGUALES' && abiertas.length > 1) {
    for (const item of order.items) {
      const { item: linea, abiertas: suyas, congeladas } = await leerLinea(tx, orderId, item.id)
      const libre = libreDe(congeladas)
      const yaRepartida = suyas.length > 0
      if (esCero(libre) || yaRepartida) continue
      await bloquearLinea(tx, linea)
      await repartirEntre(tx, { tenantId, orderItemId: linea.id, libre, subAccountIds: abiertas.map((s) => s.id) })
    }
    return
  }
  if (!estado.hayPagos || abiertas.length > 1) return

  const ultima =
    abiertas[0] ||
    (await tx.subAccount.create({
      data: { tenantId, orderId, label: `Persona ${order.subAccounts.length + 1}`, origin: 'CAJA' },
    }))
  for (const item of order.items) {
    const { item: linea, abiertas: suyas, congeladas } = await leerLinea(tx, orderId, item.id)
    const libre = libreDe(congeladas)
    if (esCero(libre)) continue
    await bloquearLinea(tx, linea)
    await tx.subAccountItem.deleteMany({ where: { id: { in: suyas.map((sh) => sh.id) } } })
    await repartirEntre(tx, { tenantId, orderItemId: linea.id, libre, subAccountIds: [ultima.id] })
  }
}

/**
 * "Cada quien paga lo suyo" entre N: se crean N personas vacias y caja (o
 * cada uno por el QR) se carga lo suyo. No se asume nada.
 */
export async function crearPersonas(tx, { order, personas }) {
  const n = Number(personas)
  if (!Number.isInteger(n) || n < 1 || n > 30) throw new ErrorDivision(400, 'Entre 1 y 30 personas')
  const abiertas = order.subAccounts.filter((s) => s.status === 'OPEN').map((s) => s.id)
  if (abiertas.length) {
    await tx.subAccountItem.deleteMany({ where: { subAccountId: { in: abiertas } } })
    await tx.subAccount.updateMany({ where: { id: { in: abiertas } }, data: { status: 'CANCELLED' } })
  }
  await tx.order.update({ where: { id: order.id }, data: { divisionModo: 'CONSUMO' } })
  const pagadas = order.subAccounts.filter((s) => CONGELADA.includes(s.status)).length
  for (let i = 1; i <= n; i++) {
    await tx.subAccount.create({
      data: { tenantId: order.tenantId, orderId: order.id, label: `Persona ${pagadas + i}`, origin: 'CAJA' },
    })
  }
}
