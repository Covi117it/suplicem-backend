import { firestore } from "../../config/firebase";
import { Trip } from "../../domain/entities/Trip";
import { TripRepository, TripFilters } from "../../domain/repositories/TripRepository";
import { TripQueryService } from "./TripQueryService";
import { TtlCache } from "../cache/TtlCache";

export class TripFirestoreRepository implements TripRepository {
  private static readonly tripByIdCache = new TtlCache<Trip | null>(15_000, 200);
  private static readonly tripsByOrderCache = new TtlCache<Trip[]>(15_000, 200);

  public static invalidateCache(tripId?: string): void {
    TripFirestoreRepository.tripByIdCache.invalidate(tripId);
    TripFirestoreRepository.tripsByOrderCache.invalidate();
  }

  async create(trip: Trip): Promise<string> {
    const docRef = await firestore.collection("trips").add(trip);
    TripFirestoreRepository.invalidateCache();
    return docRef.id;
  }

  async createTripAtomic(trip: Trip, orderIds: string[]): Promise<string> {
    const tripId = await firestore.runTransaction(async (transaction) => {
      const orderRefs = orderIds.map((id) => firestore.collection("orders").doc(id));
      const orderSnaps = await Promise.all(orderRefs.map((ref) => transaction.get(ref)));

      // 1. Verificación atómica dentro de la transacción
      for (let i = 0; i < orderSnaps.length; i++) {
        const snap = orderSnaps[i];
        const orderId = orderIds[i];

        if (!snap.exists) {
          throw new Error(`La orden con ID ${orderId} no fue encontrada.`);
        }
      }

      // 2. Crear documento de viaje
      const tripRef = firestore.collection("trips").doc();
      transaction.set(tripRef, { ...trip, id: tripRef.id });

      // 3. Vincular atómicamente cada orden y sus entregas correspondientes
      const isDriverAssigned = Boolean(trip.assignedDriverId);
      const targetTripTons = Number(trip.totalTons) || 0;

      for (let i = 0; i < orderSnaps.length; i++) {
        const orderSnap = orderSnaps[i];
        const orderData = orderSnap.data() as any;
        const deliveries = (orderData?.deliveries || []).map((d: any) => ({ ...d }));

        // Asignar tripId a las entregas pendientes que quepan en la capacidad de este viaje
        let assignedTons = 0;
        for (const del of deliveries) {
          if (!del.tripId && del.status !== "delivered") {
            const qty = Number(del.quantity) || 0;
            const dName = (del.productName || del.name || "").toLowerCase();
            const isSpecial = dName.includes("blanco") || dName.includes("especial") || dName.includes("estructural") || dName.includes("40kg") || dName.includes("40 kg");
            const factor = isSpecial ? 0.0400 : 0.0425;
            const delTons = del.unit === "fundas" ? Number((qty * factor).toFixed(2)) : qty;

            if (assignedTons + delTons <= targetTripTons + 0.5 || assignedTons === 0) {
              del.tripId = tripRef.id;
              assignedTons += delTons;
            }
          }
        }

        transaction.update(orderSnap.ref, {
          tripId: tripRef.id,
          tripStatus: isDriverAssigned ? "assigned" : "available",
          assignedDriverId: trip.assignedDriverId || "",
          driverId: trip.assignedDriverId || "",
          deliveries,
          updatedAt: new Date().toISOString(),
        });
      }

      return tripRef.id;
    });

    TripFirestoreRepository.invalidateCache();
    return tripId;
  }

