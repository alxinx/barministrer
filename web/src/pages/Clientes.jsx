import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { api, money } from '../lib/api'
import { Icon } from '../components/Icons'
import ClienteForm from '../components/ClienteForm'
import { useRecargaEnVivo } from '../hooks/useRecargaEnVivo'
import { useCobranza } from '../hooks/useCobranza'
import TarjetaStat from '../components/TarjetaStat'
import { linkCobroWhatsapp, whatsappValido } from '../lib/cobranza'

const CLAVE_VISTA = 'licorplus:clientesVista'

// Filtros por estado de la cuenta. "Deben" y "En mora" ordenan por lo que
// importa para cobrar (mas deuda / mas dias primero); los demas por nombre.
const FILTROS = [
  { key: '', label: 'Todos' },
  { key: 'deben', label: 'Deben', cumple: (c) => c.balance > 0, orden: (a, b) => b.balance - a.balance },
  { key: 'mora', label: 'En mora', cumple: (c) => c.enMora, orden: (a, b) => b.diasMora - a.diasMora },
  { key: 'aldia', label: 'Al día', cumple: (c) => c.balance === 0 },
  { key: 'favor', label: 'A favor', cumple: (c) => c.balance < 0 },
]

export default function Clientes() {
  const navigate = useNavigate()
  const [customers, setCustomers] = useState([])
  const [search, setSearch] = useState('')
  const [target, setTarget] = useState(undefined) // undefined = cerrado, null = nuevo cliente
  // El filtro vive en la URL: al entrar a un cliente y volver con "atras",
  // sigue aplicado (igual que en /caja/turnos).
  const [params, setParams] = useSearchParams()
  const filtro = FILTROS.find((f) => f.key === params.get('filtro')) || FILTROS[0]
  const [vista, setVista] = useState(() => {
    try {
      return localStorage.getItem(CLAVE_VISTA) === 'grid' ? 'grid' : 'list'
    } catch {
      return 'list'
    }
  })

  useEffect(() => {
    load()
  }, [])

  // Saldos de fiado: cambian al cobrar a credito o registrar un abono.
  useRecargaEnVivo(load, { areas: ['customers', 'orders'] })

  const { cobranza } = useCobranza()
  // Al entrar, si hay clientes en mora, se ofrece cobrarles. Una sola vez por
  // visita: las recargas en vivo no lo vuelven a abrir.
  const [cobro, setCobro] = useState(null) // null | 'preguntar' | 'enviar'
  const avisoMostradoRef = useRef(false)
  useEffect(() => {
    if (avisoMostradoRef.current || !cobranza) return
    avisoMostradoRef.current = true
    if (cobranza.enMora.length > 0) setCobro('preguntar')
  }, [cobranza])

  async function load() {
    setCustomers(await api('/customers'))
  }

  const visible = useMemo(() => {
    const term = search.trim().toLowerCase()
    const filtrados = customers.filter(
      (c) =>
        (!filtro.cumple || filtro.cumple(c)) &&
        (!term ||
          [c.firstName, c.lastName, c.alias, c.idNumber].filter(Boolean).join(' ').toLowerCase().includes(term))
    )
    return filtro.orden ? [...filtrados].sort(filtro.orden) : filtrados
  }, [customers, search, filtro])

  // Cuantos hay en cada filtro, para que el chip diga si vale la pena tocarlo.
  const conteo = useMemo(
    () => Object.fromEntries(FILTROS.map((f) => [f.key, f.cumple ? customers.filter(f.cumple).length : customers.length])),
    [customers]
  )

  function elegirFiltro(key) {
    const siguiente = new URLSearchParams(params)
    if (key) siguiente.set('filtro', key)
    else siguiente.delete('filtro')
    setParams(siguiente, { replace: true })
  }

  function cambiarVista(nueva) {
    setVista(nueva)
    try {
      localStorage.setItem(CLAVE_VISTA, nueva)
    } catch {
      // Sin almacenamiento la vista igual cambia, solo no se recuerda.
    }
  }

  function cerrar() {
    setTarget(undefined)
  }
  function guardado(saved) {
    cerrar()
    load()
    if (saved?.id) navigate(`/clientes/${saved.id}`)
  }
  const verCliente = (id) => navigate(`/clientes/${id}`)

  return (
    <div className="p-5 md:p-7 max-w-[1200px] mx-auto">
      <header className="flex items-end justify-between gap-4 flex-wrap mb-6">
        <div>
          <h1 className="text-2xl font-bold">Clientes</h1>
          <p className="text-muted text-sm mt-1">
            Datos de contacto, crédito en el bar y el historial de lo que deben.
          </p>
        </div>
        <button onClick={() => setTarget(null)} className="btn-primary">
          <Icon.plus />
          Nuevo cliente
        </button>
      </header>

      <div className="grid sm:grid-cols-3 gap-3 mb-5">
        <TarjetaStat icon={Icon.cash} label="Por recaudar" value={cobranza?.porRecaudar || 0} tono="amber" />
        {/* Atajo al filtro: la tarjeta ya dice cuantos deben, tocarla los muestra. */}
        <button
          type="button"
          onClick={() => elegirFiltro(filtro.key === 'deben' ? '' : 'deben')}
          className={`text-left rounded-2xl transition-shadow focus-visible:outline focus-visible:outline-2 focus-visible:outline-amber ${
            filtro.key === 'deben' ? 'ring-2 ring-amber' : 'hover:ring-2 hover:ring-amber/40'
          }`}
          aria-label="Mostrar solo los clientes que deben"
          aria-pressed={filtro.key === 'deben'}
        >
          <TarjetaStat
            icon={Icon.users}
            label="Clientes que deben"
            value={cobranza?.deudores || 0}
            formato={(n) => String(n)}
          />
        </button>
        <button
          type="button"
          onClick={() => cobranza?.enMora.length && setCobro('enviar')}
          disabled={!cobranza?.enMora.length}
          className="text-left rounded-2xl enabled:hover:ring-2 enabled:hover:ring-ocupada/40 transition-shadow
                     focus-visible:outline focus-visible:outline-2 focus-visible:outline-amber"
          aria-label="Ver clientes en mora y cobrarles"
        >
          <TarjetaStat
            icon={Icon.alert}
            label={`En mora (+${cobranza?.diasMora ?? 15} días)`}
            value={cobranza?.enMora.length || 0}
            tono={cobranza?.enMora.length ? 'ocupada' : 'default'}
            formato={(n) => String(n)}
          />
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-2 mb-5">
        <div className="relative flex-1 min-w-[220px] max-w-sm">
          <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted">
            <Icon.search />
          </span>
          <input
            className="field pl-10"
            placeholder="Buscar por nombre, alias o cédula"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        <div className="flex flex-wrap gap-2" role="group" aria-label="Filtrar clientes por estado de cuenta">
          {FILTROS.map((f) => (
            <button
              key={f.key || 'todos'}
              type="button"
              onClick={() => elegirFiltro(f.key)}
              aria-pressed={filtro.key === f.key}
              className={`h-10 px-3 rounded-xl text-sm font-medium border transition-colors ${
                filtro.key === f.key ? 'bg-amber text-night border-amber' : 'bg-raised text-muted border-edge hover:text-ink'
              }`}
            >
              {f.label}
              <span className="ml-1.5 tabular-nums opacity-70">{conteo[f.key]}</span>
            </button>
          ))}
        </div>
        <div
          className="ml-auto flex items-center gap-0.5 border border-edge rounded-lg p-0.5 shrink-0"
          role="group"
          aria-label="Forma de ver los clientes"
        >
          <button
            type="button"
            onClick={() => cambiarVista('list')}
            aria-label="Ver en lista"
            aria-pressed={vista === 'list'}
            className={`w-9 h-9 rounded-md grid place-items-center ${vista === 'list' ? 'bg-amber text-night' : 'text-muted hover:text-ink'}`}
          >
            <Icon.list width={16} height={16} />
          </button>
          <button
            type="button"
            onClick={() => cambiarVista('grid')}
            aria-label="Ver en cuadros"
            aria-pressed={vista === 'grid'}
            className={`w-9 h-9 rounded-md grid place-items-center ${vista === 'grid' ? 'bg-amber text-night' : 'text-muted hover:text-ink'}`}
          >
            <Icon.grid width={16} height={16} />
          </button>
        </div>
      </div>

      {visible.length === 0 ? (
        <p className="card px-4 py-10 text-center text-muted text-sm">
          {customers.length === 0 ? 'Todavía no hay clientes.' : 'No hay clientes con ese filtro.'}
        </p>
      ) : vista === 'grid' ? (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {visible.map((c) => (
            <ClienteCuadro key={c.id} cliente={c} onVer={verCliente} />
          ))}
        </div>
      ) : (
        <div className="card overflow-x-auto">
          <table className="w-full text-sm min-w-[720px]">
            <thead>
              <tr className="text-left text-[10px] font-bold uppercase tracking-wide text-muted border-b border-edge">
                <th className="px-4 py-3 font-bold">Cliente</th>
                <th className="px-4 py-3 font-bold">Contacto</th>
                <th className="px-4 py-3 font-bold">Crédito</th>
                <th className="px-4 py-3 font-bold">Mora</th>
                <th className="px-4 py-3 font-bold text-right">Saldo</th>
                <th className="w-12">
                  <span className="sr-only">Cobrar</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {visible.map((c) => (
                <ClienteFila key={c.id} cliente={c} onVer={verCliente} />
              ))}
            </tbody>
          </table>
        </div>
      )}

      {target !== undefined && <ClienteForm customer={target} onClose={cerrar} onSaved={guardado} />}

      {cobro && cobranza && (
        <CobroMoraModal
          paso={cobro}
          clientes={cobranza.enMora}
          diasMora={cobranza.diasMora}
          onCobrar={() => setCobro('enviar')}
          onClose={() => setCobro(null)}
          onVerCliente={(id) => navigate(`/clientes/${id}`)}
        />
      )}
    </div>
  )
}

