import test from "node:test";
import assert from "node:assert/strict";
import {
  agregarEntradas,
  componerLineasEditadas,
  distribuirRegistrado,
  entradasDeConsumo,
  hidratarLineas,
  normalizarItemsEdicion,
  planificarEdicion,
  recortarConsumo,
} from "../src/services/pedidoItemsPolicy.js";

const crearContador = () => {
  let n = 0;
  return () => `nueva-${++n}`;
};

const linea = (extra = {}) => ({
  lineId: "l1",
  productoId: 1,
  nombre: "Cafe",
  precio: 10,
  cantidad: 1,
  subtotal: 10,
  imagen: null,
  done: false,
  delivered: false,
  consumo: [{ productoId: 1, cantidad: 1 }],
  ...extra,
});

const productos = new Map([
  [1, { id: 1, nombre: "Cafe", precio: 10, imagen: "cafe.png" }],
  [2, { id: 2, nombre: "Flan", precio: 20, imagen: null }],
]);

test("hidratarLineas asigna identificadores estables y evita duplicados", () => {
  const lineas = hidratarLineas(
    [
      { productoId: 1, cantidad: 1 },
      { productoId: 2, cantidad: 1, lineId: "leg-9-0" },
      { productoId: 3, cantidad: 1, lineId: "leg-9-0" },
    ],
    9,
  );

  assert.deepEqual(
    lineas.map((l) => l.lineId),
    ["leg-9-0", "leg-9-1", "leg-9-2"],
  );
});

test("normalizarItemsEdicion valida líneas, retiros y decisiones", () => {
  const valido = normalizarItemsEdicion([
    { productoId: 1, cantidad: 2 },
    { lineId: "l1", productoId: 1, cantidad: 0, devolverStock: false },
  ]);
  assert.equal(valido.valid, true);
  assert.equal(valido.items.length, 2);

  assert.equal(
    normalizarItemsEdicion([{ productoId: 1, cantidad: 0 }]).valid,
    false,
  );
  assert.equal(
    normalizarItemsEdicion([{ lineId: "l1", productoId: 1, cantidad: 0 }])
      .valid,
    false,
  );
  assert.equal(
    normalizarItemsEdicion([
      { lineId: "l1", productoId: 1, cantidad: 1 },
      { lineId: "l1", productoId: 1, cantidad: 2 },
    ]).valid,
    false,
  );
});

test("planificarEdicion no toca las líneas que no se referencian", () => {
  const plan = planificarEdicion({
    lineasActuales: [
      { productoId: 1, cantidad: 2, nombre: "Cafe" },
      { productoId: 2, cantidad: 1, nombre: "Flan" },
    ],
    instrucciones: [],
    pedidoId: 9,
  });

  assert.equal(plan.valid, true);
  assert.equal(plan.liberadas.length, 0);
  assert.equal(plan.solicitudesPositivas.length, 0);
  assert.deepEqual(
    plan.lineas.map((l) => l.lineId),
    ["leg-9-0", "leg-9-1"],
  );
});

test("planificarEdicion clasifica aumentos, reducciones y nuevos", () => {
  const plan = planificarEdicion({
    lineasActuales: [
      { lineId: "a", productoId: 1, cantidad: 2, nombre: "Cafe" },
      { lineId: "b", productoId: 2, cantidad: 3, nombre: "Flan" },
    ],
    instrucciones: [
      { lineId: "a", productoId: 1, cantidad: 4, devolverStock: null },
      { lineId: "b", productoId: 2, cantidad: 1, devolverStock: true },
      { lineId: null, productoId: 3, cantidad: 2, devolverStock: null },
    ],
    pedidoId: 9,
  });

  assert.equal(plan.valid, true);
  assert.deepEqual(
    plan.solicitudesPositivas.map((s) => ({
      tipo: s.tipo,
      productoId: s.productoId,
      cantidad: s.cantidad,
    })),
    [
      { tipo: "aumento", productoId: 1, cantidad: 2 },
      { tipo: "nueva", productoId: 3, cantidad: 2 },
    ],
  );
  assert.equal(plan.liberadas.length, 1);
  assert.equal(plan.liberadas[0].linea.lineId, "b");
  assert.equal(plan.liberadas[0].cantidad, 2);
  assert.equal(plan.liberadas[0].devolverStock, true);
});

