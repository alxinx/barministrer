/**
 * Input para valores en pesos: muestra separador de miles en tiempo real
 * (140000 -> 140.000) pero entrega solo los digitos por onChange, sin
 * formato, para que el resto del codigo lo siga tratando como numero.
 */
// Un valor que viene de la API es un Decimal de Prisma serializado con
// punto decimal ("23744.09" = $23.744,09, tipico de un costo ponderado).
// Quitarle "todo lo que no sea digito" pegaba los centavos: se veia
// 2.374.409, y editar el campo guardaba el costo x100 (nov-2026, Queso
// Costeño de Bohemia). Un numero se redondea a pesos; lo que escribe el
// usuario ya llega como digitos (ver handleChange) y pasa igual.
function aDigitos(value) {
  if (value === '' || value == null) return ''
  if (typeof value === 'number' || /^-?\d+(\.\d+)?$/.test(String(value))) {
    return String(Math.round(Number(value)))
  }
  return String(value).replace(/\D/g, '')
}

export default function MoneyInput({ value, onChange, className = '', placeholder = '0', autoFocus, id, disabled }) {
  const digits = aDigitos(value)
  const display = digits ? Number(digits).toLocaleString('es-CO') : ''

  function handleChange(e) {
    onChange(e.target.value.replace(/\D/g, ''))
  }

  return (
    <input
      id={id}
      type="text"
      inputMode="numeric"
      autoComplete="off"
      className={className}
      value={display}
      onChange={handleChange}
      placeholder={placeholder}
      autoFocus={autoFocus}
      disabled={disabled}
    />
  )
}
