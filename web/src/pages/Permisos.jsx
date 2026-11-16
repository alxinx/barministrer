import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { api } from '../lib/api'
import { Icon } from '../components/Icons'

const PERMISOS = [
  {
    key: 'cajeroEditaCatalogo',
    titulo: 'Cajero puede editar el catálogo',
    descripcion: 'Categorías, productos y presentaciones. Hoy solo lo toca el administrador.',
  },
  {
    key: 'cajeroGestionaInventario',
    titulo: 'Cajero puede gestionar inventario',
    descripcion:
      'Insumos, recetas, proveedores y compras: cargarlas y recibir la mercancía (a crédito). Recibir pide el PIN de un encargado.',
    // Se prenden por aparte y solo cuentan si este esta prendido.
    subpermisos: [
      {
        key: 'cajeroPagaCompras',
        titulo: 'Pagar y anular compras',
        descripcion:
          'Registrar pagos a proveedores (efectivo del turno, cuentas u otro) y anular compras ya recibidas. Saca plata de la caja que él mismo cuadra.',
      },
      {
        key: 'cajeroAjustaStock',
        titulo: 'Ajustar el stock',
        descripcion:
          'Corregir el conteo físico de productos e insumos. Queda en el historial con su nombre y motivo. La merma sigue siendo solo tuya.',
      },
    ],
  },
  {
    key: 'cajeroGestionaDistribucion',
    titulo: 'Cajero puede mover mesas y zonas',
    descripcion: 'Editar el plano: crear, mover o redimensionar mesas y zonas.',
  },
  {
    key: 'cajeroGestionaUsuarios',
    titulo: 'Cajero puede gestionar usuarios',
    descripcion:
      'Crear, editar y desactivar meseras y cajeros. Nunca puede crear ni tocar otra cuenta de administrador, así se lo active.',
  },
  {
    key: 'cajeroAplicaDescuentos',
    titulo: 'Cajero puede aplicar descuentos',
    descripcion:
      'Editar el valor a cobrar al cerrar una cuenta. El sistema sigue bloqueando cualquier descuento que deje la cuenta en pérdida.',
  },
]

export default function Permisos() {
  const navigate = useNavigate()
  const [tenant, setTenant] = useState(undefined)
  const [error, setError] = useState('')

  useEffect(() => {
    api('/tenant').then(setTenant)
  }, [])

  async function alternar(key) {
    const valor = !tenant[key]
    setTenant((t) => ({ ...t, [key]: valor }))
    setError('')
    try {
      await api('/tenant', { method: 'PATCH', body: { [key]: valor } })
    } catch (err) {
      setError(err.message)
      setTenant((t) => ({ ...t, [key]: !valor }))
    }
  }

  if (tenant === undefined) {
    return <div className="p-7 text-muted text-sm">Cargando…</div>
  }

  return (
    <div className="p-5 md:p-7 max-w-[640px] mx-auto space-y-5">
      <button
        onClick={() => navigate('/configuracion')}
        className="text-sm text-muted hover:text-ink flex items-center gap-1.5"
      >
        <Icon.chevronLeft width={16} height={16} />
        Configuración
      </button>

      <header>
        <h1 className="text-2xl font-bold">Permisos</h1>
        <p className="text-muted text-sm mt-1">
          Por defecto, todo esto es solo tuyo. Actívalo únicamente si quieres delegárselo al cajero.
        </p>
      </header>

      {error && (
        <p className="text-sm text-ocupada border border-ocupada/30 bg-ocupada/10 rounded-xl px-3 py-2.5">
          {error}
        </p>
      )}

      <div className="card divide-y divide-edge">
        {PERMISOS.map((p) => (
          <div key={p.key}>
            <div className="flex items-center gap-4 p-4">
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium">{p.titulo}</p>
                <p className="text-xs text-muted mt-0.5">{p.descripcion}</p>
              </div>
              <Interruptor activo={tenant[p.key]} etiqueta={p.titulo} onClick={() => alternar(p.key)} />
            </div>
            {p.subpermisos && (
              <div className="ml-4 mb-3 mr-4 border-l-2 border-edge pl-4 space-y-1">
                {p.subpermisos.map((sub) => {
                  // Con el padre apagado el hijo no cuenta (lo bloquea el
                  // servidor igual): se muestra atenuado y no se puede tocar.
                  const habilitado = Boolean(tenant[p.key])
                  return (
                    <div key={sub.key} className={`flex items-center gap-4 py-2.5 ${habilitado ? '' : 'opacity-50'}`}>
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-medium">{sub.titulo}</p>
                        <p className="text-xs text-muted mt-0.5">{sub.descripcion}</p>
                      </div>
                      <Interruptor
                        activo={habilitado && tenant[sub.key]}
                        etiqueta={`${p.titulo}: ${sub.titulo}`}
                        disabled={!habilitado}
                        onClick={() => alternar(sub.key)}
                      />
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}

function Interruptor({ activo, etiqueta, onClick, disabled = false }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={Boolean(activo)}
      aria-label={etiqueta}
      onClick={onClick}
      disabled={disabled}
      className={`h-7 w-12 rounded-pill relative transition-colors shrink-0 disabled:cursor-not-allowed ${
        activo ? 'bg-amber' : 'bg-raised border border-edge'
      }`}
    >
      <span
        className={`absolute top-0.5 left-0.5 w-6 h-6 rounded-full transition-transform ${
          activo ? 'translate-x-5 bg-night' : 'bg-muted'
        }`}
      />
    </button>
  )
}
