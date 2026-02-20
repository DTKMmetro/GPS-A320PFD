/**
 * 离线地图组件的稳定 data-testid 契约（集成方 E2E 可直接引用）。
 * 所有值都是纯 ASCII、全局唯一，且不会随样式/文案变化。
 */
export const MAP_TEST_IDS = {
  root: 'map-root',
  stage: 'map-stage',
  svg: 'map-svg',
  overlaySvg: 'map-overlay-svg',
  satellite: 'map-satellite',
  worldFill: 'map-world-fill',
  world: 'map-world',
  worldCopy: 'map-world-copy',
  graticule: 'map-graticule',
  accuracy: 'map-accuracy',
  heading: 'map-heading',
  track: 'map-track',
  ownship: 'map-ownship',
  placeholder: 'map-placeholder',
  controls: 'map-controls',
  zoomIn: 'zoom-in',
  zoomOut: 'zoom-out',
  recenter: 'map-recenter',
  badge: 'map-offline-badge',
  readout: 'map-readout',
  coords: 'map-coords',
  motion: 'map-motion',
  range: 'map-range',
  attribution: 'map-attribution',
  instructions: 'map-instructions',
  // 注意：主界面已有 data-testid="map-status"（地图上方的状态行），这里用不同名字避免冲突。
  status: 'map-a11y-status',
} as const;

export type MapTestId = (typeof MAP_TEST_IDS)[keyof typeof MAP_TEST_IDS];
