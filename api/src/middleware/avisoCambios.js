import { avisarTenant } from '../lib/realtime.js'

// REGLA: todo lo que mueva mercancia o plata se muestra tomado del servidor,
// nunca de un dato guardado. Dos piezas:
//
// 1. Cache-Control: no-store en toda respuesta del API, para que ni el
//    navegador ni un proxy/CDN en el medio guarden una respuesta con stock,
//    ventas o saldos (el frontend ademas pide con cache: 'no-store').
//
// 2. Despues de CUALQUIER escritura exitosa de un bar (POST/PATCH/PUT/DELETE
//    con 2xx), se avisa por socket a ese tenant que area cambio: 'orders',
//    'shifts', 'inventory', 'compras', 'customers', 'cajas-bancos'... (el
//    primer tramo de la ruta). Cada pantalla abierta decide si le importa y
//    vuelve a pedir sus datos (ver web/src/hooks/useRecargaEnVivo.js). Va
//    aqui, en un solo punto, y no ruta por ruta, porque una ruta nueva que se
//    olvide de avisar deja una pantalla mostrando un numero viejo sin que
//    nadie lo note -- eso fue lo que paso con una devolucion que no aparecia
//    en el resumen del turno.
const METODOS_ESCRITURA = new Set(['POST', 'PATCH', 'PUT', 'DELETE'])

export function avisoCambios(req, res, next) {
  res.set('Cache-Control', 'no-store')
  if (METODOS_ESCRITURA.has(req.method)) {
    const area = req.path.split('/')[1] || ''
    res.on('finish', () => {
      const tenantId = req.auth?.tenantId
      if (!tenantId || res.statusCode >= 400) return
      avisarTenant(tenantId, 'datos:actualizados', { area })
    })
  }
  next()
}
