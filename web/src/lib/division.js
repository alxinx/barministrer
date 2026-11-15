// Espejo de QR_Y_FIAR_PAUSADOS del API (api/src/lib/division.js): solo
// esconde los botones; quien bloquea de verdad es el servidor.
export const QR_Y_FIAR_PAUSADOS = true

// Oculto temporalmente el boton "Dividir cuenta" del cobro. Una cuenta que
// ya quedo dividida (alguien ya pago su parte) se sigue abriendo en la
// division para poder terminarla.
export const DIVIDIR_CUENTA_OCULTO = true

// Fraccion de un producto compartido, como la leeria alguien en la mesa:
// "1/2" -> "½", "1/3" -> "⅓"; lo demas tal cual ("2/5").
const COMUNES = { '1/2': '½', '1/3': '⅓', '2/3': '⅔', '1/4': '¼', '3/4': '¾', '1/5': '⅕', '1/6': '⅙', '1/8': '⅛' }

export function textoFraccion(fraccion) {
  return COMUNES[fraccion] || fraccion
}

export const fraccionDe = (num, den) => textoFraccion(`${num}/${den}`)
