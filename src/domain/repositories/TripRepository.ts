import { Trip } from "../entities/Trip";

export interface TripFilters {
  status?: string;
  assignedDriverId?: string;
  driverId?: string;
  limit?: number;
}

export interface TripRepository {
  create(trip: Trip): Promise<string>;
  createTripAtomic(trip: Trip, orderIds: string[]): Promise<string>;
  createSplitTripsAtomic?(
    orderId: string,
    tripsToCreate: Trip[],
    tripIdsToCancel: string[],
    splitOptions?: {
      splitAt?: string;
      splitReason?: string;
      replacementStatus?: "split" | "canceled";
    }
  ): Promise<string[]>;
  getAvailable(driverId?: string): Promise<Trip[]>;
  getById(tripId: string): Promise<Trip | null>;
  getAll(filters?: TripFilters | string): Promise<Trip[]>;
  getActiveTrips?(): Promise<Trip[]>;
  getDriverTripHistory(userId: string): Promise<Trip[]>;
  getDriverActualTrips(userId: string): Promise<Trip[]>;
  assignDriver(tripId: string, driverId: string): Promise<void>;
  acceptTrip(tripId: string, driverId: string): Promise<void>;
  updateTripStatus(tripId: string, status: string, cancellationReason?: string): Promise<void>;

  completeTrip(tripId: string): Promise<void>;
  getByIdWithOrders(tripId: string): Promise<Trip & { orders: any[] }>;
  getTripByOrderId(orderId: string): Promise<{
    id: string;
    tripNumber: string;
    status: string;
    totalTons?: number;
    assignedDriverId: string;
    driver: any | null;
    deliveryPin?: string;
  } | null>;
  getTripsByOrderId(orderId: string): Promise<Trip[]>;
  updateTripPin?(tripId: string, deliveryPin: string): Promise<void>;
}
