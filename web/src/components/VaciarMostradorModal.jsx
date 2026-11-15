import { useState } from 'react'
import { api, money } from '../lib/api'
import PinField from './PinField'
import { usePinVerificado } from '../hooks/usePinVerificado'

const GRACIA_MS = 60_000

/**
 * Vaciar una venta de mostrador: el cliente al final no se llevo nada.
 * Mismas reglas que devolver un producto (DevolverModal): dentro del minuto
 * de gracia solo confirma; despues pide motivo y, si no es ADMIN, el PIN de
 * quien vacia -- es anular una venta ya registrada, no borrar un borrador.
 */
export default function VaciarMostradorModal({ order, role, onCancel, onVaciada }) {
  const activos = order.items.filter((i) => i.status === 'ACTIVE')
  const dentroDeGracia = activos.every((i) => Date.now() - new Date(i.orderedAt).getTime() < GRACIA_MS)
  const necesitaMotivo = !dentroDeGracia
  const necesitaPin = !dentroDeGracia && role !== 'ADMIN'
  // Shots, cocteles, sanduches: fuera del minuto de gracia el sistema asume
  // que ya se prepararon y no repone sus ingredientes, salvo que la receta
  // sea recuperable. En mostrador, "no se llevaron nada" casi siempre es que
  // nunca se hizo: se pregunta, igual que al devolver (DevolverModal).
  const preparados = activos.filter(
    (i) => i.productId && !i.variantId && i.product?.recipe?.ingredientesRecuperables !== true
  )
  const preguntarPreparacion = !dentroDeGracia && preparados.length > 0

  const {
    pin,
    setPin,
    valido: pinValido,
    verificando: verificandoPin,
    error: pinError,
    bloqueado: pinBloqueado,
    segundosRestantes: pinSegundosRestantes,
  } = usePinVerificado()
  const [reason, setReason] = useState('El cliente no se llevó nada')
  // Sin respuesta no se puede vaciar: no se adivina si el insumo vuelve.
  const [sePreparo, setSePreparo] = useState('')
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)

  const completo =
    (!necesitaMotivo || reason.trim()) && (!necesitaPin || pinValido) && (!preguntarPreparacion || sePreparo)

  async function confirmar() {
    if (!completo) return
    setSaving(true)
    setError('')
    try {
      const body = {}
      if (necesitaMotivo) body.reason = reason.trim()
      if (necesitaPin) body.pin = pin
      if (preguntarPreparacion) body.confirmaSinPreparar = sePreparo === 'no'
      await api(`/orders/${order.id}/vaciar`, { method: 'POST', body })
      onVaciada()
    } catch (err) {
      setError(err.message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="fixed inset-0 z-[60] bg-black/60 flex items-center justify-center p-4" onClick={onCancel}>
      <div onClick={(e) => e.stopPropagation()} className="card w-full max-w-sm p-5 space-y-4">
        <h2 className="text-lg font-bold">Vaciar venta de mostrador</h2>
        <p className="text-sm text-muted">
          Se quitan {activos.length === 1 ? 'el producto' : `los ${activos.length} productos`} ({money(order.total)})
          y vuelven al inventario. No queda como venta.
          {dentroDeGracia ? '' : necesitaPin ? ' Necesita tu PIN y el motivo.' : ' Necesita el motivo.'}
        </p>

        {error && (
          <p className="text-sm text-ocupada border border-ocupada/30 bg-ocupada/10 rounded-xl px-3 py-2.5">
            {error}
          </p>
        )}

        {necesitaMotivo && (
          <div>
            <label className="label" htmlFor="motivo-vaciar">
              Motivo
            </label>
            <input
              id="motivo-vaciar"
              className="field"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            />
          </div>
        )}

        {preguntarPreparacion && (
          <div>
            <label className="label" htmlFor="se-preparo">
              ¿Se alcanzó a preparar {preparados.length === 1 ? preparados[0].name : 'lo preparado'}?
            </label>
            <select id="se-preparo" className="field" value={sePreparo} onChange={(e) => setSePreparo(e.target.value)}>
              <option value="" disabled>
                Elige una opción
              </option>
              <option value="no">No, nunca se hizo (los ingredientes vuelven al inventario)</option>
              <option value="si">Sí, ya se preparó (los ingredientes se pierden)</option>
            </select>
          </div>
        )}

        {necesitaPin && (
          <PinField
            pin={pin}
            onChange={setPin}
            verificando={verificandoPin}
            error={pinError}
            bloqueado={pinBloqueado}
            segundosRestantes={pinSegundosRestantes}
            label="Tu PIN"
          />
        )}

        <div className="flex gap-3">
          <button onClick={onCancel} className="btn-ghost flex-1">
            Cancelar
          </button>
          <button onClick={confirmar} disabled={saving || !completo} className="btn-danger flex-1">
            {saving ? 'Vaciando…' : 'Vaciar venta'}
          </button>
        </div>
      </div>
    </div>
  )
}