function Avatar({ cliente }) {
  return (
    <span className="w-9 h-9 rounded-full shrink-0 grid place-items-center text-[11px] font-bold text-night bg-amber">
      {cliente.firstName.slice(0, 2).toUpperCase()}
    </span>
  )
}

function Nombre({ cliente: c }) {
  return (
    <p className="font-medium truncate">
      {c.firstName} {c.lastName}
      {c.alias && <span className="text-muted font-normal"> · {c.alias}</span>}
    </p>
  )
}

function contacto(c) {
  return [c.whatsapp, c.email].filter(Boolean).join(' · ') || 'Sin contacto registrado'
}

function ChipCredito() {
  return (
    <span className="text-[10px] font-bold text-amberText border border-amber/40 rounded-pill px-2 py-0.5">Crédito</span>
  )
}

function ChipMora({ dias }) {
  return (
    <span
      className="inline-flex items-center gap-1 text-[10px] font-bold text-ocupada border border-ocupada/40 bg-ocupada/10 rounded-pill px-2 py-0.5 whitespace-nowrap"
      title="Días desde el consumo fiado más viejo que sigue sin pagar"
    >
      <Icon.alert width={11} height={11} />
      En mora · {dias} días
    </span>
  )
}

function SaldoPill({ balance }) {
  return (
    <span
      className={`text-xs font-semibold px-3 py-1.5 rounded-pill border whitespace-nowrap ${
        balance > 0
          ? 'text-ocupada border-ocupada/40 bg-ocupada/10'
          : balance < 0
            ? 'text-reservada border-reservada/40 bg-reservada/10'
            : 'text-libre border-libre/40 bg-libre/10'
      }`}
    >
      {balance === 0 ? 'Al día' : balance > 0 ? `Debe ${money(balance)}` : `A favor ${money(-balance)}`}
    </span>
  )
}

