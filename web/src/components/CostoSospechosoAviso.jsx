import { money } from '../lib/api'
import { Icon } from './Icons'

/**
 * Paso de confirmar cuando la API responde COSTO_SOSPECHOSO (ver
 * api/src/lib/costoSospechoso.js): el costo que se acaba de escribir haria
 * que algo se venda a perdida. Casi siempre es una unidad mal puesta
 * ("gramo" en vez de "kilo") o el precio del paquete en vez del de la unidad,
 * pero no siempre -- por eso deja seguir, igual que el stock nunca bloquea.
 *
 * `inventario` ({ antes, despues }, opcional): el cambio mueve mucho el
 * valor total del inventario. Puede venir solo, sin productos a perdida
 * (un insumo que no esta en ninguna receta), y en las dos direcciones.
 */
export default function CostoSospechosoAviso({ productos, inventario, saving, onCorregir, onConfirmar, confirmarLabel }) {
  const baja = inventario && inventario.despues < inventario.antes
  return (
    // stopPropagation: se monta dentro del fondo de otro modal (insumo,
    // compra) cuyo clic cierra todo; tocar fuera de este aviso solo debe
    // cerrar el aviso, no botar lo que se estaba escribiendo.
    <div
      className="fixed inset-0 z-[90] bg-black/60 flex items-center justify-center p-4"
      onClick={(e) => {
        e.stopPropagation()
        onCorregir()
      }}
    >
      <div
        role="alertdialog"
        aria-labelledby="costo-sospechoso-titulo"
        onClick={(e) => e.stopPropagation()}
        className="card w-full max-w-md p-5 space-y-4"
      >
        <div className="flex items-center gap-2 text-ocupada">
          <Icon.alert width={20} height={20} />
          <h2 id="costo-sospechoso-titulo" className="text-lg font-bold">
            {baja ? 'Este costo parece muy bajo' : 'Este costo parece muy alto'}
          </h2>
        </div>
        {inventario && (
          <div className="bg-raised border border-edge rounded-xl px-3 py-2">
            <p className="text-sm font-semibold">El valor del inventario cambiaría mucho</p>
            <p className="text-xs text-muted mt-0.5">
              Hoy {money(inventario.antes)} · quedaría en{' '}
              <span className="text-ocupada font-semibold">{money(inventario.despues)}</span>
            </p>
          </div>
        )}
        {productos.length > 0 && (
          <p className="text-sm text-muted">
            Con este costo, esto quedaría costando más de lo que se cobra:
          </p>
        )}
        <ul className="space-y-2 max-h-60 overflow-y-auto">
          {productos.map((p) => (
            <li key={p.nombre} className="bg-raised border border-edge rounded-xl px-3 py-2">
              <p className="text-sm font-semibold">{p.nombre}</p>
              <p className="text-xs text-muted mt-0.5">
                Se vende a {money(p.precio)} · costaría{' '}
                <span className="text-ocupada font-semibold">{money(p.costoDespues)}</span>
                {p.costoAntes > 0 && <> (hoy {money(p.costoAntes)})</>}
              </p>
            </li>
          ))}
        </ul>
        <p className="text-sm text-muted">
          Revisa la unidad de compra y que el precio sea el de una unidad, no el de toda la caja o paquete.
        </p>
        <div className="flex gap-3 pt-1">
          <button type="button" onClick={onCorregir} className="btn-ghost flex-1" autoFocus>
            Corregir
          </button>
          <button type="button" onClick={onConfirmar} disabled={saving} className="btn-danger flex-1">
            {saving ? 'Guardando…' : confirmarLabel || 'Guardar igual'}
          </button>
        </div>
      </div>
    </div>
  )
}
