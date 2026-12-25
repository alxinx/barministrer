// req.auth.permisos ya viene resuelto (rol + ajustes de la persona) y fresco
// de la base en cada peticion: ver requireAuth y lib/permisos.js. Quitarle un
// permiso a alguien le corta el acceso de una, sin que vuelva a entrar.
export function tienePermiso(auth, clave) {
  return Boolean(auth.permisos[clave])
}

export function requirePermission(clave, mensaje) {
  return requireAlguno([clave], mensaje)
}

/** Para lo que comparten varios modulos (ej. buscar un cliente al cobrar). */
export function requireAlguno(claves, mensaje = 'No tienes permiso para esta acción. Pídeselo al administrador.') {
  return (req, res, next) => {
    if (claves.some((clave) => tienePermiso(req.auth, clave))) return next()
    res.status(403).json({ error: mensaje })
  }
}
