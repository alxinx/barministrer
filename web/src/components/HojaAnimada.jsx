import { useState } from 'react'

const CLASE_ANIMACION = { siguiente: 'animate-pagina-siguiente', anterior: 'animate-pagina-anterior' }

/**
 * Envuelve el contenido de una pagina de un listado paginado para que, al
 * pasar de hoja, la nueva entre desplazandose: "siguiente" entra por la
 * derecha (se mueve a la izquierda), "anterior" por la izquierda. Animacion
 * en index.css (animate-pagina-*); prefers-reduced-motion la apaga.
 *
 * - `pagina`: numero de la pagina que se muestra (0 o 1-based, da igual:
 *   solo se compara mayor/menor). Mejor la pagina ya cargada que la pedida,
 *   para que la animacion corra con el contenido nuevo y no con el viejo.
 * - `grupo`: lo que define QUE lista es (filtros, busqueda, el producto del
 *   kardex). Si cambia, no es pasar de hoja sino otra lista: se cambia sin
 *   desplazamiento aunque el numero de pagina tambien haya cambiado.
 *
 * La direccion sale de comparar con la pagina anterior, no del boton que se
 * toco: asi tambien acierta cuando la pagina cambia por la URL (atras /
 * adelante del navegador).
 */
export default function HojaAnimada({ pagina, grupo = '', className = '', children }) {
  // Patron de React para "derivar del prop anterior": setState durante el
  // render se aplica antes de pintar, sin un frame intermedio sin animacion.
  const [previa, setPrevia] = useState({ pagina, grupo, direccion: null })
  let direccion = previa.direccion
  if (previa.pagina !== pagina || previa.grupo !== grupo) {
    direccion = previa.grupo === grupo ? (pagina > previa.pagina ? 'siguiente' : 'anterior') : null
    setPrevia({ pagina, grupo, direccion })
  }

  const animacion = CLASE_ANIMACION[direccion] || ''

  return (
    // overflow-x-clip: la hoja arranca corrida 48px; sin esto asomaria una
    // barra de scroll horizontal mientras entra.
    <div className="overflow-x-clip">
      {/* La key cambia con cada hoja: remonta el contenido y la animacion
          vuelve a correr aunque la clase sea la misma que la anterior. */}
      <div key={`${grupo}|${pagina}`} className={`${animacion} ${className}`.trim() || undefined}>
        {children}
      </div>
    </div>
  )
}
