import type { WheelchairAccess } from '../../gtfs/types';
import type { Connection, Leg } from '../../types/models';
import { classifyVehicleModel } from '../vehicleInfo';

export function isLowFloorVehicle(model: string | undefined, mode: Leg['mode'] | undefined): boolean {
  return classifyVehicleModel(model, mode)?.floor === 'low';
}

export function isLowFloorConnection(connection: Connection): boolean {
  const rides = connection.legs.filter((leg) => leg.mode !== 'walk');
  return rides.length > 0 && rides.every((leg) => isLowFloorVehicle(leg.vehicleModel, leg.mode));
}

export function wheelchairBoarding(vehicle?: WheelchairAccess, from?: WheelchairAccess, to?: WheelchairAccess): WheelchairAccess {
  if (vehicle === 2 || from === 2 || to === 2) return 2;
  return from === 1 && to === 1 && vehicle === 1 ? 1 : 0;
}

export function wheelchairRidePenalty(access: WheelchairAccess | undefined, lowFloor: boolean): number {
  return (access === 1 ? 0 : 360) + (lowFloor ? 0 : 180);
}

export function wheelchairConnectionPenalty(connection: Connection): number {
  let penalty = connection.transfers * 420;
  for (const leg of connection.legs) {
    if (leg.mode === 'walk') continue;
    penalty += leg.wheelchairAccessibility === 2
      ? 3600
      : wheelchairRidePenalty(leg.wheelchairAccessibility, isLowFloorVehicle(leg.vehicleModel, leg.mode));
  }
  return penalty;
}
