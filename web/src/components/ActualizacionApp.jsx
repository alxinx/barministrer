import { useEffect, useRef, useState } from 'react'
import { useLocation } from 'react-router-dom'

/**
 * Recarga sola la app cuando hay un deploy nuevo, sin cerrar sesion (el
 * token vive en localStorage/sessionStorage y sobrevive a la recarga).
 * Nacio de que tras cada deploy alguien tenia que hacer Cmd+Shift+R a mano,
 * y una tablet de barra que nunca se recarga se quedaba con la version
 * vieja toda la noche.
 *
 * Compara __APP_VERSION__ (compilado en este bundle) con /version.json (el
 * del servidor, sin cache: ver web/nginx.conf). Si difieren, recarga en un
 * momento que no pierda nada:
 * - al cambiar de pantalla (lo de la pantalla anterior ya se descartaba), o
 * - tras INACTIVIDAD minutos sin tocar nada, y solo si no hay un modal u
 *   overlay abierto ni un campo con foco (alguien a mitad de una compra o un
 *   cobro). En venta no hay borradores: cada producto se manda al tocarlo.
 * Mientras tanto muestra un aviso con "Actualizar ahora".
 *
 * Aparte: si la version vieja pide un pedazo de la app (import() perezoso)
 * que el deploy ya borro, la pantalla queda rota -- ahi se recarga de una.
 */

const REVISAR_CADA = 5 * 60_000
const INACTIVIDAD = 3 * 60_000

async function hayVersionNueva() {
  try {
    const res = await fetch('/version.json', { cache: 'no-store' })
    if (!res.ok) return false
    const { version } = await res.json()
    return Boolean(version) && version !== __APP_VERSION__
  } catch {
    // Sin red o servidor reiniciando: se reintenta en la proxima revision.
    return false
  }
}

function hayAlgoAbierto() {
  // Los modales de la app son overlays `fixed inset-0`; un campo con foco es
  // alguien escribiendo (cantidad, PIN, nota).
  const activo = document.activeElement
  const escribiendo = activo && ['INPUT', 'TEXTAREA', 'SELECT'].includes(activo.tagName)
  return escribiendo || Boolean(document.querySelector('.fixed.inset-0'))
}

function recargar() {
  window.location.reload()
}

export default function ActualizacionApp() {
  const [pendiente, setPendiente] = useState(false)
  const location = useLocation()
  const rutaAnterior = useRef(location.pathname)
  const pendienteRef = useRef(false)
  pendienteRef.current = pendiente
  const ultimoToque = useRef(Date.now())

  // Revisar al arrancar, cada REVISAR_CADA y al volver a la pestaña.
  useEffect(() => {
    if (import.meta.env.DEV) return
    let cancelado = false
    async function revisar() {
      if (await hayVersionNueva()) {
        if (!cancelado) setPendiente(true)
      }
    }
    function alVolver() {
      if (document.visibilityState === 'visible') revisar()
    }
    revisar()
    const intervalo = setInterval(revisar, REVISAR_CADA)
    document.addEventListener('visibilitychange', alVolver)
    return () => {
      cancelado = true
      clearInterval(intervalo)
      document.removeEventListener('visibilitychange', alVolver)
    }
  }, [])

  // Pedazo de la app que ya no existe en el servidor: recargar una vez. El
  // sello en sessionStorage evita un bucle si el problema no era el deploy.
  useEffect(() => {
    function alFallarCarga(event) {
      const ultima = Number(sessionStorage.getItem('recargaPorVersion') || 0)
      if (Date.now() - ultima < 60_000) return
      event.preventDefault()
      sessionStorage.setItem('recargaPorVersion', String(Date.now()))
      recargar()
    }
    window.addEventListener('vite:preloadError', alFallarCarga)
    return () => window.removeEventListener('vite:preloadError', alFallarCarga)
  }, [])

  // Cambio de pantalla con version nueva esperando: momento seguro. Se
  // compara contra la ruta anterior y no se depende de `pendiente`: si no,
  // el efecto corria al detectar la version y recargaba en ese instante, con
  // la persona a mitad de lo que estuviera haciendo.
  useEffect(() => {
    if (rutaAnterior.current !== location.pathname && pendienteRef.current) recargar()
    rutaAnterior.current = location.pathname
  }, [location.pathname])

  // Inactividad: solo mientras haya version pendiente.
  useEffect(() => {
    if (!pendiente) return
    function toque() {
      ultimoToque.current = Date.now()
    }
    const eventos = ['pointerdown', 'keydown', 'wheel', 'touchstart']
    eventos.forEach((e) => window.addEventListener(e, toque, { passive: true }))
    const intervalo = setInterval(() => {
      if (Date.now() - ultimoToque.current >= INACTIVIDAD && !hayAlgoAbierto()) recargar()
    }, 15_000)
    return () => {
      eventos.forEach((e) => window.removeEventListener(e, toque))
      clearInterval(intervalo)
    }
  }, [pendiente])

  if (!pendiente) return null
  return (
    <div
      role="status"
      className="fixed bottom-4 left-1/2 -translate-x-1/2 z-[100] card flex items-center gap-3 px-4 py-3 shadow-lg"
    >
      <p className="text-sm">Hay una versión nueva. Se actualiza sola al cambiar de pantalla.</p>
      <button type="button" onClick={recargar} className="btn-primary whitespace-nowrap">
        Actualizar ahora
      </button>
    </div>
  )
}
