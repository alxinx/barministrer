// Pausa temporal (nov-2026, decision de Alejo): el QR para la mesa y fiar
// una parte quedan apagados mientras se evalua la division desde caja. Lo
// bloquea el servidor, no solo la pantalla. Volver a prender = poner false.
export const QR_Y_FIAR_PAUSADOS = true

import crypto from 'crypto'
import { prisma } from './prisma.js'

// --- Division de cuenta: calculo --------------------------------------------
// Un solo mecanismo: cada linea de la cuenta (OrderItem ACTIVE) se reparte en
// fracciones entre subcuentas (SubAccountItem.shareNum/shareDen). "Partes
// iguales" es cada linea repartida 1/N. Los montos SIEMPRE los calcula el
// servidor, en pesos enteros, y cuadran exacto: el residuo del redondeo va a
// la ultima parte (metodo del mayor residuo), nunca se pierde ni sobra un
// peso.
//
// Las subcuentas pagadas (PAID) o fiadas (CREDIT) tienen sus montos
// congelados en la base: lo que alguien pago y se fue no cambia si despues
// la mesa reparte distinto. Solo las subcuentas OPEN se recalculan.

const gcd = (a, b) => (b === 0 ? Math.abs(a) : gcd(b, a % b))

export function fraccion(n, d) {
  const g = gcd(n, d) || 1
  return { n: n / g, d: d / g }
}
export const sumar = (a, b) => fraccion(a.n * b.d + b.n * a.d, a.d * b.d)
export const restar = (a, b) => fraccion(a.n * b.d - b.n * a.d, a.d * b.d)
export const CERO = { n: 0, d: 1 }
export const UNO = { n: 1, d: 1 }
export const esCero = (f) => f.n === 0
export const mayorQueUno = (f) => f.n > f.d

/** Reparte `total` pesos segun pesos relativos, cuadrando exacto. */
export function repartirPesos(total, pesos) {
  const suma = pesos.reduce((s, p) => s + p, 0)
  if (suma <= 0 || total === 0) return pesos.map(() => 0)
  const exactos = pesos.map((p) => (total * p) / suma)
  const base = exactos.map((x) => Math.floor(x))
  let resto = total - base.reduce((s, b) => s + b, 0)
  const orden = exactos.map((x, i) => [x - Math.floor(x), i]).sort((a, b) => b[0] - a[0] || b[1] - a[1])
  for (let k = 0; resto > 0; k = (k + 1) % orden.length, resto--) base[orden[k][1]]++
  return base
}

export const totalLinea = (item) => Math.round(Number(item.price) * item.qty)
const CONGELADA = new Set(['PAID', 'CREDIT'])

