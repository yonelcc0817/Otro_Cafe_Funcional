import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import {
  limpiarRegistrosIdempotencia,
  obtenerAdminActivo,
  prisma,
  startTestServer,
} from "./helpers/testContext.js";

let servidor;
let admin;
let categoria;
let turnoMaximoInicial = 0;

const creados = { productos: [], pedidos: [], mesas: [] };
const operaciones = [];

const nuevaClave = () => {
  const clave = crypto.randomUUID();
  operaciones.push(clave);
  return clave;
};

const nuevoProducto = async ({ stock = null, disponible = true, precio = 10 } = {}) => {
  const producto = await prisma.producto.create({
    data: {
      nombre: `Prueba reserva ${crypto.randomUUID()}`,
      precio,
      disponible,
      stock,
      categoriaId: categoria.id,
    },
  });
  creados.productos.push(producto.id);
  return producto;
};

const nuevoDependiente = async (bases) => {
  const dependiente = await prisma.producto.create({
    data: {
      nombre: `Prueba dependiente ${crypto.randomUUID()}`,
      precio: 50,
      disponible: true,
      stock: null,
      categoriaId: categoria.id,
    },
  });
  creados.productos.push(dependiente.id);

  await prisma.productoDependencia.createMany({
    data: bases.map((base) => ({
      dependienteId: dependiente.id,
      baseId: base.id,
    })),
  });

  return dependiente;
};

const nuevaMesa = async () => {
  const mesa = await prisma.mesa.create({
    data: {
      nombre: `Prueba ${crypto.randomUUID()}`,
      codigoQR: crypto.randomUUID(),
    },
  });
  creados.mesas.push(mesa.id);
  return mesa;
};

const headersAdmin = (clave = nuevaClave()) => ({
  "Content-Type": "application/json",
  Authorization: `Bearer ${admin.token}`,
  "Idempotency-Key": clave,
});

const pedir = async (codigoQR, productos) => {
  const res = await fetch(`${servidor.baseUrl}/api/pedidos`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": nuevaClave(),
    },
    body: JSON.stringify({ codigoQR, productos }),
  });
  const body = await res.json();
  if (body?.data?.id) creados.pedidos.push(body.data.id);
  return { res, body };
};

const editar = async (pedidoId, productos, clave = nuevaClave()) => {
  const res = await fetch(`${servidor.baseUrl}/api/pedidos/${pedidoId}`, {
    method: "PATCH",
    headers: headersAdmin(clave),
    body: JSON.stringify({ productos }),
  });
  return { res, body: await res.json() };
};

const marcarHecho = async (pedidoId, index) => {
  const res = await fetch(
    `${servidor.baseUrl}/api/pedidos/${pedidoId}/items/${index}/done`,
    { method: "PATCH", headers: headersAdmin() },
  );
  return { res, body: await res.json() };
};

const stockDe = async (productoId) => {
  const producto = await prisma.producto.findUnique({
    where: { id: productoId },
    select: { stock: true },
  });
  return producto.stock;
};

const resumen = (body) =>
  (body?.data?.productos ?? []).map((item) => ({
    productoId: item.productoId,
    cantidad: item.cantidad,
    done: item.done === true,
    delivered: item.delivered === true,
    precio: item.precio,
  }));

const lineas = (body) => body?.data?.productos ?? [];

before(async () => {
  servidor = await startTestServer();
  admin = await obtenerAdminActivo(servidor.baseUrl);
  categoria = await prisma.categoria.findFirst({ orderBy: { id: "asc" } });
  const turno = await prisma.turno.findFirst({ orderBy: { id: "desc" } });
  turnoMaximoInicial = turno?.id ?? 0;
});

after(async () => {
  await prisma.pedido.deleteMany({ where: { id: { in: creados.pedidos } } });
  await prisma.productoDependencia.deleteMany({
    where: { dependienteId: { in: creados.productos } },
  });
  await prisma.mesa.deleteMany({ where: { id: { in: creados.mesas } } });
  await prisma.producto.deleteMany({ where: { id: { in: creados.productos } } });
  await prisma.turno.deleteMany({ where: { id: { gt: turnoMaximoInicial } } });
  await limpiarRegistrosIdempotencia(operaciones);
  await servidor.close();
  await prisma.$disconnect();
});

