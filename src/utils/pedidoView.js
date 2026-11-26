import { idDeLinea } from "../services/pedidoItemsPolicy.js";

/**
 * Vista pública de una línea de pedido.
 *
 * `consumo` es contabilidad interna (qué productos base descontó la línea) y
 * no debe salir en las respuestas: spec 004 limita la visibilidad de las
 * dependencias al personal. `lineId` sí se expone porque la edición lo usa
 * para identificar la línea que se modifica. Las líneas antiguas reciben un
 * identificador determinista hasta que se persista la primera edición.
 */
export const lineaPublica = (linea, pedidoId, indice) => {
  const { consumo, ...resto } = linea ?? {};
  return { ...resto, lineId: idDeLinea(linea, pedidoId, indice) };
};

export const serializarPedido = (pedido) => {
  if (!pedido) return pedido;

  const productos = Array.isArray(pedido.productos) ? pedido.productos : [];
  return {
    ...pedido,
    productos: productos.map((linea, indice) =>
      lineaPublica(linea, pedido.id, indice),
    ),
  };
};