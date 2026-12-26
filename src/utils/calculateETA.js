function toCoordinates(value) {
  if (Array.isArray(value) && value.length === 2) {
    return { lng: Number(value[0]), lat: Number(value[1]) };
  }
  if (value && Array.isArray(value.coordinates) && value.coordinates.length === 2) {
    return {
      lng: Number(value.coordinates[0]),
      lat: Number(value.coordinates[1]),
    };
  }
  if (value && typeof value === 'object') {
    return { lat: Number(value.lat), lng: Number(value.lng) };
  }
  return null;
}

function isValidCoordinate({ lat, lng }) {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180
  );
}

function haversineDistanceKm(from, to) {
  const start = toCoordinates(from);
  const end = toCoordinates(to);
  if (!start || !end || !isValidCoordinate(start) || !isValidCoordinate(end)) {
    return null;
  }
  const radians = (degrees) => (degrees * Math.PI) / 180;
  const latitudeDelta = radians(end.lat - start.lat);
  const longitudeDelta = radians(end.lng - start.lng);
  const rawHaversine =
    Math.sin(latitudeDelta / 2) ** 2 +
    Math.cos(radians(start.lat)) *
      Math.cos(radians(end.lat)) *
      Math.sin(longitudeDelta / 2) ** 2;
  const haversine = Math.min(1, Math.max(0, rawHaversine));
  return 6371 * 2 * Math.atan2(Math.sqrt(haversine), Math.sqrt(1 - haversine));
}

function configuredNumber(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') {
    return fallback;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) {
    throw new TypeError(`${name} must be a finite number`);
  }
  return parsed;
}

function calculateETA(riderLocation, destinationLocation, options = {}) {
  const distanceKm = haversineDistanceKm(riderLocation, destinationLocation);
  if (distanceKm === null) {
    return null;
  }
  const averageSpeedKmh =
    options.averageSpeedKmh ??
    configuredNumber('ETA_AVERAGE_SPEED_KMH', 25);
  const delayBufferMinutes =
    options.delayBufferMinutes ??
    configuredNumber('ETA_DELAY_BUFFER_MINUTES', 2);
  if (!Number.isFinite(averageSpeedKmh) || averageSpeedKmh <= 0) {
    throw new RangeError('Average speed must be greater than zero');
  }
  if (!Number.isFinite(delayBufferMinutes) || delayBufferMinutes < 0) {
    throw new RangeError('ETA delay buffer must not be negative');
  }
  return Math.ceil((distanceKm / averageSpeedKmh) * 60 + delayBufferMinutes);
}

module.exports = calculateETA;
module.exports.haversineDistanceKm = haversineDistanceKm;
