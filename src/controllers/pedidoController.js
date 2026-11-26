import { randomUUID } from "crypto";
import prisma from "../config/database.js";
import { handlePrismaError } from "../utils/handlePrismaError.js";
import { serializarPedido } from "../utils/pedidoView.js";
import {
  emitCatalogChanged,
  emitMesaChanged,
  emitOrderChanged,
  emitStockDepleted,
} from "../realtime/events.js";
import {
  bloquearProductos,
  cargarDependencias,
  consumirPedido,
  descontarDelLibro,
  idsDeDependencias,
  liberarConsumosLinea,
  registrarConsumosPedido,
  reponerConsumosPedido,
} from "../services/stockService.js";
import {
  agregarEntradas,
  componerLineasEditadas,
  distribuirRegistrado,
  entradasDeConsumo,
  estadoDeLinea,
  normalizarItemsEdicion,
  planificarEdicion,
  recortarConsumo,
} from "../services/pedidoItemsPolicy.js";

const parseLocalDate = (fecha) => {
  const [year, month, day] = fecha.split("-").map(Number);
  return new Date(year, month - 1, day);
};

const getLocalDateString = (date = new Date()) => {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
};

const getDateRange = (date = new Date()) => {
  const year = date.getFullYear();
  const month = date.getMonth();
  const day = date.getDate();

  // Para manejar zona horaria America/Havana (UTC-4)
  // Extendemos el rango para incluir pedidos que cruzan medianoche UTC
  const inicio = new Date(year, month, day, 0, 0, 0, 0);
  const fin = new Date(year, month, day + 1, 3, 59, 59, 999); // +1 día, hasta las 03:59 del día siguiente

  return { inicio, fin };
};

const getTurnoAbiertoHoy = async () => {
  const { inicio, fin } = getDateRange();
  return prisma.turno.findFirst({
    where: {
      fecha: { gte: inicio, lte: fin },
      estado: "abierto",
    },
  });
};

const createTurno = async () => {
  const { inicio, fin } = getDateRange();
  const turnosHoy = await prisma.turno.count({
    where: { fecha: { gte: inicio, lte: fin } },
  });

  return prisma.turno.create({
    data: {
      numero: turnosHoy + 1,
      fecha: inicio,
      estado: "abierto",
      trabajadoresActivos: [],
    },
  });
};

const getOrCreateActiveTurno = async () => {
  let turno = await getTurnoAbiertoHoy();
  if (!turno) {
    turno = await createTurno();
  }
  return turno;
};

const normalizarSolicitudProductos = (productos) => {
  const cantidades = new Map();

  for (const item of productos) {
    const productoId = Number(item?.productoId);
    const cantidad = Number(item?.cantidad);
    if (
      !Number.isInteger(productoId) ||
      !Number.isInteger(cantidad) ||
      cantidad <= 0
    ) {
      return { valid: false };
    }
    cantidades.set(productoId, (cantidades.get(productoId) ?? 0) + cantidad);
  }

  return { valid: true, cantidades };
};

/** Error de negocio de una edición: se responde tal cual y la transacción revierte. */
class EdicionError extends Error {
  constructor(status, payload) {
    super(payload?.message ?? "No se pudo modificar el pedido");
    this.status = status;
    this.payload = payload;
  }
}

/**
 * Calcula qué unidades base libera cada línea reducida o retirada.
 *
 * Las líneas nuevas traen su propio desglose en `consumo`. Las antiguas usan
 * las dependencias actuales limitadas por lo que quede en el libro del pedido:
 * nunca devuelven más de lo que se descontó.
 */
const calcularLiberaciones = ({ liberadas, dependencias, libroRestante }) => {
  const resultado = [];

  for (const liberacion of liberadas) {
    const linea = liberacion.linea;
    let entradas;
    let consumoRestante = null;

    if (Array.isArray(linea.consumo)) {
      const recorte = recortarConsumo(linea.consumo, liberacion.cantidad);
      entradas = recorte.liberado;
      consumoRestante = recorte.restante;
    } else {
      const bases =
        dependencias.get(Number(linea.productoId)) ?? [Number(linea.productoId)];
      const mapa = new Map();

      for (const base of bases) {
        const id = Number(base);
        const restante = libroRestante.get(id) ?? 0;
        const quitado = Math.min(liberacion.cantidad, restante);
        if (quitado > 0) mapa.set(id, quitado);
      }

      entradas = [...mapa].map(([productoId, cantidad]) => ({
        productoId,
        cantidad,
      }));
    }

    // El libro local se consume en el orden de las líneas para que dos líneas
    // antiguas del mismo producto no liberen dos veces las mismas unidades.
    for (const entrada of entradas) {
      libroRestante.set(
        entrada.productoId,
        Math.max(
          0,
          (libroRestante.get(entrada.productoId) ?? 0) - entrada.cantidad,
        ),
      );
    }

    resultado.push({ ...liberacion, entradas, consumoRestante });
  }

  return resultado;
};

