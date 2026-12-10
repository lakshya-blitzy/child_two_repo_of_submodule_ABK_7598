# Child Two — Warehouse Catalogue API

An Express service for inventory intake, shipment creation, lookup and dispatch. All state is in memory, so a restart resets it.

## Install
`npm install --no-package-lock`

## Run
`WAREHOUSE_API_KEYS='warehouse-a:<secret>' PORT=3000 node src/index.js`

`npm start` runs `src/server.js`, which only exports the app and binds no port, so nothing listens.

Shipment routes require `Authorization: Bearer <token>` from a `callerId:token` entry of `WAREHOUSE_API_KEYS`; `/health` and both inventory routes stay open.
