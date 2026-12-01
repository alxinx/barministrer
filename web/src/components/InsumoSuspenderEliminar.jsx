import { useEffect, useState } from 'react'
import { api, money } from '../lib/api'
import { Icon } from './Icons'
import PinField from './PinField'
import { usePinVerificado } from '../hooks/usePinVerificado'

/**
 * Suspender / reactivar / eliminar un insumo (solo ADMIN real + PIN; ver
 * api/src/routes/insumos.js). Antes de confirmar carga el impacto: que
 * recetas lo usan y como queda su costo, porque las recetas siguen
 * vendiendose en los dos casos (decision de Alejo, nov-2026):
 *  - suspender lo deja dentro de esas recetas (siguen descontandolo, el
 *    costo no cambia) y solo lo saca de Compras y de "agregar ingrediente";
 *  - eliminar lo saca de esas recetas (su costo baja) y de /insumos.
 */
export default function InsumoSuspenderEliminar({ insumo, accion, onCancel, onHecho }) {
  const [impacto, setImpacto] = useState(null)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const {
    pin,
    setPin,
    valido: pinValido,
    verificando,
    error: pinError,
    bloqueado,
    segundosRestantes,
  } = usePinVerificado()

  useEffect(() => {
    api(`/insumos/${insumo.id}/impacto`)
      .then(setImpacto)
      .catch((e) => setError(e.message))
  }, [insumo.id])

  const eliminar = accion === 'eliminar'
  const reactivar = accion === 'suspender' && !insumo.active
  const recetas = impacto?.recetas || []

  async function confirmar() {
    setSaving(true)
    setError('')
    try {
      if (eliminar) {
        await api(`/insumos/${insumo.id}`, { method: 'DELETE', body: { pin } })
        onHecho(null)
      } else {
        onHecho(await api(`/insumos/${insumo.id}/suspend`, { method: 'PATCH', body: { active: !insumo.active, pin } }))
      }
    } catch (e) {
      setError(e.message)
      setSaving(false)
    }
  }

  let verbo = 'Suspender'
  if (eliminar) verbo = 'Eliminar'
  else if (reactivar) verbo = 'Reactivar'

  return (
    <div
      className="fixed inset-0 z-[90] bg-black/60 flex items-center justify-center p-4"
      onClick={(e) => {
        // Vive dentro del modal del insumo, cuyo fondo cierra todo.
        e.stopPropagation()
        onCancel()
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="insumo-accion-titulo"
        onClick={(e) => e.stopPropagation()}
        className="card w-full max-w-lg max-h-[90vh] overflow-y-auto p-5 space-y-4"
      >
        <h2 id="insumo-accion-titulo" className={`text-lg font-bold ${reactivar ? '' : 'text-ocupada'}`}>
          {verbo} "{insumo.name}"
        </h2>

        <p className="text-sm text-muted">
          {eliminar
            ? 'Desaparece de Insumos y sale de las recetas que lo usan. Su historial (compras, kardex) se conserva. Solo soporte puede restaurarlo, y vuelve sin esas recetas.'
            : reactivar
              ? 'Vuelve a aparecer en Compras y al agregar ingredientes a una receta.'
              : 'Deja de aparecer en Compras y al agregar ingredientes. Se reactiva cuando quieras.'}
        </p>

        {!impacto && !error && <p className="text-sm text-muted">Revisando qué recetas lo usan…</p>}

        {impacto && !reactivar && (
          recetas.length === 0 ? (
            <p className="text-sm bg-raised border border-edge rounded-xl px-3 py-2.5">Ninguna receta lo usa.</p>
          ) : (
            <div className="rounded-xl border border-amber/40 bg-amber/10 p-3 space-y-2">
              <p className="text-sm font-semibold flex items-center gap-2">
                <Icon.alert width={16} height={16} className="text-amberText shrink-0" />
                {recetas.length === 1
                  ? '1 receta lo usa y se sigue vendiendo'
                  : `${recetas.length} recetas lo usan y se siguen vendiendo`}
              </p>
              <p className="text-xs text-muted">
                {eliminar
                  ? 'Se le quita este ingrediente: su costo baja y el margen se ve más alto, también en los reportes de ventas ya hechas (el costo se calcula con la receta actual). Revisa si hay que reemplazarlo por otro insumo.'
                  : 'Lo siguen descontando al venderse y su costo no cambia. Si ya no se va a comprar, cuando se acabe el stock esas recetas se venden igual y el insumo queda en negativo.'}
              </p>
              <ul className="space-y-1.5 max-h-48 overflow-y-auto">
                {recetas.map((r) => (
                  <li key={r.productId} className="text-xs bg-surface border border-edge rounded-lg px-2.5 py-1.5">
                    <span className="font-semibold">{r.nombre}</span>
                    {!r.activa && <span className="text-muted"> (suspendida)</span>}
                    <span className="block text-muted mt-0.5 tabular-nums">
                      Precio {money(r.precio)} · costo {money(r.costoActual)}
                      {eliminar && (
                        <>
                          {' → '}
                          <span className="text-ink font-semibold">{money(r.costoSinInsumo)}</span>
                        </>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )
        )}

        {impacto && eliminar && impacto.stock > 0 && (
          <p className="text-xs text-muted">
            Todavía hay {impacto.stock.toLocaleString('es-CO')} {impacto.unidadInventario} en stock: ese stock deja de
            contarse en el inventario.
          </p>
        )}

        <PinField
          pin={pin}
          onChange={setPin}
          verificando={verificando}
          error={pinError}
          bloqueado={bloqueado}
          segundosRestantes={segundosRestantes}
          label="PIN del encargado"
          autoFocus
        />

        {error && (
          <p className="text-sm text-ocupada border border-ocupada/30 bg-ocupada/10 rounded-xl px-3 py-2.5" role="alert">
            {error}
          </p>
        )}

        <div className="flex gap-3">
          <button type="button" onClick={onCancel} className="btn-ghost flex-1">
            Cancelar
          </button>
          <button
            type="button"
            onClick={confirmar}
            disabled={saving || !pinValido || !impacto}
            className={`${reactivar ? 'btn-primary' : 'btn-danger'} flex-1`}
          >
            {saving ? 'Guardando…' : `${verbo} insumo`}
          </button>
        </div>
      </div>
    </div>
  )
}