test("una línea pendiente no desaparece aunque su producto se agote", async (t) => {
  if (!admin) return t.skip("no hay administrador semillado con el que operar");

  const p1 = await nuevoProducto({ stock: 1 });
  const p2 = await nuevoProducto();
  const mesa = await nuevaMesa();

  const primero = await pedir(mesa.codigoQR, [
    { productoId: p1.id, cantidad: 1 },
  ]);
  assert.equal(primero.res.status, 201);
  assert.equal(await stockDe(p1.id), 0);
  const lineId = primero.body.data.productos[0].lineId;

  const edicion = await editar(primero.body.data.id, [
    { lineId, productoId: p1.id, cantidad: 1 },
    { productoId: p2.id, cantidad: 1 },
  ]);

  assert.equal(edicion.res.status, 200);
  assert.deepEqual(resumen(edicion.body), [
    { productoId: p1.id, cantidad: 1, done: false, delivered: false, precio: 10 },
    { productoId: p2.id, cantidad: 1, done: false, delivered: false, precio: 10 },
  ]);
  assert.equal(edicion.body.data.total, 20);
  assert.equal(await stockDe(p1.id), 0);
});

test("una línea hecha no desaparece aunque su producto se agote", async (t) => {
  if (!admin) return t.skip("no hay administrador semillado con el que operar");

  const p1 = await nuevoProducto({ stock: 1 });
  const p2 = await nuevoProducto();
  const mesa = await nuevaMesa();

  const primero = await pedir(mesa.codigoQR, [
    { productoId: p1.id, cantidad: 1 },
  ]);
  const hecho = await marcarHecho(primero.body.data.id, 0);
  const lineId = hecho.body.data.productos[0].lineId;
  assert.equal(await stockDe(p1.id), 0);

  const edicion = await editar(primero.body.data.id, [
    { lineId, productoId: p1.id, cantidad: 1 },
    { productoId: p2.id, cantidad: 1 },
  ]);

  assert.equal(edicion.res.status, 200);
  assert.deepEqual(resumen(edicion.body), [
    { productoId: p1.id, cantidad: 1, done: true, delivered: false, precio: 10 },
    { productoId: p2.id, cantidad: 1, done: false, delivered: false, precio: 10 },
  ]);
  assert.equal(edicion.body.data.total, 20);
});

test("un producto oculto no elimina su línea al editar", async (t) => {
  if (!admin) return t.skip("no hay administrador semillado con el que operar");

  const p1 = await nuevoProducto({ stock: 5 });
  const p2 = await nuevoProducto();
  const mesa = await nuevaMesa();

  const primero = await pedir(mesa.codigoQR, [
    { productoId: p1.id, cantidad: 1 },
  ]);
  const lineId = primero.body.data.productos[0].lineId;

  await prisma.producto.update({
    where: { id: p1.id },
    data: { disponible: false },
  });

  const edicion = await editar(primero.body.data.id, [
    { lineId, productoId: p1.id, cantidad: 1 },
    { productoId: p2.id, cantidad: 1 },
  ]);

  assert.equal(edicion.res.status, 200);
  assert.equal(lineas(edicion.body).length, 2);
  assert.equal(
    lineas(edicion.body).find((l) => l.productoId === p1.id)?.cantidad,
    1,
  );
});

test("un pedido mixto conserva la línea de un producto sin límite que luego se agota", async (t) => {
  if (!admin) return t.skip("no hay administrador semillado con el que operar");

  const p1 = await nuevoProducto();
  const p2 = await nuevoProducto({ stock: 5 });
  const p3 = await nuevoProducto();
  const mesa = await nuevaMesa();

  const primero = await pedir(mesa.codigoQR, [
    { productoId: p1.id, cantidad: 1 },
    { productoId: p2.id, cantidad: 1 },
  ]);
  const ids = Object.fromEntries(
    primero.body.data.productos.map((l) => [l.productoId, l.lineId]),
  );

  await prisma.producto.update({ where: { id: p1.id }, data: { stock: 0 } });

  const edicion = await editar(primero.body.data.id, [
    { lineId: ids[p1.id], productoId: p1.id, cantidad: 1 },
    { lineId: ids[p2.id], productoId: p2.id, cantidad: 1 },
    { productoId: p3.id, cantidad: 1 },
  ]);

  assert.equal(edicion.res.status, 200);
  assert.equal(lineas(edicion.body).length, 3);
  assert.equal(
    lineas(edicion.body).find((l) => l.productoId === p1.id)?.cantidad,
    1,
  );
});

