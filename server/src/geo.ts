import crypto from 'node:crypto';

export interface LatLng {
  lat: number;
  lng: number;
}

export function haversineMiles(a: LatLng, b: LatLng): number {
  const R = 3958.8;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/**
 * Rough drive-time estimate: straight-line distance times a road factor at an
 * average emergency-response speed. Replace with a routing service for real use.
 */
export function etaSeconds(miles: number): number {
  const roadFactor = 1.3;
  const mph = 35;
  return Math.round(((miles * roadFactor) / mph) * 3600) + 45; // + turnout time
}

/**
 * PLACEHOLDER GEOCODER. Turns an address into a stable point near the map
 * center so the rest of the system (closest unit, ETA, map) works offline.
 * Swap for the agency's geocoder (or an ALI feed). Keep it a service the
 * agency controls or has a BAA with, since addresses tied to calls are
 * sensitive.
 */
export function geocode(address: string, center: LatLng): LatLng {
  const h = crypto.createHash('sha256').update(address.toLowerCase().trim()).digest();
  const dx = (h.readUInt16BE(0) / 0xffff - 0.5) * 0.16; // about +/- 5.5 miles
  const dy = (h.readUInt16BE(2) / 0xffff - 0.5) * 0.11;
  return { lat: center.lat + dy, lng: center.lng + dx };
}
