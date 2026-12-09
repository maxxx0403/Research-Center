import { supabase } from '@/integrations/supabase/client';
import { manilaInputToISO } from '@/lib/timezone';
import { findDuplicateEquipment } from '@/lib/catalogValidation';
import { downloadExcelReport, printReport, generatedOnText } from '@/lib/exportReservations';

export const fetchEquipmentAvailability = async (requests) => {
  const validRequests = (requests || []).filter(
    (request) => request.equipmentId && request.startDatetime && request.endDatetime
  );
  const groups = new Map();

  validRequests.forEach((request) => {
    const startDatetime = manilaInputToISO(request.startDatetime);
    const endDatetime = manilaInputToISO(request.endDatetime);
    const key = `${startDatetime}|${endDatetime}`;
    if (!groups.has(key)) groups.set(key, { startDatetime, endDatetime, equipmentIds: [] });
    groups.get(key).equipmentIds.push(request.equipmentId);
  });

  const results = await Promise.all(
    [...groups.values()].map(({ startDatetime, endDatetime, equipmentIds }) =>
      supabase.rpc('get_equipment_availability', {
        p_equipment_ids: [...new Set(equipmentIds)],
        p_start_datetime: startDatetime,
        p_end_datetime: endDatetime,
      })
    )
  );

  const availability = {};
  results.forEach(({ data, error }) => {
    if (error) throw error;
    (data || []).forEach((row) => {
      availability[row.equipment_id] = {
        available: Number(row.available_quantity),
        reserved: Number(row.reserved_quantity),
      };
    });
  });
  return availability;
};

// ---------------------------------------------------------------------------
// Stock level of an equipment right now (used for the warnings)
// ---------------------------------------------------------------------------
// 'out'  = every unit is borrowed/reserved right now
// 'low'  = only 1 unit left (for equipment that has more than 1 unit)
// 'ok'   = enough units left, or the stock is not loaded yet
// Equipment statuses (value saved in the database -> label shown everywhere).
export const EQUIPMENT_STATUSES = [
  { value: 'available', label: 'Available' },
  { value: 'in_use', label: 'Borrowed / In Use' },
  { value: 'under_repair', label: 'Under Repair' },
  { value: 'damaged', label: 'Lost or Damaged' },
  { value: 'maintenance', label: 'For Maintenance' },
];
export const equipmentStatusLabel = (status) =>
  EQUIPMENT_STATUSES.find((s) => s.value === status)?.label
  || String(status || '').replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

// Statuses that cannot be reserved (not counted as available units).
export const OUT_OF_SERVICE_STATUSES = ['under_repair', 'damaged', 'maintenance'];
export const isOutOfService = (item) => OUT_OF_SERVICE_STATUSES.includes(item?.status);

export const stockLevelOf = (item, stock) => {
  const entry = stock?.[item.id];
  // Damaged / Under Maintenance have their own columns, no stock warning.
  if (!entry || entry.available == null || isOutOfService(item)) return 'ok';
  const total = Number(item.quantity) || 0;
  if (total > 0 && entry.available <= 0) return 'out';
  const warnAt = lowStockLevelOf(item);
  if (warnAt > 0 && entry.available <= warnAt) return 'low';
  return 'ok';
};

// Warning level: the minimum quantity set on the equipment; if none, "1 left" for items with more than 1 unit.
export const lowStockLevelOf = (item) => {
  const min = item?.min_quantity;
  if (min !== null && min !== undefined && min !== '') return Number(min) || 0;
  return (Number(item?.quantity) || 0) > 1 ? 1 : 0;
};

// Units that can be borrowed right now (0 when Under Repair / Lost or Damaged / For Maintenance).
export const availableNowOf = (item, stock) => {
  if (isOutOfService(item)) return 0;
  return stock?.[item.id]?.available ?? null;
};

// Units being used right now.
// A row whose status is In Use counts its own units (units split off as In Use);
// other rows count the units borrowed right now through reservations.
export const inUseNowOf = (item, stock) => {
  if (item?.status === 'in_use') return Number(item.quantity) || 0;
  // Units marked In Use on this row (in_use_quantity) + units borrowed through reservations.
  return (Number(item?.in_use_quantity) || 0) + (stock?.[item?.id]?.inUse ?? 0);
};