test("añadir productos por el camino del QR no revalida las líneas existentes", async (t) => {
  if (!admin) return t.skip("no hay administrador semillado con el que operar");

  const p1 = await nuevoProducto({ stock: 1 });
  const p2 = await nuevoProducto();
  const mesa = await nuevaMesa();

  const primero = await pedir(mesa.codigoQR, [
    { productoId: p1.id, cantidad: 1 },
  ]);
  const segundo = await pedir(mesa.codigoQR, [
    { productoId: p2.id, cantidad: 1 },
  ]);

  assert.equal(segundo.res.status, 200);
  assert.equal(lineas(segundo.body).length, 2);
  assert.equal(
    lineas(segundo.body).find((l) => l.productoId === p1.id)?.cantidad,
    1,
  );
});

test("reducir una línea pendiente devuelve la diferencia si se pide", async (t) => {
  if (!admin) return t.skip("no hay administrador semillado con el que operar");

  const producto = await nuevoProducto({ stock: 5 });
  const mesa = await nuevaMesa();

  const primero = await pedir(mesa.codigoQR, [
    { productoId: producto.id, cantidad: 3 },
  ]);
  assert.equal(await stockDe(producto.id), 2);
  const lineId = primero.body.data.productos[0].lineId;

  const edicion = await editar(primero.body.data.id, [
    {
      lineId,
      productoId: producto.id,
      cantidad: 2,
      devolverStock: true,
    },
  ]);

  assert.equal(edicion.res.status, 200);
  assert.equal(await stockDe(producto.id), 3);
  assert.equal(lineas(edicion.body)[0].cantidad, 2);
  assert.equal(edicion.body.devoluciones[0].devuelto, 1);
});

test("reducir una línea pendiente sin devolver no toca el stock", async (t) => {
  if (!admin) return t.skip("no hay administrador semillado con el que operar");

  const producto = await nuevoProducto({ stock: 5 });
  const mesa = await nuevaMesa();

  const primero = await pedir(mesa.codigoQR, [
    { productoId: producto.id, cantidad: 3 },
  ]);
  assert.equal(await stockDe(producto.id), 2);
  const lineId = primero.body.data.productos[0].lineId;

  const edicion = await editar(primero.body.data.id, [
    {
      lineId,
      productoId: producto.id,
      cantidad: 1,
      devolverStock: false,
    },
  ]);

  assert.equal(edicion.res.status, 200);
  assert.equal(await stockDe(producto.id), 2);
  assert.equal(lineas(edicion.body)[0].cantidad, 1);
  assert.equal(edicion.body.consumidosDefinitivos[0].cantidad, 2);

  // Las unidades dadas por consumidas no vuelven al eliminar el pedido.
  const borrado = await fetch(
    `${servidor.baseUrl}/api/pedidos/${primero.body.data.id}`,
    { method: "DELETE", headers: headersAdmin() },
  );
  assert.equal(borrado.status, 200);
  assert.equal(await stockDe(producto.id), 3);
});

test("retirar una línea hecha devuelve el stock si se pide", async (t) => {
  if (!admin) return t.skip("no hay administrador semillado con el que operar");

  const p1 = await nuevoProducto({ stock: 5 });
  const p2 = await nuevoProducto();
  const mesa = await nuevaMesa();

  const primero = await pedir(mesa.codigoQR, [
    { productoId: p1.id, cantidad: 2 },
    { productoId: p2.id, cantidad: 1 },
  ]);
  assert.equal(await stockDe(p1.id), 3);
  const lineaP1 = primero.body.data.productos.find(
    (l) => l.productoId === p1.id,
  );

  await marcarHecho(primero.body.data.id, 0);

  const edicion = await editar(primero.body.data.id, [
    {
      lineId: lineaP1.lineId,
      productoId: p1.id,
      cantidad: 0,
      devolverStock: true,
    },
  ]);

  assert.equal(edicion.res.status, 200);
  assert.equal(await stockDe(p1.id), 5);
  assert.deepEqual(
    lineas(edicion.body).map((l) => l.productoId),
    [p2.id],
  );
});

