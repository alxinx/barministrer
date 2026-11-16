import { money } from '../lib/api'
import { Icon } from './Icons'

/**
 * Una venta de mostrador es express: a los 10 minutos ya no puede seguir en
 * mostrador (ver MOSTRADOR_MAX_MS). Este aviso no se cierra con la X ni
 * tocando afuera -- la unica salida es decidir que pasa con ella. El
 * servidor ademas ya no le deja agregar productos, asi que dejarla ahi no
 * sirve de nada.
 */
export default function MostradorVencidoModal({ order, pendientes, onCobrar, onMesa, onVaciar }) {
  const activos = order.items.filter((i) => i.status === 'ACTIVE')
  const total = activos.reduce((s, i) => s + Number(i.price) * i.qty, 0)
  const minutos = Math.floor((Date.now() - new Date(order.openedAt).getTime()) / 60_000)
  const quien = order.customer ? `${order.customer.firstName} ${order.customer.lastName || ''}`.trim() : null

  return (
    <div
      className="fixed inset-0 z-[65] bg-black/70 flex items-center justify-center p-4"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="mostrador-vencido-titulo"
      aria-describedby="mostrador-vencido-texto"
    >
      <div className="card w-full max-w-md p-5 space-y-4 border-2 border-warning">
        <header className="flex items-start gap-3">
          <span className="w-11 h-11 rounded-xl bg-warning/15 text-warningText grid place-items-center shrink-0">
            <Icon.clock width={22} height={22} />
          </span>
          <div className="min-w-0">
            <h2 id="mostrador-vencido-titulo" className="text-lg font-bold text-ink">
              Venta de mostrador de hace {minutos} min
            </h2>
            <p id="mostrador-vencido-texto" className="text-sm text-muted mt-0.5">
              Ya no puede seguir en mostrador: las ventas de mostrador son express. Decide qué pasa con ella.
            </p>
          </div>
        </header>

        <div className="rounded-xl bg-raised border border-edge px-3 py-2.5 space-y-1">
          {quien && <p className="text-xs font-semibold text-muted">A nombre de {quien}</p>}
          {activos.length === 0 ? (
            <p className="text-sm text-muted">Sin productos.</p>
          ) : (
            activos.slice(0, 4).map((i) => (
              <div key={i.id} className="flex justify-between gap-3 text-sm">
                <span className="text-ink truncate">
                  {i.qty} × {i.name}
                  {i.variantName ? ` · ${i.variantName}` : ''}
                </span>
                <span className="text-muted tabular-nums shrink-0">{money(Number(i.price) * i.qty)}</span>
              </div>
            ))
          )}
          {activos.length > 4 && <p className="text-xs text-muted">y {activos.length - 4} más</p>}
          <div className="flex justify-between pt-1.5 mt-1.5 border-t border-edge text-sm font-semibold">
            <span className="text-ink">Total</span>
            <span className="text-ink tabular-nums">{money(total)}</span>
          </div>
        </div>

        <div className="grid gap-2">
          {activos.length > 0 && (
            <button type="button" onClick={onCobrar} className="btn-primary h-12 text-base" autoFocus>
              Cobrarla {money(total)}
            </button>
          )}
          {activos.length > 0 && (
            <button type="button" onClick={onMesa} className="btn-ghost h-12">
              <Icon.tables width={18} height={18} />
              Pasarla a una mesa
            </button>
          )}
          <button type="button" onClick={onVaciar} className="btn-ghost h-12 text-ocupada">
            <Icon.trash width={18} height={18} />
            {activos.length > 0 ? 'Vaciarla (los productos vuelven al inventario)' : 'Descartarla'}
          </button>
        </div>

        {pendientes > 0 && (
          <p className="text-xs text-muted text-center">
            Hay {pendientes} venta{pendientes === 1 ? '' : 's'} de mostrador más en la misma situación.
          </p>
        )}
      </div>
    </div>
  )
}