// Units marked Under Repair / Lost or Damaged / For Maintenance (the status covers the whole item).
const unitsIf = (item, status) => (item?.status === status ? Number(item.quantity) || 0 : 0);
export const underRepairCountOf = (item) => unitsIf(item, 'under_repair');
export const damagedCountOf = (item) => unitsIf(item, 'damaged');
export const maintenanceCountOf = (item) => unitsIf(item, 'maintenance');

// ---------------------------------------------------------------------------
// Equipment list: Export Excel + Print (inventory monitoring)
// ---------------------------------------------------------------------------
const STOCK_TEXT = { ok: 'OK', low: 'Low stock', out: 'Out of stock' };

/**
 * One report sheet of the equipment list exactly as filtered on the page.
 * items: equipment rows (with laboratories), stock: live stock from useCurrentEquipmentStock.
 * opts.labLabel / opts.search describe the filter used (shown at the top).
 */
const equipmentListSheet = (items, stock, { labLabel = 'All Laboratories', search = '' } = {}) => {
  const rows = items.map((e) => {
    const available = availableNowOf(e, stock);
    const level = stockLevelOf(e, stock);
    return {
      name: e.name || '',
      category: e.category || '',
      brand: e.brand || '',
      model: e.model || '',
      lab: e.laboratories ? `${e.laboratories.lab_code} - ${e.laboratories.lab_name}` : '',
      total: Number(e.quantity) || 0,
      available: available ?? (Number(e.quantity) || 0),
      inUse: inUseNowOf(e, stock),
      underRepair: underRepairCountOf(e),
      damaged: damagedCountOf(e),
      maintenance: maintenanceCountOf(e),
      minQty: lowStockLevelOf(e),
      stock: isOutOfService(e) ? '—' : STOCK_TEXT[level],
      status: equipmentStatusLabel(e.status || 'available'),
      weekend: e.allow_non_official_hours ? 'Yes' : 'No',
    };
  });
  const sum = (key) => rows.reduce((n, r) => n + (Number(r[key]) || 0), 0);
  const countIf = (fn) => items.filter(fn).length;
  return {
    name: 'Equipment List',
    title: 'Equipment Inventory List',
    info: [
      ['Laboratory', labLabel],
      ...(search ? [['Search', search]] : []),
      ['Stock as of', `${generatedOnText()} (PH Time)`],
      ['Equipment Items', rows.length],
    ],
    summaryTitle: 'Inventory Summary',
    summary: [
      { label: 'Total Units', value: sum('total'), bold: true },
      { label: 'Available Now', value: sum('available') },
      { label: 'Borrowed / In Use', value: sum('inUse') },
      { label: 'Under Repair', value: sum('underRepair') },
      { label: 'Lost or Damaged', value: sum('damaged') },
      { label: 'For Maintenance', value: sum('maintenance') },
      { label: 'Items with Low Stock', value: countIf((e) => stockLevelOf(e, stock) === 'low') },
      { label: 'Items Out of Stock', value: countIf((e) => stockLevelOf(e, stock) === 'out') },
    ],
    columns: [
      { header: 'Equipment', key: 'name', width: 28 },
      { header: 'Category', key: 'category', width: 20 },
      { header: 'Brand', key: 'brand', width: 16 },
      { header: 'Model', key: 'model', width: 16 },
      { header: 'Laboratory', key: 'lab', width: 32 },
      { header: 'Total Qty', key: 'total', width: 10 },
      { header: 'Available Now', key: 'available', width: 12 },
      { header: 'In Use', key: 'inUse', width: 9 },
      { header: 'Under Repair', key: 'underRepair', width: 11 },
      { header: 'Lost / Damaged', key: 'damaged', width: 12 },
      { header: 'For Maintenance', key: 'maintenance', width: 13 },
      { header: 'Min. Qty', key: 'minQty', width: 9 },
      { header: 'Stock Alert', key: 'stock', width: 13 },
      { header: 'Status', key: 'status', width: 18 },
      { header: 'Fri–Sun', key: 'weekend', width: 9 },
    ],
    rows,
    emptyText: 'No equipment found.',
  };
};

