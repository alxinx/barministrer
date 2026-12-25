import 'dotenv/config'
// Antes que cualquier router: ver lib/asyncErrors.js.
import './lib/asyncErrors.js'
import { createServer } from 'http'
import express from 'express'
import cors from 'cors'
import { authRoutes } from './routes/auth.js'
import { catalogRoutes } from './routes/catalog.js'
import { layoutRoutes } from './routes/layout.js'
import { shiftRoutes } from './routes/shifts.js'
import { customerRoutes } from './routes/customers.js'
import { orderRoutes } from './routes/orders.js'
import { inventoryRoutes } from './routes/inventory.js'
import { userRoutes } from './routes/users.js'
import { permisosRoutes } from './routes/permisos.js'
import { tenantRoutes } from './routes/tenant.js'
import { reportRoutes } from './routes/reports.js'
import { cajasBancosRoutes } from './routes/cajasBancos.js'
import { insumoRoutes } from './routes/insumos.js'
import { comprasRoutes } from './routes/compras.js'
import { importacionRoutes } from './routes/importacion.js'
import { platformAuthRoutes, platformRoutes } from './routes/platform.js'
import { agentRoutes } from './routes/agent.js'
import { divisionRoutes } from './routes/division.js'
import { splitPublicoRoutes } from './routes/splitPublico.js'
import { requireAuth, requirePlatformAuth } from './middleware/auth.js'
import { apiLimiter } from './middleware/rateLimit.js'
import { avisoCambios } from './middleware/avisoCambios.js'
import { initRealtime } from './lib/realtime.js'
import { expirarPrePedidosVencidos } from './lib/prePedidos.js'

const app = express()

// En produccion la cadena es Cloudflare -> nginx del host -> esta API (que
// recibe la conexion desde la red de Docker o 127.0.0.1). Confiar solo en
// esos saltos internos hace que req.ip sea la IP que nginx agrego al final
// de X-Forwarded-For, y nginx solo la toma de CF-Connecting-IP cuando la
// peticion viene de verdad de un rango de Cloudflare (ver
// ops/nginx/cloudflare-realip.conf). Sin esto todos los clientes de todos
// los bares se veian como 127.0.0.1 y compartian un solo cupo de rate limit.
// Nunca usar `true`: dejaria a cualquiera falsificar su IP con un header.
app.set('trust proxy', ['loopback', 'uniquelocal'])

// El navegador llama la API en un origen distinto al que sirve nginx (ver
// web/nginx.conf: no hace proxy de /api), asi que no puede ir sin CORS. Pero
// "sin opciones" acepta cualquier origen: se restringe a los que de verdad
// sirven el frontend (el propio deploy + localhost en dev), no a internet
// entero. CORS_ORIGIN es una lista separada por comas.
const corsOrigins = (process.env.CORS_ORIGIN || 'http://localhost:5173').split(',').map((o) => o.trim())

// /api/agent es el agente de escritorio de sincronizacion offline (ver
// contexto-sincronizacion-offline.md), no una pagina web -- su seguridad
// vive en el propio token/codigo de verificacion, no en el origen de la
// peticion (que en produccion ademas no es un origen http normal, sino el
// esquema propio del webview de Tauri). El resto de la API sigue
// restringido a los origenes reales del frontend.
app.use(
  cors((req, callback) => {
    callback(null, { origin: req.path.startsWith('/api/agent') ? true : corsOrigins })
  })
)
app.use(express.json({ limit: '2mb' }))

app.get('/health', (_req, res) => res.json({ ok: true }))

app.use('/api', apiLimiter)
// Sin cache y aviso en vivo de cada escritura (ver middleware/avisoCambios.js).
app.use('/api', avisoCambios)

// Plataforma primero: /api/platform/* tiene que resolverse antes de que
// cualquier app.use('/api', requireAuth, ...) de abajo lo intercepte (esos
// corren para TODO lo que empiece en /api, sin importar que su router no
// tenga la ruta — Express ejecuta el middleware antes de intentar matchear).
// Lleva su propio auth porque PlatformAdmin vive fuera del grafo de tenant.
app.use('/api/platform/auth', platformAuthRoutes)
app.use('/api/platform', requirePlatformAuth, platformRoutes)

// Agente de sincronizacion offline: autentica con su propio token, no con
// una sesion de usuario ni de plataforma (ver agent.js y
// contexto-sincronizacion-offline.md) -- por eso va sin requireAuth, igual
// que /api/auth de abajo.
app.use('/api/agent', agentRoutes)

// Vista publica del QR de division de cuenta: sin sesion, con su propio
// control de acceso por token (ver routes/splitPublico.js). Tambien va antes
// de los app.use('/api', requireAuth, ...) para que no le pidan sesion.
app.use('/api/public/split', splitPublicoRoutes)

app.use('/api/auth', authRoutes)
app.use('/api', requireAuth, catalogRoutes)
app.use('/api', requireAuth, divisionRoutes)
app.use('/api', requireAuth, layoutRoutes)
app.use('/api', requireAuth, shiftRoutes)
app.use('/api', requireAuth, customerRoutes)
app.use('/api', requireAuth, orderRoutes)
app.use('/api', requireAuth, inventoryRoutes)
app.use('/api', requireAuth, userRoutes)
app.use('/api', requireAuth, tenantRoutes)
app.use('/api', requireAuth, permisosRoutes)
app.use('/api', requireAuth, reportRoutes)
app.use('/api', requireAuth, cajasBancosRoutes)
app.use('/api', requireAuth, insumoRoutes)
app.use('/api', requireAuth, comprasRoutes)
app.use('/api', requireAuth, importacionRoutes)

app.use((_req, res) => res.status(404).json({ error: 'Ruta no encontrada' }))

app.use((err, req, res, next) => {
  console.error(`Error en ${req.method} ${req.originalUrl}`, err)
  // Si la ruta ya alcanzo a responder, no se puede mandar otra respuesta:
  // Express cierra la conexion.
  if (res.headersSent) return next(err)
  // Errores que ya traen su status 4xx (JSON mal formado, cuerpo muy grande):
  // es culpa de la peticion, no del servidor.
  if (err.status >= 400 && err.status < 500) {
    return res.status(err.status).json({ error: 'La petición no es válida' })
  }
  res.status(500).json({ error: 'Algo falló en el servidor. Intenta de nuevo y, si se repite, avisa a soporte.' })
})

const httpServer = createServer(app)
initRealtime(httpServer, corsOrigins)

const port = process.env.PORT || 4000
httpServer.listen(port, () => console.log(`API en http://localhost:${port}`))

// Revisa cada minuto si hay pre-pedidos de mas de 45 minutos para borrarlos
// solos (ver lib/prePedidos.js). Corre una vez al arrancar por si el servidor
// estuvo caido mas de un minuto con algo ya vencido esperando.
expirarPrePedidosVencidos().catch((err) => console.error('Error expirando pre-pedidos', err))
setInterval(() => {
  expirarPrePedidosVencidos().catch((err) => console.error('Error expirando pre-pedidos', err))
}, 60_000)
