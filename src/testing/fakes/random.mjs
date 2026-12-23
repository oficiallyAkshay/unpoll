// Randomness that repeats: floats cycle through the given list, uuids count up.
export function createFakeRandom({ floats = [0.5] } = {}) {
  let floatCount = 0;
  let uuidCount = 0;
  return {
    float: () => floats[floatCount++ % floats.length],
    uuid: () => `00000000-0000-4000-8000-${(uuidCount++).toString(16).padStart(12, "0")}`,
  };
}
