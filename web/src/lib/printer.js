/**
 * Puente a la impresora termica por USB via Web Serial, sin el dialogo de
 * impresion del navegador: el navegador solo pregunta UNA vez, al emparejar
 * (gesto de usuario obligatorio de la propia API), y esa autorizacion queda
 * recordada por Chrome/Edge para las siguientes visitas — reconectar() la
 * retoma sola, sin volver a preguntar. Si no hay impresora emparejada o el
 * navegador no soporta esto (Safari/Firefox), quien llama cae de vuelta a
 * window.print() — nunca se rompe el flujo existente.
 */
const CLAVE_BAUD = 'licorplus:impresora:baudRate'
const CLAVE_ANCHO = 'licorplus:impresora:ancho'
const CLAVE_SIMULADOR = 'licorplus:impresora:simulador'
const CLAVE_PIN_CAJON = 'licorplus:impresora:pinCajon'
const CLAVE_PUERTO = 'licorplus:impresora:puerto'

let puerto = null

export function disponible() {
  return 'serial' in navigator
}

// Para quien no tiene impresora termica a mano todavia (ver DatosBar >
// Impresora): en vez de abrir el puerto serial, decodifica los bytes y los
// muestra en pantalla (ver SimuladorImpresora.jsx + ticketDecoder.js). Asi
// se prueba el camino real de impresion -- incluido el tramado del logo en
// ticketRaster.js -- sin hardware.
export function modoSimulador() {
  return localStorage.getItem(CLAVE_SIMULADOR) === '1'
}

export function setModoSimulador(activo) {
  localStorage.setItem(CLAVE_SIMULADOR, activo ? '1' : '0')
}

export function anchoColumnas() {
  return Number(localStorage.getItem(CLAVE_ANCHO)) || 32
}

export function setAnchoColumnas(n) {
  localStorage.setItem(CLAVE_ANCHO, String(n))
}

// Pin del conector RJ11 por el que la impresora manda el pulso al cajon: 2
// es el estandar, pero hay cajones cableados al 5. Depende del hardware de
// cada bar, asi que se guarda por equipo, igual que el ancho del papel.
export function pinCajon() {
  return localStorage.getItem(CLAVE_PIN_CAJON) === '5' ? 5 : 2
}

export function setPinCajon(pin) {
  localStorage.setItem(CLAVE_PIN_CAJON, String(pin))
}

// Tiene que ser la misma que trae configurada la impresora (sale en su hoja
// de autoprueba). La tirilla va como imagen, asi que a 9600 una venta normal
// tarda cerca de un minuto en salir; a 115200, unos segundos.
export const VELOCIDADES = [9600, 19200, 38400, 57600, 115200]

export function baudRate() {
  return Number(localStorage.getItem(CLAVE_BAUD)) || 9600
}

// La velocidad solo se fija al abrir el puerto: cambiarla exige cerrarlo y
// volverlo a abrir. Va por la misma fila de enviar() para no cortar una
// tirilla que todavia este saliendo.
export function setBaudRate(n) {
  localStorage.setItem(CLAVE_BAUD, String(n))
  const turno = fila.then(async () => {
    if (!estaConectada()) return
    await puerto.close()
    await puerto.open({ baudRate: n })
  })
  fila = turno.catch(() => {})
  return turno
}

export function estaConectada() {
  return Boolean(puerto?.writable)
}

// Retoma el puerto ya autorizado antes en esta maquina/navegador, si hay
// uno. getPorts() solo devuelve los que el usuario ya acepto — nunca
// dispara el selector del sistema operativo.
export async function reconectar() {
  if (!disponible() || estaConectada()) return estaConectada()
  try {
    const autorizados = await navigator.serial.getPorts()
    if (autorizados.length === 0) return false
    // Chrome recuerda TODOS los puertos que se autorizaron alguna vez (otra
    // impresora, un adaptador USB-serial): tomar el primero a ciegas puede
    // mandar los bytes a un dispositivo que no es la impresora, sin error.
    const elegido = autorizados.find((p) => idPuerto(p) === localStorage.getItem(CLAVE_PUERTO)) || autorizados[0]
    if (!elegido.readable) await elegido.open({ baudRate: baudRate() })
    puerto = elegido
    return true
  } catch (err) {
    // No se lanza (quien imprime cae a window.print()), pero se deja en
    // consola: un puerto tomado por otra pestaña o programa termina aqui, y
    // sin este log el cajon "no abre" sin ninguna pista.
    console.warn('[impresora] no se pudo abrir el puerto:', err)
    puerto = null
    return false
  }
}

