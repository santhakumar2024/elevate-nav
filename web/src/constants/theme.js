export const PALETTE = {
  canvas: '#F6F5F0',
  surface: '#FFFFFF',
  inkPrimary: '#141413',
  inkSecondary: '#5C5A54',
  hairline: '#DCDAD2',
  hairlineStrong: '#C5C2B8',
  elevatedPath: '#1F7A4C',
  bridge: '#1D4ED8',
  stairs: '#D97706',
  ramp: '#B45309',
  elevator: '#6D28D9',
  underpass: '#374151',
  street: '#64748B',
  standard2d: '#DC2626',
  warningBg: '#FEF2F2',
  warningBorder: '#FECACA',
  amberBg: '#FFFBEB',
  amberBorder: '#FDE68A',
  successBg: '#ECFDF5',
  successBorder: '#A7F3D0',
};

export const CATEGORY_COLORS = {
  'elevated-path': '#1F7A4C',
  bridge: '#1D4ED8',
  stairs: '#D97706',
  ramp: '#B45309',
  elevator: '#6D28D9',
  underpass: '#374151',
  street: '#64748B',
  'standard-2d': '#DC2626',
};

export const CATEGORY_LABELS = {
  'elevated-path': 'Elevated Path',
  bridge: 'Bridge Deck',
  stairs: 'Stairs',
  ramp: 'Ramp',
  elevator: 'Elevator',
  underpass: 'Underpass',
  street: 'Street',
  'standard-2d': 'Standard 2D',
};

export const LEGEND_ITEMS = [
  { key: 'elevated-path', label: 'elevated-path', color: '#1F7A4C', dashed: false },
  { key: 'bridge', label: 'bridge', color: '#1D4ED8', dashed: false },
  { key: 'stairs', label: 'stairs', color: '#D97706', dashed: false },
  { key: 'ramp', label: 'ramp', color: '#B45309', dashed: false },
  { key: 'elevator', label: 'elevator', color: '#6D28D9', dashed: false },
  { key: 'underpass', label: 'underpass', color: '#374151', dashed: false },
  { key: 'street', label: 'street', color: '#64748B', dashed: false },
  { key: 'standard-2d', label: 'standard-2d', color: '#DC2626', dashed: true },
];

export const LAYER_OPTIONS = [
  { value: null, label: 'Auto' },
  { value: 0, label: 'L0 Street' },
  { value: 1, label: 'L1 Elevated' },
];

export function formatLandmarkLabel(landmark) {
  if (landmark === 'highline') return 'High Line';
  if (landmark === 'brooklyn_bridge') return 'Brooklyn Bridge';
  return 'Custom Corridor';
}

export function formatLayerTag(layer) {
  if (layer === null || layer === undefined) return 'Auto';
  return `L${layer}`;
}