  async createSplitTripsAtomic(
    orderId: string,
    tripsToCreate: Trip[],
    tripIdsToCancel: string[],
    splitOptions?: {
      splitAt?: string;
      splitReason?: string;
      replacementStatus?: "split" | "canceled";
    }
  ): Promise<string[]> {
    const createdTripIds = await firestore.runTransaction(async (transaction) => {
      // 1. Leer y validar orden
      const orderRef = firestore.collection("orders").doc(orderId);
      const orderSnap = await transaction.get(orderRef);
      if (!orderSnap.exists) {
        throw new Error(`La orden con ID ${orderId} no fue encontrada.`);
      }
      const orderData = orderSnap.data() as any;
      if (orderData?.status !== "approved") {
        throw new Error(`La orden #${orderData?.orderNumber || orderId} no está aprobada.`);
      }

      const splitAt = splitOptions?.splitAt || new Date().toISOString();
      const targetStatus = splitOptions?.replacementStatus || "split";
      const splitReason =
        splitOptions?.splitReason ||
        (targetStatus === "split"
          ? "Reemplazado por nueva planificación fraccionada de viajes"
          : "Reemplazado por replanificación directa del viaje");

      // Preparar referencias e IDs de los nuevos sub-viajes antes de actualizar el viaje origen
      const plannedEntries = tripsToCreate.map((trip) => {
        const tripRef = firestore.collection("trips").doc();
        return { trip, tripRef, newId: tripRef.id };
      });
      const ids = plannedEntries.map((entry) => entry.newId);
      const splitIntoTripNumbers = plannedEntries.map((entry) => entry.trip.tripNumber);

      // 2. Actualizar viajes previos atómicamente ('split' si se fracciona en 2+, 'canceled' si es replanificación directa)
      for (const cancelId of tripIdsToCancel) {
        const cRef = firestore.collection("trips").doc(cancelId);
        if (targetStatus === "canceled") {
          transaction.update(cRef, {
            status: "canceled",
            assignedDriverId: "",
            driverId: "",
            canceledAt: splitAt,
            cancellationReason: splitReason,
            updatedAt: splitAt,
          });
        } else {
          transaction.update(cRef, {
            status: "split",
            assignedDriverId: "",
            driverId: "",
            splitAt,
            splitReason,
            splitIntoTripIds: ids,
            splitIntoTripNumbers,
            updatedAt: splitAt,
          });
        }
      }

      // 3. Crear los nuevos viajes atómicamente
      const deliveries = (orderData?.deliveries || []).map((d: any) => ({ ...d }));

      for (const { trip, tripRef, newId } of plannedEntries) {
        transaction.set(tripRef, {
          ...trip,
          id: newId,
          createdAt: trip.createdAt || splitAt,
        });

        // Vincular con entregas si coincide deliveryId o asignar por capacidad
        if (trip.deliveryId) {
          const targetDel = deliveries.find((d: any) => d.id === trip.deliveryId);
          if (targetDel) targetDel.tripId = newId;
        } else {
          let assignedTons = 0;
          const targetTons = Number(trip.totalTons) || 0;
          for (const del of deliveries) {
            if (!del.tripId && del.status !== "delivered") {
              const qty = Number(del.quantity) || 0;
              const dName = (del.productName || del.name || "").toLowerCase();
              const isSpecial =
                dName.includes("blanco") ||
                dName.includes("especial") ||
                dName.includes("estructural") ||
                dName.includes("40kg") ||
                dName.includes("40 kg");
              const factor = isSpecial ? 0.0400 : 0.0425;
              const delTons = del.unit === "fundas" ? Number((qty * factor).toFixed(2)) : qty;

              if (assignedTons + delTons <= targetTons + 0.5 || assignedTons === 0) {
                del.tripId = newId;
                assignedTons += delTons;
              }
            }
          }
        }
      }

      // 4. Actualizar entregas y estado en la orden
      transaction.update(orderRef, {
        deliveries,
        tripStatus: tripsToCreate.some((t) => t.assignedDriverId) ? "assigned" : "available",
        updatedAt: new Date().toISOString(),
      });

      return ids;
    });

    TripFirestoreRepository.invalidateCache();
    return createdTripIds;
  }

  async getAvailable(driverId?: string): Promise<Trip[]> {
    const snapshot = await firestore
      .collection("trips")
      .where("status", "in", ["available", "assigned"])
      .get();

    let trips = snapshot.docs.map((doc) => ({
      id: doc.id,
      ...doc.data(),
    })) as Trip[];

    if (driverId) {
      trips = trips.filter(
        (t: any) =>
          (t.status === "available" && (!t.assignedDriverId || t.assignedDriverId === "" || t.assignedDriverId === driverId || t.driverId === driverId)) ||
          (t.status === "assigned" && (t.assignedDriverId === driverId || t.driverId === driverId))
      );

      // Priorizar asignados al conductor de primero, y luego los más antiguos primero (FIFO)
      trips.sort((a: any, b: any) => {
        const aMine = a.assignedDriverId === driverId || a.driverId === driverId;
        const bMine = b.assignedDriverId === driverId || b.driverId === driverId;
        if (aMine && !bMine) return -1;
        if (!aMine && bMine) return 1;
        return new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime();
      });
    } else {
      // Para consultas generales, también ordenar los más antiguos primero (FIFO)
      trips.sort((a: any, b: any) => new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime());
    }

    return trips;
  }

