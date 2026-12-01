/**
 * PLY (Polygon File Format) parser for point cloud data.
 * Supports ASCII format PLY files with vertex positions and optional colors.
 * Used to import iPhone LiDAR scans into the World3D viewer.
 */

export interface PlyParseResult {
  type: 'pointcloud';
  pointCount: number;
  positions: number[]; // flat xyz array
  colors: number[];    // flat rgb (0-1) array
  bounds: { min: [number, number, number]; max: [number, number, number] };
}

interface PlyHeader {
  format: 'ascii' | 'binary_little_endian' | 'binary_big_endian';
  vertexCount: number;
  properties: PlyProperty[];
  headerEndByte: number; // byte offset where data starts (after "end_header\n")
}

interface PlyProperty {
  name: string;
  type: string; // float, double, uchar, int, etc.
}

function parsePlyType(typeStr: string): string {
  // Normalize PLY type names
  const map: Record<string, string> = {
    float: 'float32',
    float32: 'float32',
    double: 'float64',
    float64: 'float64',
    uchar: 'uint8',
    uint8: 'uint8',
    char: 'int8',
    int8: 'int8',
    ushort: 'uint16',
    uint16: 'uint16',
    short: 'int16',
    int16: 'int16',
    uint: 'uint32',
    uint32: 'uint32',
    int: 'int32',
    int32: 'int32',
  };
  return map[typeStr] || typeStr;
}

function byteSizeForType(type: string): number {
  switch (type) {
    case 'float32': return 4;
    case 'float64': return 8;
    case 'uint8': case 'int8': return 1;
    case 'uint16': case 'int16': return 2;
    case 'uint32': case 'int32': return 4;
    default: return 4;
  }
}

function readValueFromBuffer(
  buf: Buffer,
  offset: number,
  type: string,
  littleEndian: boolean,
): number {
  switch (type) {
    case 'float32': return littleEndian ? buf.readFloatLE(offset) : buf.readFloatBE(offset);
    case 'float64': return littleEndian ? buf.readDoubleLE(offset) : buf.readDoubleBE(offset);
    case 'uint8': return buf.readUInt8(offset);
    case 'int8': return buf.readInt8(offset);
    case 'uint16': return littleEndian ? buf.readUInt16LE(offset) : buf.readUInt16BE(offset);
    case 'int16': return littleEndian ? buf.readInt16LE(offset) : buf.readInt16BE(offset);
    case 'uint32': return littleEndian ? buf.readUInt32LE(offset) : buf.readUInt32BE(offset);
    case 'int32': return littleEndian ? buf.readInt32LE(offset) : buf.readInt32BE(offset);
    default: return littleEndian ? buf.readFloatLE(offset) : buf.readFloatBE(offset);
  }
}

function parseHeader(buffer: Buffer): PlyHeader {
  // Find end_header marker
  const headerStr = buffer.subarray(0, Math.min(buffer.length, 4096)).toString('ascii');
  const endIdx = headerStr.indexOf('end_header');
  if (endIdx === -1) {
    throw new Error('Invalid PLY file: missing end_header');
  }
  // Data starts after "end_header\n"
  const headerEndByte = endIdx + 'end_header'.length + 1; // +1 for newline

  const lines = headerStr.substring(0, endIdx).split('\n').map((l) => l.trim());

  if (!lines[0]?.startsWith('ply')) {
    throw new Error('Invalid PLY file: missing ply magic');
  }

  let format: PlyHeader['format'] = 'ascii';
  let vertexCount = 0;
  const properties: PlyProperty[] = [];
  let inVertexElement = false;

  for (const line of lines) {
    if (line.startsWith('format ')) {
      const parts = line.split(/\s+/);
      if (parts[1] === 'binary_little_endian') format = 'binary_little_endian';
      else if (parts[1] === 'binary_big_endian') format = 'binary_big_endian';
      else format = 'ascii';
    } else if (line.startsWith('element vertex')) {
      vertexCount = parseInt(line.split(/\s+/)[2], 10);
      inVertexElement = true;
    } else if (line.startsWith('element ')) {
      inVertexElement = false;
    } else if (line.startsWith('property ') && inVertexElement) {
      const parts = line.split(/\s+/);
      // Skip list properties (e.g. "property list uchar int vertex_indices")
      if (parts[1] === 'list') continue;
      properties.push({
        type: parsePlyType(parts[1]),
        name: parts[2],
      });
    }
  }

  return { format, vertexCount, properties, headerEndByte };
}