test("retirar una línea hecha sin devolver no la repone al eliminar", async (t) => {
  if (!admin) return t.skip("no hay administrador semillado con el que operar");

  const p1 = await nuevoProducto({ stock: 5 });
  const p2 = await nuevoProducto();
  const mesa = await nuevaMesa();

  const primero = await pedir(mesa.codigoQR, [
    { productoId: p1.id, cantidad: 2 },
    { productoId: p2.id, cantidad: 1 },
  ]);
  assert.equal(await stockDe(p1.id), 3);
  const lineaP1 = primero.body.data.productos.find(
    (l) => l.productoId === p1.id,
  );
  await marcarHecho(primero.body.data.id, 0);

  const edicion = await editar(primero.body.data.id, [
    {
      lineId: lineaP1.lineId,
      productoId: p1.id,
      cantidad: 0,
      devolverStock: false,
    },
  ]);
  assert.equal(edicion.res.status, 200);
  assert.equal(await stockDe(p1.id), 3);

  const borrado = await fetch(
    `${servidor.baseUrl}/api/pedidos/${primero.body.data.id}`,
    { method: "DELETE", headers: headersAdmin() },
  );
  assert.equal(borrado.status, 200);
  assert.equal(await stockDe(p1.id), 3);
});

test("una reducción sin decisión se rechaza y no cambia nada", async (t) => {
  if (!admin) return t.skip("no hay administrador semillado con el que operar");

  const producto = await nuevoProducto({ stock: 5 });
  const mesa = await nuevaMesa();

  const primero = await pedir(mesa.codigoQR, [
    { productoId: producto.id, cantidad: 3 },
  ]);
  const lineId = primero.body.data.productos[0].lineId;

  const edicion = await editar(primero.body.data.id, [
    { lineId, productoId: producto.id, cantidad: 2 },
  ]);

  assert.equal(edicion.res.status, 400);
  assert.equal(await stockDe(producto.id), 2);
  const enBase = await prisma.pedido.findUnique({
    where: { id: primero.body.data.id },
  });
  assert.equal(enBase.productos[0].cantidad, 3);
});

test("aumentar una línea hecha crea una línea pendiente", async (t) => {
  if (!admin) return t.skip("no hay administrador semillado con el que operar");

  const producto = await nuevoProducto({ stock: 5 });
  const mesa = await nuevaMesa();

  const primero = await pedir(mesa.codigoQR, [
    { productoId: producto.id, cantidad: 1 },
  ]);
  assert.equal(await stockDe(producto.id), 4);
  const hecho = await marcarHecho(primero.body.data.id, 0);
  const lineId = hecho.body.data.productos[0].lineId;

  const edicion = await editar(primero.body.data.id, [
    { lineId, productoId: producto.id, cantidad: 3 },
  ]);

  assert.equal(edicion.res.status, 200);
  assert.deepEqual(
    resumen(edicion.body).map((l) => ({
      cantidad: l.cantidad,
      done: l.done,
    })),
    [
      { cantidad: 1, done: true },
      { cantidad: 2, done: false },
    ],
  );
  assert.equal(await stockDe(producto.id), 2);
});

test("las líneas existentes conservan su precio y las nuevas usan el vigente", async (t) => {
  if (!admin) return t.skip("no hay administrador semillado con el que operar");

  const producto = await nuevoProducto({ precio: 10 });
  const mesa = await nuevaMesa();

  const primero = await pedir(mesa.codigoQR, [
    { productoId: producto.id, cantidad: 1 },
  ]);
  const lineId = primero.body.data.productos[0].lineId;

  await prisma.producto.update({
    where: { id: producto.id },
    data: { precio: 15 },
  });

  const edicion = await editar(primero.body.data.id, [
    { lineId, productoId: producto.id, cantidad: 2 },
  ]);

  assert.equal(edicion.res.status, 200);
  assert.deepEqual(
    lineas(edicion.body).map((l) => ({
      cantidad: l.cantidad,
      precio: l.precio,
    })),
    [
      { cantidad: 1, precio: 10 },
      { cantidad: 1, precio: 15 },
    ],
  );
  assert.equal(edicion.body.data.total, 25);
});