function ClienteFila({ cliente: c, onVer }) {
  return (
    <tr onClick={() => onVer(c.id)} className="border-b border-edge/60 last:border-0 cursor-pointer hover:bg-raised/60">
      <td className="px-4 py-3">
        {/* El boton recibe el foco con teclado; la fila entera responde al clic. */}
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation()
            onVer(c.id)
          }}
          className="flex items-center gap-3 text-left min-w-0"
        >
          <Avatar cliente={c} />
          <Nombre cliente={c} />
        </button>
      </td>
      <td className="px-4 py-3 text-xs text-muted">{contacto(c)}</td>
      <td className="px-4 py-3">{c.creditEnabled && <ChipCredito />}</td>
      <td className="px-4 py-3">{c.enMora && <ChipMora dias={c.diasMora} />}</td>
      <td className="px-4 py-3 text-right">
        <SaldoPill balance={c.balance} />
      </td>
      <td className="pr-4 py-3 w-12" onClick={(e) => e.stopPropagation()}>
        {c.balance > 0 && <BotonCobrarWhatsapp cliente={c} />}
      </td>
    </tr>
  )
}

function ClienteCuadro({ cliente: c, onVer }) {
  return (
    <div className="card p-4 flex flex-col gap-3 transition-colors hover:border-amber/60">
      <button type="button" onClick={() => onVer(c.id)} className="flex items-center gap-3 text-left min-w-0">
        <Avatar cliente={c} />
        <div className="min-w-0">
          <Nombre cliente={c} />
          <p className="text-xs text-muted truncate">{contacto(c)}</p>
        </div>
      </button>
      {(c.creditEnabled || c.enMora) && (
        <div className="flex flex-wrap gap-1.5">
          {c.creditEnabled && <ChipCredito />}
          {c.enMora && <ChipMora dias={c.diasMora} />}
        </div>
      )}
      <div className="mt-auto flex items-center justify-between gap-2">
        <SaldoPill balance={c.balance} />
        {c.balance > 0 && <BotonCobrarWhatsapp cliente={c} />}
      </div>
    </div>
  )
}

