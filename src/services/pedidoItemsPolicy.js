/**
 * Reglas de edición de las líneas de un pedido abierto.
 *
 * Una línea aceptada es una reserva: no se revalida contra el catálogo y no
 * puede desaparecer por omisión. La edición llega como instrucciones sobre
 * líneas concretas:
 *
 * - `lineId` + `cantidad > 0`: actualiza esa línea.
 * - `lineId` + `cantidad = 0`: la retira (exige decidir si se devuelve stock).
 * - sin `lineId`: añade una línea nueva en estado Pendiente.
 *
 * Una línea existente que no aparezca en las instrucciones no se modifica.
 * Sin Prisma ni Express: se prueba aislada.
 */

const esProductoValido = (valor) =>
  Number.isInteger(valor) && valor > 0;

const esCantidadValida = (valor) =>
  Number.isInteger(valor) && valor >= 0;

const esTextoValido = (valor) =>
  typeof valor === "string" && valor.trim().length > 0;

const numero = (valor) => {
  const n = Number(valor);
  return Number.isFinite(n) ? n : 0;
};

/** Identificador estable de una línea. Las antiguas lo reciben al leerse. */
export const idDeLinea = (linea, pedidoId, indice) => {
  if (esTextoValido(linea?.lineId)) return linea.lineId.trim();
  return `leg-${pedidoId}-${indice}`;
};

/**
 * Devuelve una copia de las líneas en la que todas tienen `lineId`. No se
 * escribe nada: la copia se persiste al guardar la edición.
 */
export const hidratarLineas = (lineas, pedidoId) => {
  const usados = new Set();
  return (Array.isArray(lineas) ? lineas : []).map((linea, indice) => {
    let id = idDeLinea(linea, pedidoId, indice);
    if (usados.has(id)) {
      let alternativo = `leg-${pedidoId}-${indice}`;
      let sufijo = 1;
      while (usados.has(alternativo)) {
        alternativo = `leg-${pedidoId}-${indice}-${sufijo++}`;
      }
      id = alternativo;
    }
    usados.add(id);
    return linea?.lineId === id ? linea : { ...linea, lineId: id };
  });
};

/** Normaliza y valida las instrucciones que llegan por la API. */
export const normalizarItemsEdicion = (items) => {
  if (!Array.isArray(items)) {
    return { valid: false, message: "Las líneas deben enviarse como un arreglo" };
  }

  const lineIds = new Set();
  const normalizados = [];

  for (const item of items) {
    const productoId = Number(item?.productoId);
    const cantidad = Number(item?.cantidad);
    const lineId = esTextoValido(item?.lineId) ? item.lineId.trim() : null;
    const devolverStock =
      typeof item?.devolverStock === "boolean" ? item.devolverStock : null;

    if (!esProductoValido(productoId)) {
      return { valid: false, message: "Producto inválido" };
    }
    if (!esCantidadValida(cantidad)) {
      return { valid: false, message: "Cantidad inválida" };
    }
    if (lineId) {
      if (lineIds.has(lineId)) {
        return { valid: false, message: `Línea duplicada: ${lineId}` };
      }
      lineIds.add(lineId);
    }
    if (cantidad === 0) {
      if (!lineId) {
        return {
          valid: false,
          message: "Para retirar una línea hay que indicar su identificador",
        };
      }
      if (devolverStock === null) {
        return {
          valid: false,
          message: "Debe indicar si las unidades liberadas vuelven al stock",
        };
      }
    }

    normalizados.push({ lineId, productoId, cantidad, devolverStock });
  }

  return { valid: true, items: normalizados };
};

/**
 * Clasifica la edición contra las líneas actuales.
 *
 * Devuelve las líneas hidratadas, las que se reducen o retiran, y las
 * solicitudes positivas (nuevas o aumentos). Nunca elimina una línea que no
 * venga referenciada de forma explícita.
 */
