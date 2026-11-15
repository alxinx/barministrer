// Foto del producto si la tiene; si no, sus iniciales (igual que el POS).
export default function MiniaturaProducto({ item, className = 'w-10 h-10' }) {
  if (item.imagen) {
    return <img src={item.imagen} alt="" loading="lazy" className={`${className} rounded-lg object-cover shrink-0 bg-raised`} />
  }
  const iniciales = item.nombre
    .split(' ')
    .slice(0, 2)
    .map((p) => p[0])
    .join('')
    .toUpperCase()
  return (
    <span aria-hidden="true" className={`${className} rounded-lg bg-raised text-muted text-xs font-bold grid place-items-center shrink-0`}>
      {iniciales}
    </span>
  )
}