// Abre WhatsApp con el mensaje de cobro. Si el cliente no tiene numero, no
// se bloquea el cobro: se pide uno valido, se abre WhatsApp con el y se
// guarda en el cliente para la proxima vez.
function BotonCobrarWhatsapp({ cliente, conTexto = false, onAbierto }) {
  const [pidiendoNumero, setPidiendoNumero] = useState(false)
  const link = linkCobroWhatsapp(cliente)
  const clase = conTexto
    ? 'btn-primary h-9 px-3 text-xs shrink-0'
    : 'w-8 h-8 rounded-lg grid place-items-center text-libre hover:bg-libre/10 transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-amber'
  const contenido = (
    <>
      <Icon.send width={15} height={15} />
      {conTexto && 'Enviar cobro'}
    </>
  )

  if (link) {
    return (
      <a
        href={link}
        target="_blank"
        rel="noopener noreferrer"
        onClick={onAbierto}
        title="Cobrar por WhatsApp"
        aria-label="Cobrar por WhatsApp"
        className={clase}
      >
        {contenido}
      </a>
    )
  }
  return (
    <>
      <button
        type="button"
        onClick={() => setPidiendoNumero(true)}
        title="Sin WhatsApp registrado: te pedimos el número para enviarlo"
        aria-label="Cobrar por WhatsApp (pide el número)"
        className={clase}
      >
        {contenido}
      </button>
      {pidiendoNumero && (
        <PedirWhatsappModal
          cliente={cliente}
          onClose={() => setPidiendoNumero(false)}
          onAbierto={() => {
            setPidiendoNumero(false)
            onAbierto?.()
          }}
        />
      )}
    </>
  )
}

function PedirWhatsappModal({ cliente, onClose, onAbierto }) {
  const [numero, setNumero] = useState('')
  const [error, setError] = useState('')
  const valido = whatsappValido(numero)

  function enviar(e) {
    e.preventDefault()
    if (!valido) return setError('Escribe un celular válido: 10 dígitos (ej. 300 123 4567) o con indicativo (+57…).')
    // WhatsApp se abre YA, dentro del clic: si se abre despues de esperar a
    // que se guarde el numero, el navegador lo bloquea como ventana emergente.
    window.open(linkCobroWhatsapp(cliente, valido), '_blank', 'noopener,noreferrer')
    api(`/customers/${cliente.id}`, { method: 'PATCH', body: { whatsapp: numero.trim() } }).catch((err) =>
      console.warn('[cobro] no se pudo guardar el WhatsApp del cliente:', err)
    )
    onAbierto()
  }

  return (
    <div
      className="fixed inset-0 z-[60] bg-black/60 flex items-center justify-center p-4"
      onClick={(e) => {
        e.stopPropagation()
        onClose()
      }}
      role="presentation"
    >
      <form
        onSubmit={enviar}
        onClick={(e) => e.stopPropagation()}
        className="card w-full max-w-sm p-5 space-y-4"
        role="dialog"
        aria-modal="true"
        aria-labelledby="pedir-wsp-titulo"
      >
        <div>
          <h2 id="pedir-wsp-titulo" className="text-lg font-bold">
            WhatsApp de {cliente.firstName}
          </h2>
          <p className="text-sm text-muted mt-1">
            No tiene número registrado. Escríbelo para enviarle el cobro; queda guardado en su ficha.
          </p>
        </div>
        <input
          className="field"
          type="tel"
          inputMode="tel"
          autoFocus
          placeholder="300 123 4567"
          value={numero}
          onChange={(e) => {
            setNumero(e.target.value)
            setError('')
          }}
          aria-invalid={Boolean(error)}
        />
        {error && <p className="text-sm text-ocupada">{error}</p>}
        <div className="flex gap-3">
          <button type="button" onClick={onClose} className="btn-ghost flex-1">
            Cancelar
          </button>
          <button type="submit" disabled={!numero.trim()} className="btn-primary flex-1">
            <Icon.send width={15} height={15} /> Enviar cobro
          </button>
        </div>
      </form>
    </div>
  )
}

