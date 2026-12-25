/**
 * Catalogo unico de permisos. ADMIN los tiene todos siempre; para CAJERO y
 * MESERO se resuelven en capas, y gana la mas especifica:
 *   1. valor de fabrica del rol (`fabrica`)
 *   2. lo que el dueno fijo para ese rol en su bar (Tenant.permisosRol)
 *   3. lo que le fijo a esa persona (User.permisos)
 *
 * `padre`: subpermiso, solo cuenta si el padre tambien esta prendido.
 * `columnaVieja`: antes los permisos del cajero eran columnas de Tenant. Se
 * siguen leyendo mientras el dueno no toque ese permiso en la pantalla nueva,
 * para que ningun bar pierda lo que ya tenia configurado.
 *
 * NO estan aqui, a proposito, porque son solo de ADMIN real: configuracion y
 * permisos (un delegado se daria mas acceso a si mismo), merma, importacion,
 * suspender/eliminar productos y el cupo de fiado.
 */
export const PERMISOS = {
  tomaPedidos: { fabrica: { CAJERO: true, MESERO: true } },
  devuelveProductos: { fabrica: { CAJERO: true, MESERO: true } },
  cobra: { fabrica: { CAJERO: true } },
  aplicaDescuentos: { padre: 'cobra', columnaVieja: 'cajeroAplicaDescuentos' },
  apruebaPrePedidos: { fabrica: { CAJERO: true } },
  manejaCaja: { fabrica: { CAJERO: true } },
  gestionaClientes: { fabrica: { CAJERO: true } },
  editaCatalogo: { columnaVieja: 'cajeroEditaCatalogo' },
  gestionaInventario: { columnaVieja: 'cajeroGestionaInventario' },
  pagaCompras: { padre: 'gestionaInventario', columnaVieja: 'cajeroPagaCompras' },
  ajustaStock: { padre: 'gestionaInventario', columnaVieja: 'cajeroAjustaStock' },
  gestionaDistribucion: { columnaVieja: 'cajeroGestionaDistribucion' },
  gestionaUsuarios: { columnaVieja: 'cajeroGestionaUsuarios' },
  veReportes: {},
  gestionaCajasBancos: {},
}

export const ROLES_CONFIGURABLES = ['CAJERO', 'MESERO']
const CLAVES = Object.keys(PERMISOS)

/** Lo que hay que traer de Tenant para poder resolver permisos. */
export const SELECT_PERMISOS_TENANT = {
  permisosRol: true,
  ...Object.fromEntries(
    CLAVES.filter((clave) => PERMISOS[clave].columnaVieja).map((clave) => [PERMISOS[clave].columnaVieja, true])
  ),
}

export function esPermiso(clave) {
  return Object.hasOwn(PERMISOS, clave)
}

function valorDelRol(clave, role, tenant) {
  const { fabrica, columnaVieja } = PERMISOS[clave]
  const fijado = tenant.permisosRol?.[role]?.[clave]
  if (typeof fijado === 'boolean') return fijado
  if (role === 'CAJERO' && columnaVieja) return Boolean(tenant[columnaVieja])
  return Boolean(fabrica?.[role])
}

/** Interruptores del rol tal como se guardan, sin aplicar la regla del padre. */
export function permisosDeRol(role, tenant) {
  return Object.fromEntries(CLAVES.map((clave) => [clave, valorDelRol(clave, role, tenant)]))
}

/** Lo que esta persona puede hacer de verdad. */
export function permisosEfectivos(user, tenant) {
  if (user.role === 'ADMIN') return Object.fromEntries(CLAVES.map((clave) => [clave, true]))
  const prendidos = permisosDeRol(user.role, tenant)
  for (const clave of CLAVES) {
    if (typeof user.permisos?.[clave] === 'boolean') prendidos[clave] = user.permisos[clave]
  }
  return Object.fromEntries(
    CLAVES.map((clave) => {
      const { padre } = PERMISOS[clave]
      return [clave, prendidos[clave] && (!padre || prendidos[padre])]
    })
  )
}

/** true si `otros` no incluye nada que `mios` no tenga. */
export function cubre(mios, otros) {
  return CLAVES.every((clave) => !otros[clave] || mios[clave])
}