export const planificarEdicion = ({
  lineasActuales,
  instrucciones,
  pedidoId,
}) => {
  const lineas = hidratarLineas(lineasActuales, pedidoId);
  const porId = new Map(
    lineas.map((linea, indice) => [linea.lineId, { linea, indice }]),
  );

  const referenciadas = new Set();
  const desconocidas = [];
  const faltanDecisiones = [];
  const liberadas = [];
  const solicitudesPositivas = [];

  for (const instruccion of instrucciones) {
    if (!instruccion.lineId) {
      if (instruccion.cantidad > 0) {
        solicitudesPositivas.push({
          tipo: "nueva",
          productoId: instruccion.productoId,
          cantidad: instruccion.cantidad,
        });
      }
      continue;
    }

    const actual = porId.get(instruccion.lineId);
    if (!actual) {
      desconocidas.push(instruccion.lineId);
      continue;
    }
    if (referenciadas.has(instruccion.lineId)) {
      return {
        valid: false,
        status: 400,
        message: "Hay más de una instrucción para la misma línea",
      };
    }
    referenciadas.add(instruccion.lineId);

    if (Number(actual.linea.productoId) !== instruccion.productoId) {
      return {
        valid: false,
        status: 400,
        message: "La línea indicada no corresponde al producto enviado",
      };
    }

    const cantidadActual = numero(actual.linea.cantidad);

    if (instruccion.cantidad === cantidadActual) continue;

    if (instruccion.cantidad > cantidadActual) {
      solicitudesPositivas.push({
        tipo: "aumento",
        productoId: instruccion.productoId,
        cantidad: instruccion.cantidad - cantidadActual,
        lineaId: instruccion.lineId,
        linea: actual.linea,
      });
      continue;
    }

    const cantidadLiberada = cantidadActual - instruccion.cantidad;

    if (instruccion.devolverStock === null) {
      faltanDecisiones.push({
        lineId: instruccion.lineId,
        productoId: instruccion.productoId,
        nombre: actual.linea.nombre ?? null,
        cantidad: cantidadLiberada,
        estado: estadoDeLinea(actual.linea),
      });
    }

    liberadas.push({
      linea: actual.linea,
      indice: actual.indice,
      cantidad: cantidadLiberada,
      devolverStock: instruccion.devolverStock === true,
    });
  }

  if (desconocidas.length > 0) {
    return {
      valid: false,
      status: 409,
      message: "El pedido cambió; recarga y vuelve a intentarlo",
      lineasDesconocidas: desconocidas,
    };
  }

  if (faltanDecisiones.length > 0) {
    return {
      valid: false,
      status: 400,
      message:
        "Debe decidir si las unidades liberadas vuelven al stock antes de guardar",
      lineasSinDecision: faltanDecisiones,
    };
  }

  const retiradas = new Set(
    liberadas
      .filter((lib) => lib.cantidad >= numero(lib.linea.cantidad))
      .map((lib) => lib.linea.lineId),
  );
  const quedanLineas = lineas.length - retiradas.size;

  if (quedanLineas === 0 && solicitudesPositivas.length === 0) {
    return {
      valid: false,
      status: 400,
      message:
        "La edición dejaría el pedido sin líneas; para eso existe eliminar el pedido",
    };
  }

  return {
    valid: true,
    lineas,
    liberadas,
    solicitudesPositivas,
    retiradas,
  };
};

/** Etiqueta legible del estado de una línea. */
export const estadoDeLinea = (linea) => {
  if (linea?.delivered === true) return "entregado";
  if (linea?.done === true) return "hecho";
  return "pendiente";
};

/**
 * Separa de una línea las entradas de consumo de las unidades liberadas y
 * devuelve también lo que le queda. Cada unidad consume una unidad de cada
 * producto base con límite, así que se libera `min(entrada, cantidad)`.
 */
export const recortarConsumo = (consumo, cantidad) => {
  const liberado = new Map();
  const restante = new Map();
  const limite = Math.max(0, numero(cantidad));

  for (const entrada of Array.isArray(consumo) ? consumo : []) {
    const productoId = Number(entrada?.productoId);
    const cantidadEntrada = numero(entrada?.cantidad);
    if (!Number.isInteger(productoId) || cantidadEntrada <= 0) continue;

    const quitado = Math.min(cantidadEntrada, limite);
    if (quitado > 0) {
      liberado.set(productoId, (liberado.get(productoId) ?? 0) + quitado);
    }
    const queda = cantidadEntrada - quitado;
    if (queda > 0) {
      restante.set(productoId, (restante.get(productoId) ?? 0) + queda);
    }
  }

  return { liberado: aEntradas(liberado), restante: aEntradas(restante) };
};

const aEntradas = (mapa) =>
  [...(mapa ?? [])].map(([productoId, cantidad]) => ({ productoId, cantidad }));

/** Agrega varias listas de entradas de consumo por producto base. */
export const agregarEntradas = (...listas) => {
  const mapa = new Map();
  for (const lista of listas) {
    for (const entrada of Array.isArray(lista) ? lista : []) {
      const productoId = Number(entrada?.productoId);
      const cantidad = numero(entrada?.cantidad);
      if (!Number.isInteger(productoId) || cantidad <= 0) continue;
      mapa.set(productoId, (mapa.get(productoId) ?? 0) + cantidad);
    }
  }
  return aEntradas(mapa);
};

/** Suma listas de entradas y devuelve un Map productoId -> cantidad. */
export const sumarEntradas = (...listas) => {
  const mapa = new Map();
  for (const entrada of agregarEntradas(...listas)) {
    mapa.set(entrada.productoId, entrada.cantidad);
  }
  return mapa;
};

