import { shape } from '../../src/theme/material';

export const PLANNER_GUTTER = 16;
export const PLANNER_TOP = 6;
export const PLANNER_TOOLBAR_HEIGHT = 44;
export const PLANNER_TOOLBAR_GAP = 11;
export const PLANNER_CARD_TOP = PLANNER_TOP + PLANNER_TOOLBAR_HEIGHT + PLANNER_TOOLBAR_GAP;

export const PLANNER_CARD_PADDING = 7;
export const PLANNER_FIELD_GAP = 4;
export const PLANNER_ORIGIN_HEIGHT = 46;
export const PLANNER_DESTINATION_HEIGHT = 64;

export const plannerFieldLayout = {
  height: (PLANNER_ORIGIN_HEIGHT + PLANNER_DESTINATION_HEIGHT) / 2,
  flexDirection: 'row',
  alignItems: 'center',
  paddingLeft: 14,
  paddingRight: 6,
  gap: 12,
} as const;

export const plannerCardLayout = {
  height: 2 * PLANNER_CARD_PADDING + PLANNER_ORIGIN_HEIGHT + PLANNER_FIELD_GAP + PLANNER_DESTINATION_HEIGHT,
  flexShrink: 0,
  overflow: 'hidden',
} as const;

export const plannerCardShape = {
  cornerRadius: shape.extraLarge,
  cornerCurve: 'continuous',
} as const;
