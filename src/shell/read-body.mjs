export function codedError(code, message) {
  return Object.assign(new Error(message), { code });
}

// Read a request body as text, refusing more than limitBytes. The count is of
// bytes actually read, never of a declared length. On overflow the buffer is
// dropped, the stream is paused and the promise rejects with code "body-too-large".
export function readBodyCapped(req, limitBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let received = 0;
    let refused = false;
    req.on("data", (chunk) => {
      if (refused) return;
      received += chunk.length;
      if (received > limitBytes) {
        refused = true;
        chunks.length = 0;
        req.pause();
        reject(codedError("body-too-large", `request body exceeds ${limitBytes} bytes`));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!refused) resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", (err) => {
      if (!refused) reject(err);
    });
  });
}
