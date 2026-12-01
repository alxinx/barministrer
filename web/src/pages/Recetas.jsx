import { useEffect, useMemo, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { api, money } from '../lib/api'
import { getCategories, invalidateCategories } from '../lib/categoriesStore'
import { categoryTree, flattenCategories } from '../lib/categories'
import { resizeProductImage } from '../lib/image'
import { esCantidadEnMedios, unidadesDisponibles } from '../lib/recetas'
import { useAuth } from '../context/AuthContext'
import AvisoFacturasVinculadas from '../components/AvisoFacturasVinculadas'
import { Icon } from '../components/Icons'
import PinField from '../components/PinField'
import MoneyInput from '../components/MoneyInput'
import CategoriaForm from '../components/CategoriaForm'
import InsumoForm from '../components/InsumoForm'
import { usePinVerificado } from '../hooks/usePinVerificado'
import { useRecargaEnVivo, AREAS_MERCANCIA } from '../hooks/useRecargaEnVivo'

const CLAVE_VISTA = 'licorplus:recetas:vista'

// Cuanto cuesta 1 unidadInventario de un insumo: costoCompra es el costo de
// 1 unidadCompra, factorConversion dice cuantas unidadInventario hay en esa
// unidadCompra (misma logica que api/src/lib/unidades.js, pero aqui solo
// para la vista previa instantanea -- el costo que de verdad manda siempre
// viene recalculado del servidor en cada guardado).
function factorConversion(unidades, unidadCompra, unidadInventario) {
  const compra = unidades.find((u) => u.codigo === unidadCompra)
  const inv = unidades.find((u) => u.codigo === unidadInventario)
  if (!compra || !inv || compra.magnitud !== inv.magnitud) return null
  if (compra.factor == null || inv.factor == null) return null
  return compra.factor / inv.factor
}
function costoUnitario(insumo, unidades) {
  if (insumo.costoUnidadInventario != null) return Number(insumo.costoUnidadInventario) || 0
  // Insumo sin conversion fija (se compra por unidad o por paquete sin un
  // tamano universal, ej. lechugas por unidad o pan por paquete, y se
  // cuenta en otra magnitud/cantidad): no hay conversion fija, asi que el
  // promedio declarado a mano hace de factor.
  let factor = factorConversion(unidades, insumo.unidadCompra, insumo.unidadInventario)
  if (factor === null && insumo.cantidadPromedioPorUnidad) factor = Number(insumo.cantidadPromedioPorUnidad)
  return factor ? Number(insumo.costoCompra) / factor : 0
}
function nombreUnidad(codigo, unidades) {
  return unidades.find((u) => u.codigo === codigo)?.nombre.split(' ')[0] || codigo
}
// Un ingrediente es un INSUMO (limón, sal: se cuenta en su unidad de
// inventario y acepta medios) o un PRODUCTO sellado del catálogo (la
// cerveza de la michelada: se descuenta del mismo stock que vende la barra,
// siempre en unidades enteras -- ver CLAUDE.md). Asi no hay que crear
// "cerveza" como insumo y como producto a la vez.
function claveIngrediente(it) {
  return it.insumo ? `i:${it.insumo.id}` : `v:${it.variant.id}`
}
function nombreIngrediente(it) {
  return it.insumo ? it.insumo.name : `${it.producto.name} · ${it.variant.name}`
}
function costoIngrediente(it, unidades) {
  return it.insumo ? costoUnitario(it.insumo, unidades) : Number(it.variant.cost) || 0
}
function unidadIngrediente(it, unidades) {
  return it.insumo ? nombreUnidad(it.insumo.unidadInventario, unidades) : 'Unidad'
}
function cantidadValida(it) {
  const n = Number(it.qty)
  if (!(n > 0)) return false
  return it.insumo ? esCantidadEnMedios(n) : Number.isInteger(n)
}
// Ingredientes guardados -> filas del editor. El producto se busca en el
// catalogo cargado (precio de costo y foto al dia); si ya no esta ahi, se usa
// lo que vino con la receta.
function ingredientesDeReceta(recipeItems, productos) {
  const filas = []
  for (const i of recipeItems || []) {
    if (i.insumoId && i.insumo) {
      filas.push({ insumo: i.insumo, qty: i.qty })
    } else if (i.variantId) {
      const producto = productos.find((p) => p.variants?.some((v) => v.id === i.variantId))
      const variant = producto?.variants.find((v) => v.id === i.variantId) || i.variant
      filas.push({ variant, producto: producto || i.variant?.product || { name: 'Producto' }, qty: i.qty })
    }
  }
  return filas
}

function avisoSinCosto(nombres) {
  const cuales = nombres.length === 1 ? `"${nombres[0]}": no tiene` : `${nombres.length} ingredientes: no tienen`
  return `El costo y el margen no incluyen ${cuales} costo registrado, así que el margen real es menor. Regístralo en Insumos o con una compra.`
}
// "0.5" con punto, al lado de precios con punto de miles ($5.817), se puede
// leer mal. Debajo del campo se dice en palabras: "media", "1 y media".
function cantidadEnPalabras(qty) {
  const n = Number(qty)
  if (!esCantidadEnMedios(n) || Number.isInteger(n) || n <= 0) return ''
  const entero = Math.floor(n)
  return entero === 0 ? 'media' : `${entero} y media`
}

const TABS = [
  { n: 1, label: 'Información general' },
  { n: 2, label: 'Receta y costos' },
  { n: 3, label: 'Variantes y complementos' },
  { n: 4, label: 'Indicadores' },
]

export default function Recetas() {
  const { session } = useAuth()
  const location = useLocation()
  const navigate = useNavigate()
  const [products, setProducts] = useState([])
  const [categories, setCategories] = useState([])
  const [insumos, setInsumos] = useState([])
  const [categoriasInsumo, setCategoriasInsumo] = useState([])
  const [unidades, setUnidades] = useState([])
  const [search, setSearch] = useState('')
  // Cuadros o lista: solo cuenta abajo de xl, donde la lista ocupa todo el
  // ancho (el editor se abre como modal). Desde xl la lista es la columna
  // angosta de la izquierda y siempre va en filas. Se recuerda por equipo,
  // igual que en Productos.
  const [vista, setVista] = useState(() => {
    try {
      return localStorage.getItem(CLAVE_VISTA) === 'grid' ? 'grid' : 'list'
    } catch {
      return 'list'
    }
  })

  function cambiarVista(nuevaVista) {
    setVista(nuevaVista)
    try {
      localStorage.setItem(CLAVE_VISTA, nuevaVista)
    } catch {
      // La vista sigue funcionando aunque el navegador no permita guardar preferencias.
    }
  }
  // ProductoForm (en /productos) manda aqui cuando el operador marca "es una
  // receta" en vez de un producto real: se captura UNA sola vez con el
  // inicializador perezoso (no en cada render) y el state de la navegacion se
  // limpia enseguida, para que volver a "Nueva receta" despues no reaplique
  // este mismo precargado.
  const [prefillReceta] = useState(() => location.state?.prefillReceta || null)
  const [selectedId, setSelectedId] = useState(() => (location.state?.prefillReceta ? 'new' : undefined))

  useEffect(() => {
    if (location.state?.prefillReceta) {
      navigate(location.pathname, { replace: true, state: null })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    load()
  }, [])

  // Stock y unidades disponibles cambian con ventas, compras y mermas de
  // cualquier equipo: se vuelven a pedir al servidor (ver useRecargaEnVivo).
  useRecargaEnVivo(load, { areas: AREAS_MERCANCIA })

  async function load() {
    const [p, c, i, ci, u] = await Promise.all([
      api('/products'),
      getCategories(session?.tenant.id),
      api('/insumos'),
      api('/insumo-categorias'),
      api('/insumos/unidades'),
    ])
    setProducts(p)
    setCategories(c)
    setInsumos(i)
    setCategoriasInsumo(ci)
    setUnidades(u)
  }

  // Productos sellados que pueden ir como ingrediente (la cerveza de la
  // michelada). Una receta no puede ser ingrediente de otra.
  const productosSellados = useMemo(() => products.filter((p) => p.kind === 'STOCK' && p.active !== false), [products])

  const recetas = useMemo(() => {
    const term = search.trim().toLowerCase()
    return products
      .filter((p) => p.kind === 'PREPARED')
      .filter(
        (p) =>
          !term ||
          p.name.toLowerCase().includes(term) ||
          p.category?.name.toLowerCase().includes(term) ||
          p.category?.parent?.name.toLowerCase().includes(term)
      )
      .sort((a, b) => a.name.localeCompare(b.name))
  }, [products, search])

  const selected = selectedId && selectedId !== 'new' ? products.find((p) => p.id === selectedId) : null

  // Espera a que recargue la lista ANTES de seleccionar: si no, selectedId
  // cambia con `products` todavia desactualizado, el RecetaEditor remonta
  // (cambia la key) sin encontrar el producto recien creado/guardado en esa
  // lista vieja, y arranca vacio como si fuera "Nueva receta" otra vez.
  async function alGuardar(saved) {
    await load()
    setSelectedId(saved.id)
  }

  // Igual que onCategoriaCreada en InsumoForm: la categoria recien creada se
  // suma a la lista en memoria (para que aparezca ya seleccionada sin
  // esperar otro round-trip) y se invalida el cache compartido para que el
  // resto de pantallas (Productos, etc.) la vean la proxima vez que lo pidan.
  function categoriaCreada(categoria) {
    setCategories((prev) => [...prev, categoria])
    invalidateCategories()
  }

  // Insumo/categoria de insumo matriculados al vuelo desde el buscador de
  // ingredientes (ver "¿No lo encuentras? Matricúlalo" en RecetaEditor, mismo
  // patron que Compras.jsx): se suman a la lista en memoria para que
  // aparezcan ya mismo, sin esperar otro round-trip.
  function onInsumoCreado(i) {
    setInsumos((prev) => [...prev, i])
  }
  function onCategoriaInsumoCreada(c) {
    setCategoriasInsumo((prev) => [...prev, c])
  }

  return (
    <div className="p-5 md:p-7 max-w-[1500px] mx-auto">
      <header className="mb-6">
        <p className="text-xs text-muted mb-1">Inventario &gt; Recetas y preparaciones</p>
        <h1 className="text-2xl font-bold">Recetas y preparaciones</h1>
        <p className="text-muted text-sm mt-1">Define la composición de tus productos.</p>
      </header>

      {/* Dos columnas solo desde xl (1280px): a 1024px (lg) el editor de
          receta quedaba demasiado angosto. Abajo de xl, el editor (nueva
          receta o una existente) se abre como modal en vez de apretarse al
          lado de la lista -- mismo patron que /compras. */}
      <div className="grid grid-cols-1 xl:grid-cols-[300px_1fr] xl:gap-5 items-start">
        <div className="card p-4 space-y-3">
          <div className="flex items-center gap-2">
            <div className="relative flex-1">
              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted">
                <Icon.search />
              </span>
              <input
                className="field pl-10"
                placeholder="Buscar receta…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
            <div
              className="xl:hidden flex items-center gap-0.5 border border-edge rounded-lg p-0.5 shrink-0"
              role="group"
              aria-label="Forma de ver las recetas"
            >
              {[
                ['grid', 'Ver en cuadros', Icon.grid],
                ['list', 'Ver en lista', Icon.list],
              ].map(([valor, etiqueta, Ico]) => (
                <button
                  key={valor}
                  type="button"
                  onClick={() => cambiarVista(valor)}
                  aria-label={etiqueta}
                  aria-pressed={vista === valor}
                  className={`w-9 h-9 rounded-md grid place-items-center focus-visible:outline focus-visible:outline-2 focus-visible:outline-amber ${
                    vista === valor ? 'bg-amber text-night' : 'text-muted hover:text-ink'
                  }`}
                >
                  <Ico width={16} height={16} />
                </button>
              ))}
            </div>
          </div>

          <div
            className={`max-h-[60vh] overflow-y-auto ${
              vista === 'grid'
                ? 'grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-2 xl:block xl:space-y-1.5'
                : 'space-y-1.5'
            }`}
          >
            {recetas.map((p) => (
              <button
                key={p.id}
                type="button"
                onClick={() => setSelectedId(p.id)}
                className={`w-full flex text-left p-2.5 rounded-xl border transition-colors ${
                  vista === 'grid' ? 'flex-col gap-2 xl:flex-row xl:items-center xl:gap-2.5' : 'items-center gap-2.5'
                } ${
                  selectedId === p.id ? 'bg-amber/10 border-amber/40' : 'bg-raised border-edge hover:border-amber/30'
                }`}
              >
                <span
                  className={`w-10 h-10 rounded-lg overflow-hidden shrink-0 grid place-items-center bg-canvas border border-edge ${
                    p.active ? '' : 'opacity-40 grayscale'
                  }`}
                >
                  {p.imageUrl ? (
                    <img src={p.imageUrl} alt="" className="w-full h-full object-cover" />
                  ) : (
                    <Icon.box width={16} height={16} className="text-muted" />
                  )}
                </span>
                <div className={`min-w-0 flex-1 ${p.active ? '' : 'opacity-50'}`}>
                  <p className={`text-sm font-medium truncate ${p.active ? '' : 'line-through'}`}>{p.name}</p>
                  <p className={`text-xs text-muted ${p.active ? '' : 'line-through'}`}>{money(p.recipe?.price || 0)}</p>
                </div>
                <div
                  className={`flex gap-1 shrink-0 ${
                    vista === 'grid'
                      ? 'flex-row-reverse items-center justify-between xl:flex-col xl:items-end xl:justify-start'
                      : 'flex-col items-end'
                  }`}
                >
                  <span className={`w-2 h-2 rounded-full ${p.available ? 'bg-libre' : 'bg-muted'}`} />
                  {!p.active ? (
                    <span className="text-[10px] font-semibold uppercase tracking-wide text-muted">Suspendido</span>
                  ) : (() => {
                    const alcanza = unidadesDisponibles(p.recipe?.items)
                    if (alcanza === null) return null
                    return (
                      <span
                        className={`text-[10px] font-semibold whitespace-nowrap ${
                          alcanza === 0 ? 'text-ocupada' : alcanza <= 3 ? 'text-amberText' : 'text-muted'
                        }`}
                      >
                        {alcanza === 0 ? 'Sin stock' : `${alcanza} und.`}
                      </span>
                    )
                  })()}
                </div>
              </button>
            ))}
            {recetas.length === 0 && (
              <p className="text-xs text-muted text-center py-6">
                {products.some((p) => p.kind === 'PREPARED') ? 'No hay recetas con ese filtro.' : 'Todavía no hay recetas.'}
              </p>
            )}
          </div>

          <button type="button" onClick={() => setSelectedId('new')} className="btn-primary w-full">
            <Icon.plus width={16} height={16} /> Nueva receta
          </button>
        </div>

        {selectedId === undefined ? (
          <div className="hidden xl:block card p-10 text-center text-muted text-sm">
            Elige una receta de la lista, o crea una nueva.
          </div>
        ) : (
          <>
            <button
              type="button"
              onClick={() => setSelectedId(undefined)}
              className="xl:hidden fixed top-4 right-4 z-[60] w-9 h-9 rounded-full bg-raised border border-edge
                         grid place-items-center text-muted hover:text-ink"
            >
              <Icon.x width={16} height={16} />
            </button>
            <div
              className="fixed inset-0 z-50 bg-black/60 p-4 overflow-y-auto
                         xl:static xl:inset-auto xl:z-auto xl:bg-transparent xl:p-0 xl:overflow-visible"
            >
              <div className="max-w-5xl mx-auto xl:max-w-none xl:mx-0">
                <RecetaEditor
                  key={selectedId}
                  product={selected}
                  prefill={selectedId === 'new' ? prefillReceta : null}
                  categories={categories}
                  insumos={insumos}
                  productos={productosSellados}
                  categoriasInsumo={categoriasInsumo}
                  unidades={unidades}
                  onCreated={alGuardar}
                  onSaved={alGuardar}
                  onEliminada={async () => {
                    setSelectedId(undefined)
                    await load()
                  }}
                  onCategoriaCreada={categoriaCreada}
                  onInsumoCreado={onInsumoCreado}
                  onCategoriaInsumoCreada={onCategoriaInsumoCreada}
                  onCancel={() => setSelectedId(undefined)}
                />
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  )
}

function RecetaEditor({
  product,
  prefill,
  categories,
  insumos,
  productos,
  categoriasInsumo,
  unidades,
  onCreated,
  onSaved,
  onEliminada,
  onCategoriaCreada,
  onInsumoCreado,
  onCategoriaInsumoCreada,
  onCancel,
}) {
  const { session } = useAuth()
  const esAdminReal = session?.user.role === 'ADMIN'
  // Interruptor que solo prende plataforma (Tenant.permiteEliminarRecetas),
  // aparte del de productos: sin el, solo se puede suspender.
  const permiteEliminar = Boolean(session?.tenant.permiteEliminarRecetas)
  const esNueva = !product
  const [tab, setTab] = useState(1)
  const [indicadores, setIndicadores] = useState(null)
  const [cargandoIndicadores, setCargandoIndicadores] = useState(false)
  const [errorIndicadores, setErrorIndicadores] = useState('')
  const [intentoIndicadores, setIntentoIndicadores] = useState(0)

  useEffect(() => {
    if (!product?.id) return undefined
    let vigente = true
    setIndicadores(null)
    setCargandoIndicadores(true)
    setErrorIndicadores('')
    api(`/products/${product.id}/indicators`)
      .then((data) => {
        if (vigente) setIndicadores(data)
      })
      .catch((requestError) => {
        if (vigente) setErrorIndicadores(requestError.message || 'No se pudieron cargar los indicadores')
      })
      .finally(() => {
        if (vigente) setCargandoIndicadores(false)
      })
    return () => {
      vigente = false
    }
  }, [product?.id, intentoIndicadores])

  const [name, setName] = useState(product?.name || prefill?.name || '')
  const [categoryId, setCategoryId] = useState(product?.categoryId || prefill?.categoryId || '')
  const [description, setDescription] = useState(product?.description || '')
  const [price, setPrice] = useState(product?.recipe?.price || '')
  const [imageUrl, setImageUrl] = useState(product?.imageUrl || prefill?.imageUrl || '')
  const [ingredientesRecuperables, setIngredientesRecuperables] = useState(
    Boolean(product?.recipe?.ingredientesRecuperables)
  )
  // true por defecto (ver Recipe.permiteVentaSinStock): mantiene el "nunca
  // bloquear una venta" del resto del dominio salvo que se apague aqui.
  const [permiteVentaSinStock, setPermiteVentaSinStock] = useState(
    product?.recipe?.permiteVentaSinStock ?? true
  )
  // true por defecto (ver Recipe.preparaEnCocina): sale en la comanda de
  // cocina. Se apaga en lo que se sirve en la barra (shot, coctel).
  const [preparaEnCocina, setPreparaEnCocina] = useState(product?.recipe?.preparaEnCocina ?? true)
  const [subiendoImagen, setSubiendoImagen] = useState(false)

  const [items, setItems] = useState(() => ingredientesDeReceta(product?.recipe?.items, productos))
  // Ingredientes por ml (shots heredados, ver CLAUDE.md: OpenContainer no
  // existe). Este editor no los muestra, pero se reenvian intactos al
  // guardar: antes se perdian en silencio al editar la receta.
  const ingredientesMl = (product?.recipe?.items || []).filter((i) => i.sourceProductId && i.ml)
  const [buscarInsumo, setBuscarInsumo] = useState('')
  // Nombre con el que se abre el modal de "matricular insumo" (null =
  // cerrado) -- igual que en Compras.jsx, precargado con lo ya escrito.
  const [matriculandoInsumo, setMatriculandoInsumo] = useState(null)

  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const [confirmandoSuspender, setConfirmandoSuspender] = useState(false)
  const [confirmandoEliminar, setConfirmandoEliminar] = useState(false)
  const [facturasCargadas, setFacturasCargadas] = useState(false)
  const [confirmandoGuardar, setConfirmandoGuardar] = useState(false)
  const [agregandoCategoria, setAgregandoCategoria] = useState(false)
  const {
    pin,
    setPin,
    valido: pinValido,
    verificando: verificandoPin,
    error: pinError,
    bloqueado: pinBloqueado,
    segundosRestantes: pinSegundosRestantes,
    reset: resetPin,
  } = usePinVerificado()

  const options = useMemo(() => flattenCategories(categoryTree(categories)), [categories])

  // Que cambio de verdad contra lo que ya estaba guardado -- null en "Nueva
  // receta" (ahi no hay un "antes" contra que comparar). El boton "Guardar
  // cambios" solo aparece si esta lista no esta vacia, y el modal de PIN
  // lista exactamente esto para que el encargado sepa que esta autorizando.
  const cambios = useMemo(() => {
    if (esNueva) return null
    const lista = []
    if (name.trim() !== product.name) {
      lista.push({ campo: 'Nombre', antes: product.name, despues: name.trim() })
    }
    if (categoryId !== product.categoryId) {
      lista.push({
        campo: 'Categoría',
        antes: options.find((c) => c.id === product.categoryId)?.name || '—',
        despues: options.find((c) => c.id === categoryId)?.name || '—',
      })
    }
    const descOriginal = product.description || ''
    if (description.trim() !== descOriginal) {
      lista.push({ campo: 'Descripción', antes: descOriginal || '(vacía)', despues: description.trim() || '(vacía)' })
    }
    if ((imageUrl || '') !== (product.imageUrl || '')) {
      lista.push({
        campo: 'Imagen',
        antes: product.imageUrl ? 'Con imagen' : 'Sin imagen',
        despues: imageUrl ? 'Con imagen' : 'Sin imagen',
      })
    }
    if (Number(price) !== Number(product.recipe?.price || 0)) {
      lista.push({
        campo: 'Precio de venta',
        antes: money(Number(product.recipe?.price || 0)),
        despues: money(Number(price) || 0),
      })
    }
    if (ingredientesRecuperables !== Boolean(product.recipe?.ingredientesRecuperables)) {
      lista.push({
        campo: 'Ingredientes recuperables al anular',
        antes: Boolean(product.recipe?.ingredientesRecuperables) ? 'Sí' : 'No',
        despues: ingredientesRecuperables ? 'Sí' : 'No',
      })
    }
    if (permiteVentaSinStock !== (product.recipe?.permiteVentaSinStock ?? true)) {
      lista.push({
        campo: 'Permitir vender sin stock de insumo',
        antes: (product.recipe?.permiteVentaSinStock ?? true) ? 'Sí' : 'No',
        despues: permiteVentaSinStock ? 'Sí' : 'No',
      })
    }
    if (preparaEnCocina !== (product.recipe?.preparaEnCocina ?? true)) {
      lista.push({
        campo: 'Preparación en cocina',
        antes: (product.recipe?.preparaEnCocina ?? true) ? 'Sí' : 'No',
        despues: preparaEnCocina ? 'Sí' : 'No',
      })
    }

    const originales = ingredientesDeReceta(product.recipe?.items, productos)
    const porIdOriginal = new Map(originales.map((it) => [claveIngrediente(it), Number(it.qty)]))
    const porIdActual = new Map(items.map((it) => [claveIngrediente(it), Number(it.qty)]))
    for (const it of items) {
      const antes = porIdOriginal.get(claveIngrediente(it))
      const unidad = unidadIngrediente(it, unidades).toLowerCase()
      if (antes === undefined) {
        lista.push({ campo: 'Ingrediente agregado', despues: `${nombreIngrediente(it)} · ${it.qty} ${unidad}` })
      } else if (antes !== Number(it.qty)) {
        lista.push({
          campo: 'Cantidad de ' + nombreIngrediente(it),
          antes: `${antes} ${unidad}`,
          despues: `${it.qty} ${unidad}`,
        })
      }
    }
    for (const it of originales) {
      if (!porIdActual.has(claveIngrediente(it))) {
        lista.push({ campo: 'Ingrediente quitado', antes: nombreIngrediente(it) })
      }
    }
    return lista
  }, [
    esNueva,
    product,
    name,
    categoryId,
    description,
    imageUrl,
    price,
    ingredientesRecuperables,
    permiteVentaSinStock,
    preparaEnCocina,
    items,
    options,
    productos,
    unidades,
  ])

  const hayCambios = esNueva || cambios.length > 0

  // Un solo buscador para insumos y productos sellados: cada opcion ya es
  // la fila que se agregaria (misma forma que `items`).
  const coincidencias = useMemo(() => {
    const term = buscarInsumo.trim().toLowerCase()
    if (!term) return []
    const yaAgregados = new Set(items.map(claveIngrediente))
    // Suspendido = no se agrega a recetas nuevas; una receta que ya lo
    // tiene lo conserva (ver suspender en insumos.js).
    const deInsumos = insumos
      .filter((i) => i.active && i.name.toLowerCase().includes(term))
      .map((insumo) => ({ insumo, qty: 1, detalle: insumo.categoria?.name || 'Insumo' }))
    const deProductos = productos.flatMap((p) =>
      p.variants
        .filter((v) => v.active !== false)
        .filter((v) => p.name.toLowerCase().includes(term) || v.name.toLowerCase().includes(term))
        .map((variant) => ({ variant, producto: p, qty: 1, detalle: `${variant.stock} en stock` }))
    )
    return [...deInsumos, ...deProductos].filter((it) => !yaAgregados.has(claveIngrediente(it))).slice(0, 8)
  }, [buscarInsumo, insumos, productos, items])

  const costoTotal = items.reduce((sum, it) => sum + costoIngrediente(it, unidades) * Number(it.qty || 0), 0)
  const sinCosto = items.filter((it) => costoIngrediente(it, unidades) <= 0).map(nombreIngrediente)
  const precioNum = Number(price) || 0
  const margen = precioNum - costoTotal
  const margenPct = precioNum > 0 ? (margen / precioNum) * 100 : 0
  const pctIngredientes = precioNum > 0 ? (costoTotal / precioNum) * 100 : 0
  const maximoIndicadores = Math.max(...(indicadores?.dias || []).map((dia) => dia.porcentaje), 0)

  function agregarIngrediente({ detalle, ...fila }) {
    setItems((prev) => [...prev, fila])
    setBuscarInsumo('')
  }
  // Un insumo recien matriculado desde el buscador entra como ingrediente.
  function agregarInsumo(insumo) {
    agregarIngrediente({ insumo, qty: 1 })
  }
  function setQty(clave, qty) {
    setItems((prev) => prev.map((it) => (claveIngrediente(it) === clave ? { ...it, qty } : it)))
  }
  function quitarItem(clave) {
    setItems((prev) => prev.filter((it) => claveIngrediente(it) !== clave))
  }

  async function subirImagen(e) {
    const file = e.target.files?.[0]
    if (!file) return
    setSubiendoImagen(true)
    setError('')
    try {
      const webp = await resizeProductImage(file)
      const { imageUrl: url } = await api('/products/image', { method: 'POST', body: { image: webp } })
      setImageUrl(url)
    } catch (err) {
      setError(err.message)
    } finally {
      setSubiendoImagen(false)
    }
  }

  async function suspender() {
    if (!pinValido) return
    setSaving(true)
    try {
      const saved = await api(`/products/${product.id}/suspend`, {
        method: 'PATCH',
        body: { active: !product.active, pin },
      })
      setConfirmandoSuspender(false)
      resetPin()
      await onSaved(saved)
    } catch (err) {
      setError(err.message)
    } finally {
      // finally, no solo en el catch: onSaved no remonta este componente (el
      // id seleccionado no cambia al suspender), asi que si solo se apagaba
      // en el catch, el boton "Guardar cambios" se quedaba en "Guardando…"
      // para siempre despues de un suspender/reactivar exitoso.
      setSaving(false)
    }
  }

  // Eliminar nunca es un DELETE de verdad: es Product.deletedAt (ver DELETE
  // /products/:id), asi que las facturas que ya la incluyen no se rompen.
  // Solo plataforma puede restaurarla despues.
  async function eliminar() {
    if (!pinValido) return
    setError('')
    setSaving(true)
    try {
      await api(`/products/${product.id}`, { method: 'DELETE', body: { pin } })
      resetPin()
      await onEliminada()
    } catch (err) {
      setError(err.message)
      setSaving(false)
    }
  }

  function cancelarEliminar() {
    setConfirmandoEliminar(false)
    setFacturasCargadas(false)
    resetPin()
    setError('')
  }

  // Compartidas entre "Guardar"/"Crear receta" y los botones "Siguiente" de
  // cada seccion, para que el flujo por pasos valide lo mismo que el guardado
  // final en vez de dejar avanzar con datos invalidos que solo se notan al
  // final.
  function errorInfoGeneral() {
    if (!name.trim()) return 'La receta necesita un nombre'
    if (!categoryId) return 'Elige una categoría'
    if (price === '' || price === null || Number.isNaN(Number(price))) return 'El precio de venta es obligatorio'
    return ''
  }
  function errorIngredientes() {
    // Un shot SI es una receta de un solo ingrediente (Shot Antioqueño =
    // {Antioqueño: 30 ml}, ver CLAUDE.md): lo que hace falta es al menos uno,
    // no dos. Un cóctel o un cubetazo usan el mismo mecanismo con mas lineas.
    if (items.length < 1) return 'La receta necesita al menos un ingrediente'
    if (items.some((it) => !it.qty || Number(it.qty) <= 0)) return 'Ningún ingrediente puede tener cantidad cero o negativa'
    if (items.some((it) => it.insumo && !esCantidadEnMedios(it.qty))) {
      return 'Las cantidades de insumos van en unidades o medias unidades (ej. 0.5, 1, 2.5)'
    }
    if (items.some((it) => !it.insumo && !Number.isInteger(Number(it.qty)))) {
      return 'Un producto como ingrediente va en unidades enteras (1, 2, 3…)'
    }
    return ''
  }

  function siguienteDesdeInfo() {
    const err = errorInfoGeneral()
    if (err) return setError(err)
    setError('')
    setTab(2)
  }
  function siguienteDesdeReceta() {
    const err = errorIngredientes()
    if (err) return setError(err)
    setError('')
    setTab(3)
  }

  // Cualquier cambio a la receta -- crearla, tocar ingredientes, precio o
  // solo el nombre -- pide el PIN de un encargado (decision de Alejo,
  // nov-2026): la receta define el costo real y lo que se descuenta de
  // inventario en cada venta. Primero se valida el formulario (para no pedir
  // PIN y recien ahi mostrar un error de datos), despues se abre el cuadro
  // de confirmacion con el PIN.
  function iniciarGuardar() {
    setError('')
    const errInfo = errorInfoGeneral()
    if (errInfo) {
      setTab(1)
      return setError(errInfo)
    }
    const errItems = errorIngredientes()
    if (errItems) {
      setTab(2)
      return setError(errItems)
    }
    setConfirmandoSuspender(false)
    setConfirmandoGuardar(true)
  }

  function cancelarGuardar() {
    setConfirmandoGuardar(false)
    resetPin()
  }

  async function guardar() {
    if (!pinValido) return
    const body = {
      name: name.trim(),
      categoryId,
      description: description.trim() || null,
      imageUrl: imageUrl || null,
      recipe: {
        price: Number(price),
        items: [
          ...items.map((it) =>
            it.insumo ? { insumoId: it.insumo.id, qty: Number(it.qty) } : { variantId: it.variant.id, qty: Number(it.qty) }
          ),
          ...ingredientesMl.map((i) => ({ sourceProductId: i.sourceProductId, ml: i.ml })),
        ],
        // Solo el ADMIN real manda este campo (ver backend): un cajero con
        // cajeroEditaCatalogo delegado puede crear/editar la receta igual,
        // pero nunca decide si sus ingredientes se recuperan al anular.
        ...(esAdminReal && { ingredientesRecuperables }),
        permiteVentaSinStock,
        preparaEnCocina,
      },
      pin,
    }

    setSaving(true)
    try {
      if (esNueva) {
        const creado = await api('/products', { method: 'POST', body: { ...body, kind: 'PREPARED' } })
        onCreated(creado)
      } else {
        const guardado = await api(`/products/${product.id}`, { method: 'PATCH', body })
        onSaved(guardado)
      }
      setConfirmandoGuardar(false)
      resetPin()
    } catch (err) {
      setError(err.message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="card p-5 space-y-5">
      <header className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <h2 className="text-lg font-bold">{esNueva ? 'Nueva receta' : name || product.name}</h2>
          <p className="text-xs text-muted mt-0.5">
            {esNueva ? 'Crea un producto con receta: ingredientes, costo y precio.' : 'Edita la composición de este producto.'}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {!esNueva && (
            <span
              className={`text-xs font-semibold px-2.5 py-1 rounded-pill border ${
                product.active ? 'text-libre border-libre/40 bg-libre/10' : 'text-muted border-edge bg-raised'
              }`}
            >
              {product.active ? 'Activo' : 'Suspendido'}
            </span>
          )}
          {hayCambios && (
            <button type="button" onClick={iniciarGuardar} disabled={saving} className="btn-primary">
              <Icon.check width={16} height={16} />
              {saving ? 'Guardando…' : esNueva ? 'Crear receta' : 'Guardar cambios'}
            </button>
          )}
        </div>
      </header>

      {confirmandoGuardar && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4" onClick={cancelarGuardar}>
          <div onClick={(e) => e.stopPropagation()} className="card w-full max-w-md p-5 space-y-4 max-h-[85vh] overflow-y-auto">
            <h2 className="text-lg font-bold">{esNueva ? 'Confirmar nueva receta' : 'Confirmar cambios'}</h2>

            {esNueva ? (
              <div className="text-sm bg-raised border border-edge rounded-xl p-3 space-y-1.5">
                <p>
                  <span className="text-muted">Nombre:</span> <span className="font-medium">{name.trim()}</span>
                </p>
                <p>
                  <span className="text-muted">Categoría:</span>{' '}
                  <span className="font-medium">{options.find((c) => c.id === categoryId)?.name || '—'}</span>
                </p>
                <p>
                  <span className="text-muted">Precio de venta:</span>{' '}
                  <span className="font-medium">{money(Number(price) || 0)}</span>
                </p>
                <p>
                  <span className="text-muted">Ingredientes:</span> <span className="font-medium">{items.length}</span>
                </p>
              </div>
            ) : (
              <div className="text-sm bg-raised border border-edge rounded-xl divide-y divide-edge">
                {cambios.map((c, i) => (
                  <div key={i} className="px-3 py-2">
                    <p className="text-xs font-semibold text-muted uppercase tracking-wide">{c.campo}</p>
                    {c.antes !== undefined && c.despues !== undefined ? (
                      <p>
                        <span className="text-ocupada line-through">{c.antes}</span>{' '}
                        <span className="text-muted">→</span> <span className="text-libre font-medium">{c.despues}</span>
                      </p>
                    ) : (
                      <p className={c.antes !== undefined ? 'text-ocupada' : 'text-libre font-medium'}>
                        {c.antes ?? c.despues}
                      </p>
                    )}
                  </div>
                ))}
              </div>
            )}

            <p className="text-xs text-muted">Cualquier cambio a una receta necesita el PIN de un encargado.</p>
            <PinField
              pin={pin}
              onChange={setPin}
              verificando={verificandoPin}
              error={pinError}
              bloqueado={pinBloqueado}
              segundosRestantes={pinSegundosRestantes}
              autoFocus
            />
            <div className="flex gap-2">
              <button type="button" onClick={cancelarGuardar} className="btn-ghost flex-1">
                Cancelar
              </button>
              <button type="button" onClick={guardar} disabled={!pinValido || saving} className="btn-primary flex-1">
                {saving ? 'Guardando…' : 'Confirmar y guardar'}
              </button>
            </div>
          </div>
        </div>
      )}

      {error && (
        <p className="text-sm text-ocupada border border-ocupada/30 bg-ocupada/10 rounded-xl px-3 py-2.5">{error}</p>
      )}

      <div className="flex gap-1 border-b border-edge overflow-x-auto">
        {TABS.map((t) => (
          <button
            key={t.n}
            type="button"
            onClick={() => setTab(t.n)}
            className={`shrink-0 px-3 py-2.5 text-sm font-semibold border-b-2 -mb-px transition-colors ${
              tab === t.n ? 'border-amber text-ink' : 'border-transparent text-muted hover:text-ink'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {tab === 1 && (
        <div className="space-y-4">
          {/* Imagen a la derecha, a 1/5 del ancho, formularios a la
              izquierda -- igual en el modal (abajo de xl) que en el panel
              inline: solo se apila en telefonos angostos (abajo de sm),
              donde una imagen a 1/5 quedaria demasiado chica para ser util. */}
          <div className="grid grid-cols-1 sm:grid-cols-[4fr_1fr] gap-4 sm:gap-6">
            <div className="space-y-4">
              <div>
                <label className="label">Nombre de la receta</label>
                <input className="field" value={name} onChange={(e) => setName(e.target.value)} placeholder="Ej: Sánduche de jamón y queso" autoFocus />
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="label">Categoría</label>
                  <div className="flex gap-2">
                    <select className="field flex-1" value={categoryId} onChange={(e) => setCategoryId(e.target.value)}>
                      <option value="" disabled hidden>
                        Elige una categoría
                      </option>
                      {options.map((c) => (
                        <option key={c.id} value={c.id}>
                          {'— '.repeat(c.depth)}
                          {c.name}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      onClick={() => setAgregandoCategoria(true)}
                      className="btn-ghost h-10 px-3 text-xs whitespace-nowrap"
                    >
                      <Icon.plus width={14} height={14} /> Nueva
                    </button>
                  </div>
                </div>
                <div>
                  <label className="label">Precio de venta</label>
                  <MoneyInput className="field" value={price} onChange={setPrice} />
                </div>
              </div>
              <div>
                <label className="label">Descripción (opcional)</label>
                <textarea
                  className="field resize-none"
                  rows={3}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="Una breve descripción…"
                />
              </div>

              {esAdminReal && (
                <div className="flex items-center justify-between bg-raised border border-edge rounded-xl p-3 gap-3">
                  <div>
                    <p className="text-sm font-medium">¿Los ingredientes se pueden recuperar si se devuelve este producto?</p>
                    <p className="text-xs text-muted mt-0.5">
                      Actívalo solo si el producto puede volver al inventario sin haberse preparado (ej. combo
                      sellado). Para comidas y bebidas preparadas, déjalo desactivado.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setIngredientesRecuperables((v) => !v)}
                    aria-pressed={ingredientesRecuperables}
                    aria-label="¿Los ingredientes se pueden recuperar si se devuelve este producto?"
                    className={`h-7 w-12 rounded-pill relative transition-colors shrink-0 ${
                      ingredientesRecuperables ? 'bg-amber' : 'bg-raised border border-edge'
                    }`}
                  >
                    <span
                      className={`absolute top-0.5 left-0.5 w-6 h-6 rounded-full transition-transform ${
                        ingredientesRecuperables ? 'translate-x-5 bg-night' : 'bg-muted'
                      }`}
                    />
                  </button>
                </div>
              )}

              <div className="flex items-center justify-between bg-raised border border-edge rounded-xl p-3 gap-3">
                <div>
                  <p className="text-sm font-medium">Permitir vender sin stock de insumo</p>
                  <p className="text-xs text-muted mt-0.5">
                    Activado (recomendado): se puede seguir vendiendo aunque falte algún ingrediente, igual que el
                    resto del catálogo. Desactívalo solo si de verdad no se puede preparar sin ese insumo real —
                    ahí la venta se bloquea si no alcanza.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setPermiteVentaSinStock((v) => !v)}
                  aria-pressed={permiteVentaSinStock}
                  aria-label="Permitir vender sin stock de insumo"
                  className={`h-7 w-12 rounded-pill relative transition-colors shrink-0 ${
                    permiteVentaSinStock ? 'bg-amber' : 'bg-raised border border-edge'
                  }`}
                >
                  <span
                    className={`absolute top-0.5 left-0.5 w-6 h-6 rounded-full transition-transform ${
                      permiteVentaSinStock ? 'translate-x-5 bg-night' : 'bg-muted'
                    }`}
                  />
                </button>
              </div>

              <div className="flex items-center justify-between bg-raised border border-edge rounded-xl p-3 gap-3">
                <div>
                  <p className="text-sm font-medium">Preparación en cocina</p>
                  <p className="text-xs text-muted mt-0.5">
                    Activado: al venderlo se habilita “Imprimir comanda” para mandarlo a la cocina. Desactívalo en
                    lo que se sirve en la barra (shots, cócteles, cubetazos).
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setPreparaEnCocina((v) => !v)}
                  aria-pressed={preparaEnCocina}
                  aria-label="Preparación en cocina"
                  className={`h-7 w-12 rounded-pill relative transition-colors shrink-0 ${
                    preparaEnCocina ? 'bg-amber' : 'bg-raised border border-edge'
                  }`}
                >
                  <span
                    className={`absolute top-0.5 left-0.5 w-6 h-6 rounded-full transition-transform ${
                      preparaEnCocina ? 'translate-x-5 bg-night' : 'bg-muted'
                    }`}
                  />
                </button>
              </div>

              {!esNueva && esAdminReal && (
                <div className="flex items-center justify-between bg-raised border border-edge rounded-xl p-3">
                  <div>
                    <p className="text-sm font-medium">{product.active ? 'Producto disponible' : 'Producto suspendido'}</p>
                    <p className="text-xs text-muted">
                      {product.active ? 'Puede venderse en el punto de venta.' : 'No aparece en ningún pedido.'}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      cancelarEliminar()
                      setConfirmandoSuspender(true)
                    }}
                    className={`btn-ghost shrink-0 ${product.active ? 'text-ocupada' : 'text-libre'}`}
                  >
                    {product.active ? 'Suspender' : 'Reactivar'}
                  </button>
                </div>
              )}

              {confirmandoSuspender && (
                <div className="space-y-3 bg-raised border border-edge rounded-xl p-3">
                  <p className="text-xs text-muted">
                    {product.active ? 'Suspenderlo lo quita de los pedidos de inmediato.' : 'Vuelve a aparecer en los pedidos.'}{' '}
                    Necesita el PIN del encargado.
                  </p>
                  <PinField
                    pin={pin}
                    onChange={setPin}
                    verificando={verificandoPin}
                    error={pinError}
                    bloqueado={pinBloqueado}
                    segundosRestantes={pinSegundosRestantes}
                    autoFocus
                  />
                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setConfirmandoSuspender(false)
                        resetPin()
                      }}
                      className="btn-ghost flex-1"
                    >
                      Cancelar
                    </button>
                    <button type="button" onClick={suspender} disabled={!pinValido || saving} className="btn-danger flex-1">
                      {product.active ? 'Suspender' : 'Reactivar'}
                    </button>
                  </div>
                </div>
              )}

              {!esNueva && esAdminReal && permiteEliminar && !confirmandoEliminar && (
                <div className="flex items-center justify-between bg-raised border border-edge rounded-xl p-3">
                  <div>
                    <p className="text-sm font-medium">Eliminar receta</p>
                    <p className="text-xs text-muted">Desaparece del catálogo. Solo plataforma puede restaurarla.</p>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setConfirmandoSuspender(false)
                      resetPin()
                      setConfirmandoEliminar(true)
                    }}
                    className="btn-ghost shrink-0 text-ocupada"
                  >
                    <Icon.trash width={16} height={16} />
                    Eliminar
                  </button>
                </div>
              )}

              {confirmandoEliminar && (
                <div className="space-y-3 bg-raised border border-edge rounded-xl p-3">
                  <p className="text-xs text-muted">
                    ¿Eliminar "{product.name}"? Desaparece por completo de recetas y de la venta. No lo puedes deshacer
                    tú mismo: solo plataforma puede restaurarla. Necesita el PIN del encargado.
                  </p>
                  <AvisoFacturasVinculadas productId={product.id} tipo="receta" onCargado={() => setFacturasCargadas(true)} />
                  <PinField
                    pin={pin}
                    onChange={setPin}
                    verificando={verificandoPin}
                    error={pinError}
                    bloqueado={pinBloqueado}
                    segundosRestantes={pinSegundosRestantes}
                    autoFocus
                  />
                  <div className="flex gap-2">
                    <button type="button" onClick={cancelarEliminar} className="btn-ghost flex-1">
                      Cancelar
                    </button>
                    <button
                      type="button"
                      onClick={eliminar}
                      disabled={!pinValido || saving || !facturasCargadas}
                      className="btn-danger flex-1"
                    >
                      {saving ? 'Eliminando…' : 'Eliminar receta'}
                    </button>
                  </div>
                </div>
              )}
            </div>

            <div>
              <label className="label">Imagen del producto</label>
              <span className="w-full aspect-square rounded-xl grid place-items-center overflow-hidden bg-raised border border-edge">
                {imageUrl ? (
                  <img src={imageUrl} alt="" className="w-full h-full object-cover" />
                ) : (
                  <Icon.box width={28} height={28} className="text-muted" />
                )}
              </span>
              <label className="btn-ghost cursor-pointer text-xs w-full justify-center mt-2">
                {subiendoImagen ? 'Subiendo…' : imageUrl ? 'Cambiar imagen' : 'Subir imagen'}
                <input type="file" accept="image/*" className="hidden" onChange={subirImagen} disabled={subiendoImagen} />
              </label>
            </div>
          </div>

          <div className="flex justify-end">
            <button type="button" onClick={siguienteDesdeInfo} className="btn-ghost">
              Siguiente: Receta y costos <Icon.chevronRight width={16} height={16} />
            </button>
          </div>
        </div>
      )}

      {tab === 2 && (
        <div className="space-y-4">
          <div className="relative">
            <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted">
              <Icon.search />
            </span>
            <input
              className="field pl-10"
              placeholder="Buscar insumo o producto para agregar…"
              value={buscarInsumo}
              onChange={(e) => setBuscarInsumo(e.target.value)}
            />
            {coincidencias.length > 0 && (
              <div className="absolute z-10 top-full left-0 right-0 mt-1 card p-1.5 space-y-0.5 shadow-xl max-h-60 overflow-y-auto">
                {coincidencias.map((op) => (
                  <button
                    key={claveIngrediente(op)}
                    type="button"
                    onClick={() => agregarIngrediente(op)}
                    className="w-full flex items-center justify-between gap-2 text-left px-2.5 py-2 rounded-lg text-sm hover:bg-raised"
                  >
                    <span className="flex items-center gap-2 min-w-0">
                      <EtiquetaTipo esProducto={!op.insumo} />
                      <span className="truncate">{nombreIngrediente(op)}</span>
                    </span>
                    <span className="text-xs text-muted shrink-0">{op.detalle}</span>
                  </button>
                ))}
              </div>
            )}
            {buscarInsumo.trim() && coincidencias.length === 0 && (
              <div className="absolute z-10 top-full left-0 right-0 mt-1 card p-3 shadow-xl space-y-2">
                <p className="text-xs text-muted">No encontramos insumos ni productos para "{buscarInsumo.trim()}".</p>
                <button
                  type="button"
                  onClick={() => setMatriculandoInsumo(buscarInsumo.trim())}
                  className="btn-ghost w-full justify-center text-xs h-9"
                >
                  <Icon.plus width={14} height={14} /> Matricular "{buscarInsumo.trim()}" como insumo nuevo
                </button>
              </div>
            )}
          </div>

          {matriculandoInsumo !== null && (
            <InsumoForm
              nombreInicial={matriculandoInsumo}
              categorias={categoriasInsumo}
              proveedores={[]}
              unidades={unidades}
              onClose={() => setMatriculandoInsumo(null)}
              onSaved={(creado) => {
                onInsumoCreado(creado)
                agregarInsumo(creado)
                setMatriculandoInsumo(null)
              }}
              onCategoriaCreada={onCategoriaInsumoCreada}
              onProveedorCreado={() => {}}
            />
          )}

          {items.length === 0 ? (
            <p className="text-sm text-muted text-center py-8 border border-dashed border-edge rounded-xl">
              Todavía no hay ingredientes. Búscalos arriba y agrega al menos uno a la receta.
            </p>
          ) : (
            <div className="rounded-xl border border-edge overflow-hidden">
              <table className="w-full text-sm border-collapse">
                <thead>
                  <tr className="text-left text-xs text-muted uppercase tracking-wide bg-raised">
                    <th className="py-2.5 px-3 font-semibold">Ingrediente</th>
                    <th className="py-2.5 px-3 font-semibold">Cantidad</th>
                    <th className="py-2.5 px-3 font-semibold">Precio de compra</th>
                    <th className="py-2.5 px-3 font-semibold">Costo en la receta</th>
                    <th className="py-2.5 px-3"></th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((it, idx) => {
                    const clave = claveIngrediente(it)
                    const esProducto = !it.insumo
                    const unitario = costoIngrediente(it, unidades)
                    const unidad = unidadIngrediente(it, unidades)
                    const qtyValida = cantidadValida(it)
                    const enPalabras = esProducto ? '' : cantidadEnPalabras(it.qty)
                    const imagen = esProducto ? it.producto.imageUrl : it.insumo.imageUrl
                    return (
                      <tr key={clave} className={idx > 0 ? 'border-t border-edge' : ''}>
                        <td className="py-2 px-3">
                          <div className="flex items-center gap-2.5">
                            <span className="w-8 h-8 rounded-lg overflow-hidden shrink-0 grid place-items-center bg-canvas border border-edge">
                              {imagen ? (
                                <img src={imagen} alt="" className="w-full h-full object-cover" />
                              ) : (
                                <Icon.box width={14} height={14} className="text-muted" />
                              )}
                            </span>
                            <span className="min-w-0">
                              <span className="block truncate">{nombreIngrediente(it)}</span>
                              <EtiquetaTipo esProducto={esProducto} />
                            </span>
                          </div>
                        </td>
                        <td className="py-2 px-3">
                          <div className="flex items-center gap-1.5">
                            <input
                              type="number"
                              min={esProducto ? '1' : '0.5'}
                              step={esProducto ? '1' : '0.5'}
                              inputMode={esProducto ? 'numeric' : 'decimal'}
                              aria-label={`Cantidad de ${nombreIngrediente(it)}`}
                              aria-invalid={!qtyValida}
                              className={`field h-8 w-20 ${qtyValida ? '' : 'border-ocupada'}`}
                              value={it.qty}
                              onChange={(e) => setQty(clave, e.target.value)}
                            />
                            <span className="text-xs text-muted">{unidad}</span>
                          </div>
                          {!qtyValida ? (
                            <p className="text-[11px] text-ocupada mt-1">
                              {esProducto ? 'Un producto va en unidades enteras' : 'Usa enteros o medios: 0.5, 1, 2.5'}
                            </p>
                          ) : (
                            enPalabras && <p className="text-[11px] text-muted mt-1">{enPalabras}</p>
                          )}
                        </td>
                        <td className="py-2 px-3">
                          {unitario > 0 ? (
                            <span className="text-muted tabular-nums">
                              {money(unitario)} <span className="text-xs">/ {unidad.toLowerCase()}</span>
                            </span>
                          ) : (
                            <span className="text-xs font-semibold text-warningText">Sin costo registrado</span>
                          )}
                        </td>
                        <td className="py-2 px-3 font-semibold tabular-nums">
                          {unitario > 0 ? money(unitario * Number(it.qty || 0)) : <span className="text-muted">—</span>}
                        </td>
                        <td className="py-2 px-3 text-right">
                          <button
                            type="button"
                            onClick={() => quitarItem(clave)}
                            className="text-muted hover:text-ocupada p-1"
                          >
                            <Icon.trash width={15} height={15} />
                          </button>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}

          {sinCosto.length > 0 && (
            <p className="text-xs text-warningText border border-warning/40 bg-warning/10 rounded-xl px-3 py-2">
              {avisoSinCosto(sinCosto)}
            </p>
          )}

          {/* Todo se recalcula mientras se escribe (cantidades y precio): el
              operador ve como van los numeros sin guardar ni recargar. */}
          <div className="bg-raised border border-edge rounded-xl p-4 grid grid-cols-2 sm:grid-cols-4 gap-4 items-start">
            <div>
              <p className="text-[10px] font-bold tracking-wide text-muted uppercase">Costo producción</p>
              <p className="text-base font-bold mt-0.5 tabular-nums">{money(costoTotal)}</p>
            </div>
            <div>
              <label htmlFor="precio-receta" className="text-[10px] font-bold tracking-wide text-muted uppercase">
                Precio de venta
              </label>
              <MoneyInput id="precio-receta" className="field h-9 mt-0.5 font-bold" value={price} onChange={setPrice} />
            </div>
            <div>
              <p className="text-[10px] font-bold tracking-wide text-muted uppercase">Margen bruto</p>
              <p className={`text-base font-bold mt-0.5 ${margen < 0 ? 'text-ocupada' : 'text-libre'}`}>
                {money(margen)} · {margenPct.toFixed(0)}%
              </p>
            </div>
            <div>
              <p className="text-[10px] font-bold tracking-wide text-muted uppercase">% en ingredientes</p>
              <p className="text-base font-bold mt-0.5">{pctIngredientes.toFixed(0)}%</p>
            </div>
          </div>
          {margen < 0 && (
            <p className="text-xs text-ocupada">
              El costo de los ingredientes supera el precio de venta: esta receta se vendería a pérdida.
            </p>
          )}
          <div className="flex justify-end">
            <button type="button" onClick={siguienteDesdeReceta} className="btn-ghost">
              Siguiente: Variantes y complementos <Icon.chevronRight width={16} height={16} />
            </button>
          </div>
        </div>
      )}

      {tab === 3 && (
        <div className="py-10 text-center space-y-2">
          <Icon.lock width={24} height={24} className="text-muted mx-auto" />
          <p className="text-sm font-semibold">Variantes y complementos — Próximamente</p>
          <p className="text-xs text-muted max-w-sm mx-auto">
            Quitar ingredientes, adicionales con precio propio, sustituciones y grupos de selección para el
            POS se configuran aquí más adelante.
          </p>
        </div>
      )}

      {tab === 4 && (
        <div className="space-y-5">
          {esNueva ? (
            <p className="py-8 text-center text-sm text-muted">
              Guarda la receta para consultar sus indicadores de venta.
            </p>
          ) : cargandoIndicadores ? (
            <p className="py-8 text-center text-sm text-muted">Cargando indicadores…</p>
          ) : errorIndicadores ? (
            <div className="py-6 text-center space-y-3" role="alert">
              <p className="text-sm text-ocupada">{errorIndicadores}</p>
              <button
                type="button"
                className="btn-ghost"
                onClick={() => setIntentoIndicadores((intento) => intento + 1)}
              >
                Reintentar
              </button>
            </div>
          ) : indicadores ? (
            <section className="rounded-xl border border-edge bg-raised/40 p-4">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <h3 className="font-bold">Mapa de rotación semanal</h3>
                  <p className="text-xs text-muted mt-1">
                    Ventas registradas · últimas {indicadores.semanas} semanas completas
                  </p>
                </div>
                <span className="text-[10px] font-semibold rounded-full px-2.5 py-1 bg-amber/10 text-amberText">
                  Semana consolidada
                </span>
              </div>

              <div className="mt-5">
                <div className="grid grid-cols-7 gap-1.5 sm:gap-2 items-end" aria-label="Distribución de ventas por día">
                  {indicadores.dias.map((dia) => {
                    const colores = {
                      pico: { barra: 'bg-libre', texto: 'text-libre' },
                      medio: { barra: 'bg-amber', texto: 'text-amberText' },
                      valle: { barra: 'bg-muted/60', texto: 'text-muted' },
                    }
                    return (
                      <div
                        key={dia.numero}
                        className="min-w-0 text-center"
                        title={`${dia.nombre}: ${dia.cantidad} recetas · ${dia.porcentaje}% · ${dia.nivel}`}
                      >
                        <p className={`text-[10px] sm:text-xs font-bold tabular-nums ${colores[dia.nivel].texto}`}>
                          {dia.porcentaje}%
                        </p>
                        <div className="h-16 mt-1 flex items-end rounded-md bg-canvas p-1">
                          <div
                            className={`w-full rounded-sm ${colores[dia.nivel].barra} transition-[height] duration-300`}
                            style={{
                              height: `${maximoIndicadores
                                ? Math.max(5, (dia.porcentaje / maximoIndicadores) * 100)
                                : 5}%`,
                            }}
                          />
                        </div>
                        <p className="text-[10px] text-muted mt-1">{dia.nombre}</p>
                      </div>
                    )
                  })}
                </div>
                <div className="flex items-center justify-between gap-3 mt-4 text-xs text-muted">
                  <span>Ventas en el periodo</span>
                  <strong className="text-ink tabular-nums">
                    {indicadores.total} {indicadores.total === 1 ? 'receta' : 'recetas'}
                  </strong>
                </div>
              </div>

              {indicadores.total > 0 ? (
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 mt-3">
                  {[
                    { nivel: 'pico', porcentaje: indicadores.porcentajePorNivel.pico },
                    { nivel: 'medio', porcentaje: indicadores.porcentajePorNivel.medio },
                    { nivel: 'valle', porcentaje: indicadores.porcentajePorNivel.valle },
                  ].map(({ nivel, porcentaje }) => {
                    const clases = {
                      pico: 'border-libre/25 bg-libre/5 text-libre',
                      medio: 'border-amber/25 bg-amber/5 text-amberText',
                      valle: 'border-edge bg-canvas/50 text-muted',
                    }
                    return (
                      <div key={nivel} className={`rounded-lg border p-2.5 ${clases[nivel]}`}>
                        <p className="text-[10px] uppercase tracking-wide">
                          {nivel === 'medio' ? 'Días rotación media' : `Días ${nivel}`}
                        </p>
                        <p className="font-bold tabular-nums mt-1">{porcentaje}% de las ventas</p>
                      </div>
                    )
                  })}
                </div>
              ) : (
                <p className="py-4 text-center text-sm text-muted border-y border-edge mt-3">
                  No hay ventas cerradas de esta receta en el periodo para calcular sus días pico, medios y valle.
                </p>
              )}

              <p className="text-[11px] text-muted mt-3">
                {indicadores.total === 0
                  ? 'Sin rotación registrada para estimar días de cobertura.'
                  : indicadores.recetasDisponibles == null
                    ? 'No se puede estimar la cobertura: los ingredientes de esta receta no tienen stock unitario registrado.'
                    : `Con el ritmo reciente, el stock permite preparar aproximadamente ${indicadores.coberturaDias} días de ventas.`}
                {' '}Pico supera el promedio en más de una desviación estándar; valle queda más de una desviación abajo o no registra movimiento.
              </p>
            </section>
          ) : null}
        </div>
      )}

      {agregandoCategoria && (
        <CategoriaForm
          categories={categories}
          category={null}
          onClose={() => setAgregandoCategoria(false)}
          onSaved={(creada) => {
            setCategoryId(creada.id)
            onCategoriaCreada(creada)
            setAgregandoCategoria(false)
          }}
        />
      )}
    </div>
  )
}

// Distingue en el buscador y en la tabla de donde se descuenta: un producto
// sale del mismo stock que vende la barra.
function EtiquetaTipo({ esProducto }) {
  return (
    <span
      className={`inline-block text-[10px] font-semibold uppercase tracking-wide px-1.5 py-0.5 rounded shrink-0 ${
        esProducto ? 'bg-amber/15 text-amberText' : 'bg-raised text-muted border border-edge'
      }`}
    >
      {esProducto ? 'Producto' : 'Insumo'}
    </span>
  )
}
