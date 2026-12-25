import { useEffect, useState } from 'react'
import { flushSync } from 'react-dom'
import { Icon } from './Icons'
import { construirTicketRaster } from '../lib/ticketRaster'
import { imprimirSilencioso } from '../lib/printer'

function destinoDe(comanda) {
  return comanda.mesa != null ? `MESA ${String(comanda.mesa).padStart(2, '0')}` : 'MOSTRADOR'
}

function pieDe(comanda) {
  const hora = new Date(comanda.createdAt).toLocaleTimeString('es-CO', { hour: '2-digit', minute: '2-digit' })
  return `${hora}${comanda.impresoPor ? ` · ${comanda.impresoPor}` : ''}`
}

function lineasTicket(comanda, tenant) {
  return [
    // construirTicketRaster pinta su propio encabezado y descarta esta
    // primera linea (es el nombre del bar en las demas tirillas).
    { texto: tenant?.name || '' },
    { texto: `COMANDA #${comanda.numero}`, centro: true, negrita: true, grande: true },
    ...(comanda.reimpresion ? [{ texto: 'REIMPRESIÓN', centro: true, negrita: true, grande: true }] : []),
    { texto: destinoDe(comanda), centro: true, negrita: true, grande: true },
    { texto: pieDe(comanda), centro: true },
    { raya: true },
    ...comanda.items.map((i) => ({ texto: `${i.qty} x ${i.name}`, negrita: true, grande: true })),
  ]
}

/**
 * Comandas de cocina: lo que hay que preparar, sin precios (a la cocina no le
 * sirven y no es un documento de cobro). Numero y mesa en grande: es lo que
 * la cocina lee de lejos para saber a donde va el plato. Llega una por
 * pedido, y cada una sale en su propio papel. Se imprimen solas al
 * abrirse. Estas lineas ya quedaron marcadas como enviadas y no salen en la
 * siguiente comanda: si el papel fallo se reintenta aqui, o despues desde la
 * cuenta (comanda.reimpresion). Esa copia va rotulada "REIMPRESIÓN" para que
 * la cocina no prepare dos veces lo que ya tenia.
 */
export default function ComandaModal({ comandas, tenant, onClose, autoPrint = true }) {
  // window.print() imprime lo que este en #receipt-print-root: se mueve de
  // comanda en comanda para que cada una salga en su propio papel.
  const [enPapel, setEnPapel] = useState(0)

  async function imprimir() {
    for (const [indice, comanda] of comandas.entries()) {
      // Solo el nombre: la cocina no necesita logo, direccion ni NIT, y el
      // numero de comanda queda arriba del papel en vez de debajo del logo.
      const bytes = await construirTicketRaster({ name: tenant?.name }, lineasTicket(comanda, tenant))
      const ok = await imprimirSilencioso(bytes)
      if (!ok) {
        flushSync(() => setEnPapel(indice))
        window.print()
      }
    }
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
        <div className="flex flex-col gap-3 max-h-[75vh] overflow-y-auto">
          {comandas.map((comanda, indice) => (
            <div
              key={comanda.numero}
              id={indice === enPapel ? 'receipt-print-root' : undefined}
              className="bg-white text-[#111] w-[310px] p-4 text-sm rounded shadow-xl shrink-0"
              style={{ fontFamily: 'Arial, Helvetica, sans-serif' }}
            >
              <div className="text-center space-y-0.5">
                <p className="text-2xl font-extrabold">COMANDA #{comanda.numero}</p>
                {comanda.reimpresion && <p className="text-lg font-bold">REIMPRESIÓN</p>}
                <p className="text-xl font-bold">{destinoDe(comanda)}</p>
                <p className="text-xs">{pieDe(comanda)}</p>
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
          ))}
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