  async getAll(filters?: TripFilters | string): Promise<Trip[]> {
    let query: FirebaseFirestore.Query = firestore.collection("trips");

    const parsedFilters: TripFilters =
      typeof filters === "string"
        ? (filters && filters !== "undefined" ? { status: filters } : {})
        : filters || {};

    if (parsedFilters.status && parsedFilters.status !== "undefined" && parsedFilters.status !== "Todos") {
      query = query.where("status", "==", parsedFilters.status);
    }
    if (parsedFilters.assignedDriverId) {
      query = query.where("assignedDriverId", "==", parsedFilters.assignedDriverId);
    }
    if (parsedFilters.driverId) {
      query = query.where("driverId", "==", parsedFilters.driverId);
    }

    const limitCount = parsedFilters.limit ? Math.min(parsedFilters.limit, 300) : 200;
    let snapshot: FirebaseFirestore.QuerySnapshot;
    try {
      snapshot = await query.orderBy("createdAt", "desc").limit(limitCount).get();
    } catch {
      // Fallback seguro en caso de que falte un índice compuesto específico en Firestore
      snapshot = await query.limit(limitCount).get();
    }

    return snapshot.docs.map((doc) => ({
      id: doc.id,
      ...doc.data(),
    })) as Trip[];
  }

  async getActiveTrips(): Promise<Trip[]> {
    const snapshot = await firestore
      .collection("trips")
      .where("status", "in", ["available", "assigned", "accepted", "started", "in_progress"])
      .get();
    return snapshot.docs.map((doc) => ({
      id: doc.id,
      ...doc.data(),
    })) as Trip[];
  }

  async getById(tripId: string): Promise<Trip | null> {
    if (!tripId || typeof tripId !== "string" || !tripId.trim()) return null;

    return TripFirestoreRepository.tripByIdCache.getOrLoad(tripId, async () => {
      const doc = await firestore.collection("trips").doc(tripId).get();
      if (!doc.exists) return null;
      return { id: doc.id, ...doc.data() } as Trip;
    });
  }

  async getDriverTripHistory(userId: string): Promise<Trip[]> {
    const snapshot = await firestore
      .collection("trips")
      .where("assignedDriverId", "==", userId)
      .get();

    return snapshot.docs
      .map((doc) => ({ id: doc.id, ...doc.data() }))
      .filter((trip: any) => trip.status !== "available") as Trip[];
  }

  async getDriverActualTrips(userId: string): Promise<Trip[]> {
    if (!userId || typeof userId !== "string") return [];

    // Consultar en paralelo tanto assignedDriverId como driverId para no omitir ningún registro
    const [assignedSnap, driverSnap] = await Promise.all([
      firestore.collection("trips").where("assignedDriverId", "==", userId).get(),
      firestore.collection("trips").where("driverId", "==", userId).get(),
    ]);

    const tripsMap = new Map<string, Trip>();

    [...assignedSnap.docs, ...driverSnap.docs].forEach((doc) => {
      const data = { id: doc.id, ...doc.data() } as Trip;
      if (["accepted", "started", "in_progress"].includes(data.status)) {
        tripsMap.set(doc.id, data);
      }
    });

    return Array.from(tripsMap.values());
  }

  async assignDriver(tripId: string, driverId: string): Promise<void> {
    const tripRef = firestore.collection("trips").doc(tripId);

    await firestore.runTransaction(async (transaction) => {
      const tripDoc = await transaction.get(tripRef);
      if (!tripDoc.exists) throw new Error("El viaje solicitado no existe");

      const tripData = tripDoc.data();
      const nowIso = new Date().toISOString();
      const tripUpdatePayload: any = {
        status: "accepted",
        assignedDriverId: driverId,
        driverId: driverId,
        assignedAt: nowIso,
        acceptedAt: nowIso,
      };

      if (tripData?.status === "canceled") {
        if (tripData?.cancellationReason) {
          tripUpdatePayload.previousCancellationReason = tripData.cancellationReason;
        }
        tripUpdatePayload.cancellationReason = null;
      }

      transaction.update(tripRef, tripUpdatePayload);

      const orderIds = tripData?.orderIds || [];
      for (const oId of orderIds) {
        const orderRef = firestore.collection("orders").doc(oId);
        transaction.update(orderRef, {
          assignedDriverId: driverId,
          driverId: driverId,
          tripId: tripId,
          tripStatus: "accepted",
        });
      }
    });
    TripFirestoreRepository.invalidateCache(tripId);
  }