test("planificarEdicion exige decisión al liberar unidades", () => {
  const plan = planificarEdicion({
    lineasActuales: [
      { lineId: "a", productoId: 1, cantidad: 2, nombre: "Cafe" },
    ],
    instrucciones: [
      { lineId: "a", productoId: 1, cantidad: 1, devolverStock: null },
    ],
    pedidoId: 9,
  });

  assert.equal(plan.valid, false);
  assert.equal(plan.status, 400);
  assert.equal(plan.lineasSinDecision.length, 1);
});

test("planificarEdicion rechaza líneas desconocidas y pedidos vacíos", () => {
  const desconocida = planificarEdicion({
    lineasActuales: [{ lineId: "a", productoId: 1, cantidad: 1 }],
    instrucciones: [
      { lineId: "zzz", productoId: 1, cantidad: 1, devolverStock: null },
    ],
    pedidoId: 9,
  });
  assert.equal(desconocida.valid, false);
  assert.equal(desconocida.status, 409);

  const vacio = planificarEdicion({
    lineasActuales: [{ lineId: "a", productoId: 1, cantidad: 1 }],
    instrucciones: [
      { lineId: "a", productoId: 1, cantidad: 0, devolverStock: true },
    ],
    pedidoId: 9,
  });
  assert.equal(vacio.valid, false);
  assert.equal(vacio.status, 400);
});

test("recortarConsumo separa lo liberado de lo que queda", () => {
  const { liberado, restante } = recortarConsumo(
    [
      { productoId: 1, cantidad: 3 },
      { productoId: 2, cantidad: 1 },
    ],
    2,
  );

  assert.deepEqual(liberado, [
    { productoId: 1, cantidad: 2 },
    { productoId: 2, cantidad: 1 },
  ]);
  assert.deepEqual(restante, [{ productoId: 1, cantidad: 1 }]);
});

test("agregarEntradas suma por producto base", () => {
  assert.deepEqual(
    agregarEntradas(
      [{ productoId: 1, cantidad: 1 }],
      [
        { productoId: 1, cantidad: 2 },
        { productoId: 2, cantidad: 1 },
      ],
    ),
    [
      { productoId: 1, cantidad: 3 },
      { productoId: 2, cantidad: 1 },
    ],
  );
});

test("distribuirRegistrado reparte lo disponible en orden", () => {
  const { asignaciones, ajustes } = distribuirRegistrado({
    solicitudes: [
      { tipo: "nueva", productoId: 1, cantidad: 2 },
      { tipo: "nueva", productoId: 1, cantidad: 3 },
    ],
    registradas: new Map([[1, 3]]),
  });

  assert.deepEqual(
    asignaciones.map((a) => a.registrado),
    [2, 1],
  );
  assert.equal(ajustes.length, 1);
  assert.deepEqual(ajustes[0], {
    productoId: 1,
    nombre: null,
    solicitado: 3,
    registrado: 1,
    disponible: 1,
    restante: 0,
  });
});

test("entradasDeConsumo anota solo las bases con límite", () => {
  const dependencias = new Map([[1, [2, 3]]]);
  const bloqueados = new Map([
    [1, { id: 1, stock: null }],
    [2, { id: 2, stock: 5 }],
    [3, { id: 3, stock: null }],
  ]);

  assert.deepEqual(
    entradasDeConsumo({
      productoId: 1,
      cantidad: 2,
      dependenciasPorProducto: dependencias,
      productosBloqueados: bloqueados,
    }),
    [{ productoId: 2, cantidad: 2 }],
  );

  assert.deepEqual(
    entradasDeConsumo({
      productoId: 4,
      cantidad: 1,
      dependenciasPorProducto: new Map(),
      productosBloqueados: new Map([[4, { id: 4, stock: 7 }]]),
    }),
    [{ productoId: 4, cantidad: 1 }],
  );
});

