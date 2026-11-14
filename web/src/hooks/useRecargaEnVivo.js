import { useEffect, useRef } from 'react'
import { getSocket } from '../lib/socket'

// REGLA: todo lo que muestre movimiento de mercancia o de plata (stock,
// ventas, caja, fiados, compras, pagos) se toma del servidor, nunca de un
// dato guardado. api() ya pide con cache: 'no-store' y el API responde
// no-store; este hook cubre lo otro: que una pantalla que ya esta abierta no
// se quede mostrando un numero viejo. Vuelve a pedir:
//   - cuando el servidor avisa que hubo una escritura en una de `areas`
//     (evento 'datos:actualizados', ver api/src/middleware/avisoCambios.js:
//     lo emite el servidor tras CUALQUIER escritura, asi ninguna ruta se
//     queda sin avisar),
//   - cuando llega uno de los `eventos` con nombre propio,
//   - cuando el socket reconecta (pudo perder avisos mientras estaba caido),
//   - cuando la pestaña vuelve a estar visible (equipo suspendido, otra app).
// La carga inicial al montar la sigue haciendo cada pantalla.

// Areas = primer tramo de la ruta del API que se escribio.
export const AREAS_DINERO = ['orders', 'shifts', 'customers', 'compras', 'proveedores', 'inventory', 'cajas-bancos']
export const AREAS_MERCANCIA = ['orders', 'inventory', 'compras', 'insumos', 'products', 'variants', 'importacion']

// Agregar 5 productos seguidos son 5 escrituras: se espera un momento y se
// pide una sola vez.
const ESPERA_MS = 400

export function useRecargaEnVivo(recargar, { areas = [], eventos = [], activo = true } = {}) {
  // La ultima version de la funcion, sin re-suscribir en cada render.
  const ref = useRef(recargar)
  ref.current = recargar

  const claveAreas = areas.join('|')
  const claveEventos = eventos.join('|')
  useEffect(() => {
    if (!activo) return
    const socket = getSocket()
    const areasSet = new Set(claveAreas ? claveAreas.split('|') : [])
    const nombres = claveEventos ? claveEventos.split('|') : []
    let timer = null

    const lanzar = () => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        Promise.resolve(ref.current()).catch((err) => console.warn('[recarga en vivo]', err))
      }, ESPERA_MS)
    }
    const alCambiarDatos = ({ area } = {}) => {
      if (areasSet.has(area)) lanzar()
    }
    const alVolver = () => {
      if (document.visibilityState === 'visible') lanzar()
    }

    socket.on('datos:actualizados', alCambiarDatos)
    nombres.forEach((e) => socket.on(e, lanzar))
    // 'connect' tambien salta en la primera conexion: es una lectura de mas
    // justo al cargar, nunca un dato viejo.
    socket.on('connect', lanzar)
    document.addEventListener('visibilitychange', alVolver)
    return () => {
      clearTimeout(timer)
      socket.off('datos:actualizados', alCambiarDatos)
      nombres.forEach((e) => socket.off(e, lanzar))
      socket.off('connect', lanzar)
      document.removeEventListener('visibilitychange', alVolver)
    }
  }, [claveAreas, claveEventos, activo])
}
