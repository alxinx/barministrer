// Cartera de fiados: cuanto debe cada cliente, desde cuando y por que.
//
// Los abonos no dicen a que consumo se aplican, asi que se aplican en orden
// (FIFO): el abono paga primero el consumo fiado mas viejo. Lo que queda sin
// cubrir son los consumos pendientes, y la mora se cuenta desde el mas viejo
// de ellos -- no desde el ultimo abono: un cliente que abona $1.000 cada
// semana sobre una deuda de hace dos meses sigue en mora.
export const DIAS_MORA = 15

const DIA_MS = 86400000

// Lo que hay que traer de cada cliente para poder calcular esto.
export const INCLUDE_CARTERA = {
  charges: {
    select: {
      id: true,
      amount: true,
      description: true,
      createdAt: true,
      order: {
        select: { items: { where: { status: 'ACTIVE' }, select: { name: true, variantName: true, qty: true } } },
      },
    },
  },
  payments: { select: { amount: true, createdAt: true } },
}

function concepto(cargo) {
  const items = cargo.order?.items || []
  const fecha = new Date(cargo.createdAt).toLocaleDateString('es-CO', {
    day: 'numeric',
    month: 'short',
    timeZone: 'America/Bogota',
  })
  if (items.length === 0) return `${cargo.description} (${fecha})`
  const detalle = items.map((i) => `${i.qty} × ${i.name}${i.variantName ? ` ${i.variantName}` : ''}`).join(', ')
  return `${detalle} (${fecha})`
}

// Orden FIFO de los cargos. El id desempata dos cargos del mismo instante
// para que el reparto salga siempre igual entre consultas.
function ordenarCargos(charges) {
  return [...charges].sort(
    (a, b) => new Date(a.createdAt) - new Date(b.createdAt) || String(a.id).localeCompare(String(b.id))
  )
}

// Cuanto le falta por pagar a cada cargo, repartiendo el total abonado del
// cliente del mas viejo al mas nuevo. Map chargeId -> restante (0 = pagado).
// Es la misma regla que usa la cartera: una sola forma de decir "que se debe".
export function restantePorCargo(charges, payments) {
  let abonado = payments.reduce((s, p) => s + Number(p.amount), 0)
  const restante = new Map()
  for (const c of ordenarCargos(charges)) {
    const monto = Number(c.amount)
    const cubierto = Math.min(abonado, monto)
    abonado -= cubierto
    restante.set(c.id, monto - cubierto)
  }
  return restante
}

export function estadoCartera(customer, ahora = Date.now()) {
  const cargos = ordenarCargos(customer.charges)
  const totalCargos = cargos.reduce((s, c) => s + Number(c.amount), 0)
  const totalPagos = customer.payments.reduce((s, p) => s + Number(p.amount), 0)

  const restantes = restantePorCargo(cargos, customer.payments)
  const pendientes = cargos
    .filter((c) => restantes.get(c.id) > 0)
    .map((c) => ({ fecha: c.createdAt, restante: restantes.get(c.id), concepto: concepto(c) }))

  const balance = totalCargos - totalPagos
  const masViejo = balance > 0 ? pendientes[0]?.fecha : null
  const diasMora = masViejo ? Math.floor((ahora - new Date(masViejo).getTime()) / DIA_MS) : 0
  return {
    balance,
    diasMora,
    enMora: balance > 0 && diasMora > DIAS_MORA,
    conceptosPendientes: balance > 0 ? pendientes.map((p) => p.concepto) : [],
  }
}