function parseAscii(buffer: Buffer, header: PlyHeader): PlyParseResult {
  const dataStr = buffer.subarray(header.headerEndByte).toString('utf-8');
  const lines = dataStr.trim().split('\n');

  const xIdx = header.properties.findIndex((p) => p.name === 'x');
  const yIdx = header.properties.findIndex((p) => p.name === 'y');
  const zIdx = header.properties.findIndex((p) => p.name === 'z');

  if (xIdx === -1 || yIdx === -1 || zIdx === -1) {
    throw new Error('PLY file missing x, y, or z vertex properties');
  }

  const rIdx = header.properties.findIndex((p) => p.name === 'red');
  const gIdx = header.properties.findIndex((p) => p.name === 'green');
  const bIdx = header.properties.findIndex((p) => p.name === 'blue');
  const hasColor = rIdx !== -1 && gIdx !== -1 && bIdx !== -1;

  // Check if colors are uchar (0-255) or float (0-1)
  const colorIsUchar = hasColor && header.properties[rIdx].type === 'uint8';

  const positions: number[] = [];
  const colors: number[] = [];
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];

  const count = Math.min(header.vertexCount, lines.length);

  for (let i = 0; i < count; i++) {
    const parts = lines[i].trim().split(/\s+/);
    if (parts.length < header.properties.length) continue;

    const x = parseFloat(parts[xIdx]);
    const y = parseFloat(parts[yIdx]);
    const z = parseFloat(parts[zIdx]);

    if (isNaN(x) || isNaN(y) || isNaN(z)) continue;

    positions.push(x, y, z);

    if (x < min[0]) min[0] = x;
    if (y < min[1]) min[1] = y;
    if (z < min[2]) min[2] = z;
    if (x > max[0]) max[0] = x;
    if (y > max[1]) max[1] = y;
    if (z > max[2]) max[2] = z;

    if (hasColor) {
      const r = parseFloat(parts[rIdx]);
      const g = parseFloat(parts[gIdx]);
      const b = parseFloat(parts[bIdx]);
      if (colorIsUchar) {
        colors.push(r / 255, g / 255, b / 255);
      } else {
        colors.push(r, g, b);
      }
    } else {
      // Default to a neutral gray
      colors.push(0.7, 0.7, 0.7);
    }
  }

  return {
    type: 'pointcloud',
    pointCount: positions.length / 3,
    positions,
    colors,
    bounds: { min, max },
  };
}

function parseBinary(buffer: Buffer, header: PlyHeader): PlyParseResult {
  const littleEndian = header.format === 'binary_little_endian';

  const xIdx = header.properties.findIndex((p) => p.name === 'x');
  const yIdx = header.properties.findIndex((p) => p.name === 'y');
  const zIdx = header.properties.findIndex((p) => p.name === 'z');

  if (xIdx === -1 || yIdx === -1 || zIdx === -1) {
    throw new Error('PLY file missing x, y, or z vertex properties');
  }

  const rIdx = header.properties.findIndex((p) => p.name === 'red');
  const gIdx = header.properties.findIndex((p) => p.name === 'green');
  const bIdx = header.properties.findIndex((p) => p.name === 'blue');
  const hasColor = rIdx !== -1 && gIdx !== -1 && bIdx !== -1;
  const colorIsUchar = hasColor && header.properties[rIdx].type === 'uint8';

  // Calculate byte offsets for each property within a vertex
  const propOffsets: number[] = [];
  let vertexSize = 0;
  for (const prop of header.properties) {
    propOffsets.push(vertexSize);
    vertexSize += byteSizeForType(prop.type);
  }

  const positions: number[] = [];
  const colors: number[] = [];
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];

  let offset = header.headerEndByte;

  for (let i = 0; i < header.vertexCount; i++) {
    if (offset + vertexSize > buffer.length) break;

    const x = readValueFromBuffer(buffer, offset + propOffsets[xIdx], header.properties[xIdx].type, littleEndian);
    const y = readValueFromBuffer(buffer, offset + propOffsets[yIdx], header.properties[yIdx].type, littleEndian);
    const z = readValueFromBuffer(buffer, offset + propOffsets[zIdx], header.properties[zIdx].type, littleEndian);

    positions.push(x, y, z);

    if (x < min[0]) min[0] = x;
    if (y < min[1]) min[1] = y;
    if (z < min[2]) min[2] = z;
    if (x > max[0]) max[0] = x;
    if (y > max[1]) max[1] = y;
    if (z > max[2]) max[2] = z;

    if (hasColor) {
      const r = readValueFromBuffer(buffer, offset + propOffsets[rIdx], header.properties[rIdx].type, littleEndian);
      const g = readValueFromBuffer(buffer, offset + propOffsets[gIdx], header.properties[gIdx].type, littleEndian);
      const b = readValueFromBuffer(buffer, offset + propOffsets[bIdx], header.properties[bIdx].type, littleEndian);
      if (colorIsUchar) {
        colors.push(r / 255, g / 255, b / 255);
      } else {
        colors.push(r, g, b);
      }
    } else {
      colors.push(0.7, 0.7, 0.7);
    }

    offset += vertexSize;
  }

  return {
    type: 'pointcloud',
    pointCount: positions.length / 3,
    positions,
    colors,
    bounds: { min, max },
  };
}

/**
 * Parse a PLY file buffer into point cloud scene data.
 * Supports ASCII and binary (little/big endian) PLY formats.
 */
export function parsePly(buffer: Buffer): PlyParseResult {
  const header = parseHeader(buffer);

  if (header.vertexCount === 0) {
    throw new Error('PLY file contains no vertices');
  }

  if (header.format === 'ascii') {
    return parseAscii(buffer, header);
  } else {
    return parseBinary(buffer, header);
  }
}
