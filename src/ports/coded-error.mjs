export function codedError(code, message) {
  return Object.assign(new Error(message), { code });
}
