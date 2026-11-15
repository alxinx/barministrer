import { useEffect, useState } from 'react'
import QRCode from 'qrcode'
import { api } from '../lib/api'
import { Icon } from './Icons'
import { construirTicketRaster } from '../lib/ticketRaster'
import { imprimirSilencioso } from '../lib/printer'

/**
 * QR para que la mesa divida su cuenta desde sus celulares. Tres salidas para
 * el mismo enlace: mostrarlo en esta pantalla (la mesera lo enseña),
 * imprimirlo (caja) o mandarlo por WhatsApp (el enlace, no la imagen).
 *
 * Abrirlo no saca a nadie: si ya hay un QR vivo, el servidor devuelve el
 * mismo. "Generar uno nuevo" si mata el anterior y desconecta a todos (para
 * cuando alguien de otra mesa le tomo foto).
 */
export default function QrDivisionModal({ orderId, mesa, tenant, puedeImprimir, onClose }) {
  const [qr, setQr] = useState(null) // { url, venceEn, svg }
  const [error, setError] = useState('')
  const [confirmandoNuevo, setConfirmandoNuevo] = useState(false)
  const [aviso, setAviso] = useState('')

  async function cargar(regenerar = false) {
    setError('')
    try {
      const r = await api(`/orders/${orderId}/division/qr`, { method: 'POST', body: { regenerar } })
      const svg = await QRCode.toString(r.url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M', color: { dark: '#111111', light: '#ffffff' } })
      setQr({ ...r, svg })
      if (regenerar) setAviso('QR nuevo: el anterior ya no sirve')
    } catch (err) {
      setError(err.message)
    }
  }

  useEffect(() => {
    cargar()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orderId])

  useEffect(() => {
    const esc = (e) => e.key === 'Escape' && onClose()
    document.addEventListener('keydown', esc)
    return () => document.removeEventListener('keydown', esc)
  }, [onClose])

  const etiquetaMesa = mesa ? `Mesa ${mesa}` : 'Mostrador'
  const vence = qr ? new Date(qr.venceEn).toLocaleTimeString('es-CO', { hour: 'numeric', minute: '2-digit' }) : ''

  async function imprimir() {
    const bytes = await construirTicketRaster(tenant, [
      { texto: (tenant?.legalName || tenant?.name || 'Barminister').toUpperCase(), centro: true, negrita: true },
      { texto: etiquetaMesa, centro: true, grande: true },
      { texto: 'Divide la cuenta desde tu celular', centro: true },
      { raya: true },
      { qr: qr.url },
      { texto: 'Escanea, escribe tu nombre y toca lo que consumiste.', centro: true },
      { texto: `Válido hasta las ${vence} o hasta cerrar la cuenta.`, centro: true },
    ])
    const ok = await imprimirSilencioso(bytes)
    if (!ok) window.print()
  }

  function whatsapp() {
    const texto = `${etiquetaMesa} en ${tenant?.name || 'el bar'}: divide la cuenta desde tu celular. Entra, escribe tu nombre y toca lo que consumiste.\n${qr.url}`
    window.open(`https://api.whatsapp.com/send?text=${encodeURIComponent(texto)}`, '_blank', 'noopener')
  }

  async function copiar() {
    try {
      await navigator.clipboard.writeText(qr.url)
      setAviso('Enlace copiado')
    } catch {
      setAviso('No se pudo copiar: mantén presionado el enlace')
    }
  }

  return (
    <div className="fixed inset-0 z-[70] bg-black/70 flex items-center justify-center p-4" onClick={onClose}>
      <div onClick={(e) => e.stopPropagation()} className="card w-full max-w-sm p-5 space-y-4" role="dialog" aria-label="QR para dividir la cuenta">
        <header className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-lg font-bold">Dividir desde el celular</h2>
            <p className="text-sm text-muted">{etiquetaMesa} · escaneen y cada quien toca lo suyo</p>
          </div>
          <button type="button" onClick={onClose} aria-label="Cerrar" className="text-muted hover:text-ink p-1 -m-1">
            <Icon.x width={20} height={20} />
          </button>
        </header>

        {error && (
          <p role="alert" className="text-sm text-ocupada border border-ocupada/30 bg-ocupada/10 rounded-xl px-3 py-2.5">
            {error}
          </p>
        )}

        {/* El QR siempre sobre blanco, en cualquier tema: un QR claro sobre
            fondo oscuro no lo leen muchas camaras. */}
        <div id="receipt-print-root" className="rounded-2xl bg-white p-4 grid place-items-center aspect-square">
          {qr ? (
            <div className="w-full h-full [&>svg]:w-full [&>svg]:h-full" dangerouslySetInnerHTML={{ __html: qr.svg }} />
          ) : (
            <div className="w-full h-full rounded-xl bg-black/5 animate-pulse" aria-busy="true" />
          )}
        </div>

        {qr && (
          <p className="text-xs text-muted text-center">
            Sirve hasta las {vence} o hasta que se cierre la cuenta.
          </p>
        )}
        {aviso && <p className="text-sm text-libre text-center">{aviso}</p>}

        <div className={`grid gap-2 ${puedeImprimir ? 'grid-cols-3' : 'grid-cols-2'}`}>
          {puedeImprimir && (
            <button type="button" onClick={imprimir} disabled={!qr} className="btn-ghost h-14 flex-col gap-1 text-xs">
              <Icon.printer width={18} height={18} />
              Imprimir
            </button>
          )}
          <button type="button" onClick={whatsapp} disabled={!qr} className="btn-ghost h-14 flex-col gap-1 text-xs">
            <Icon.send width={18} height={18} />
            WhatsApp
          </button>
          <button type="button" onClick={copiar} disabled={!qr} className="btn-ghost h-14 flex-col gap-1 text-xs">
            <Icon.copy width={18} height={18} />
            Copiar enlace
          </button>
        </div>

        {confirmandoNuevo ? (
          <div className="rounded-xl border border-ocupada/40 bg-ocupada/10 p-3 space-y-2">
            <p className="text-sm">
              El QR actual deja de servir y se desconecta a todos los que están dentro. Úsalo si alguien de otra mesa
              entró.
            </p>
            <div className="flex gap-2">
              <button type="button" onClick={() => setConfirmandoNuevo(false)} className="btn-ghost flex-1 h-10">
                Cancelar
              </button>
              <button
                type="button"
                onClick={() => {
                  setConfirmandoNuevo(false)
                  cargar(true)
                }}
                className="btn-danger flex-1 h-10"
              >
                Generar QR nuevo
              </button>
            </div>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => setConfirmandoNuevo(true)}
            className="w-full text-xs text-muted hover:text-ink flex items-center justify-center gap-1.5"
          >
            <Icon.undo width={13} height={13} />
            Generar un QR nuevo (saca a todos)
          </button>
        )}
      </div>
    </div>
  )
}