const todayFileStamp = () =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

/** Downloads the equipment list (as filtered) as a print-ready Excel file. */
export const downloadEquipmentListExcel = async (items, stock, opts) => {
  await downloadExcelReport({
    fileName: `equipment-list_${todayFileStamp()}.xlsx`,
    sheets: [equipmentListSheet(items, stock, opts)],
  });
};

/** Opens the print dialog with the same equipment list. */
export const printEquipmentList = (items, stock, opts) => {
  printReport({ title: 'Equipment Inventory List', sheets: [equipmentListSheet(items, stock, opts)] });
};

// ---------------------------------------------------------------------------
// Same equipment in the same laboratory: add to quantity instead of a new row
// ---------------------------------------------------------------------------
export const EQUIPMENT_SELECT = '*, laboratories(lab_name, lab_code, floor)';

const withoutCategory = (payload) => {
  const { category: _skip, ...rest } = payload;
  return rest;
};

// Re-reads the equipment of the same laboratory from the database so the
// match is right even when the list on screen is out of date.
const findExistingInDatabase = async (payload, excludeId) => {
  let query = supabase.from('equipment').select(EQUIPMENT_SELECT);
  query = payload.laboratory_id == null
    ? query.is('laboratory_id', null)
    : query.eq('laboratory_id', payload.laboratory_id);
  const { data, error } = await query;
  if (error) return { error };
  const bulk = (data || []).filter((row) => !row.is_serialized);
  return { match: findDuplicateEquipment(bulk, payload, excludeId) };
};

// Inserts several rows at once (category fallback as in the other writes).
const insertRows = async (rows) => {
  let { data, error } = await supabase.from('equipment').insert(rows).select(EQUIPMENT_SELECT);
  if (error && /category/i.test(error.message || '')) {
    ({ data, error } = await supabase.from('equipment').insert(rows.map(withoutCategory)).select(EQUIPMENT_SELECT));
  }
  return { data: data || [], error };
};

const directUpdate = async (id, payload) => {
  let { data, error } = await supabase.from('equipment').update(payload).eq('id', id).select(EQUIPMENT_SELECT).single();
  if (error && /category/i.test(error.message || '')) {
    ({ data, error } = await supabase.from('equipment').update(withoutCategory(payload)).eq('id', id).select(EQUIPMENT_SELECT).single());
  }
  return { data, error, merged: false };
};

// A bulk row becomes separate units: this row is unit 1, and the other units are new rows.
const convertToUnits = async (target, payload, serials = []) => {
  const n = Math.max(1, Number(payload.quantity) || 1);
  const isAvailable = target.status === 'available';
  const avail = Number(target.available_quantity ?? target.quantity) || 0;
  const first = await directUpdate(target.id, { ...payload, quantity: 1, is_serialized: true, serial_number: serials[0] || payload.serial_number || null, available_quantity: isAvailable && avail >= 1 ? 1 : 0 });
  if (first.error) return { error: first.error };

  const base = { ...target, ...payload };
  delete base.id;
  delete base.created_at;
  delete base.updated_at;
  delete base.laboratories;
  delete base.equipment_number;
  delete base.serial_number;
  const copies = Array.from({ length: n - 1 }, (_, i) => ({
    ...base,
    quantity: 1,
    is_serialized: true,
    serial_number: serials[i + 1] || null,
    status: target.status,
    available_quantity: isAvailable && i + 1 < avail ? 1 : 0,
  }));
  if (!copies.length) return { data: first.data, extraRows: [], merged: false, converted: true };
  const { data: extra, error } = await insertRows(copies);
  if (error) return { error };
  return { data: first.data, extraRows: extra, merged: false, converted: true };
};

const addToQuantity = async (existing, qty) => {
  const quantity = (Number(existing.quantity) || 0) + qty;
  const available = (Number(existing.available_quantity ?? existing.quantity) || 0) + qty;
  return supabase
    .from('equipment')
    .update({ quantity, available_quantity: available })
    .eq('id', existing.id)
    .select(EQUIPMENT_SELECT)
    .single();
};

/**
 * Adds new equipment. If the same equipment (same name, brand, model and
 * laboratory) already exists, its quantity is increased instead of creating
 * a second row.
 * Returns { data, error, merged, addedQuantity }.
 */