  async acceptTrip(tripId: string, driverId: string): Promise<void> {
    const tripRef = firestore.collection("trips").doc(tripId);

    await firestore.runTransaction(async (transaction) => {
      const tripDoc = await transaction.get(tripRef);
      if (!tripDoc.exists) throw new Error("El viaje solicitado no existe");

      const tripData = tripDoc.data();
      // Idempotencia: si el viaje ya fue aceptado por este mismo chofer, no genera error
      if (tripData?.status === "accepted" && (tripData?.assignedDriverId === driverId || tripData?.driverId === driverId)) {
        return;
      }

      transaction.update(tripRef, {
        status: "accepted",
        assignedDriverId: driverId,
        driverId: driverId,
        acceptedAt: new Date().toISOString(),
      });

      const orderIds = tripData?.orderIds || [];
      for (const oId of orderIds) {
        const orderRef = firestore.collection("orders").doc(oId);
        transaction.update(orderRef, {
          assignedDriverId: driverId,
          driverId: driverId,
          tripId: tripId,
          tripStatus: "accepted",
        });
      }
    });
    TripFirestoreRepository.invalidateCache(tripId);
  }


  async updateTripStatus(tripId: string, status: string, cancellationReason?: string): Promise<void> {
    if (status === "completed") {
      await this.completeTrip(tripId);
    } else if (status === "available" || status === "canceled" || status === "split") {
      const tripDoc = await firestore.collection("trips").doc(tripId).get();
      const tripData = tripDoc.data();

      const nowIso = new Date().toISOString();
      const tripUpdate: any = {
        status: status,
        assignedDriverId: "",
        driverId: "",
        updatedAt: nowIso,
      };

      if (status === "canceled") {
        const cancellingDriver = tripData?.assignedDriverId || tripData?.driverId;
        if (cancellingDriver) {
          tripUpdate.canceledByDriverId = cancellingDriver;
        }
        tripUpdate.canceledAt = nowIso;
        if (cancellationReason) {
          tripUpdate.cancellationReason = cancellationReason;
        }
      } else if (status === "split") {
        tripUpdate.splitAt = nowIso;
        if (cancellationReason) {
          tripUpdate.splitReason = cancellationReason;
        }
      }

      await firestore.collection("trips").doc(tripId).update(tripUpdate);

      const orderIds = tripData?.orderIds || [];
      for (const oId of orderIds) {
        // Verificar si la orden tiene OTROS viajes fraccionados en curso
        const otherTripsSnap = await firestore
          .collection("trips")
          .where("orderIds", "array-contains", oId)
          .get();

        const activeSubTrips = otherTripsSnap.docs
          .map((d) => ({ id: d.id, ...d.data() } as Trip))
          .filter(
            (t) =>
              t.id !== tripId &&
              ["accepted", "started", "in_progress", "assigned"].includes(t.status || "")
          );

        if (activeSubTrips.length > 0) {
          // La orden aún tiene otros viajes activos; mantenerla vinculada al siguiente viaje activo
          const nextActive = activeSubTrips[0];
          await firestore.collection("orders").doc(oId).update({
            tripId: nextActive.id,
            tripStatus: nextActive.status,
            assignedDriverId: nextActive.assignedDriverId || "",
            driverId: nextActive.driverId || "",
            updatedAt: new Date().toISOString(),
          });
        } else {
          // No quedan más viajes activos para esta orden
          await firestore.collection("orders").doc(oId).update({
            tripId: null,
            tripStatus: "available",
            assignedDriverId: "",
            driverId: "",
            updatedAt: new Date().toISOString(),
          });
        }
      }
    } else {
      await firestore.collection("trips").doc(tripId).update({ status });
      if (status === "started" || status === "in_progress") {
        const tripDoc = await firestore.collection("trips").doc(tripId).get();
        const tripData = tripDoc.data();
        const orderIds = tripData?.orderIds || [];
        for (const oId of orderIds) {
          await firestore.collection("orders").doc(oId).update({
            status: "on_the_way",
            tripStatus: "started",
          });
        }
      }
    }
    TripFirestoreRepository.invalidateCache(tripId);
  }

