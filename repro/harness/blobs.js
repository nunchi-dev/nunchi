// Blobs of an SDK run report as collect-payload blobs (docs/specs/collect-payload.md), shared by
// the window harness and the worker. The runner puts them into lab payloads (nunchi run) and
// resolves golden records' blobRefs against them (nunchi golden).

/** Base64 of bytes, with Uint8Array#toBase64 where the engine has it. */
function toBase64(bytes) {
  if (typeof bytes.toBase64 === 'function') return bytes.toBase64();
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function asBytes(data) {
  if (data instanceof Uint8Array) return data;
  if (ArrayBuffer.isView(data))
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  throw new TypeError(`unsupported blob data: ${Object.prototype.toString.call(data)}`);
}

/**
 * The report's blobs (`{sha256, mediaType, data}`, referenced by the results' blobRefs) as inline
 * payload blobs: ref = sha256, encoding base64. Reports without blobs give an empty list.
 */
export function payloadBlobs(report) {
  return (report.blobs ?? []).map((blob) => {
    const bytes = asBytes(blob.data);
    return {
      ref: blob.sha256,
      mediaType: blob.mediaType,
      sha256: blob.sha256,
      bytes: bytes.length,
      encoding: 'base64',
      data: toBase64(bytes),
    };
  });
}
