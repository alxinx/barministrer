// Los permisos llegan ya resueltos en la sesion (rol + ajustes de la persona,
// ver api/src/lib/permisos.js). Solo deciden que se muestra; quien bloquea de
// verdad es el API.
export function puede(session, permiso) {
  return Boolean(session?.user?.permisos?.[permiso])
}

/**
 * Lo que se ve en /configuracion/permisos. Las claves y que permiso depende de
 * cual los define el API; aqui van los textos y el orden.
 */
export const GRUPOS_PERMISOS = [
  {
    titulo: 'Venta',
    permisos: [
      {
        key: 'tomaPedidos',
        titulo: 'Tomar pedidos',
        descripcion: 'Abrir la cuenta de una mesa y agregarle productos.',
      },
      {
        key: 'devuelveProductos',
        titulo: 'Devolver productos',
        descripcion: 'Quitar algo ya enviado. Pasado un minuto pide motivo y su PIN, y queda en el historial.',
      },
      {
        key: 'cobra',
        titulo: 'Cobrar cuentas',
        descripcion: 'Cerrar cuentas, dividirlas y hacer ventas de mostrador. Sigue pidiendo el PIN de un encargado.',
        subpermisos: [
          {
            key: 'aplicaDescuentos',
            titulo: 'Aplicar descuentos',
            descripcion: 'Editar el valor a cobrar. Nunca deja cerrar una cuenta a pérdida.',
          },
        ],
      },
      {
        key: 'apruebaPrePedidos',
        titulo: 'Aprobar pre-pedidos',
        descripcion: 'Ver los pre-pedidos que esperan y enviarlos a la barra.',
      },
    ],
  },
  {
    titulo: 'Módulos',
    permisos: [
      {
        key: 'manejaCaja',
        titulo: 'Caja y turnos',
        descripcion: 'Abrir y cerrar turno, registrar egresos y ver turnos anteriores.',
      },
      {
        key: 'gestionaClientes',
        titulo: 'Clientes y fiados',
        descripcion: 'Ver clientes, registrar fiados y recibir abonos. El cupo de crédito sigue siendo solo tuyo.',
      },
      {
        key: 'gestionaDistribucion',
        titulo: 'Distribución',
        descripcion: 'Editar el plano: crear, mover o redimensionar mesas y zonas.',
      },
      {
        key: 'editaCatalogo',
        titulo: 'Catálogo',
        descripcion: 'Categorías, productos, presentaciones y precios.',
      },
      {
        key: 'gestionaInventario',
        titulo: 'Inventario y compras',
        descripcion: 'Insumos, recetas, proveedores y compras: cargarlas y recibir la mercancía a crédito.',
        subpermisos: [
          {
            key: 'pagaCompras',
            titulo: 'Pagar y anular compras',
            descripcion: 'Registrar pagos a proveedores y anular compras ya recibidas. Puede sacar plata de la caja.',
          },
          {
            key: 'ajustaStock',
            titulo: 'Ajustar el stock',
            descripcion: 'Corregir el conteo físico. Queda en el historial con su nombre. La merma sigue siendo solo tuya.',
          },
        ],
      },
      {
        key: 'veReportes',
        titulo: 'Reportes',
        descripcion: 'Ver ventas, costos y utilidad del negocio.',
      },
      {
        key: 'gestionaCajasBancos',
        titulo: 'Cajas y bancos',
        descripcion: 'Ver los saldos y registrar movimientos y traslados entre cuentas.',
        modulo: 'moduloCajasBancos',
      },
      {
        key: 'gestionaUsuarios',
        titulo: 'Usuarios',
        descripcion:
          'Crear, editar y desactivar usuarios. Nunca puede tocar a un administrador ni una cuenta con más permisos que la suya.',
      },
    ],
  },
]