test("un producto eliminado del catálogo no bloquea la edición", async (t) => {
  if (!admin) return t.skip("no hay administrador semillado con el que operar");

  const p1 = await nuevoProducto();
  const p2 = await nuevoProducto();
  const p3 = await nuevoProducto();
  const mesa = await nuevaMesa();

  const primero = await pedir(mesa.codigoQR, [
    { productoId: p1.id, cantidad: 1 },
    { productoId: p2.id, cantidad: 1 },
  ]);
  const ids = Object.fromEntries(
    primero.body.data.productos.map((l) => [l.productoId, l.lineId]),
  );

  await prisma.producto.delete({ where: { id: p1.id } });

  const edicion = await editar(primero.body.data.id, [
    { lineId: ids[p1.id], productoId: p1.id, cantidad: 1 },
    { lineId: ids[p2.id], productoId: p2.id, cantidad: 1 },
    { productoId: p3.id, cantidad: 1 },
  ]);

  assert.equal(edicion.res.status, 200);
  assert.deepEqual(
    lineas(edicion.body).map((l) => l.productoId),
    [p1.id, p2.id, p3.id],
  );
});

test("una edición antigua sin identificadores se rechaza", async (t) => {
  if (!admin) return t.skip("no hay administrador semillado con el que operar");

  const producto = await nuevoProducto({ stock: 5 });
  const mesa = await nuevaMesa();

  const primero = await pedir(mesa.codigoQR, [
    { productoId: producto.id, cantidad: 1 },
  ]);

  const edicion = await editar(primero.body.data.id, [
    { productoId: producto.id, cantidad: 2 },
  ]);

  assert.equal(edicion.res.status, 409);
  assert.equal(await stockDe(producto.id), 4);
});

test("un pedido antiguo se hidrata y conserva sus líneas", async (t) => {
  if (!admin) return t.skip("no hay administrador semillado con el que operar");

  const producto = await nuevoProducto({ stock: 5 });
  const extra = await nuevoProducto();
  const mesa = await nuevaMesa();

  const primero = await pedir(mesa.codigoQR, [
    { productoId: producto.id, cantidad: 2 },
  ]);
  assert.equal(await stockDe(producto.id), 3);

  const lineasSinCampos = primero.body.data.productos.map(
    ({ lineId, consumo, ...resto }) => resto,
  );
  await prisma.pedido.update({
    where: { id: primero.body.data.id },
    data: { productos: lineasSinCampos },
  });

  const consulta = await fetch(
    `${servidor.baseUrl}/api/pedidos/qr/${mesa.codigoQR}`,
  );
  const consultaBody = await consulta.json();
  const lineId = consultaBody.data.productos[0].lineId;
  assert.equal(lineId, `leg-${primero.body.data.id}-0`);

  const edicion = await editar(primero.body.data.id, [
    { lineId, productoId: producto.id, cantidad: 1, devolverStock: true },
    { productoId: extra.id, cantidad: 1 },
  ]);

  assert.equal(edicion.res.status, 200);
  assert.equal(await stockDe(producto.id), 4);
  assert.deepEqual(
    lineas(edicion.body).map((l) => l.productoId),
    [producto.id, extra.id],
  );
});

test("dos ediciones simultáneas no pierden líneas", async (t) => {
  if (!admin) return t.skip("no hay administrador semillado con el que operar");

  const p1 = await nuevoProducto();
  const p2 = await nuevoProducto();
  const p3 = await nuevoProducto();
  const mesa = await nuevaMesa();

  const primero = await pedir(mesa.codigoQR, [
    { productoId: p1.id, cantidad: 1 },
  ]);
  const lineId = primero.body.data.productos[0].lineId;

  const [a, b] = await Promise.all([
    editar(primero.body.data.id, [
      { lineId, productoId: p1.id, cantidad: 1 },
      { productoId: p2.id, cantidad: 1 },
    ]),
    editar(primero.body.data.id, [
      { lineId, productoId: p1.id, cantidad: 1 },
      { productoId: p3.id, cantidad: 1 },
    ]),
  ]);

  assert.equal(a.res.status, 200);
  assert.equal(b.res.status, 200);

  const final = await prisma.pedido.findUnique({
    where: { id: primero.body.data.id },
  });
  assert.deepEqual(
    final.productos.map((l) => l.productoId).sort((x, y) => x - y),
    [p1.id, p2.id, p3.id].sort((x, y) => x - y),
  );
});

