/**
 * Minimal tar archive reader used to extract a single file from the byte
 * stream returned by Docker's `container.getArchive`.
 *
 * Only the ustar header fields needed to locate a file by name and read its
 * data are parsed: name (offset 0, 100 bytes) and size (offset 124, 12 bytes
 * octal). Data is zero-padded to a 512-byte block boundary; the archive ends
 * at two consecutive zero blocks. This is sufficient for the single-file
 * archives Docker produces for `getArchive(path)` on an existing file.
 */
export function extractFileFromTar(tar: Buffer, fileName: string): Buffer | null {
  const BLOCK = 512;
  let offset = 0;

  while (offset + BLOCK <= tar.length) {
    const header = tar.subarray(offset, offset + BLOCK);

    // End-of-archive marker: two zero blocks.
    const isZero = header.every((b) => b === 0);
    if (isZero) break;

    const rawName = header.subarray(0, 100);
    const nullIdx = rawName.indexOf(0);
    const name = nullIdx === -1 ? rawName.toString('utf8') : rawName.subarray(0, nullIdx).toString('utf8');

    const sizeField = header.subarray(124, 136).toString('ascii').trim();
    const size = parseInt(sizeField, 8) || 0;

    offset += BLOCK;

    if (name === fileName) {
      const data = tar.subarray(offset, offset + size);
      return Buffer.from(data);
    }

    // Skip data blocks, zero-padded to a 512-byte boundary.
    const dataBlocks = Math.ceil(size / BLOCK);
    offset += dataBlocks * BLOCK;
  }

  return null;
}
