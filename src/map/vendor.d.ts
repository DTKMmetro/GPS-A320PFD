declare module 'world-atlas/countries-50m.json' {
  const topology: {
    type: 'Topology';
    bbox?: number[];
    transform?: { scale: [number, number]; translate: [number, number] };
    arcs: number[][][];
    objects: Record<string, unknown>;
  };
  export default topology;
}
declare module 'topojson-client' {
  export function feature(topology: unknown, object: unknown): unknown;
}