test("reenviar la misma edición no vuelve a consumir stock", async (t) => {
  if (!admin) return t.skip("no hay administrador semillado con el que operar");

  const producto = await nuevoProducto({ stock: 10 });
  const mesa = await nuevaMesa();

  const primero = await pedir(mesa.codigoQR, [
    { productoId: producto.id, cantidad: 1 },
  ]);
  assert.equal(await stockDe(producto.id), 9);
  const lineId = primero.body.data.productos[0].lineId;
  const clave = nuevaClave();

  const primera = await editar(
    primero.body.data.id,
    [{ lineId, productoId: producto.id, cantidad: 3 }],
    clave,
  );
  assert.equal(primera.res.status, 200);
  assert.equal(await stockDe(producto.id), 7);

  const repetida = await editar(
    primero.body.data.id,
    [{ lineId, productoId: producto.id, cantidad: 3 }],
    clave,
  );
  assert.equal(repetida.res.status, 200);
  assert.equal(await stockDe(producto.id), 7);
});

test("cerrar el pedido cobra todas las líneas existentes", async (t) => {
  if (!admin) return t.skip("no hay administrador semillado con el que operar");

  const p1 = await nuevoProducto({ stock: 10 });
  const p2 = await nuevoProducto();
  const mesa = await nuevaMesa();

  const primero = await pedir(mesa.codigoQR, [
    { productoId: p1.id, cantidad: 1 },
    { productoId: p2.id, cantidad: 2 },
  ]);
  await marcarHecho(primero.body.data.id, 0);
  await prisma.producto.update({
    where: { id: p1.id },
    data: { disponible: false },
  });

  const cierre = await fetch(
    `${servidor.baseUrl}/api/pedidos/estado/${primero.body.data.id}`,
    {
      method: "PATCH",
      headers: headersAdmin(),
      body: JSON.stringify({
        tipo_pago: "efectivo",
        cant_efect: primero.body.data.total,
        cant_transf: 0,
        cant_prop: 0,
      }),
    },
  );
  const cierreBody = await cierre.json();

  assert.equal(cierre.status, 200);
  assert.equal(cierreBody.data.estado, "cerrado");
  assert.deepEqual(
    cierreBody.data.productos.map((l) => l.productoId),
    [p1.id, p2.id],
  );
  assert.equal(cierreBody.data.total, 30);
});

test("reducir un dependiente sin devolver deja sus bases descontadas", async (t) => {
  if (!admin) return t.skip("no hay administrador semillado con el que operar");

  const baseA = await nuevoProducto({ stock: 10 });
  const baseB = await nuevoProducto({ stock: 10 });
  const dependiente = await nuevoDependiente([baseA, baseB]);
  const mesa = await nuevaMesa();

  const primero = await pedir(mesa.codigoQR, [
    { productoId: dependiente.id, cantidad: 2 },
  ]);
  assert.equal(primero.res.status, 201);
  assert.equal(await stockDe(baseA.id), 8);
  assert.equal(await stockDe(baseB.id), 8);
  const lineId = primero.body.data.productos[0].lineId;

  const edicion = await editar(primero.body.data.id, [
    {
      lineId,
      productoId: dependiente.id,
      cantidad: 1,
      devolverStock: false,
    },
  ]);

  assert.equal(edicion.res.status, 200);
  assert.equal(await stockDe(baseA.id), 8);
  assert.equal(await stockDe(baseB.id), 8);

  const borrado = await fetch(
    `${servidor.baseUrl}/api/pedidos/${primero.body.data.id}`,
    { method: "DELETE", headers: headersAdmin() },
  );
  assert.equal(borrado.status, 200);
  assert.equal(await stockDe(baseA.id), 9);
  assert.equal(await stockDe(baseB.id), 9);
});