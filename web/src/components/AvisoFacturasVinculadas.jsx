import { useEffect, useState } from 'react'
import { api } from '../lib/api'

/**
 * Antes de eliminar un producto o una receta: cuantas facturas ya cobradas lo
 * incluyen (GET /products/:id/facturas-vinculadas). Eliminar es borrado suave
 * y cada linea de factura guarda su nombre y precio congelados, asi que esas
 * facturas no se pierden -- pero quien elimina tiene que saber el alcance
 * antes de confirmar. Avisa al padre con onCargado(n) para que pueda, por
 * ejemplo, no habilitar "Eliminar" mientras todavia no se sabe el numero.
 */
export default function AvisoFacturasVinculadas({ productId, tipo = 'producto', onCargado }) {
  const [facturas, setFacturas] = useState(null)
  const [error, setError] = useState('')

  useEffect(() => {
    let vigente = true
    api(`/products/${productId}/facturas-vinculadas`)
      .then(({ facturas }) => {
        if (!vigente) return
        setFacturas(facturas)
        onCargado?.(facturas)
      })
      .catch((err) => vigente && setError(err.message))
    return () => {
      vigente = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [productId])

  if (error) return <p className="text-sm text-ocupada">No se pudo revisar las facturas vinculadas: {error}</p>
  if (facturas === null) return <p className="text-sm text-muted">Revisando facturas vinculadas…</p>
  if (facturas === 0) return <p className="text-sm text-muted">No hay facturas vinculadas a est{tipo === 'receta' ? 'a' : 'e'} {tipo}.</p>

  return (
    <div className="rounded-xl border border-ocupada/40 bg-ocupada/10 p-3 text-sm space-y-1">
      <p className="font-semibold text-ocupada">
        Existen {facturas} {facturas === 1 ? 'factura vinculada' : 'facturas vinculadas'} que se verán afectadas.
      </p>
      <p className="text-muted">
        Seguirán viéndose e imprimiéndose igual (cada factura guarda su nombre y precio), pero est
        {tipo === 'receta' ? 'a' : 'e'} {tipo} ya no estará en el catálogo para relacionarlas. ¿Deseas continuar?
      </p>
    </div>
  )
}
