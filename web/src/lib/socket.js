import { io } from 'socket.io-client'
import { token } from './api'

// Mismo origen por defecto: el dev server reenvia /socket.io a la API (ver
// vite.config.js), asi funciona igual desde el Mac, el celular o un tunel.
export const BASE = import.meta.env.VITE_API_URL || window.location.origin

// Un socket por SESION, no por pestaña. El servidor mete cada socket en la
// sala del tenant de su token al conectarse, asi que un socket que sobrevive
// a un cambio de sesion sigue escuchando al bar anterior. Ese fue el bug
// (nov-2026): cerrar sesion en Bohemia y entrar a La Fama en la misma
// pestaña dejaba vivo el socket de Bohemia, y sus pre-pedidos aparecian en
// La Fama. Por eso:
//  - el socket queda atado al token con el que nacio (tokenDelSocket) y
//    nunca cambia de identidad al reconectarse;
//  - si el token actual es otro, se cierra y se abre uno nuevo;
//  - cerrar sesion lo cierra (cerrarSocket, desde AuthContext).
let socket = null
let tokenDelSocket = null

export function getSocket() {
  const actual = token.get()
  if (socket && tokenDelSocket === actual) return socket
  cerrarSocket()
  tokenDelSocket = actual
  socket = io(BASE, { auth: (cb) => cb({ token: actual }), autoConnect: true })
  return socket
}

export function cerrarSocket() {
  if (socket) {
    socket.removeAllListeners()
    socket.disconnect()
  }
  socket = null
  tokenDelSocket = null
}