export const INCLUDE_DIVISION = {
  table: { select: { number: true } },
  tenant: { select: { name: true, propinaPorcentaje: true } },
  items: {
    where: { status: 'ACTIVE' },
    // Por nombre despues de la hora: las unidades que se separan de una misma
    // linea ("5 cervezas" -> 1 + 4) quedan juntas en la lista, no saltan.
    orderBy: [{ orderedAt: 'asc' }, { name: 'asc' }, { qty: 'asc' }, { id: 'asc' }],
    include: {
      shares: { include: { subAccount: { select: { id: true, status: true } } } },
      product: { select: { imageUrl: true } },
    },
  },
  subAccounts: {
    where: { status: { not: 'CANCELLED' } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    include: { guest: { select: { id: true, apodo: true, expulsadoAt: true } }, customer: { select: { firstName: true, lastName: true } } },
  },
  splitGuests: { where: { expulsadoAt: null }, orderBy: { joinedAt: 'asc' } },
}

/**
 * Estado completo de la division de una cuenta. Unica fuente de los montos:
 * la vista de caja, la del QR y el cobro leen de aqui.
 */
export function calcularEstado(order) {
  const itemsTotal = order.items.reduce((s, i) => s + totalLinea(i), 0)
  const descuento = Math.round(Number(order.discountAmount) || 0)
  const propina = Math.round(Number(order.tipAmount) || 0)

  const porSubcuenta = new Map(order.subAccounts.map((s) => [s.id, { subtotal: 0, lineas: [] }]))
  const items = order.items.map((item) => {
    const linea = totalLinea(item)
    const shares = item.shares.filter((sh) => sh.subAccount.status !== 'CANCELLED')
    const asignada = shares.reduce((f, sh) => sumar(f, fraccion(sh.shareNum, sh.shareDen)), CERO)
    const congeladas = shares.filter((sh) => CONGELADA.has(sh.subAccount.status))
    const abiertas = shares.filter((sh) => !CONGELADA.has(sh.subAccount.status))

    // Plata de la linea que ya tiene dueño: la congelada se respeta tal cual;
    // lo demas se reparte entre las abiertas segun su fraccion.
    const montoAsignado = Math.round((linea * asignada.n) / asignada.d)
    const montoCongelado = congeladas.reduce((s, sh) => s + Math.round(Number(sh.amount)), 0)
    const montosAbiertos = repartirPesos(
      Math.max(0, montoAsignado - montoCongelado),
      abiertas.map((sh) => sh.shareNum / sh.shareDen)
    )
    const montos = new Map([
      ...congeladas.map((sh) => [sh.id, Math.round(Number(sh.amount))]),
      ...abiertas.map((sh, i) => [sh.id, montosAbiertos[i]]),
    ])
    for (const sh of shares) {
      const sub = porSubcuenta.get(sh.subAccountId)
      if (!sub) continue
      sub.subtotal += montos.get(sh.id)
      sub.lineas.push({ orderItemId: item.id, shareId: sh.id, num: sh.shareNum, den: sh.shareDen, monto: montos.get(sh.id) })
    }
    const libre = restar(UNO, asignada)
    return {
      id: item.id,
      nombre: item.name,
      presentacion: item.variantName,
      imagen: item.product?.imageUrl ?? null,
      cantidad: item.qty,
      precio: Math.round(Number(item.price)),
      total: linea,
      version: item.version,
      libre,
      montoLibre: linea - montoAsignado,
      congelada: congeladas.length > 0,
      shares: shares.map((sh) => ({
        subAccountId: sh.subAccountId,
        num: sh.shareNum,
        den: sh.shareDen,
        monto: montos.get(sh.id),
        congelada: CONGELADA.has(sh.subAccount.status),
      })),
    }
  })

  const subcuentas = order.subAccounts.map((s) => {
    const { subtotal, lineas } = porSubcuenta.get(s.id)
    const congelada = CONGELADA.has(s.status)
    const descuentoParte = congelada
      ? Math.round(Number(s.discountShare) || 0)
      : itemsTotal > 0
        ? Math.round((descuento * subtotal) / itemsTotal)
        : 0
    const propinaParte = congelada
      ? Math.round(Number(s.tipShare) || 0)
      : itemsTotal > 0
        ? Math.round((propina * subtotal) / itemsTotal)
        : 0
    const sub = congelada ? Math.round(Number(s.subtotal) || 0) : subtotal
    return {
      id: s.id,
      label: s.label,
      origin: s.origin,
      status: s.status,
      guestId: s.guestId,
      invoiceNumber: s.invoiceNumber,
      cliente: s.customer ? [s.customer.firstName, s.customer.lastName].filter(Boolean).join(' ') : null,
      subtotal: sub,
      descuento: descuentoParte,
      propina: propinaParte,
      total: sub - descuentoParte + propinaParte,
      lineas,
    }
  })

  const pendiente = items.reduce((s, i) => s + i.montoLibre, 0)
  return {
    orderId: order.id,
    itemsTotal,
    descuento,
    propina,
    total: itemsTotal - descuento + propina,
    pendiente,
    // Completa = no queda ni un peso sin dueño. Hasta entonces la cuenta no
    // se puede cerrar (items huerfanos, incluidos los que llegaron tarde).
    completa: items.every((i) => esCero(i.libre)),
    hayPagos: subcuentas.some((s) => CONGELADA.has(s.status)),
    facturaPorPersona: order.facturaPorPersona,
    items,
    subcuentas,
  }
}

export async function cargarDivision(db, orderId, tenantId) {
  return db.order.findFirst({ where: { id: orderId, tenantId }, include: INCLUDE_DIVISION })
}

// --- Token del QR -------------------------------------------------------------
// 256 bits aleatorios; en la base solo vive su SHA-256. El token crudo solo
// existe en el QR/enlace: si se filtra la base, ningun QR vivo sirve.
export const VIGENCIA_QR_MS = 6 * 60 * 60 * 1000

export function hashSecreto(valor) {
  return crypto.createHash('sha256').update(String(valor)).digest('hex')
}
export function nuevoSecreto() {
  return crypto.randomBytes(32).toString('base64url')
}
// Forma valida de un token/llave antes de tocar la base: base64url de 43.
export const FORMA_SECRETO = /^[A-Za-z0-9_-]{43}$/

/** Apodo seguro: sin caracteres de control ni < >, espacios colapsados, 1-20. */
export function limpiarApodo(texto) {
  const limpio = String(texto ?? '')
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f-\u009f<>"'`\\]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 20)
  return limpio.length ? limpio : null
}

/**
 * Valida un token de QR y devuelve la cuenta, o un motivo de rechazo. Es la
 * UNICA puerta de la vista publica (REST y socket): token mal formado, que no
 * existe, vencido, cuenta cerrada, turno cerrado, bar inactivo o sin el
 * modulo -> rechazado. El celular nunca decide nada de esto.
 */
export async function resolverTokenSplit(token) {
  if (typeof token !== 'string' || !FORMA_SECRETO.test(token)) return { error: 'invalido' }
  const order = await prisma.order.findUnique({
    where: { splitTokenHash: hashSecreto(token) },
    select: {
      id: true,
      tenantId: true,
      status: true,
      splitTokenExpiresAt: true,
      shift: { select: { status: true } },
      tenant: { select: { active: true, moduloDivisionCuenta: true } },
    },
  })
  if (!order) return { error: 'invalido' }
  if (
    order.status !== 'OPEN' ||
    !order.splitTokenExpiresAt ||
    order.splitTokenExpiresAt.getTime() < Date.now() ||
    order.shift?.status !== 'OPEN' ||
    !order.tenant.active ||
    !order.tenant.moduloDivisionCuenta
  ) {
    return { error: 'terminado' }
  }
  return { order }
}

/** Invitado dueño de la llave, solo si sigue vigente en ESA cuenta. */
export async function resolverInvitado(orderId, clave) {
  if (typeof clave !== 'string' || !FORMA_SECRETO.test(clave)) return null
  return prisma.splitGuest.findFirst({
    where: { keyHash: hashSecreto(clave), orderId, expulsadoAt: null },
  })
}

// Copia cifrada del token (ver Order.splitTokenCifrado). La llave sale del
// secreto del servidor: sin el .env, lo que hay en la base no sirve.
const LLAVE_QR = crypto.createHash('sha256').update(`split-qr:${process.env.JWT_SECRET || ''}`).digest()

export function cifrarToken(token) {
  const iv = crypto.randomBytes(12)
  const cifrador = crypto.createCipheriv('aes-256-gcm', LLAVE_QR, iv)
  const datos = Buffer.concat([cifrador.update(token, 'utf8'), cifrador.final()])
  return [iv, cifrador.getAuthTag(), datos].map((b) => b.toString('base64url')).join('.')
}

export function descifrarToken(cifrado) {
  try {
    const [iv, tag, datos] = String(cifrado).split('.').map((p) => Buffer.from(p, 'base64url'))
    const descifrador = crypto.createDecipheriv('aes-256-gcm', LLAVE_QR, iv)
    descifrador.setAuthTag(tag)
    return Buffer.concat([descifrador.update(datos), descifrador.final()]).toString('utf8')
  } catch {
    return null
  }
}
