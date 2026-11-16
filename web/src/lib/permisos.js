// Espejo de tieneSubpermiso (api/src/middleware/permissions.js): el cajero
// tiene un subpermiso solo si el dueno prendio el permiso padre Y el hijo.
// Solo decide que botones se muestran; quien bloquea de verdad es el API.
export function tieneSubpermiso(session, padre, hijo) {
  const rol = session?.user?.role
  if (rol === 'ADMIN') return true
  if (rol !== 'CAJERO') return false
  return Boolean(session?.tenant?.[padre] && session?.tenant?.[hijo])
}

export function puedePagarCompras(session) {
  return tieneSubpermiso(session, 'cajeroGestionaInventario', 'cajeroPagaCompras')
}

export function puedeAjustarStock(session) {
  return tieneSubpermiso(session, 'cajeroGestionaInventario', 'cajeroAjustaStock')
}
