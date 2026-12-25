import { prisma } from './prisma.js'
import { rangoEntreFechas, turnoEnRango } from './fechas.js'

export async function buscarTurnosDelRango(tenantId, desdeStr, hastaStr, timezone) {
  const { desde, hasta } = rangoEntreFechas(desdeStr, hastaStr)
  const candidatos = await prisma.shift.findMany({
    where: { tenantId, openedAt: { gte: desde, lte: hasta } },
    select: {
      id: true,
      status: true,
      sales: true,
      openedAt: true,
      closedAt: true,
      openedBy: { select: { name: true } },
      closedBy: { select: { name: true } },
    },
    orderBy: [{ openedAt: 'asc' }, { id: 'asc' }],
  })
  return candidatos.filter((shift) => turnoEnRango(shift, desdeStr, hastaStr, timezone))
}