const crearOactualizarPedido = async (req, res) => {
  try {
    const { codigoQR, productos } = req.body;

    if (!codigoQR || !Array.isArray(productos) || productos.length === 0) {
      return res.status(400).json({ message: "Faltan datos obligatorios" });
    }

    const solicitud = normalizarSolicitudProductos(productos);
    if (!solicitud.valid) {
      return res.status(400).json({ message: "Cantidad o producto inválido" });
    }

    // Buscar la mesa asociada al QR
    const mesa = await prisma.mesa.findUnique({
      where: { codigoQR },
    });

    if (!mesa) {
      return res.status(404).json({ message: "Mesa no encontrada", data: [] });
    }

    const operationId = req.get("Idempotency-Key");

    // Todo el alta va en una transacción: se bloquean los productos antes de
    // leer su stock para que dos pedidos simultáneos no consuman la misma
    // unidad (RF-9).
    const resultado = await prisma.$transaction(async (tx) => {
      const abierto = await tx.pedido.findFirst({
        where: { mesaId: mesa.id, estado: "abierto" },
      });

      if (abierto) {
        // Mismo orden de bloqueo que en la edición: primero el pedido, luego
        // los productos, para no provocar interbloqueos.
        await tx.$queryRaw`SELECT "id" FROM "Pedido" WHERE "id" = ${abierto.id} FOR UPDATE`;
      }

      const pedidoExistente = abierto
        ? await tx.pedido.findUnique({ where: { id: abierto.id } })
        : null;

      // Las dependencias se cargan antes de bloquear: un producto dependiente
      // se vende con las existencias de sus productos base (RF-18 a RF-21).
      const dependencias = await cargarDependencias(tx, [
        ...solicitud.cantidades.keys(),
      ]);

      const consumo = await consumirPedido(tx, {
        cantidades: solicitud.cantidades,
        dependenciasPorProducto: dependencias,
      });

      const {
        ajustes,
        agotados,
        cambioStock,
        productos: productosBloqueados,
      } = consumo;

      const registradas = new Map(
        consumo.items.map(({ productoId, registrado }) => [
          productoId,
          registrado,
        ]),
      );

      // Ninguno de los productos pedidos tiene disponibilidad: no se crea un
      // pedido vacío, se informa al cliente (RF-12, RF-17).
      if (registradas.size === 0) {
        return { sinDisponible: true, ajustes };
      }

      const nuevosProductos = [...registradas].map(([productoId, cantidad]) => {
        const producto = productosBloqueados.get(productoId);
        return {
          lineId: randomUUID(),
          productoId,
          nombre: producto.nombre,
          precio: producto.precio,
          cantidad,
          subtotal: producto.precio * cantidad,
          imagen: producto.imagen,
          done: false,
          delivered: false,
          // Desglose de lo que esta línea descuenta del stock. Las líneas
          // nuevas lo usan para devolver exactamente lo suyo al editarlas.
          consumo: entradasDeConsumo({
            productoId,
            cantidad,
            dependenciasPorProducto: dependencias,
            productosBloqueados,
          }),
        };
      });

      if (pedidoExistente) {
        const productosCombinados = [...(pedidoExistente.productos || [])];

        for (const nuevo of nuevosProductos) {
          // Solo se suma al ítem que sigue pendiente y al mismo precio. Si ya
          // estaba preparado (`done`) o cambió el precio, la nueva unidad se
          // guarda como ítem independiente.
          const pendiente = productosCombinados.find(
            (p) =>
              p.productoId === nuevo.productoId &&
              p.done !== true &&
              Number(p.precio) === Number(nuevo.precio),
          );

          if (pendiente) {
            const index = productosCombinados.indexOf(pendiente);
            productosCombinados[index] = {
              ...pendiente,
              cantidad: pendiente.cantidad + nuevo.cantidad,
              subtotal: pendiente.subtotal + nuevo.subtotal,
              ...(Array.isArray(pendiente.consumo)
                ? {
                    consumo: agregarEntradas(
                      pendiente.consumo,
                      nuevo.consumo,
                    ),
                  }
                : {}),
            };
          } else {
            productosCombinados.push(nuevo);
          }
        }

        const nuevoTotal = productosCombinados.reduce(
          (sum, p) => sum + p.subtotal,
          0,
        );

        const pedidoActualizado = await tx.pedido.update({
          where: { id: pedidoExistente.id },
          data: {
            productos: productosCombinados,
            total: nuevoTotal,
          },
          include: { mesa: { select: { nombre: true } } },
        });

        // Se anota de dónde salió cada unidad: al editar o borrar el pedido se
        // devolverá exactamente eso, aunque las dependencias cambien (RF-34).
        await registrarConsumosPedido(
          tx,
          pedidoActualizado.id,
          consumo.consumos,
        );

        return {
          pedido: pedidoActualizado,
          ajustes,
          agotados,
          cambioStock,
          creado: false,
        };
      }

      const total = nuevosProductos.reduce((sum, p) => sum + p.subtotal, 0);

      // --- Lógica de numeración diaria ---
      const { inicio: inicioDia, fin: finDia } = getDateRange();

      const cuentaHoy = await tx.pedido.count({
        where: {
          createdAt: { gte: inicioDia, lte: finDia },
        },
      });

      const turnoActivo = await getOrCreateActiveTurno();

      const nuevoPedido = await tx.pedido.create({
        data: {
          mesaId: mesa.id,
          productos: nuevosProductos,
          total,
          numero_diario: cuentaHoy + 1,
          turnoId: turnoActivo.id,
        },
        include: { mesa: { select: { nombre: true } } },
      });

      await registrarConsumosPedido(tx, nuevoPedido.id, consumo.consumos);

      await tx.mesa.update({
        where: { id: mesa.id },
        data: { estado: "ocupada" },
      });

      return { pedido: nuevoPedido, ajustes, agotados, cambioStock, creado: true };
    });

    if (resultado.sinDisponible) {
      return res.status(409).json({
        message:
          "Ninguno de los productos solicitados tiene disponibilidad suficiente",
        ajustes: resultado.ajustes,
      });
    }

    const { pedido, ajustes, agotados, cambioStock, creado } = resultado;

    if (cambioStock) {
      emitCatalogChanged(operationId);
    }
    for (const agotado of agotados) {
      emitStockDepleted({ ...agotado, operationId });
    }

    emitOrderChanged({
      id: pedido.id,
      mesaId: mesa.id,
      operationId,
    });
    if (creado) emitMesaChanged(mesa.id, operationId);

    return res.status(creado ? 201 : 200).json({
      message: creado
        ? "Pedido creado exitosamente"
        : "Productos añadidos correctamente",
      data: serializarPedido(pedido),
      ajustes,
    });
  } catch (error) {
    handlePrismaError(error, res, "Hubo un error al crear el pedido");
  }
};

