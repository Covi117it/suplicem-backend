import { Address } from "./User";

export interface Trip {
  id?: string;
  tripNumber: string;
  orderIds: string[];
  comments?: string;
  totalTons: number;
  status: "available" | "assigned" | "accepted" | "in_progress" | "completed" | "canceled" | "split" | "started" | string;
  assignedDriverId?: string;
  driverId?: string;
  createdAt: string;
  updatedAt?: string;
  assignedAt?: string;
  acceptedAt?: string;
  driver?: any;
  cancellationReason?: string;
  deliveryPin?: string;
  deliveryId?: string;
  destinationAddress?: Address;
  canceledByDriverId?: string;
  canceledAt?: string;
  previousCancellationReason?: string;
  isFractional?: boolean;
  parentTripId?: string;
  parentTripNumber?: string;
  splitAt?: string;
  splitReason?: string;
  splitIntoTripIds?: string[];
  splitIntoTripNumbers?: string[];
}