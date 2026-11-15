import { money } from '../lib/api'
import { Icon } from './Icons'
import { etiquetaCuenta } from '../lib/mesa'

/**
 * Detalle de una operacion fiada: a diferencia de la tirilla (ReciboModal, que
 * es para imprimir), esto es para auditar "quien atendio esta mesa y a que
 * hora se despacho cada producto" cuando el cliente reclama el cargo. Un item
 * puede tener un mesero distinto al que abrio la mesa (lo registro otra
 * persona en otra ronda), por eso el responsable va por item y no solo en el
 * encabezado.
 */
export default function ConsumoDetalleModal({ order, onClose, onImprimir }) {
  const items = order.items.filter((i) => i.status === 'ACTIVE')

  return (
    <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4" onClick={onClose}>
      <div
        onClick={(e) => e.stopPropagation()}
        className="card w-full max-w-md max-h-[90vh] flex flex-col overflow-hidden"
      >
        {/* Encabezado y pie quedan fijos; solo la lista de productos hace
            scroll. En una cuenta larga, Cerrar quedaba al fondo y habia que
            bajar todo para salir del modal. */}
        <header className="flex items-start justify-between gap-3 p-5 pb-3 shrink-0">
          <div>
            <h2 className="text-lg font-bold">{etiquetaCuenta(order)}</h2>
            <p className="text-xs text-muted mt-0.5">
              Atendió {order.openedBy?.name} · {formatFechaHora(order.closedAt || order.openedAt)}
            </p>
          </div>
          <button type="button" onClick={onClose} aria-label="Cerrar" className="text-muted hover:text-ink">
            <Icon.x width={18} height={18} />
          </button>
        </header>

        <div className="flex-1 min-h-0 overflow-y-auto px-5">
          {items.length === 0 ? (
            <p className="text-sm text-muted">Esta cuenta no tiene productos activos.</p>
          ) : (
            <div className="space-y-2">
              {items.map((it) => (
                <div key={it.id} className="flex items-center gap-3 py-2 border-b border-edge/60 last:border-0">
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium truncate">
                      {it.qty > 1 && <span className="text-muted">{it.qty}× </span>}
                      {it.name}
                      {it.variantName ? ` · ${it.variantName}` : ''}
                    </p>
                    <p className="text-xs text-muted">
                      {formatHora(it.orderedAt)} · despachado por {it.createdBy?.name || 'desconocido'}
                    </p>
                  </div>
                  <span className="text-sm font-semibold shrink-0">{money(Number(it.price) * it.qty)}</span>
                </div>
              ))}
            </div>
          )}
        </div>

        <footer className="shrink-0 p-5 pt-3 space-y-3 border-t border-edge">
          <div className="flex items-center justify-between">
            <span className="font-semibold">Total</span>
            <span className="text-lg font-bold text-amberText">{money(order.total)}</span>
          </div>
          <div className="flex gap-3">
            <button type="button" onClick={onClose} className="btn-ghost flex-1">
              Cerrar
            </button>
            {onImprimir && (
              <button type="button" onClick={onImprimir} className="btn-primary flex-1 flex items-center justify-center gap-2">
                <Icon.printer width={16} height={16} />
                Imprimir factura
              </button>
            )}
          </div>
        </footer>
      </div>
    </div>
  )
}

function formatHora(iso) {
  if (!iso) return ''
  return new Date(iso).toLocaleTimeString('es-CO', { hour: '2-digit', minute: '2-digit' })
}

function formatFechaHora(iso) {
  if (!iso) return ''
  return new Date(iso).toLocaleString('es-CO', { dateStyle: 'medium', timeStyle: 'short' })
}