const obtenerPedidoPorMesa = async (req, res) => {
  try {
    const { mesaId } = req.params;

    const pedido = await prisma.pedido.findFirst({
      where: { mesaId: Number(mesaId), estado: "abierto" },
      include: { mesa: { select: { nombre: true } } },
    });

    if (!pedido) {
      return res.status(404).json({
        message:
          "No existe un pedido abierto asociado a esta mesa. Puede crear uno nuevo.",
      });
    }

    return res.status(200).json({
      data: { ...serializarPedido(pedido), mesa: pedido.mesa.nombre },
    });
  } catch (error) {
    handlePrismaError(error, res, "Error al obtener el pedido de esta mesa");
  }
};

const obtenerPedidoPorQR = async (req, res) => {
  try {
    const { codigoQR } = req.params;

    const mesa = await prisma.mesa.findUnique({
      where: { codigoQR },
    });

    if (!mesa) {
      return res.status(404).json({
        message: "Mesa no encontrada o código QR inválido.",
      });
    }

    const pedido = await prisma.pedido.findFirst({
      where: { mesaId: mesa.id, estado: "abierto" },
      include: { mesa: { select: { nombre: true } } },
    });

    if (!pedido) {
      return res.status(200).json({
        message:
          "No existe un pedido abierto para esta mesa. Puedes crear uno nuevo.",
      });
    }

    return res.status(200).json({
      data: { ...serializarPedido(pedido), mesa: pedido.mesa.nombre },
    });
  } catch (error) {
    handlePrismaError(error, res, "Error al obtener el pedido por código QR");
  }
};

const obtenerPedidoId = async (req, res) => {
  try {
    const { id } = req.params;

    const pedido = await prisma.pedido.findUnique({
      where: { id: Number(id) },
      include: { mesa: { select: { nombre: true } } },
    });

    if (!pedido) {
      return res
        .status(404)
        .json({ message: "No existe ningún pedido asociado a ese Id" });
    }

    return res.status(200).json({
      data: { ...serializarPedido(pedido), mesa: pedido.mesa.nombre },
    });
  } catch (error) {
    handlePrismaError(error, res, "Error al obtener el pedido");
  }
};

