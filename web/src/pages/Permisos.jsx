import { useEffect, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { api } from '../lib/api'
import { useAuth } from '../context/AuthContext'
import { GRUPOS_PERMISOS } from '../lib/permisos'
import { Icon } from '../components/Icons'

const PESTANAS = [
  { key: 'CAJERO', label: 'Cajero/a' },
  { key: 'MESERO', label: 'Mesero/a' },
  { key: 'usuario', label: 'Por persona' },
]
const ROL_LABEL = { CAJERO: 'Cajero/a', MESERO: 'Mesero/a' }

export default function Permisos() {
  const navigate = useNavigate()
  const { session } = useAuth()
  // ?usuario=<id>: se llega asi desde el boton "Permisos" de /usuarios.
  const [params, setParams] = useSearchParams()
  const usuarioId = params.get('usuario')
  const [pestana, setPestana] = useState(usuarioId ? 'usuario' : 'CAJERO')
  const [estado, setEstado] = useState(null) // { roles, usuarios }, tal como lo devuelve el API
  const [guardando, setGuardando] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    api('/permisos')
      .then(setEstado)
      .catch((err) => setError(err.message))
  }, [])

  async function guardar(ruta, opciones) {
    setGuardando(true)
    setError('')
    try {
      setEstado(await api(ruta, opciones))
    } catch (err) {
      setError(err.message)
    } finally {
      setGuardando(false)
    }
  }

  const porPersona = pestana === 'usuario'
  const usuario = porPersona ? estado?.usuarios.find((u) => u.id === usuarioId) : null
  const delRol = estado?.roles[porPersona ? usuario?.role : pestana]
  const ajustes = usuario?.permisos || {}
  const valores = delRol && { ...delRol, ...ajustes }
  const hayAjustes = Object.keys(ajustes).length > 0

  function alternar(permiso) {
    const ruta = porPersona ? `/permisos/usuario/${usuario.id}` : `/permisos/rol/${pestana}`
    guardar(ruta, { method: 'PATCH', body: { permiso, valor: !valores[permiso] } })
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
          Define qué puede hacer cada rol. Si alguien necesita algo distinto, ajústaselo en “Por persona”. Los cambios
          aplican de inmediato.
        </p>
      </header>

      <div role="tablist" aria-label="Permisos de" className="flex gap-1 p-1 rounded-xl bg-raised border border-edge">
        {PESTANAS.map((p) => (
          <button
            key={p.key}
            type="button"
            role="tab"
            aria-selected={pestana === p.key}
            onClick={() => setPestana(p.key)}
            className={`flex-1 h-11 rounded-lg text-sm font-semibold transition-colors ${
              pestana === p.key ? 'bg-amber text-night' : 'text-muted hover:text-ink'
            }`}
          >
            {p.label}
          </button>
        ))}
      </div>

      {error && (
        <p role="alert" className="text-sm text-ocupada border border-ocupada/30 bg-ocupada/10 rounded-xl px-3 py-2.5">
          {error}
        </p>
      )}

      {!estado && !error && <p className="text-muted text-sm">Cargando…</p>}

      {estado && porPersona && (
        <div className="card p-4 space-y-3">
          <div>
            <label className="label" htmlFor="permisos-usuario">
              Persona
            </label>
            <select
              id="permisos-usuario"
              className="field"
              value={usuario?.id || ''}
              onChange={(e) => setParams(e.target.value ? { usuario: e.target.value } : {}, { replace: true })}
            >
              <option value="">Elige a quién ajustarle los permisos</option>
              {estado.usuarios.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.name} · {ROL_LABEL[u.role]}
                  {Object.keys(u.permisos).length > 0 ? ' · con ajustes' : ''}
                </option>
              ))}
            </select>
          </div>
          {usuario && (
            <div className="flex items-center justify-between gap-3">
              <p className="text-xs text-muted">
                {hayAjustes
                  ? 'Lo marcado como “Ajustado” manda sobre su rol. Lo demás sigue lo que definas para el rol.'
                  : `Tiene los permisos de ${ROL_LABEL[usuario.role]}. Cambia aquí lo que deba ser distinto.`}
              </p>
              {hayAjustes && (
                <button
                  type="button"
                  disabled={guardando}
                  onClick={() => guardar(`/permisos/usuario/${usuario.id}`, { method: 'DELETE' })}
                  className="btn-ghost h-9 px-3 text-xs shrink-0"
                >
                  Volver a los del rol
                </button>
              )}
            </div>
          )}
          {estado.usuarios.length === 0 && (
            <p className="text-xs text-muted">Todavía no hay cajeros ni meseros activos. Créalos en Usuarios.</p>
          )}
        </div>
      )}

      {valores &&
        GRUPOS_PERMISOS.map((grupo) => (
          <section key={grupo.titulo}>
            <h2 className="text-sm font-semibold text-muted mb-2">{grupo.titulo}</h2>
            <div className="card divide-y divide-edge">
              {grupo.permisos
                .filter((p) => !p.modulo || session?.tenant[p.modulo])
                .map((p) => (
                  <div key={p.key}>
                    <FilaPermiso
                      permiso={p}
                      activo={valores[p.key]}
                      ajustado={p.key in ajustes}
                      disabled={guardando}
                      onClick={() => alternar(p.key)}
                      className="p-4"
                    />
                    {p.subpermisos && (
                      <div className="ml-4 mb-3 mr-4 border-l-2 border-edge pl-4 space-y-1">
                        {p.subpermisos.map((sub) => (
                          // Con el padre apagado el hijo no cuenta (lo bloquea
                          // el servidor igual): se atenua y no se puede tocar.
                          <FilaPermiso
                            key={sub.key}
                            permiso={sub}
                            activo={valores[p.key] && valores[sub.key]}
                            ajustado={sub.key in ajustes}
                            disabled={guardando || !valores[p.key]}
                            onClick={() => alternar(sub.key)}
                            className={`py-2.5 ${valores[p.key] ? '' : 'opacity-50'}`}
                          />
                        ))}
                      </div>
                    )}
                  </div>
                ))}
            </div>
          </section>
        ))}

      {valores && (
        <p className="text-xs text-muted">
          Siempre son solo del administrador: esta configuración, la merma, la carga masiva, suspender o eliminar productos y
          el cupo de fiado.
        </p>
      )}
    </div>
  )
}

function FilaPermiso({ permiso, activo, ajustado, disabled, onClick, className }) {
  return (
    <div className={`flex items-center gap-4 ${className}`}>
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium">
          {permiso.titulo}
          {ajustado && (
            <span className="ml-2 text-[11px] font-semibold text-amberText border border-amber/40 bg-amber/10 rounded-pill px-2 py-0.5">
              Ajustado
            </span>
          )}
        </p>
        <p className="text-xs text-muted mt-0.5">{permiso.descripcion}</p>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={Boolean(activo)}
        aria-label={permiso.titulo}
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
    </div>
  )
}
