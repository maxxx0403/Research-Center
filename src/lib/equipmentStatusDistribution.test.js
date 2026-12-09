import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  from: vi.fn(),
  update: vi.fn(),
  eq: vi.fn(),
  select: vi.fn(),
  single: vi.fn(),
}));

vi.mock('@/integrations/supabase/client', () => ({
  supabase: { from: mocks.from },
}));

import { saveEquipmentStatusDistribution } from './equipmentAvailability';

const chain = {
  update: mocks.update,
  eq: mocks.eq,
  select: mocks.select,
  single: mocks.single,
};

describe('saveEquipmentStatusDistribution', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.from.mockReturnValue(chain);
    mocks.update.mockReturnValue(chain);
    mocks.eq.mockReturnValue(chain);
    mocks.select.mockReturnValue(chain);
    mocks.single.mockResolvedValue({ data: { id: 8 }, error: null });
  });

  it('rejects allocations above the existing quantity without writing', async () => {
    const result = await saveEquipmentStatusDistribution(
      { id: 8, quantity: 6 },
      { in_use: 5, damaged: 2 },
      6
    );

    expect(result.error.message).toMatch(/cannot exceed the total quantity of 6/i);
    expect(mocks.from).not.toHaveBeenCalled();
  });

  it('updates status counts on the existing equipment row', async () => {
    await saveEquipmentStatusDistribution(
      { id: 8, quantity: 6 },
      { in_use: 1, damaged: 1 },
      6
    );

    expect(mocks.from).toHaveBeenCalledWith('equipment');
    expect(mocks.update).toHaveBeenCalledWith({
      status: 'available',
      in_use_quantity: 1,
      under_repair_quantity: 0,
      damaged_quantity: 1,
      maintenance_quantity: 0,
      available_quantity: 4,
    });
    expect(mocks.eq).toHaveBeenNthCalledWith(1, 'id', 8);
    expect(mocks.eq).toHaveBeenNthCalledWith(2, 'quantity', 6);
  });
});
