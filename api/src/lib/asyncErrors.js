import express from 'express'

// Express 4 no atrapa los errores de un handler async: la promesa rechazada
// queda sin manejar y Node 20 tumba el proceso entero. En produccion eso
// pasaba con un solo error en una sola ruta (merma sin import, dic-2026;
// numero de mesa duplicado al editar el plano) y botaba la API -- y el
// tiempo real -- de TODOS los bares unos segundos, en vez de responder 500
// a quien lo provoco.
//
// Este modulo envuelve cada handler y middleware para que un rechazo vaya a
// next(err) y lo responda el manejador de errores de server.js. Tiene que
// importarse ANTES que cualquier router: las rutas se registran al cargar
// cada archivo de routes/, y solo se envuelven las que se registran despues
// del parche.
//
// Express 5 hace esto solo; si algun dia se migra, este archivo sobra.

const METODOS = ['all', 'get', 'post', 'put', 'patch', 'delete', 'options', 'head']

function envolver(fn) {
  if (Array.isArray(fn)) return fn.map(envolver)
  // 4 argumentos = manejador de errores: Express lo reconoce por su aridad,
  // envolverlo lo convertiria en middleware normal. Un router o sub-app no
  // devuelve promesa, no necesita envoltura.
  if (typeof fn !== 'function' || fn.length === 4 || fn.stack || fn.handle) return fn
  return function (req, res, next) {
    const resultado = fn(req, res, next)
    if (resultado && typeof resultado.catch === 'function') resultado.catch(next)
    return resultado
  }
}

// router.get(...)/app.get(...) terminan en Route.prototype[metodo].
for (const metodo of METODOS) {
  const original = express.Route.prototype[metodo]
  express.Route.prototype[metodo] = function (...handlers) {
    return original.apply(this, handlers.map(envolver))
  }
}

// router.use(...)/app.use(...): app.use delega en el router de la app, asi
// que con parchar el prototipo del Router basta. El primer argumento puede
// ser una ruta ('/api'); envolver() deja pasar lo que no es funcion.
const useOriginal = express.Router.use
express.Router.use = function (...args) {
  return useOriginal.apply(this, args.map(envolver))
}