  async completeTrip(tripId: string): Promise<void> {
    await firestore.runTransaction(async (transaction) => {
      const tripRef = firestore.collection("trips").doc(tripId);
      const tripSnap = await transaction.get(tripRef);
      if (!tripSnap.exists) throw new Error("Viaje no encontrado");

      const tripData = tripSnap.data() as Trip;
      if (tripData.status === "completed") return;

      const orderIds = tripData.orderIds || [];
      const orderRefs = orderIds.map((id) => firestore.collection("orders").doc(id));
      const orderSnaps = await Promise.all(orderRefs.map((ref) => transaction.get(ref)));

      const tripTons = Number(tripData.totalTons) || 0;
      transaction.update(tripRef, { status: "completed" });

      for (const orderSnap of orderSnaps) {
        if (orderSnap.exists) {
          const orderData = orderSnap.data() as any;
          const currentDelivered = Number(orderData.deliveredTons) || 0;
          const orderTotalTons = Number(orderData.totalTons) || (currentDelivered + tripTons);
          const newDelivered = Number((currentDelivered + tripTons).toFixed(2));
          const newPendingBalance = Number(Math.max(0, orderTotalTons - newDelivered).toFixed(2));

          const deliveries = (orderData.deliveries || []).map((d: any) => ({ ...d }));

          if (newPendingBalance <= 0) {
            // Cierre Final Definitivo: toda la orden fue entregada
            const completedDeliveries = deliveries.map((d: any) => ({
              ...d,
              status: "delivered",
              delivered: true,
            }));

            transaction.update(orderSnap.ref, {
              status: "completed",
              tripStatus: "completed",
              deliveredTons: orderTotalTons,
              pendingBalance: 0,
              deliveries: completedDeliveries,
              updatedAt: new Date().toISOString(),
            });
          } else {
            // Entrega Fraccionada: se descuenta la fracción, pero la orden sigue activa en estado parcial
            transaction.update(orderSnap.ref, {
              status: "approved",
              tripStatus: "partial_delivered",
              deliveredTons: newDelivered,
              pendingBalance: newPendingBalance,
              updatedAt: new Date().toISOString(),
            });
          }
        }
      }
    });
    TripFirestoreRepository.invalidateCache(tripId);
  }

  async getByIdWithOrders(tripId: string): Promise<Trip & { orders: any[] }> {
    return await TripQueryService.getTripDetails(tripId);
  }

  async getTripDetails(tripId: string): Promise<any> {
    return await TripQueryService.getTripDetails(tripId);
  }

  async getTripByOrderId(orderId: string): Promise<{
    id: string;
    tripNumber: string;
    status: string;
    assignedDriverId: string;
    driver: any | null;
    deliveryPin?: string;
  } | null> {
    return await TripQueryService.getTripByOrderId(orderId);
  }

  async getTripsByOrderId(orderId: string): Promise<Trip[]> {
    if (!orderId || typeof orderId !== "string" || !orderId.trim()) return [];

    return TripFirestoreRepository.tripsByOrderCache.getOrLoad(orderId, async () => {
      const snapshot = await firestore
        .collection("trips")
        .where("orderIds", "array-contains", orderId)
        .get();

      return snapshot.docs
        .map((doc) => ({ id: doc.id, ...doc.data() } as Trip))
        .filter((trip) => trip.status !== "canceled" && trip.status !== "split");
    });
  }

  async getDriverActiveTrip(driverId: string): Promise<Trip | null> {
    const snapshot = await firestore
      .collection("trips")
      .where("assignedDriverId", "==", driverId)
      .get();

    const trips = snapshot.docs
      .map((doc) => ({ id: doc.id, ...doc.data() }))
      .filter((trip: any) => ["accepted", "started", "in_progress"].includes(trip.status)) as Trip[];

    return trips.length > 0 ? trips[0] : null;
  }

  async updateTripPin(tripId: string, deliveryPin: string): Promise<void> {
    await firestore.collection("trips").doc(tripId).update({ deliveryPin });
    TripFirestoreRepository.invalidateCache(tripId);
  }
}