function idPuerto(p) {
  const { usbVendorId, usbProductId } = p.getInfo()
  return usbVendorId ? `${usbVendorId}:${usbProductId}` : ''
}

// Requiere un gesto del usuario (click de un boton): solo aqui el navegador
// muestra su selector de puerto, y solo la primera vez por dispositivo.
export async function emparejar() {
  if (!disponible()) throw new Error('Este navegador no soporta impresion directa (usa Chrome o Edge).')
  const seleccionado = await navigator.serial.requestPort()
  // Volver a emparejar el mismo puerto: ya esta abierto y open() lanzaria
  // "The port is already open". Si es otro, se suelta el anterior.
  if (puerto && puerto !== seleccionado && puerto.readable) await puerto.close().catch(() => {})
  if (!seleccionado.readable) await seleccionado.open({ baudRate: baudRate() })
  puerto = seleccionado
  localStorage.setItem(CLAVE_PUERTO, idPuerto(seleccionado))
  return true
}

// Suelta el puerto y le quita el permiso a Chrome en ESTE equipo: despues de
// esto reconectar() ya no lo encuentra y se imprime con window.print() hasta
// volver a emparejar. forget() no existe en Chrome < 103; ahi solo se cierra
// y el permiso se quita a mano en la configuracion del sitio.
export async function desemparejar() {
  const actual = puerto
  puerto = null
  localStorage.removeItem(CLAVE_PUERTO)
  if (!actual) return
  if (actual.readable) await actual.close().catch(() => {})
  if (typeof actual.forget === 'function') await actual.forget()
}

// Una tirilla con logo tarda segundos en salir a 9600 baud, y mientras tanto
// el writer tiene el puerto bloqueado. Si en ese rato llega otra escritura
// (tocar "Imprimir" de nuevo, el pulso del cajon, otra reimpresion), getWriter()
// lanzaba "WritableStream is locked". Por eso todas pasan por esta fila y
// salen una detras de otra.
let fila = Promise.resolve()

export function enviar(bytes) {
  const turno = fila.then(async () => {
    if (!estaConectada()) return false
    const writer = puerto.writable.getWriter()
    try {
      await writer.write(bytes)
      return true
    } finally {
      writer.releaseLock()
    }
  })
  // Un fallo no debe trabar las escrituras que vienen detras en la fila.
  fila = turno.catch(() => {})
  return turno
}

// Intenta reconectar con el puerto ya autorizado (por si la pagina acaba de
// cargar y el modulo todavia no sabe de el) y manda los bytes. Devuelve
// false si no hay impresora — asi quien llama sabe que debe caer a
// window.print().
export async function imprimirSilencioso(bytes) {
  if (modoSimulador()) {
    // SimuladorImpresora.jsx (montado una vez en Shell.jsx) escucha este
    // evento y decodifica los bytes -- desacoplado de React a proposito,
    // este archivo es una libreria pura sin importar componentes.
    window.dispatchEvent(new CustomEvent('ticket-simulado', { detail: bytes }))
    return true
  }
  const conectado = estaConectada() || (await reconectar())
  if (!conectado) return false
  // Ninguna pantalla que imprime atrapa errores: si la escritura falla
  // (cable suelto, impresora apagada) se devuelve false para que caiga a
  // window.print() en vez de un "Uncaught (in promise)" sin aviso.
  try {
    return await enviar(bytes)
  } catch (err) {
    console.error('[impresora] fallo al escribir en el puerto:', err)
    return false
  }
}

// ESC p m 25 250: pulso de 50 ms en el conector RJ11 del cajon, enganchado a
// la impresora. m = 0 -> pin 2 (estandar), m = 1 -> pin 5 (ver pinCajon).
export async function abrirCajon() {
  const m = pinCajon() === 5 ? 0x01 : 0x00
  return imprimirSilencioso(new Uint8Array([0x1b, 0x70, m, 0x19, 0xfa]))
}