export const addEquipmentOrMerge = async (rawPayload) => {
  // `serials` lists the serial numbers entered for machine units; it is not a table column.
  const { serials = [], ...payload } = rawPayload;
  const qty = Math.max(1, Number(payload.quantity) || 1);

  if (payload.is_serialized) {
    // Each unit gets its own row and equipment number; nothing is merged.
    const units = Array.from({ length: qty }, (_, i) => ({ ...payload, quantity: 1, status: 'available', available_quantity: 1, serial_number: serials[i] || null }));
    const { data, error } = await insertRows(units);
    if (error) return { error };
    return { data: data[0], extraRows: data.slice(1), merged: false, addedQuantity: qty };
  }

  const tryMerge = async () => {
    const { match, error } = await findExistingInDatabase(payload);
    if (error) return { error };
    if (!match) return null;
    const { data, error: updateError } = await addToQuantity(match, qty);
    return { data, error: updateError, merged: true, addedQuantity: qty };
  };

  const merged = await tryMerge();
  if (merged) return merged;

  const row = { ...payload, quantity: qty, status: 'available', available_quantity: qty };
  let { data, error } = await supabase.from('equipment').insert(row).select(EQUIPMENT_SELECT).single();
  if (error && /category/i.test(error.message || '')) {
    // The category column is not in the database yet: save everything else.
    ({ data, error } = await supabase.from('equipment').insert(withoutCategory(row)).select(EQUIPMENT_SELECT).single());
  }
  if (error?.message?.includes('DUPLICATE_EQUIPMENT')) {
    // Someone added the same item at the same time: add to that one instead.
    const retry = await tryMerge();
    if (retry) return retry;
  }
  return { data, error, merged: false, addedQuantity: qty };
};

/**
 * Saves an edit. If the edited equipment now has the same name, brand, model
 * and laboratory as another row, the two are merged into that other row:
 * the quantity is added to it, reservations are moved to it, and the edited
 * row is removed.
 * Returns { data, error, merged, mergedInto }.
 */
export const updateEquipmentOrMerge = async (target, rawPayload) => {
  const { serials = [], ...payload } = rawPayload;
  if (payload.serial_number == null) delete payload.serial_number;
  if (payload.is_serialized && !target.is_serialized) return convertToUnits(target, payload, serials);
  if (target.is_serialized) {
    return directUpdate(target.id, { ...payload, quantity: 1, is_serialized: true, serial_number: payload.serial_number ?? target.serial_number ?? null });
  }

  const { match, error: findError } = await findExistingInDatabase(payload, target.id);
  if (findError) return { error: findError };

  if (match) {
    const { data, error } = await supabase.rpc('merge_equipment', {
      p_source_id: target.id,
      p_target_id: match.id,
      p_add_quantity: Math.max(1, Number(payload.quantity) || 1),
    });
    if (error) {
      const missing = /merge_equipment/i.test(error.message || '') && /(find|exist|schema cache)/i.test(error.message || '');
      return {
        error: missing
          ? { message: 'The database is missing the merge_equipment function. Please run the latest Supabase migration (20261117000000_merge_duplicate_equipment.sql).' }
          : error,
      };
    }
    const mergedRow = Array.isArray(data) ? data[0] : data;
    // Get the row again so it comes with its laboratory details.
    const { data: fresh } = await supabase.from('equipment').select(EQUIPMENT_SELECT).eq('id', mergedRow?.id ?? match.id).single();
    return { data: fresh || { ...match, ...mergedRow }, merged: true, mergedInto: match };
  }

  let { data, error } = await supabase.from('equipment').update(payload).eq('id', target.id).select(EQUIPMENT_SELECT).single();
  if (error && /category/i.test(error.message || '')) {
    ({ data, error } = await supabase.from('equipment').update(withoutCategory(payload)).eq('id', target.id).select(EQUIPMENT_SELECT).single());
  }
  return { data, error, merged: false };
};

// Statuses that can cover only some of the units of one equipment row.
export const PARTIAL_STATUSES = ['under_repair', 'damaged', 'maintenance'];

