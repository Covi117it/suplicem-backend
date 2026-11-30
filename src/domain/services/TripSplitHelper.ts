import { Trip } from "../entities/Trip";

/**
 * Determina si un número de viaje corresponde a un sub-viaje fraccionado
 * (ej. TRIP-1034-1, TRIP-1034-A, TRIP-1034-1-A), evitando falsos positivos
 * sobre viajes enteros como TRIP-1034.
 */
export function isSubTripNumber(tripNumber?: string): boolean {
  if (!tripNumber) return false;
  return /^TRIP-[^-]+-[A-Za-z0-9]+/i.test(tripNumber.trim());
}

/**
 * Determina si un viaje es un sub-viaje fraccionado.
 */
export function isFractionalTrip(trip?: Partial<Trip> | null): boolean {
  if (!trip) return false;
  return Boolean(
    trip.isFractional ||
      trip.parentTripId ||
      trip.parentTripNumber ||
      isSubTripNumber(trip.tripNumber)
  );
}

/**
 * Infiere el número del viaje padre a partir de un sub-viaje legado cuando
 * no fue guardado explícitamente (ej. TRIP-1034-3 -> TRIP-1034).
 */
export function inferParentTripNumber(tripNumber?: string): string | undefined {
  if (!tripNumber || !isSubTripNumber(tripNumber)) return undefined;
  const trimmed = tripNumber.trim();
  const lastDashIdx = trimmed.lastIndexOf("-");
  if (lastDashIdx <= 0) return undefined;
  return trimmed.slice(0, lastDashIdx);
}

/**
 * Detecta viajes antiguos que quedaron marcados como 'canceled' cuando fueron
 * reemplazados/divididos por un fraccionamiento.
 */
export function isLegacySplitCanceledTrip(trip?: Partial<Trip> | null): boolean {
  if (!trip || trip.status !== "canceled") return false;
  const reason = (trip.cancellationReason || "").toLowerCase();
  return (
    reason.includes("fraccionad") ||
    reason.includes("dividido en sub-viajes")
  );
}

/**
 * Indica si el estado del viaje corresponde a un viaje terminado/no operativo
 * por cancelación o fraccionamiento.
 */
export function isNonActiveTripStatus(status?: string | null): boolean {
  return status === "canceled" || status === "split";
}

/**
 * Normaliza la metadata de fraccionamiento tanto para viajes nuevos como para
 * registros históricos almacenados antes de introducir el estado 'split'.
 */
export function enrichTripSplitMetadata<T extends Partial<Trip>>(trip: T): T {
  const enriched: T = { ...trip };

  if (enriched.status === "split" || isLegacySplitCanceledTrip(enriched)) {
    enriched.status = "split";
    enriched.splitReason =
      enriched.splitReason ||
      enriched.cancellationReason ||
      "Viaje fraccionado en múltiples despachos";
    enriched.splitAt =
      enriched.splitAt ||
      enriched.canceledAt ||
      enriched.updatedAt ||
      enriched.createdAt;
  }

  if (isFractionalTrip(enriched)) {
    enriched.isFractional = true;
    if (!enriched.parentTripNumber) {
      enriched.parentTripNumber = inferParentTripNumber(enriched.tripNumber);
    }
    if (!enriched.splitAt && enriched.createdAt) {
      enriched.splitAt = enriched.createdAt;
    }
  }

  return enriched;
}