const listarPedidos = async (estado, req, res, mensajeError) => {
  try {
    const { fecha, hora, numeroDiario, turnoId } = req.query;

    const where = { estado };

    // LÓGICA DE FECHA:
    // Solo aplicamos filtro de fecha si:
    // 1. Nos pasan una fecha por query
    // 2. O si estamos listando pedidos CERRADOS (por defecto hoy)
    if (fecha || estado === "cerrado" || numeroDiario) {
      const fechaBase = fecha ? fecha : getLocalDateString();
      const fechaObj = parseLocalDate(fechaBase);

      let { inicio, fin } = getDateRange(fechaObj);

      // Si se pasa hora, ajustar fin a esa hora
      if (hora) {
        const [hour, minute] = hora.split(":").map(Number);
        fin = new Date(fechaObj);
        fin.setHours(hour, minute, 59, 999);
      }

      where.createdAt = {
        gte: inicio,
        lte: fin,
      };
    }

    if (numeroDiario) {
      where.numero_diario = { lte: Number(numeroDiario) };
    }

    if (turnoId) {
      where.turnoId = Number(turnoId);
    }

    const pedidos = await prisma.pedido.findMany({
      where,
      orderBy: { numero_diario: "desc" },
      select: {
        id: true,
        numero_diario: true,
        mesaId: true,
        estado: true,
        productos: true,
        total: true,
        tipo_pago: true,
        cant_efect: true,
        cant_transf: true,
        cant_prop: true,
        turnoId: true,
        updatedAt: true,
        createdAt: true,
        mesa: { select: { nombre: true } },
      },
    });

    if (!pedidos.length) {
      return res
        .status(200)
        .json({ data: [], message: mensajeError, totalIngresos: 0 });
    }

    const pedidosLimpios = pedidos.map((p) => ({
      ...serializarPedido(p),
      mesa: p.mesa.nombre,
    }));

    // Calcular total de ingresos
    const totalIngresos = pedidos.reduce(
      (sum, p) => sum + parseFloat(p.total || 0),
      0,
    );

    return res.status(200).json({ data: pedidosLimpios, totalIngresos });
  } catch (error) {
    handlePrismaError(error, res, "Error al listar los pedidos");
  }
};

const listarPedidosActivos = (req, res) =>
  listarPedidos("abierto", req, res, "No hay pedidos abiertos");

const listarPedidosCompletados = (req, res) =>
  listarPedidos("cerrado", req, res, "No hay pedidos cerrados");

const actualizarEstado = async (req, res) => {
  try {
    const { id } = req.params;
    const { tipo_pago, cant_efect, cant_transf, cant_prop } = req.body;

    const pedido = await prisma.pedido.findUnique({
      where: { id: Number(id) },
      select: { estado: true, mesaId: true },
    });

    if (!pedido) {
      return res.status(404).json({ message: "Pedido no encontrado" });
    }

    // Mantenemos tu lógica de alternancia de estado (Toggle)
    const nuevoEstado = pedido.estado === "abierto" ? "cerrado" : "abierto";

    const data = { estado: nuevoEstado };

    // Si el nuevo estado es CERRADO, procesamos la información de pago
    if (nuevoEstado === "cerrado") {
      data.tipo_pago = tipo_pago;
      data.cant_efect = parseFloat(cant_efect || 0);
      data.cant_transf = parseFloat(cant_transf || 0);
      data.cant_prop = parseFloat(cant_prop || 0);
    }

    const pedidoActualizado = await prisma.pedido.update({
      where: { id: Number(id) },
      data,
      include: { mesa: { select: { nombre: true } } },
    });
    emitOrderChanged({
      id: pedidoActualizado.id,
      mesaId: pedidoActualizado.mesaId,
      operationId: req.get("Idempotency-Key"),
    });
    if (pedidoActualizado.estado === "cerrado") {
      emitMesaChanged(pedidoActualizado.mesaId, req.get("Idempotency-Key"));
    }

    return res.status(200).json({
      message: "Estado del pedido actualizado correctamente",
      data: {
        ...serializarPedido(pedidoActualizado),
        mesa: pedidoActualizado.mesa.nombre,
      },
    });
  } catch (error) {
    handlePrismaError(error, res, "Error al actualizar el estado del pedido");
  }
};