/**
 * Changes the status of an equipment row.
 * - Whole row (no count, or the count covers every unit): the row's status changes.
 * - Some units only (count < quantity, row currently Available): those units are
 *   moved to a new row with the new status, and the original row's quantity and
 *   available count go down by the same number.
 * Returns { data, created, error }. `data` is the updated original row;
 * `created` is the new row when units were split off.
 */
// Statuses that take only some units of a row: borrowed, under repair, lost/damaged, maintenance.
const SPLIT_STATUSES = ['in_use', ...PARTIAL_STATUSES];

// True when some (not all) units of a bulk row can take a split status.
// Only rows whose units are available or borrowed are split.
export const canSplitStatus = (target, newStatus) =>
  !target.is_serialized &&
  (Number(target.quantity) || 0) > 1 &&
  ['available', 'in_use'].includes(target.status) &&
  SPLIT_STATUSES.includes(newStatus) &&
  newStatus !== target.status;

// Menu value for "give back the In Use units" (the row's status is still Available).
export const RETURN_FROM_USE = 'return_in_use';

// Status menu for one row: adds the "return In Use units" choice when some units are In Use.
export const statusOptionsFor = (item) => {
  const marked = Number(item?.in_use_quantity) || 0;
  if (item?.is_serialized || item?.status !== 'available' || marked <= 0) return EQUIPMENT_STATUSES;
  return [
    ...EQUIPMENT_STATUSES,
    { value: RETURN_FROM_USE, label: `Available (ibalik ${marked} In Use)` },
  ];
};

// True when changing the status asks how many units (In Use, or giving back In Use units).
export const needsCount = (target, newStatus) => {
  if (canSplitStatus(target, newStatus)) return true;
  if (target.is_serialized || target.status !== 'available') return false;
  if (newStatus === 'in_use') return true;
  return newStatus === 'available' && (Number(target.in_use_quantity) || 0) > 0;
};

export const changeEquipmentStatus = async (target, newStatus, count) => {
  const total = Number(target.quantity) || 0;
  const n = Math.floor(Number(count) || 0);
  const marked = Number(target.in_use_quantity) || 0;

  // In Use stays on the same row: quantity is unchanged, in_use_quantity and
  // available change by the number of units. Returning units is the reverse.
  if (!target.is_serialized && target.status === 'available') {
    if (newStatus === 'in_use' || (newStatus === 'available' && marked > 0)) {
      const delta = newStatus === 'in_use'
        ? (n > 0 ? n : 1)
        : -(n > 0 ? Math.min(n, marked) : marked);
      const { data, error } = await supabase
        .rpc('adjust_units_in_use', { p_id: target.id, p_delta: delta });
      if (error) return { error };
      return { data, created: null, error: null };
    }
  }

  const split = canSplitStatus(target, newStatus) && n > 0 && n < total;

  if (!split) {
    const { data, error } = await supabase
      .from('equipment')
      .update({ status: newStatus, available_quantity: newStatus === 'available' ? total : 0 })
      .eq('id', target.id)
      .select(EQUIPMENT_SELECT)
      .single();
    return { data, error };
  }

  // One database call does both steps (reduce the original row, insert the split row),
  // so a failure leaves nothing half-saved.
  const { data: newRowId, error: splitError } = await supabase
    .rpc('split_equipment_status', { p_id: target.id, p_count: n, p_status: newStatus });
  if (splitError) return { error: splitError };

  // Read both rows back with their laboratory, for the table.
  const { data, error } = await supabase
    .from('equipment').select(EQUIPMENT_SELECT).eq('id', target.id).single();
  if (error) return { error };
  const { data: created, error: createdError } = await supabase
    .from('equipment').select(EQUIPMENT_SELECT).eq('id', newRowId.id).single();
  if (createdError) return { error: createdError };
  return { data, created, error: null };
};

