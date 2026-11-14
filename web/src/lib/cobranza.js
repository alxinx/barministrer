import { money } from './api'

// Mensaje de cobro por WhatsApp para un cliente con fiado pendiente. El
// texto lo definio el dueño: cordial, con monto y detalle, y aclarando que
// es automatico por si el pago ya se hizo y no se ha registrado.
export function mensajeCobro(cliente) {
  const lista = (cliente.conceptosPendientes || []).join('; ') || 'consumos fiados'
  return (
    `Hola ${cliente.firstName} 🙂, ¿qué tal todo? Paso por aquí para dejarte un pequeño recordatorio ` +
    `sobre el pago pendiente de ${money(cliente.balance)} por concepto de: ${lista}.\n\n` +
    `Por favor confírmame cuando quede listo. ¡Mil gracias! 🙌\n\n` +
    `(Este es un mensaje automático generado por Barminister.com. Si ya realizaste el pago, ` +
    `por favor haz caso omiso; quizás aún no lo he registrado).`
  )
}

// WhatsApp exige el numero en formato internacional, solo digitos. Los
// numeros se guardan como los escribio el cajero ("300 123 4567",
// "+57 300..."): un celular colombiano de 10 digitos se completa con 57.
export function numeroWhatsapp(whatsapp) {
  const digitos = String(whatsapp || '').replace(/\D/g, '')
  if (!digitos) return null
  if (digitos.length === 10 && digitos.startsWith('3')) return `57${digitos}`
  return digitos
}

// Para pedir el numero cuando el cliente no tiene uno: celular colombiano
// (10 digitos empezando en 3, con o sin 57 adelante) o un numero
// internacional con indicativo (+ y 11 a 15 digitos). Devuelve null si no
// sirve para WhatsApp.
export function whatsappValido(texto) {
  const crudo = String(texto || '').trim()
  const digitos = crudo.replace(/\D/g, '')
  if (/^3\d{9}$/.test(digitos)) return `57${digitos}`
  if (/^573\d{9}$/.test(digitos)) return digitos
  if (crudo.startsWith('+') && digitos.length >= 11 && digitos.length <= 15) return digitos
  return null
}

export function linkCobroWhatsapp(cliente, numero = numeroWhatsapp(cliente.whatsapp)) {
  if (!numero) return null
  // api.whatsapp.com y no wa.me: wa.me redirige a esta misma URL y en ese
  // salto re-codifica mal los emojis de 4 bytes (🙂, 🙌), que llegaban
  // al chat como "�". Yendo directo, el texto llega intacto.
  return `https://api.whatsapp.com/send?phone=${numero}&text=${encodeURIComponent(mensajeCobro(cliente))}`
}
