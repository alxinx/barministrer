FROM node:20-alpine

WORKDIR /app

# mysql-client: trae mysqldump (lib/backups.js, backup manual desde
# /plataforma). mariadb-connector-c aparte: mysql-client por si solo no
# trae los plugins de autenticacion (ej. caching_sha2_password, el que usa
# MySQL 8 por defecto) -- sin esto mysqldump truena con "Plugin
# caching_sha2_password could not be loaded" al conectarse a la base.
RUN apk add --no-cache openssl mysql-client mariadb-connector-c

COPY package.json ./
RUN npm install

COPY prisma ./prisma
RUN npx prisma generate

COPY src ./src

EXPOSE 4000

# Arranque. En PRODUCCION (NODE_ENV=production) los datos reales no se tocan:
#  - db push SIN --accept-data-loss: si un cambio de schema implicara perder
#    datos (borrar/renombrar una columna, cambiar un tipo), Prisma se niega,
#    el contenedor no arranca y los datos quedan intactos -- una caida
#    visible en vez de una perdida silenciosa.
#  - SIN seed: el seed re-creaba en cada deploy los usuarios de prueba
#    (claves conocidas) si el bar los habia renombrado o cambiado -- escribia
#    en la base de produccion en cada arranque. Un servidor nuevo desde cero
#    lo corre a mano una vez (ver despliegue.md).
# En desarrollo se mantiene todo para iterar rapido. El pendiente de fondo
# sigue siendo migrar a prisma migrate deploy (ver despliegue.md).
CMD ["sh", "-c", "if [ \"$NODE_ENV\" = production ]; then npx prisma db push && npm start; else npx prisma db push --accept-data-loss && node prisma/seed.js && npm start; fi"]