// Paso 'preguntar': se ofrece cobrar. Cancelar solo cierra y deja ver la
// lista. Paso 'enviar': un mensaje por cliente. Va uno a uno a proposito: el
// navegador bloquea abrir varias ventanas de WhatsApp de un solo clic, y
// cada envio igual hay que confirmarlo dentro de WhatsApp.
function CobroMoraModal({ paso, clientes, diasMora, onCobrar, onClose, onVerCliente }) {
  const [enviados, setEnviados] = useState(() => new Set())

  useEffect(() => {
    const onKey = (e) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  return (
    <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4" onClick={onClose} role="presentation">
      <section
        onClick={(e) => e.stopPropagation()}
        className="card w-full max-w-xl max-h-[85dvh] flex flex-col overflow-hidden border-t-4 border-t-ocupada"
        role="dialog"
        aria-modal="true"
        aria-labelledby="cobro-mora-titulo"
      >
        <header className="flex items-start justify-between gap-3 border-b border-edge px-5 py-4 shrink-0">
          <div className="flex items-start gap-3">
            <span className="w-10 h-10 rounded-full grid place-items-center shrink-0 border bg-ocupada/10 border-ocupada/40 text-ocupada">
              <Icon.alert width={18} height={18} />
            </span>
            <div>
              <h2 id="cobro-mora-titulo" className="text-lg font-bold">
                {paso === 'preguntar' ? 'Clientes con mora' : 'Enviar cobro por WhatsApp'}
              </h2>
              <p className="text-sm text-muted mt-0.5">
                {paso === 'preguntar'
                  ? `Estos clientes tienen varios días de mora (más de ${diasMora}). ¿Deseas que les cobremos?`
                  : 'Toca "Enviar cobro" en cada cliente: se abre WhatsApp con el mensaje listo para enviar.'}
              </p>
            </div>
          </div>
          <button type="button" onClick={onClose} className="btn-ghost h-9 w-9 shrink-0 p-0" aria-label="Cerrar">
            <Icon.x width={16} height={16} />
          </button>
        </header>

        <ul className="flex-1 overflow-y-auto divide-y divide-edge px-5">
          {clientes.map((c) => {
            return (
              <li key={c.id} className="py-3 flex items-center justify-between gap-3">
                <button type="button" onClick={() => onVerCliente(c.id)} className="min-w-0 text-left hover:underline">
                  <p className="text-sm font-semibold truncate">
                    {c.firstName} {c.lastName}
                  </p>
                  <p className="text-xs text-muted">
                    Debe <span className="font-semibold text-ocupada">{money(c.balance)}</span> · {c.diasMora} días de mora
                  </p>
                </button>
                {paso === 'enviar' &&
                  (enviados.has(c.id) ? (
                    <span className="inline-flex items-center gap-1 text-xs font-semibold text-libre shrink-0">
                      <Icon.check width={14} height={14} /> Abierto
                    </span>
                  ) : (
                    <BotonCobrarWhatsapp
                      cliente={c}
                      conTexto
                      onAbierto={() => setEnviados((prev) => new Set(prev).add(c.id))}
                    />
                  ))}
              </li>
            )
          })}
        </ul>

        <footer className="border-t border-edge px-5 py-3 shrink-0 flex justify-end gap-2">
          {paso === 'preguntar' ? (
            <>
              <button type="button" onClick={onClose} className="btn-ghost">
                Cancelar
              </button>
              <button type="button" onClick={onCobrar} className="btn-primary">
                <Icon.send width={15} height={15} /> Sí, cobrarles
              </button>
            </>
          ) : (
            <button type="button" onClick={onClose} className="btn-ghost">
              Listo
            </button>
          )}
        </footer>
      </section>
    </div>
  )
}
