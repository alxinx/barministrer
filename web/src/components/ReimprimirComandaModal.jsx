import { Icon } from './Icons'

function hora(iso) {
  return new Date(iso).toLocaleTimeString('es-CO', { hour: '2-digit', minute: '2-digit' })
}

/** Cual comanda volver a sacar, cuando la cuenta ya lleva varias. */
export default function ReimprimirComandaModal({ comandas, onElegir, onCancel }) {
  return (
    <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4" onClick={onCancel}>
      <div onClick={(e) => e.stopPropagation()} className="card w-full max-w-sm p-5 space-y-4">
        <h2 className="text-lg font-bold">¿Cuál comanda reimprimes?</h2>
        <ul className="space-y-2 max-h-[60vh] overflow-y-auto">
          {comandas.map((c) => (
            <li key={c.numero}>
              <button
                type="button"
                onClick={() => onElegir(c.numero)}
                className="btn-ghost w-full h-auto min-h-14 py-2 justify-start text-left"
              >
                <Icon.printer width={18} height={18} className="text-amber shrink-0" />
                <span className="min-w-0">
                  <span className="block font-bold text-ink">
                    Comanda #{c.numero} · {hora(c.items[0].orderedAt)}
                  </span>
                  <span className="block text-xs text-muted truncate">
                    {c.items.map((i) => `${i.qty} x ${i.name}`).join(', ')}
                  </span>
                </span>
              </button>
            </li>
          ))}
        </ul>
        <button type="button" onClick={onCancel} className="btn-ghost w-full">
          Cancelar
        </button>
      </div>
    </div>
  )
}
