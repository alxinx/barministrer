import { useEffect, useState } from 'react'
import { api, money } from '../lib/api'
import { Icon } from './Icons'
import PinField from './PinField'
import { usePinVerificado } from '../hooks/usePinVerificado'

/**
 * Fiar la parte de una persona en una cuenta dividida. Nunca desde el QR:
 * solo en caja, con dos PIN distintos:
 *  - el del CLIENTE (4 digitos, lo escribe el mismo): que nadie fie a nombre
 *    de otro;
 *  - el codigo de quien cobra.
 * Si el cliente todavia no tiene PIN, lo crea aqui mismo (el cliente lo
 * escribe dos veces) y sigue.
 */
export default function FiarParteModal({ orderId, parte, onCancel, onListo }) {
  const [busqueda, setBusqueda] = useState('')
  const [clientes, setClientes] = useState([])
  const [cliente, setCliente] = useState(null)
  const [pinCliente, setPinCliente] = useState('')
  const [pinNuevo2, setPinNuevo2] = useState('')
  const [error, setError] = useState('')
  const [guardando, setGuardando] = useState(false)
  const empleado = usePinVerificado()

  useEffect(() => {
    let vigente = true
    const t = setTimeout(() => {
      api(`/customers${busqueda.trim() ? `?search=${encodeURIComponent(busqueda.trim())}` : ''}`)
        .then((cs) => vigente && setClientes(cs.filter((c) => c.active !== false).slice(0, 8)))
        .catch(() => {})
    }, 200)
    return () => {
      vigente = false
      clearTimeout(t)
    }
  }, [busqueda])

  const creandoPin = cliente && !cliente.tienePin
  const pinOk = /^\d{4}$/.test(pinCliente) && (!creandoPin || pinCliente === pinNuevo2)
  const cupo = cliente?.creditLimit != null ? Number(cliente.creditLimit) : null
  const saldo = Number(cliente?.balance) || 0
  const fueraDeCupo = cliente && (!cliente.creditEnabled || (cupo !== null && saldo + parte.total > cupo))

  async function confirmar() {
    if (!cliente || !pinOk || !empleado.valido) return
    setGuardando(true)
    setError('')
    try {
      if (creandoPin) await api(`/customers/${cliente.id}/pin`, { method: 'PUT', body: { pin: pinCliente } })
      const r = await api(`/orders/${orderId}/division/subcuentas/${parte.id}/fiar`, {
        method: 'POST',
        body: { customerId: cliente.id, clientePin: pinCliente, pin: empleado.pin, total: parte.total },
      })
      onListo(r)
    } catch (err) {
      setError(err.message)
      if (creandoPin) setCliente((c) => ({ ...c, tienePin: true }))
      setPinCliente('')
      setPinNuevo2('')
    } finally {
      setGuardando(false)
    }
  }

  return (
    <div className="fixed inset-0 z-[70] bg-black/70 flex items-center justify-center p-4" onClick={onCancel}>
      <div onClick={(e) => e.stopPropagation()} className="card w-full max-w-md p-5 space-y-4 max-h-[92vh] overflow-y-auto">
        <header className="flex items-baseline justify-between gap-3">
          <h2 className="text-lg font-bold">Fiar lo de {parte.label}</h2>
          <p className="text-xl font-bold tabular-nums text-reservada">{money(parte.total)}</p>
        </header>

        {error && (
          <p role="alert" className="text-sm text-ocupada border border-ocupada/30 bg-ocupada/10 rounded-xl px-3 py-2.5">
            {error}
          </p>
        )}

        {!cliente ? (
          <div className="space-y-2">
            <label className="label" htmlFor="buscar-cliente">
              ¿A quién se le fía?
            </label>
            <input
              id="buscar-cliente"
              className="field"
              value={busqueda}
              onChange={(e) => setBusqueda(e.target.value)}
              placeholder="Nombre, apodo o cédula"
              autoFocus
            />
            <ul className="space-y-1">
              {clientes.map((c) => (
                <li key={c.id}>
                  <button
                    type="button"
                    onClick={() => setCliente(c)}
                    className="w-full flex items-center justify-between gap-3 px-3 py-2.5 rounded-xl hover:bg-raised text-left"
                  >
                    <span className="min-w-0">
                      <span className="block font-medium truncate">
                        {c.firstName} {c.lastName || ''}
                        {c.alias ? <span className="text-muted"> ({c.alias})</span> : null}
                      </span>
                      <span className="block text-xs text-muted">
                        Debe {money(c.balance || 0)}
                        {c.creditLimit != null ? ` de ${money(c.creditLimit)}` : ''}
                        {!c.tienePin && ' · sin PIN'}
                      </span>
                    </span>
                    <Icon.chevronRight width={16} height={16} className="text-muted shrink-0" />
                  </button>
                </li>
              ))}
              {clientes.length === 0 && <li className="text-sm text-muted px-3 py-2">Sin resultados. Créalo en Clientes.</li>}
            </ul>
          </div>
        ) : (
          <>
            <div className="flex items-center justify-between gap-3 rounded-xl bg-raised px-3 py-2.5">
              <span className="min-w-0">
                <span className="block font-semibold truncate">
                  {cliente.firstName} {cliente.lastName || ''}
                </span>
                <span className="block text-xs text-muted">
                  Debe {money(saldo)}
                  {cupo !== null ? ` · cupo ${money(cupo)}` : ' · sin tope'}
                </span>
              </span>
              <button type="button" onClick={() => setCliente(null)} className="text-xs text-muted hover:text-ink">
                Cambiar
              </button>
            </div>

            {fueraDeCupo && (
              <p className="text-sm text-reservada border border-reservada/30 bg-reservada/10 rounded-xl px-3 py-2.5">
                {cliente.creditEnabled
                  ? `Con esto queda debiendo ${money(saldo + parte.total)}: pasa su cupo.`
                  : `${cliente.firstName} no tiene crédito habilitado.`}{' '}
                Tu código queda como quien lo autorizó.
              </p>
            )}

            <div>
              <label className="label" htmlFor="pin-cliente">
                {creandoPin ? `${cliente.firstName}: crea tu PIN de 4 dígitos` : `PIN de ${cliente.firstName}`}
              </label>
              <input
                id="pin-cliente"
                className="field h-12 text-center text-2xl tracking-[0.5em] tabular-nums"
                type="password"
                inputMode="numeric"
                autoComplete="off"
                maxLength={4}
                value={pinCliente}
                onChange={(e) => setPinCliente(e.target.value.replace(/\D/g, '').slice(0, 4))}
                autoFocus
              />
              {creandoPin && (
                <input
                  aria-label="Repite el PIN"
                  className="field h-12 mt-2 text-center text-2xl tracking-[0.5em] tabular-nums"
                  type="password"
                  inputMode="numeric"
                  autoComplete="off"
                  maxLength={4}
                  placeholder="Repítelo"
                  value={pinNuevo2}
                  onChange={(e) => setPinNuevo2(e.target.value.replace(/\D/g, '').slice(0, 4))}
                />
              )}
              <p className="text-xs text-muted mt-1.5">Lo escribe el cliente. Nadie más debe verlo.</p>
            </div>

            <PinField
              pin={empleado.pin}
              onChange={empleado.setPin}
              verificando={empleado.verificando}
              error={empleado.error}
              bloqueado={empleado.bloqueado}
              segundosRestantes={empleado.segundosRestantes}
              label="Tu código de empleado"
            />
          </>
        )}

        <div className="flex gap-3">
          <button type="button" onClick={onCancel} className="btn-ghost flex-1">
            Cancelar
          </button>
          <button
            type="button"
            onClick={confirmar}
            disabled={!cliente || !pinOk || !empleado.valido || guardando}
            className="btn-primary flex-1"
          >
            {guardando ? 'Fiando…' : `Fiar ${money(parte.total)}`}
          </button>
        </div>
      </div>
    </div>
  )
}
