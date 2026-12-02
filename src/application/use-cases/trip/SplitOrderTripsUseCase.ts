import { TripRepository } from "../../../domain/repositories/TripRepository";
import { OrderRepository } from "../../../domain/repositories/OrderRepository";
import { UserRepository } from "../../../domain/repositories/UserRepository";
import { Trip } from "../../../domain/entities/Trip";
import { Address } from "../../../domain/entities/User";
import { selectBestDriver } from "../../../domain/services/DriverAssignmentService";

export interface SplitTripInput {
  totalTons: number;
  driverId?: string;
  comments?: string;
  deliveryId?: string;
  destinationAddress?: Address;
}

export class SplitOrderTripsUseCase {
  constructor(
    private tripRepo: TripRepository,
    private orderRepo: OrderRepository,
    private userRepo?: UserRepository
  ) {}

  private async resolveDriverId(
    requiredTons: number,
    preferredDriverId?: string,
    cachedContext?: { drivers: any[]; trips: any[] }
  ): Promise<string> {
    const preferred = (preferredDriverId || "").trim();
    if (preferred) return preferred;
    if (!this.userRepo) return "";

    if (!cachedContext) {
      const [drivers, trips] = await Promise.all([
        this.userRepo.getAll({ status: "active", userType: "driver" }),
        this.tripRepo.getActiveTrips ? this.tripRepo.getActiveTrips() : this.tripRepo.getAll(),
      ]);
      return selectBestDriver(drivers, trips, requiredTons) || "";
    }

    const selected = selectBestDriver(cachedContext.drivers, cachedContext.trips, requiredTons) || "";
    if (selected) {
      cachedContext.trips.push({
        assignedDriverId: selected,
        driverId: selected,
        status: "assigned",
        totalTons: requiredTons,
      });
    }
    return selected;
  }

  async execute(
    orderId: string,
    trips: Array<SplitTripInput>
  ): Promise<string[]> {
    if (!orderId) {
      throw new Error("ID de la orden es requerido");
    }
    if (!trips || trips.length === 0) {
      throw new Error("Debe incluir al menos un viaje en la planificación");
    }

    const order = await this.orderRepo.getById(orderId);
    if (!order) {
      throw new Error(`La orden con ID ${orderId} no fue encontrada`);
    }

    if (order.status !== "approved") {
      throw new Error("La orden debe estar en estado 'approved' para planificar sus viajes.");
    }

    // 1. Obtener viajes existentes de la orden
    const existingTrips = await this.tripRepo.getTripsByOrderId(orderId);

    // 2. Verificar que no haya viajes en tránsito o completados que entren en conflicto
    const immutableTrips = existingTrips.filter((t) =>
      ["started", "in_progress", "completed"].includes(t.status || "")
    );
    const immutableTons = immutableTrips.reduce(
      (sum, t) => sum + (Number(t.totalTons) || 0),
      0
    );
    const orderTotalTons =
      Number(order.totalTons || order.pendingBalance) || 0;
    const deliveredTons = Number(order.deliveredTons) || 0;

    const availableTons = Math.max(0, orderTotalTons - deliveredTons - immutableTons);
    const requestedTons = trips.reduce(
      (sum, t) => sum + (Number(t.totalTons) || 0),
      0
    );

    if (requestedTons > availableTons + 0.1) {
      throw new Error(
        `El tonelaje planificado (${requestedTons.toFixed(2)} t) supera el remanente disponible (${availableTons.toFixed(2)} t).`
      );
    }

    // 3. Identificar viajes previos reemplazables (solo activos no iniciados)
    const replaceableTrips = existingTrips.filter((t) =>
      ["available", "assigned", "accepted"].includes(t.status || "")
    );
    const tripIdsToCancel = replaceableTrips.map((t) => t.id).filter(Boolean) as string[];
    const parentTrip = replaceableTrips[0];
    const nowIso = new Date().toISOString();
    const isSplitOperation = trips.length > 1
    const replacementStatus: "split" | "canceled" = isSplitOperation ? "split" : "canceled";
    const splitReason = isSplitOperation
      ? "Reemplazado por nueva planificación fraccionada de viajes"
      : "Reemplazado por replanificación directa del viaje";

    // 4. Construir en memoria los nuevos viajes planificados
    const tripsToCreate: Trip[] = [];
    const baseTripNumber = `TRIP-${order.orderNumber || orderId.slice(0, 5).toUpperCase()}`;
    const needsAutoDriver = trips.some((t) => !(t.driverId || "").trim());
    const driverContext =
      needsAutoDriver && this.userRepo
        ? await Promise.all([
            this.userRepo.getAll({ status: "active", userType: "driver" }),
            this.tripRepo.getActiveTrips ? this.tripRepo.getActiveTrips() : this.tripRepo.getAll(),
          ]).then(([drivers, activeTrips]) => ({ drivers, trips: [...activeTrips] }))
        : undefined;

    for (let i = 0; i < trips.length; i++) {
      const tripData = trips[i];
      const tripNumber = trips.length > 1 ? `${baseTripNumber}-${i + 1}` : baseTripNumber;
      const resolvedDriverId = await this.resolveDriverId(
        tripData.totalTons,
        tripData.driverId,
        driverContext
      );
      const isDriverAssigned = resolvedDriverId !== "";
      const generatedPin = Math.floor(1000 + Math.random() * 9000).toString();

      tripsToCreate.push({
        tripNumber,
        orderIds: [orderId],
        comments:
          tripData.comments ||
          (isSplitOperation
            ? `Viaje fraccionado ${i + 1} de ${trips.length} para la orden`
            : "Viaje replanificado para la orden"),
        totalTons: Number(tripData.totalTons.toFixed(2)),
        status: isDriverAssigned ? "accepted" : "available",
        assignedDriverId: resolvedDriverId || undefined,
        driverId: isDriverAssigned ? resolvedDriverId : undefined,
        acceptedAt: isDriverAssigned ? nowIso : undefined,
        createdAt: nowIso,
        deliveryPin: generatedPin,
        deliveryId: tripData.deliveryId || undefined,
        destinationAddress: tripData.destinationAddress || undefined,
        isFractional: isSplitOperation,
        parentTripId: isSplitOperation ? parentTrip?.id : undefined,
        parentTripNumber: isSplitOperation ? parentTrip?.tripNumber : undefined,
        splitAt: isSplitOperation ? nowIso : undefined,
      });
    }

    // 5. Ejecutar transacción atómica indivisible (Todo o Nada)
    if (this.tripRepo.createSplitTripsAtomic) {
      return await this.tripRepo.createSplitTripsAtomic(orderId, tripsToCreate, tripIdsToCancel, {
        splitAt: nowIso,
        splitReason,
        replacementStatus,
      });
    }

    // Fallback retrocompatible para mocks de pruebas unitarias
    for (const cancelId of tripIdsToCancel) {
      await this.tripRepo.updateTripStatus(cancelId, replacementStatus, splitReason);
    }
    const createdTripIds: string[] = [];
    for (const newTrip of tripsToCreate) {
      const newId = await this.tripRepo.createTripAtomic(newTrip, [orderId]);
      createdTripIds.push(newId);
    }
    return createdTripIds;
  }
}