test("componerLineasEditadas conserva instantáneas y aplica reducciones", () => {
  const actual = linea({ cantidad: 3, subtotal: 30, consumo: [{ productoId: 1, cantidad: 3 }] });
  const finales = componerLineasEditadas({
    lineas: [actual],
    liberadas: [
      {
        linea: actual,
        cantidad: 2,
        devolverStock: true,
        consumoRestante: [{ productoId: 1, cantidad: 1 }],
        entradas: [{ productoId: 1, cantidad: 2 }],
      },
    ],
    asignaciones: [],
    entradasPorSolicitud: [],
    productosPorId: productos,
    crearLineId: crearContador(),
  });

  assert.equal(finales.length, 1);
  assert.equal(finales[0].cantidad, 1);
  assert.equal(finales[0].subtotal, 10);
  assert.equal(finales[0].nombre, "Cafe");
  assert.deepEqual(finales[0].consumo, [{ productoId: 1, cantidad: 1 }]);
});

test("componerLineasEditadas retira la línea cuando se libera entera", () => {
  const actual = linea({ cantidad: 2, subtotal: 20 });
  const finales = componerLineasEditadas({
    lineas: [actual],
    liberadas: [
      {
        linea: actual,
        cantidad: 2,
        devolverStock: false,
        consumoRestante: [],
        entradas: [{ productoId: 1, cantidad: 2 }],
      },
    ],
    asignaciones: [
      { tipo: "nueva", productoId: 2, cantidad: 1, registrado: 1 },
    ],
    entradasPorSolicitud: [[]],
    productosPorId: productos,
    crearLineId: crearContador(),
  });

  assert.equal(finales.length, 1);
  assert.equal(finales[0].productoId, 2);
  assert.equal(finales[0].done, false);
});

test("un aumento sobre una línea hecha crea una pendiente separada", () => {
  const hecha = linea({ lineId: "hecha", cantidad: 1, done: true, delivered: false });
  const finales = componerLineasEditadas({
    lineas: [hecha],
    liberadas: [],
    asignaciones: [
      { tipo: "aumento", productoId: 1, cantidad: 1, lineaId: "hecha", registrado: 1 },
    ],
    entradasPorSolicitud: [[{ productoId: 1, cantidad: 1 }]],
    productosPorId: productos,
    crearLineId: crearContador(),
  });

  assert.equal(finales.length, 2);
  assert.equal(finales[0].done, true);
  assert.equal(finales[0].cantidad, 1);
  assert.equal(finales[1].done, false);
  assert.equal(finales[1].cantidad, 1);
  assert.equal(finales[1].lineId, "nueva-1");
});

test("un aumento se suma a la línea pendiente del mismo precio", () => {
  const hecha = linea({ lineId: "hecha", cantidad: 1, done: true, delivered: false });
  const pendiente = linea({ lineId: "pendiente", cantidad: 1 });
  const finales = componerLineasEditadas({
    lineas: [hecha, pendiente],
    liberadas: [],
    asignaciones: [
      { tipo: "aumento", productoId: 1, cantidad: 2, lineaId: "hecha", registrado: 2 },
    ],
    entradasPorSolicitud: [[{ productoId: 1, cantidad: 2 }]],
    productosPorId: productos,
    crearLineId: crearContador(),
  });

  assert.equal(finales.length, 2);
  assert.equal(finales[1].lineId, "pendiente");
  assert.equal(finales[1].cantidad, 3);
  assert.equal(finales[1].subtotal, 30);
  assert.deepEqual(finales[1].consumo, [
    { productoId: 1, cantidad: 3 },
  ]);
});

test("un precio distinto no se mezcla en la misma línea", () => {
  const pendiente = linea({ lineId: "pendiente", cantidad: 1 });
  const caros = new Map([
    [1, { id: 1, nombre: "Cafe", precio: 12, imagen: null }],
  ]);

  const finales = componerLineasEditadas({
    lineas: [pendiente],
    liberadas: [],
    asignaciones: [
      { tipo: "nueva", productoId: 1, cantidad: 1, registrado: 1 },
    ],
    entradasPorSolicitud: [[{ productoId: 1, cantidad: 1 }]],
    productosPorId: caros,
    crearLineId: crearContador(),
  });

  assert.equal(finales.length, 2);
  assert.equal(finales[0].precio, 10);
  assert.equal(finales[1].precio, 12);
  assert.equal(finales[1].subtotal, 12);
});