const modificarPedido = async (req, res) => {
  try {
    const { id } = req.params;
    const { productos, mesaId, estado } = req.body;
    const usuario = req.user; // Requerido el middleware de auth

    const pedido = await prisma.pedido.findUnique({
      where: { id: Number(id) },
    });

    if (!pedido) {
      return res
        .status(404)
        .json({ message: "No existe ningún pedido asociado a ese id" });
    }

    // --- Lógica de Restricción de Edición ---
    const esHoy =
      new Date(pedido.createdAt).toDateString() === new Date().toDateString();

    // Si no es admin y el pedido NO es de hoy, bloquear
    if (usuario.rol !== "admin" && !esHoy) {
      return res.status(403).json({
        message:
          "Solo el administrador puede editar pedidos de fechas pasadas.",
      });
    }

    const hayProductos = Array.isArray(productos) && productos.length > 0;
    let productosNormalizados = null;

    if (hayProductos) {
      // Un cliente con la versión anterior manda la lista completa sin
      // identificadores. Se rechaza en lugar de duplicar o borrar líneas.
      if (
        Array.isArray(pedido.productos) &&
        pedido.productos.length > 0 &&
        productos.every((item) => !item?.lineId)
      ) {
        return res.status(409).json({
          message:
            "Actualiza la aplicación para editar este pedido: la edición debe identificar cada línea.",
        });
      }

      const normalizado = normalizarItemsEdicion(productos);
      if (!normalizado.valid) {
        return res.status(400).json({ message: normalizado.message });
      }
      productosNormalizados = normalizado.items;
    }

    const operationId = req.get("Idempotency-Key");

    const resultado = await prisma.$transaction(async (tx) => {
      // Bloqueo del pedido antes que los productos, igual que en el alta.
      await tx.$queryRaw`SELECT "id" FROM "Pedido" WHERE "id" = ${Number(id)} FOR UPDATE`;
      const pedidoActual = await tx.pedido.findUnique({
        where: { id: Number(id) },
      });

      if (!pedidoActual) {
        throw new EdicionError(404, {
          message: "No existe ningún pedido asociado a ese id",
        });
      }

      const data = {};
      if (mesaId) data.mesaId = Number(mesaId);
      if (estado) data.estado = estado;

      let ajustes = [];
      let agotados = [];
      let devoluciones = [];
      let consumidosDefinitivos = [];
      let cambioStock = false;

      if (hayProductos) {
        const lineasActuales = Array.isArray(pedidoActual.productos)
          ? pedidoActual.productos
          : [];

        // La edición son instrucciones sobre líneas concretas. Una línea que
        // no venga referenciada no se toca: nunca se borra por omisión.
        const plan = planificarEdicion({
          lineasActuales,
          instrucciones: productosNormalizados,
          pedidoId: pedidoActual.id,
        });

        if (!plan.valid) {
          throw new EdicionError(plan.status ?? 400, {
            message: plan.message,
            ...(plan.lineasSinDecision
              ? { lineasSinDecision: plan.lineasSinDecision }
              : {}),
            ...(plan.lineasDesconocidas
              ? { lineasDesconocidas: plan.lineasDesconocidas }
              : {}),
          });
        }

        const idsPositivos = plan.solicitudesPositivas.map(
          (solicitud) => solicitud.productoId,
        );
        const idsLiberados = plan.liberadas.map((liberada) =>
          Number(liberada.linea.productoId),
        );

        const dependencias = await cargarDependencias(tx, [
          ...idsPositivos,
          ...idsLiberados,
        ]);

        const libroPrevio = await tx.pedidoConsumo.findMany({
          where: { pedidoId: Number(id) },
          select: { productoId: true, cantidad: true },
        });
        const libroRestante = new Map(
          libroPrevio.map(({ productoId, cantidad }) => [
            Number(productoId),
            Number(cantidad),
          ]),
        );

        // Un único bloqueo, en orden ascendente, de todo lo que se va a tocar:
        // lo que se añade, sus bases y lo que el pedido tenía descontado.
        const productosBloqueados = await bloquearProductos(tx, [
          ...idsPositivos,
          ...idsDeDependencias(dependencias),
          ...libroPrevio.map(({ productoId }) => productoId),
        ]);

        let consumo = {
          items: [],
          ajustes: [],
          consumos: new Map(),
          agotados: [],
          productos: new Map(),
          cambioStock: false,
        };

        if (plan.solicitudesPositivas.length > 0) {
          const cantidades = new Map();
          for (const solicitud of plan.solicitudesPositivas) {
            cantidades.set(
              solicitud.productoId,
              (cantidades.get(solicitud.productoId) ?? 0) + solicitud.cantidad,
            );
          }

          // Solo se consume lo nuevo. Las unidades ya reservadas no se tocan.
          consumo = await consumirPedido(tx, {
            cantidades,
            dependenciasPorProducto: dependencias,
            productosBloqueados,
          });

          await registrarConsumosPedido(tx, Number(id), consumo.consumos);
        }

        const registradas = new Map(
          consumo.items.map(({ productoId, registrado }) => [
            productoId,
            registrado,
          ]),
        );

        const { asignaciones, ajustes: ajustesReparto } = distribuirRegistrado({
          solicitudes: plan.solicitudesPositivas,
          registradas,
        });

        ajustes = ajustesReparto.map((ajuste) => ({
          ...ajuste,
          nombre: productosBloqueados.get(ajuste.productoId)?.nombre ?? null,
        }));

        const entradasPorSolicitud = asignaciones.map((asignacion) =>
          entradasDeConsumo({
            productoId: asignacion.productoId,
            cantidad: asignacion.registrado,
            dependenciasPorProducto: dependencias,
            productosBloqueados,
          }),
        );

        const liberaciones = calcularLiberaciones({
          liberadas: plan.liberadas,
          dependencias,
          libroRestante,
        });

        const entradasParaLibro = [];

        for (const liberacion of liberaciones) {
          const devuelto = liberacion.devolverStock
            ? liberacion.entradas.reduce(
                (suma, entrada) => suma + entrada.cantidad,
                0,
              )
            : 0;

          const resumen = {
            lineId: liberacion.linea.lineId,
            productoId: liberacion.linea.productoId,
            nombre: liberacion.linea.nombre ?? null,
            cantidad: liberacion.cantidad,
            estado: estadoDeLinea(liberacion.linea),
            devuelto,
          };

          if (liberacion.devolverStock) {
            await liberarConsumosLinea(tx, {
              entradas: liberacion.entradas,
              devolver: true,
            });
            devoluciones.push(resumen);
            cambioStock = cambioStock || devuelto > 0;
          } else {
            consumidosDefinitivos.push(resumen);
          }

          entradasParaLibro.push(liberacion.entradas);
        }

        // Lo liberado sale del libro en ambos casos: si no se devuelve, esas
        // unidades ya no se repondrán al eliminar el pedido.
        await descontarDelLibro(tx, Number(id), entradasParaLibro.flat());

        const lineasFinales = componerLineasEditadas({
          lineas: plan.lineas,
          liberadas: liberaciones,
          asignaciones,
          entradasPorSolicitud,
          productosPorId: productosBloqueados,
          crearLineId: () => randomUUID(),
        });

        if (lineasFinales.length === 0) {
          throw new EdicionError(400, {
            message:
              "La edición dejaría el pedido sin líneas; para eso existe eliminar el pedido",
          });
        }

        data.productos = lineasFinales;
        data.total = lineasFinales.reduce(
          (suma, linea) => suma + Number(linea.subtotal ?? 0),
          0,
        );

        agotados = consumo.agotados ?? [];
        cambioStock = cambioStock || consumo.cambioStock === true;
      }

      const pedidoModificado = await tx.pedido.update({
        where: { id: Number(id) },
        data,
      });

      return {
        pedidoModificado,
        ajustes,
        agotados,
        devoluciones,
        consumidosDefinitivos,
        cambioStock,
      };
    });

    const {
      pedidoModificado,
      ajustes,
      agotados,
      devoluciones,
      consumidosDefinitivos,
      cambioStock,
    } = resultado;

    if (cambioStock) {
      emitCatalogChanged(operationId);
    }
    for (const agotado of agotados) {
      emitStockDepleted({ ...agotado, operationId });
    }

    emitOrderChanged({
      id: pedidoModificado.id,
      mesaId: pedidoModificado.mesaId || pedido.mesaId,
      operationId,
    });

    return res.status(200).json({
      message: "Pedido modificado correctamente",
      data: serializarPedido(pedidoModificado),
      ajustes,
      devoluciones,
      consumidosDefinitivos,
    });
  } catch (error) {
    if (error instanceof EdicionError) {
      return res.status(error.status).json(error.payload);
    }
    handlePrismaError(error, res, "Error al modificar el pedido");
  }
};

