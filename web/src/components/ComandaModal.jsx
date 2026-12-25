import { useEffect } from 'react'
import { Icon } from './Icons'
import { construirTicketRaster } from '../lib/ticketRaster'
import { imprimirSilencioso } from '../lib/printer'

/**
 * Comanda de cocina: lo que hay que preparar, sin precios (a la cocina no le
 * sirven y no es un documento de cobro). Numero y mesa en grande: es lo que
 * la cocina lee de lejos para saber a donde va el plato. Se imprime sola al
 * abrirse. Estas lineas ya quedaron marcadas como enviadas y no salen en la
 * siguiente comanda: si el papel fallo se reintenta aqui, o despues desde la
 * cuenta (comanda.reimpresion). Esa copia va rotulada "REIMPRESIÓN" para que
 * la cocina no prepare dos veces lo que ya tenia.
 */
export default function ComandaModal({ comanda, tenant, onClose, autoPrint = true }) {
  const destino = comanda.mesa != null ? `MESA ${String(comanda.mesa).padStart(2, '0')}` : 'MOSTRADOR'
  const hora = new Date(comanda.createdAt).toLocaleTimeString('es-CO', { hour: '2-digit', minute: '2-digit' })

  function lineasTicket() {
    return [
      // construirTicketRaster pinta su propio encabezado y descarta esta
      // primera linea (es el nombre del bar en las demas tirillas).
      { texto: tenant?.name || '' },
      { texto: `COMANDA #${comanda.numero}`, centro: true, negrita: true, grande: true },
      ...(comanda.reimpresion ? [{ texto: 'REIMPRESIÓN', centro: true, negrita: true, grande: true }] : []),
      { texto: destino, centro: true, negrita: true, grande: true },
      { texto: `${hora}${comanda.impresoPor ? ` · ${comanda.impresoPor}` : ''}`, centro: true },
      { raya: true },
      ...comanda.items.map((i) => ({ texto: `${i.qty} x ${i.name}`, negrita: true, grande: true })),
    ]
  }

  async function imprimir() {
    // Solo el nombre: la cocina no necesita logo, direccion ni NIT, y el
    // numero de comanda queda arriba del papel en vez de debajo del logo.
    const bytes = await construirTicketRaster({ name: tenant?.name }, lineasTicket())
    const ok = await imprimirSilencioso(bytes)
    if (!ok) window.print()
  }

  useEffect(() => {
    if (!autoPrint) return
    const t = setTimeout(imprimir, 150)
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoPrint])

  return (
    <div className="fixed inset-0 z-[60] bg-black/60 flex items-center justify-center p-4">
      <div className="flex flex-col items-center gap-3">
        <div
          id="receipt-print-root"
          className="bg-white text-[#111] w-[310px] p-4 text-sm rounded shadow-xl"
          style={{ fontFamily: 'Arial, Helvetica, sans-serif' }}
        >
          <div className="text-center space-y-0.5">
            <p className="text-2xl font-extrabold">COMANDA #{comanda.numero}</p>
            {comanda.reimpresion && <p className="text-lg font-bold">REIMPRESIÓN</p>}
            <p className="text-xl font-bold">{destino}</p>
            <p className="text-xs">
              {hora}
              {comanda.impresoPor ? ` · ${comanda.impresoPor}` : ''}
            </p>
          </div>

          <div className="my-2 border-t border-dashed border-black/40" />

          <ul className="space-y-1">
            {comanda.items.map((i) => (
              <li key={i.id} className="text-base font-bold">
                {i.qty} x {i.name}
              </li>
            ))}
          </ul>

          <div className="my-2 border-t border-dashed border-black/40" />
        </div>

        <div className="flex gap-2">
          <button type="button" onClick={onClose} className="btn-ghost">
            Cerrar
          </button>
          <button type="button" onClick={imprimir} className="btn-primary flex items-center gap-2">
            <Icon.printer width={16} height={16} />
            Imprimir de nuevo
          </button>
        </div>
      </div>
    </div>
  )
}
