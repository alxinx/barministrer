import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig(({ command }) => ({
  plugins: [react()],
  // Solo en el build de produccion: sin console.log/info/debug (no filtrar
  // datos de depuracion en la consola del bar), sin `debugger` y sin
  // comentarios de licencias en el bundle. console.error/warn se quedan: son
  // lo unico que sirve para diagnosticar una falla en produccion. Sin
  // ofuscar y sin source maps (decision nov-2026: la seguridad vive en el
  // servidor, no en esconder el frontend).
  esbuild:
    command === 'build'
      ? { drop: ['debugger'], pure: ['console.log', 'console.info', 'console.debug'], legalComments: 'none' }
      : {},
  server: {
    host: '0.0.0.0',
    port: 5173,
    watch: { usePolling: true },
    // Permite exponer el dev server vía ngrok (ej. para probar en el celular
    // o mostrarle algo a Alejo sin desplegar). El subdominio cambia cada vez
    // que se reinicia el túnel gratuito, así que se permite el dominio entero.
    allowedHosts: ['.ngrok-free.dev', '.ngrok-free.app', '.ngrok.io'],
    // El frontend llama a /api con ruta relativa (ver web/src/lib/api.js) y
    // el dev server la reenvia al contenedor de la API. Asi funciona igual
    // desde el Mac, desde el celular en la misma red o desde un tunel de
    // ngrok, sin hardcodear "localhost" (que en el celular apuntaria al
    // celular, no al servidor).
    proxy: {
      '/api': { target: 'http://api:4000', changeOrigin: true },
      '/socket.io': { target: 'http://api:4000', changeOrigin: true, ws: true },
    },
  },
}))
