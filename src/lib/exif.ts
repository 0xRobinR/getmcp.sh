import { open, readFile } from 'node:fs/promises';

/**
 * exifr, given a path, opens the file itself and can leave the handle for the garbage
 * collector, which Node 26 turns into an uncaught error. So getmcp always hands it bytes.
 */
export async function exifBytes(path: string, maxBytes?: number): Promise<Buffer> {
  if (maxBytes === undefined) return readFile(path);
  const fh = await open(path, 'r');
  try {
    const buf = Buffer.alloc(maxBytes);
    const { bytesRead } = await fh.read(buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}
