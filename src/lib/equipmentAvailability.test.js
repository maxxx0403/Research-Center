import { describe, expect, it } from 'vitest';
import {
  availableNowOf,
  equipmentStatusCountsOf,
  isOutOfService,
} from './equipmentAvailability';

describe('equipment status quantity allocations', () => {
  it('calculates Available as the remaining quantity and blocks overallocated stock', () => {
    const item = {
      id: 1,
      quantity: 6,
      status: 'available',
      in_use_quantity: 5,
      under_repair_quantity: 0,
      damaged_quantity: 1,
      maintenance_quantity: 0,
    };

    expect(equipmentStatusCountsOf([item])).toEqual({
      total: 6,
      counts: {
        in_use: 5,
        under_repair: 0,
        damaged: 1,
        maintenance: 0,
        available: 0,
      },
    });
    expect(isOutOfService(item)).toBe(true);
    expect(availableNowOf(item, { 1: { available: 0 } })).toBe(0);
  });

  it('keeps remaining units available when allocated status counts fit the total', () => {
    const item = {
      id: 2,
      quantity: 6,
      status: 'available',
      in_use_quantity: 1,
      under_repair_quantity: 0,
      damaged_quantity: 1,
      maintenance_quantity: 0,
    };

    expect(equipmentStatusCountsOf([item]).counts.available).toBe(4);
    expect(isOutOfService(item)).toBe(false);
    expect(availableNowOf(item, { 2: { available: 4 } })).toBe(4);
  });
});