export const saveEquipmentStatusDistribution = async (target, counts, expectedTotal) => {
  const quantityOf = (item) => Math.max(0, Number(item.quantity) || 0);
  const requested = Object.fromEntries(
    ['in_use', 'under_repair', 'damaged', 'maintenance'].map((status) => [
      status,
      Math.max(0, Math.floor(Number(counts[status]) || 0)),
    ])
  );
  const assigned = Object.values(requested).reduce((sum, count) => sum + count, 0);

  if (target.is_serialized) {
    const total = quantityOf(target);
    if (expectedTotal != null && expectedTotal !== total) {
      return { error: { message: 'Equipment quantity changed. Refresh the list and try again.' } };
    }
    if (assigned > total) return { error: { message: `Status quantities cannot exceed the total quantity of ${total}.` } };
    const nextStatus = Object.entries(requested).find(([, count]) => count > 0)?.[0] || 'available';
    const { data, error } = await supabase
      .from('equipment')
      .update({ status: nextStatus, available_quantity: nextStatus === 'available' ? total : 0 })
      .eq('id', target.id)
      .select(EQUIPMENT_SELECT)
      .single();
    return { data: data ? [data] : [], error };
  }

  let query = supabase.from('equipment').select(EQUIPMENT_SELECT)
    .eq('name', target.name);
  query = target.brand == null ? query.is('brand', null) : query.eq('brand', target.brand);
  query = target.model == null ? query.is('model', null) : query.eq('model', target.model);
  query = target.laboratory_id == null ? query.is('laboratory_id', null) : query.eq('laboratory_id', target.laboratory_id);
  const { data: fetched, error: fetchError } = await query;
  if (fetchError) return { error: fetchError };

  let rows = (fetched || []).filter((row) => !row.is_serialized);
  if (!rows.length) return { error: { message: 'Equipment record not found. Refresh the list and try again.' } };
  const groupTotal = rows.reduce((sum, row) => sum + quantityOf(row), 0);
  if (expectedTotal != null && expectedTotal !== groupTotal) {
    return { error: { message: 'Equipment quantity changed. Refresh the list and try again.' } };
  }
  if (assigned > groupTotal) {
    return { error: { message: `Status quantities cannot exceed the total quantity of ${groupTotal}.` } };
  }

  for (const row of rows) {
    if (row.status === 'available') continue;
    const quantity = quantityOf(row);
    const { data, error } = await supabase
      .from('equipment')
      .update({ status: 'available', available_quantity: quantity })
      .eq('id', row.id)
      .select(EQUIPMENT_SELECT)
      .single();
    if (error) return { error };
    rows = rows.map((current) => current.id === row.id ? data : current);
  }

  for (const row of [...rows]) {
    const inUse = Math.max(0, Number(row.in_use_quantity) || 0);
    if (!inUse) continue;
    const { error } = await supabase.rpc('adjust_units_in_use', {
      p_id: row.id,
      p_delta: -inUse,
    });
    if (error) return { error };
    rows = rows.map((current) => current.id === row.id
      ? { ...current, in_use_quantity: 0, available_quantity: quantityOf(current) }
      : current);
  }

  for (const status of PARTIAL_STATUSES) {
    let remaining = requested[status];
    const sources = rows.filter((row) => row.status === 'available');
    for (const source of sources) {
      if (remaining <= 0) break;
      const sourceQuantity = quantityOf(source);
      if (!sourceQuantity) continue;
      const count = Math.min(remaining, sourceQuantity);
      const { data, created, error } = await changeEquipmentStatus(source, status, count);
      if (error) return { error };
      rows = rows.map((row) => row.id === source.id ? { ...row, ...data } : row);
      if (created) rows = [...rows, created];
      remaining -= count;
    }
    if (remaining > 0) {
      return { error: { message: `Could not assign all requested units to ${equipmentStatusLabel(status)}.` } };
    }
  }

  let inUseRemaining = requested.in_use;
  const availableRows = rows.filter((row) => row.status === 'available');
  for (const source of availableRows) {
    if (inUseRemaining <= 0) break;
    const sourceQuantity = quantityOf(source);
    if (!sourceQuantity) continue;
    const count = Math.min(inUseRemaining, sourceQuantity);
    const { data, error } = await changeEquipmentStatus(source, 'in_use', count);
    if (error) return { error };
    rows = rows.map((row) => row.id === source.id ? { ...row, ...data } : row);
    inUseRemaining -= count;
  }
  if (inUseRemaining > 0) {
    return { error: { message: 'Could not assign all requested units to Borrowed / In Use.' } };
  }

  return { data: rows, error: null };
};