/**
 * Modifica una línea por índice dentro de una transacción con bloqueo del
 * pedido. Evita que un toggle pisado con una edición concurrente borre líneas.
 */
const actualizarItemPorIndice = async ({ pedidoId, idx, mutar }) =>
  prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "Pedido" WHERE "id" = ${pedidoId} FOR UPDATE`;

    const pedido = await tx.pedido.findUnique({ where: { id: pedidoId } });
    if (!pedido) {
      throw new EdicionError(404, { message: "Pedido no encontrado" });
    }

    const productos = Array.isArray(pedido.productos) ? pedido.productos : [];
    if (idx < 0 || idx >= productos.length) {
      throw new EdicionError(400, { message: "Índice de ítem inválido" });
    }

    const copia = productos.map((linea, indice) =>
      indice === idx ? mutar({ ...linea }) : linea,
    );

    return tx.pedido.update({
      where: { id: pedidoId },
      data: { productos: copia },
    });
  });

const toggleItemDone = async (req, res) => {
  try {
    const { id, index } = req.params;
    const pedidoId = Number(id);
    const idx = Number(index);

    if (Number.isNaN(pedidoId) || Number.isNaN(idx)) {
      return res.status(400).json({ message: "Id o índice inválido" });
    }

    const updated = await actualizarItemPorIndice({
      pedidoId,
      idx,
      mutar: (linea) => ({ ...linea, done: !Boolean(linea.done) }),
    });

    emitOrderChanged({
      id: updated.id,
      mesaId: updated.mesaId,
      operationId: req.get("Idempotency-Key"),
    });

    return res.status(200).json({
      message: "Ítem actualizado",
      data: serializarPedido(updated),
    });
  } catch (error) {
    if (error instanceof EdicionError) {
      return res.status(error.status).json(error.payload);
    }
    handlePrismaError(error, res, "Error al actualizar ítem (done)");
  }
};

const toggleItemDelivered = async (req, res) => {
  try {
    const { id, index } = req.params;
    const pedidoId = Number(id);
    const idx = Number(index);

    if (Number.isNaN(pedidoId) || Number.isNaN(idx)) {
      return res.status(400).json({ message: "Id o índice inválido" });
    }

    const updated = await actualizarItemPorIndice({
      pedidoId,
      idx,
      mutar: (linea) => {
        const delivered = !Boolean(linea.delivered);
        return {
          ...linea,
          delivered,
          // Entregado implica preparado.
          done: delivered ? true : linea.done,
        };
      },
    });

    emitOrderChanged({
      id: updated.id,
      mesaId: updated.mesaId,
      operationId: req.get("Idempotency-Key"),
    });

    return res.status(200).json({
      message: "Ítem actualizado",
      data: serializarPedido(updated),
    });
  } catch (error) {
    if (error instanceof EdicionError) {
      return res.status(error.status).json(error.payload);
    }
    handlePrismaError(error, res, "Error al actualizar ítem (delivered)");
  }
};

const eliminarPedido = async (req, res) => {
  try {
    const { id } = req.params;
    const pedidoId = Number(id);
    const operationId = req.get("Idempotency-Key");

    if (!Number.isInteger(pedidoId)) {
      return res.status(400).json({ message: "Id de pedido inválido" });
    }

    const resultado = await prisma.$transaction(async (tx) => {
      const bloqueado = await tx.$queryRaw`
        SELECT "id" FROM "Pedido" WHERE "id" = ${pedidoId} FOR UPDATE
      `;
      if (bloqueado.length === 0) return null;

      const pedido = await tx.pedido.findUnique({ where: { id: pedidoId } });
      if (!pedido) return null;

      // Se devuelve al stock exactamente lo que el pedido había descontado,
      // incluidos los productos base de los que dependía lo vendido (RF-35).
      const consumos = await tx.pedidoConsumo.findMany({
        where: { pedidoId },
        select: { productoId: true, cantidad: true },
      });

      // Se bloquea todo lo que se va a tocar antes de escribir nada, en el
      // mismo orden ascendente que el resto de operaciones.
      const bloqueados = await bloquearProductos(tx, [
        ...consumos.map(({ productoId }) => productoId),
        ...(Array.isArray(pedido.productos) ? pedido.productos : []).map(
          (item) => item?.productoId,
        ),
      ]);

      await reponerConsumosPedido(tx, pedidoId, consumos);

      await tx.pedido.delete({ where: { id: pedidoId } });

      return {
        id: pedido.id,
        mesaId: pedido.mesaId,
        // Un pedido anterior a esta funcionalidad no tiene desglose guardado:
        // en ese caso solo se devolvió algo si algún producto tenía límite.
        repuso:
          consumos.length > 0 ||
          [...bloqueados.values()].some((producto) => producto.stock !== null),
      };
    });

    if (!resultado) {
      return res.status(404).json({ message: "Pedido no encontrado" });
    }

    if (resultado.repuso) emitCatalogChanged(operationId);
    emitOrderChanged({
      id: resultado.id,
      mesaId: resultado.mesaId,
      operationId,
    });
    emitMesaChanged(resultado.mesaId, operationId);

    return res
      .status(200)
      .json({ message: "El pedido ha sido eliminado correctamente" });
  } catch (error) {
    handlePrismaError(error, res, "Error al eliminar el pedido");
  }
};

const calcularEstadisticasDia = async (fechaBase) => {
  const fecha =
    typeof fechaBase === "string" ? parseLocalDate(fechaBase) : fechaBase;
  const { inicio, fin } = getDateRange(fecha);
  const year = fecha.getFullYear();
  const month = fecha.getMonth();
  const day = fecha.getDate();

  const pedidosCerrados = await prisma.pedido.findMany({
    where: {
      estado: "cerrado",
      createdAt: { gte: inicio, lte: fin },
    },
    select: { total: true, productos: true, createdAt: true },
  });

  const ingresosTotales = pedidosCerrados.reduce(
    (sum, p) => sum + parseFloat(p.total || 0),
    0,
  );

  const productosVendidos = {};
  pedidosCerrados.forEach((pedido) => {
    const productos = Array.isArray(pedido.productos) ? pedido.productos : [];
    productos.forEach((prod) => {
      const id = prod.productoId;
      if (!productosVendidos[id]) {
        productosVendidos[id] = {
          productoId: id,
          nombre: prod.nombre,
          cantidad: 0,
          imagen: prod.imagen || null,
        };
      }
      productosVendidos[id].cantidad += prod.cantidad || 1;
      if (!productosVendidos[id].imagen && prod.imagen) {
        productosVendidos[id].imagen = prod.imagen;
      }
    });
  });

  const topProductos = Object.values(productosVendidos).sort(
    (a, b) => b.cantidad - a.cantidad,
  );

  const intervalos = [];
  for (let h = 8; h < 22; h += 2) {
    const inicioInt = new Date(year, month, day, h, 0, 0, 0);
    const finInt = new Date(year, month, day, h + 2, 0, 0, 0);
    const pedidosIntervalo = pedidosCerrados.filter(
      (p) => p.createdAt >= inicioInt && p.createdAt < finInt,
    );
    intervalos.push({
      intervalo: `${h}:00-${h + 2}:00`,
      pedidos: pedidosIntervalo.length,
      ingresos: pedidosIntervalo.reduce(
        (sum, p) => sum + parseFloat(p.total || 0),
        0,
      ),
    });
  }

  const trabajadores = await prisma.usuario.findMany({
    where: {
      rol: { nombre: { in: ["trabajador", "admin"] } },
      activo: true,
    },
    select: { id: true, nombre: true, email: true },
  });

  return {
    ingresosTotales,
    topProductos,
    trabajadoresActivos: trabajadores,
    mapaCalor: intervalos,
  };
};

const obtenerEstadisticasDiarias = async (req, res) => {
  try {
    const { fecha } = req.query;
    const fechaActual = fecha ? parseLocalDate(fecha) : new Date();
    const fechaAnterior = new Date(fechaActual);
    fechaAnterior.setDate(fechaAnterior.getDate() - 7);

    const statsActuales = await calcularEstadisticasDia(fechaActual);
    const statsSemanaAnterior = await calcularEstadisticasDia(fechaAnterior);

    const ingresosActuales = statsActuales.ingresosTotales || 0;
    const ingresosPrevios = statsSemanaAnterior.ingresosTotales || 0;

    let variacionIngresos = 0;
    let estadoVariacion = "neutral";

    if (ingresosPrevios === 0 && ingresosActuales === 0) {
      variacionIngresos = 0;
      estadoVariacion = "neutral";
    } else if (ingresosPrevios === 0 && ingresosActuales > 0) {
      variacionIngresos = 100;
      estadoVariacion = "growth";
    } else {
      variacionIngresos =
        ((ingresosActuales - ingresosPrevios) / ingresosPrevios) * 100;
      estadoVariacion = variacionIngresos >= 0 ? "growth" : "loss";
    }

    return res.status(200).json({
      ...statsActuales,
      ingresosTotalesSemanaAnterior: ingresosPrevios,
      variacionIngresos,
      estadoVariacion,
    });
  } catch (error) {
    handlePrismaError(error, res, "Error al obtener estadísticas diarias");
  }
};

const obtenerEstadisticasMensuales = async (req, res) => {
  try {
    const { mes } = req.query;

    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(mes || "")) {
      return res
        .status(400)
        .json({ message: "El mes debe tener el formato YYYY-MM" });
    }

    const [year, month] = mes.split("-").map(Number);
    const inicio = new Date(year, month - 1, 1);
    const fin = new Date(year, month, 1);
    const cantidadDias = new Date(year, month, 0).getDate();

    const pedidosCerrados = await prisma.pedido.findMany({
      where: {
        estado: "cerrado",
        createdAt: { gte: inicio, lt: fin },
      },
      select: { total: true, createdAt: true },
    });

    const ingresosPorDia = Array.from({ length: cantidadDias }, (_, index) => ({
      fecha: `${mes}-${String(index + 1).padStart(2, "0")}`,
      dia: index + 1,
      ingresos: 0,
      pedidos: 0,
    }));

    pedidosCerrados.forEach((pedido) => {
      const dia = pedido.createdAt.getDate();
      const estadistica = ingresosPorDia[dia - 1];

      if (estadistica) {
        estadistica.ingresos += Number(pedido.total || 0);
        estadistica.pedidos += 1;
      }
    });

    return res.status(200).json({ mes, dias: ingresosPorDia });
  } catch (error) {
    handlePrismaError(error, res, "Error al obtener estadísticas mensuales");
  }
};

export default {
  crearOactualizarPedido,
  obtenerPedidoPorMesa,
  obtenerPedidoPorQR,
  listarPedidosActivos,
  listarPedidosCompletados,
  actualizarEstado,
  modificarPedido,
  toggleItemDelivered,
  toggleItemDone,
  eliminarPedido,
  obtenerEstadisticasDiarias,
  obtenerEstadisticasMensuales,
};