/**
 * Entradas de consumo que corresponden a registrar `cantidad` unidades de un
 * producto con el catálogo actual. Solo se anotan los productos base con
 * límite: los productos sin límite no descuentan stock.
 */
export const entradasDeConsumo = ({
  productoId,
  cantidad,
  dependenciasPorProducto,
  productosBloqueados,
}) => {
  const registrado = numero(cantidad);
  if (registrado <= 0) return [];

  const bases = dependenciasPorProducto?.get(Number(productoId)) ?? [];
  const candidatos = bases.length > 0 ? bases : [Number(productoId)];

  return candidatos
    .map(Number)
    .filter((baseId) => Number.isInteger(baseId))
    .filter((baseId) => {
      const producto = productosBloqueados?.get(baseId);
      return (
        producto &&
        producto.stock !== null &&
        producto.stock !== undefined
      );
    })
    .map((baseId) => ({ productoId: baseId, cantidad: registrado }));
};

/**
 * Reparte lo que el stock permitió registrar entre las solicitudes positivas
 * del mismo producto, en el orden en que llegaron. Los sobrantes se informan
 * como ajustes.
 */
export const distribuirRegistrado = ({ solicitudes, registradas }) => {
  const pendientes = new Map();
  for (const [productoId, cantidad] of registradas ?? []) {
    pendientes.set(Number(productoId), numero(cantidad));
  }

  const asignaciones = [];
  const ajustes = [];

  for (const solicitud of solicitudes ?? []) {
    const disponible = pendientes.get(solicitud.productoId) ?? 0;
    const registrado = Math.min(solicitud.cantidad, disponible);
    pendientes.set(solicitud.productoId, disponible - registrado);
    asignaciones.push({ ...solicitud, registrado });

    if (registrado < solicitud.cantidad) {
      ajustes.push({
        productoId: solicitud.productoId,
        nombre: null,
        solicitado: solicitud.cantidad,
        registrado,
        disponible,
        restante: disponible - registrado,
      });
    }
  }

  return { asignaciones, ajustes };
};

/**
 * Compone el arreglo final de líneas.
 *
 * - Las líneas existentes conservan nombre, precio e imagen.
 * - Las reducidas recalculan su importe y su consumo restante.
 * - Las unidades añadidas se agrupan por producto y precio; si existe una
 *   línea pendiente al mismo precio se suman a ella, si no se crea una nueva.
 * - Un aumento sobre una línea hecha/entregada nunca la modifica: termina en
 *   una línea Pendiente.
 */
export const componerLineasEditadas = ({
  lineas,
  liberadas,
  asignaciones,
  entradasPorSolicitud = [],
  productosPorId,
  crearLineId,
}) => {
  const porLinea = new Map(
    (liberadas ?? []).map((lib) => [lib.linea.lineId, lib]),
  );
  const finales = [];

  for (const linea of lineas ?? []) {
    const liberacion = porLinea.get(linea.lineId);

    if (!liberacion) {
      finales.push({ ...linea });
      continue;
    }

    const cantidadActual = numero(linea.cantidad);
    if (liberacion.cantidad >= cantidadActual) continue;

    const cantidad = cantidadActual - liberacion.cantidad;
    finales.push({
      ...linea,
      cantidad,
      subtotal: numero(linea.precio) * cantidad,
      ...(Array.isArray(linea.consumo) && liberacion.consumoRestante
        ? { consumo: liberacion.consumoRestante }
        : {}),
    });
  }

  const indicePendiente = (productoId, precio) =>
    finales.findIndex(
      (linea) =>
        Number(linea.productoId) === Number(productoId) &&
        linea.done !== true &&
        linea.delivered !== true &&
        numero(linea.precio) === numero(precio),
    );

  (asignaciones ?? []).forEach((asignacion, indice) => {
    if (asignacion.registrado <= 0) return;

    const producto = productosPorId?.get(asignacion.productoId);
    if (!producto) return;

    const entradas = entradasPorSolicitud[indice] ?? [];
    const precio = numero(producto.precio);
    const existente = indicePendiente(asignacion.productoId, precio);

    if (existente > -1) {
      const linea = finales[existente];
      const cantidad = numero(linea.cantidad) + asignacion.registrado;
      finales[existente] = {
        ...linea,
        cantidad,
        subtotal: numero(linea.precio) * cantidad,
        ...(Array.isArray(linea.consumo)
          ? { consumo: agregarEntradas(linea.consumo, entradas) }
          : {}),
      };
      return;
    }

    finales.push({
      lineId: crearLineId(),
      productoId: Number(asignacion.productoId),
      nombre: producto.nombre,
      precio: producto.precio,
      cantidad: asignacion.registrado,
      subtotal: precio * asignacion.registrado,
      imagen: producto.imagen ?? null,
      done: false,
      delivered: false,
      consumo: entradas,
    });
  });

  return finales;
};