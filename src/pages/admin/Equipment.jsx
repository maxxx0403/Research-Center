import { useState, useEffect } from 'react';
import { Plus, X, Pencil, Trash2, AlertTriangle, RefreshCw, CalendarCheck } from 'lucide-react';
import { supabase } from '@/integrations/supabase/client';
import { toast } from 'sonner';
import { NonOfficialBulk, saveNonOfficialHours } from '@/components/NonOfficialToggle';
import { notifyEquipmentRemoved } from '@/lib/notifications';
import RowActions from '@/components/RowActions';
import { useAuth } from '@/contexts/AuthContext';
import { logCatalogAction } from '@/lib/activityLog';
import CatalogPagination from '@/components/CatalogPagination';
import { catalogDuplicateErrorMessage, findDuplicateEquipment } from '@/lib/catalogValidation';
import { addEquipmentOrMerge, updateEquipmentOrMerge, downloadEquipmentListExcel, printEquipmentList, availableNowOf, stockLevelOf, inUseNowOf, damagedCountOf, maintenanceCountOf, underRepairCountOf, equipmentStatusLabel, equipmentStatusCountsOf, saveEquipmentStatusDistribution } from '@/lib/equipmentAvailability';
import EquipmentStatusDistributionDialog from '@/components/EquipmentStatusDistributionDialog';
import { useCurrentEquipmentStock } from '@/hooks/useEquipmentAvailability';
import { EquipmentStockAlert, EquipmentStockBadge } from '@/components/StatusBadge';
import { EQUIPMENT_CATEGORIES, categoryOf } from '@/lib/equipmentCategories';
import { FilterToolbar, ExportPrintButtons, ToolbarSearch, toolbarSelectCls } from '@/components/MonthFilter';

const ACTIVE_STATUSES = ['pending', 'reserved', 'in_use'];
const EQUIPMENT_PER_PAGE = 20;

const EMPTY_EQ = { name: '', category: '', brand: '', model: '', laboratory_id: '', quantity: '1', min_quantity: '', is_serialized: false, serials: '' };
const inputCls = "w-full px-3 py-2.5 border border-border rounded-lg text-sm bg-card text-foreground focus:outline-none focus:border-primary";

const AdminEquipment = () => {
  const { user } = useAuth();
  const [equipment, setEquipment] = useState([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [selectedLab, setSelectedLab] = useState(0);
  const [page, setPage] = useState(1);
  const [labs, setLabs] = useState([]);
  const [showModal, setShowModal] = useState(false);
  const [editTarget, setEditTarget] = useState(null);
  const [form, setForm] = useState(EMPTY_EQ);
  const [saving, setSaving] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState(null);
  const [statusChange, setStatusChange] = useState(null);
  const [statusBusy, setStatusBusy] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [affected, setAffected] = useState({ loading: false, standalone: [], attached: [] });

  useEffect(() => {
    if (!deleteTarget) { setAffected({ loading: false, standalone: [], attached: [] }); return; }
    let cancelled = false;
    setAffected({ loading: true, standalone: [], attached: [] });
    (async () => {
      const [{ data: standalone }, { data: attached }] = await Promise.all([
        supabase.from('equipment_reservations').select('id, user_id, status').eq('equipment_id', deleteTarget.id).in('status', ACTIVE_STATUSES),
        supabase.from('reservation_equipment').select('id, reservations!inner(id, user_id, status)').eq('equipment_id', deleteTarget.id).in('reservations.status', ACTIVE_STATUSES),
      ]);
      if (!cancelled) {
        setAffected({ loading: false, standalone: standalone || [], attached: attached || [] });
      }
    })();
    return () => { cancelled = true; };
  }, [deleteTarget]);

  const affectedCount = affected.standalone.length + affected.attached.length;
  const { stock } = useCurrentEquipmentStock(equipment.map((e) => e.id));

  useEffect(() => {
    const fetch = async () => {
      const [{ data: eqData }, { data: labData }] = await Promise.all([
        supabase.from('equipment').select('*, laboratories(lab_name, lab_code, floor)').order('name'),
        supabase.from('laboratories').select('id, lab_name, lab_code, floor').order('lab_code'),
      ]);
      setEquipment(eqData || []);
      setLabs(labData || []);
      setLoading(false);
    };
    fetch();
  }, []);

  const filtered = equipment.filter((e) => {
    const matchesSearch = !search || e.name.toLowerCase().includes(search.toLowerCase()) || (e.brand || '').toLowerCase().includes(search.toLowerCase());
    const matchesLab = !selectedLab || e.laboratories && labs.find((l) => l.id === selectedLab)?.lab_code === e.laboratories.lab_code;
    return matchesSearch && matchesLab;
  });
  // Export Excel / Print: the list exactly as filtered on the page (all pages)
  const [exporting, setExporting] = useState(false);
  const selectedLabRow = labs.find((l) => l.id === selectedLab);
  const listOpts = { labLabel: selectedLabRow ? `${selectedLabRow.lab_code} - ${selectedLabRow.lab_name}` : 'All Laboratories', search: search.trim() };
  const exportList = async () => {
    setExporting(true);
    try { await downloadEquipmentListExcel(filtered, stock, listOpts); }
    catch (err) { console.error('Export failed:', err); toast.error('Could not export the equipment list. Please try again.'); }
    finally { setExporting(false); }
  };

  const pageCount = Math.max(1, Math.ceil(filtered.length / EQUIPMENT_PER_PAGE));
  const currentPage = Math.min(page, pageCount);
  const paginatedEquipment = filtered.slice(
    (currentPage - 1) * EQUIPMENT_PER_PAGE,
    currentPage * EQUIPMENT_PER_PAGE
  );

  const handleChange = (e) => setForm((f) => ({ ...f, [e.target.name]: e.target.value }));

  const openAdd = () => { setEditTarget(null); setForm(EMPTY_EQ); setShowModal(true); };

  const openEdit = (eq) => {
    setEditTarget(eq);
    setForm({
      name: eq.name,
      category: eq.category || '',
      brand: eq.brand || '',
      model: eq.model || '',
      laboratory_id: eq.laboratory_id ? String(eq.laboratory_id) : '',
      quantity: String(eq.quantity),
      is_serialized: !!eq.is_serialized,
      serials: eq.serial_number || '',
      min_quantity: eq.min_quantity == null ? '' : String(eq.min_quantity),
    });
    setShowModal(true);
  };

  const handleSave = async (ev) => {
    ev.preventDefault();
    if (!form.name.trim()) { toast.error('Equipment name is required.'); return; }
    setSaving(true);
    // Machines: one serial number per line, and each line is one unit (no quantity).
    const serialLines = form.is_serialized ? form.serials.split('\n').map((x) => x.trim()).filter(Boolean) : [];
    if (form.is_serialized && new Set(serialLines).size !== serialLines.length) { toast.error('May parehong serial number na nakalista nang dalawang beses.'); return; }
    if (editTarget?.is_serialized && serialLines.length > 1) { toast.error('Isang serial number lang ang pwede sa isang unit. Magdagdag ng bagong unit para sa iba.'); return; }
    // Units of a machine: the number entered, or one per serial line when more serials are listed. Blank serials are generated.
    const unitCount = Math.max(Number(form.quantity) || 1, serialLines.length);
    const qty = form.is_serialized ? (editTarget?.is_serialized ? 1 : unitCount) : Math.max(1, Number(form.quantity) || 1);
    const payload = {
      name: form.name.trim(),
      category: form.category.trim() || null,
      brand: form.brand.trim() || null,
      model: form.model.trim() || null,
      laboratory_id: form.laboratory_id ? Number(form.laboratory_id) : null,
      quantity: qty,
      // Warning level for low stock (empty = default: warn at 1 left)
      min_quantity: form.min_quantity === '' ? null : Math.max(0, Number(form.min_quantity) || 0),
      is_serialized: !!form.is_serialized,
      serial_number: serialLines[0] || null,
      serials: serialLines,
    };

    if (editTarget) {
      const { counts } = equipmentStatusCountsOf([editTarget]);
      const assigned = counts.in_use + counts.under_repair + counts.damaged + counts.maintenance;
      if (qty < assigned) {
        setSaving(false);
        toast.error(`Quantity cannot be less than the ${assigned} units already assigned to other statuses.`);
        return;
      }
      if (!editTarget.is_serialized && form.is_serialized && assigned > 0) {
        setSaving(false);
        toast.error('Return all units to Available before converting this equipment to serialized units.');
        return;
      }
    }

    if (editTarget) {
      const { data, error, merged, mergedInto, extraRows } = await updateEquipmentOrMerge(editTarget, payload);
      setSaving(false);
      if (error) { toast.error(catalogDuplicateErrorMessage(error, 'update')); return; }
      if (merged) {
        // The edited row was folded into the matching one.
        setEquipment((prev) => prev.filter((e) => e.id !== editTarget.id).map((e) => e.id === data.id ? data : e));
        logCatalogAction({
          userId: user?.id,
          type: 'equipment',
          verb: 'Updated',
          item: data,
          laboratoryIds: [editTarget.laboratory_id, data.laboratory_id],
          detail: `Merged duplicate entry; Quantity: ${mergedInto.quantity} → ${data.quantity}`,
        });
        toast.success(`${data.name} already exists in this laboratory — merged. Quantity is now ${data.quantity}.`);
      } else {
        setEquipment((prev) => [...prev.map((e) => e.id === editTarget.id ? data : e), ...(extraRows || [])]);
        logCatalogAction({
          userId: user?.id,
          type: 'equipment',
          verb: 'Updated',
          item: data,
          laboratoryIds: [editTarget.laboratory_id, data.laboratory_id],
        });
        toast.success(`${data.name} updated successfully!`);
      }
    } else {
      const { data, error, merged, addedQuantity, extraRows } = await addEquipmentOrMerge(payload);
      setSaving(false);
      if (error) { toast.error(catalogDuplicateErrorMessage(error, 'add')); return; }
      if (merged) {
        setEquipment((prev) => prev.some((e) => e.id === data.id) ? prev.map((e) => e.id === data.id ? data : e) : [...prev, data]);
        logCatalogAction({
          userId: user?.id,
          type: 'equipment',
          verb: 'Updated',
          item: data,
          laboratoryIds: [data.laboratory_id],
          detail: `Added ${addedQuantity} unit${addedQuantity === 1 ? '' : 's'}; Quantity: ${data.quantity - addedQuantity} → ${data.quantity}`,
        });
        toast.success(`${data.name} already exists in this laboratory — added ${addedQuantity} to its quantity (now ${data.quantity}).`);
      } else {
        setEquipment((prev) => [...prev, data, ...(extraRows || [])]);
        logCatalogAction({ userId: user?.id, type: 'equipment', verb: 'Added', item: data, laboratoryIds: [data.laboratory_id] });
        toast.success(`${data.name} added successfully!`);
      }
    }

    setForm(EMPTY_EQ); setShowModal(false); setEditTarget(null);
    setPage(1);
  };

  const reloadEquipment = async () => {
    const { data, error } = await supabase
      .from('equipment')
      .select('*, laboratories(lab_name, lab_code, floor)')
      .order('name');
    if (error) {
      toast.error(`Could not refresh equipment: ${error.message}`);
      return;
    }
    setEquipment(data || []);
  };

  const applyStatusDistribution = async (item, total, counts) => {
    setStatusBusy(true);
    let data;
    let error;
    try {
      ({ data, error } = await saveEquipmentStatusDistribution(item, counts, total));
    } catch (err) {
      error = err;
    }
    setStatusBusy(false);
    if (error) {
      toast.error(error.message || 'Failed to update status');
      await reloadEquipment();
      return false;
    }
    setEquipment((prev) => prev.map((eq) => eq.id === item.id ? (data?.[0] || eq) : eq));
    const finalCounts = { ...counts, available: total - Object.values(counts).reduce((sum, count) => sum + count, 0) };
    const detail = Object.entries(finalCounts)
      .map(([status, count]) => `${equipmentStatusLabel(status)}: ${count}`)
      .join(', ');
    logCatalogAction({ userId: user?.id, type: 'equipment', verb: 'Updated', item, laboratoryIds: [item.laboratory_id], detail: `Status quantities: ${detail}` });
    toast.success(`${item.name} status quantities updated.`);
    return true;
  };
  const requestStatusChange = (item) => {
    const initial = equipmentStatusCountsOf([item]);
    setStatusChange({ item, ...initial });
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    const equipmentName = deleteTarget.name;
    // Capture who's affected before the row (and its FK-linked reservation
    // rows) are gone, so we can still notify them afterward.
    const standaloneToNotify = affected.standalone;
    const attachedToNotify = affected.attached;

    const { error } = await supabase.from('equipment').delete().eq('id', deleteTarget.id);
    setDeleting(false);
    if (error) { toast.error('Failed to delete: ' + error.message); return; }
    setEquipment((prev) => prev.filter((e) => e.id !== deleteTarget.id));
    logCatalogAction({
      userId: user?.id,
      type: 'equipment',
      verb: 'Deleted',
      item: deleteTarget,
      laboratoryIds: [deleteTarget.laboratory_id],
    });

    await Promise.all([
      ...standaloneToNotify.map((r) =>
        notifyEquipmentRemoved({ userId: r.user_id, equipmentName, reservationType: 'equipment', reservationId: r.id })
      ),
      ...attachedToNotify.map((re) =>
        notifyEquipmentRemoved({ userId: re.reservations.user_id, equipmentName, reservationType: 'lab', reservationId: re.reservations.id })
      ),
    ]);

    const notifiedCount = standaloneToNotify.length + attachedToNotify.length;
    toast.success(notifiedCount > 0
      ? `${equipmentName} deleted. Notified ${notifiedCount} user${notifiedCount > 1 ? 's' : ''} with active reservations.`
      : `${equipmentName} deleted.`);
    setDeleteTarget(null);
  };

  // Live check while the form is open: same name, brand, model and laboratory
  // as an existing item means the quantity will be added to that item.
  const duplicateMatch = showModal && !form.is_serialized && form.name.trim()
    ? findDuplicateEquipment(equipment, { ...form, laboratory_id: form.laboratory_id || null }, editTarget?.id)
    : null;
  const enteredQty = Math.max(1, Number(form.quantity) || 1);

  // Friday - Sunday bookings ON/OFF
  const toggleNonOfficial = async (item, value) => {
    const error = await saveNonOfficialHours('equipment', [item.id], value);
    if (error) { toast.error('Failed to update: ' + error.message); return; }
    setEquipment((prev) => prev.map((e) => (e.id === item.id ? { ...e, allow_non_official_hours: value } : e)));
    toast.success(`${item.name}: Friday–Sunday bookings ${value ? 'ON' : 'OFF'}.`);
  };

  const setAllNonOfficial = async (value) => {
    const ids = filtered.map((e) => e.id);
    if (!ids.length) return;
    const error = await saveNonOfficialHours('equipment', ids, value);
    if (error) { toast.error('Failed to update: ' + error.message); return; }
    setEquipment((prev) => prev.map((e) => (ids.includes(e.id) ? { ...e, allow_non_official_hours: value } : e)));
    toast.success(`Friday–Sunday bookings turned ${value ? 'ON' : 'OFF'} for ${ids.length} equipment item${ids.length === 1 ? '' : 's'}.`);
  };

  return (
    <div className="space-y-5">
      <FilterToolbar
        filters={
          <>
            <ToolbarSearch
              value={search}
              onChange={(v) => { setSearch(v); setPage(1); }}
              placeholder="Equipment name or brand…"
              className="w-full sm:w-64"
            />
            <select
              aria-label="Laboratory"
              value={selectedLab}
              onChange={(e) => { setSelectedLab(Number(e.target.value)); setPage(1); }}
              className={`${toolbarSelectCls} w-full sm:w-auto sm:max-w-[280px]`}
            >
              <option value={0}>All Laboratories</option>
              {labs.map((l) => <option key={l.id} value={l.id}>{l.lab_code} - {l.lab_name}</option>)}
            </select>
          </>
        }
        actions={
          <>
            <NonOfficialBulk count={filtered.length} disabled={filtered.length === 0} onAll={setAllNonOfficial} />
            <ExportPrintButtons
              onExport={exportList}
              onPrint={() => printEquipmentList(filtered, stock, listOpts)}
              exporting={exporting}
              disabled={loading || filtered.length === 0}
            />
            <button onClick={openAdd} className="h-10 gradient-primary text-primary-foreground px-4 rounded-lg font-semibold text-sm border-none cursor-pointer hover:shadow-lg transition-all inline-flex items-center gap-2 whitespace-nowrap">
              <Plus className="w-4 h-4" /> Add Equipment
            </button>
          </>
        }
      />

      <EquipmentStockAlert items={filtered} stock={stock} />

      <div className="bg-card rounded-xl shadow-card overflow-hidden">
        <div className="px-6 py-4 border-b border-border">
          <h2 className="font-heading text-sm font-bold">Equipment Inventory <span className="bg-muted text-muted-foreground px-2 py-0.5 rounded-full text-xs ml-2">{filtered.length}</span></h2>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-sm border-collapse">
            <thead>
              <tr className="bg-muted/50 border-b-2 border-border">
                <th className="px-4 py-3 text-left text-xs font-bold text-muted-foreground uppercase tracking-wider">Serial No.</th>
                <th className="px-4 py-3 text-left text-xs font-bold text-muted-foreground uppercase tracking-wider">Equipment</th>
                <th className="px-4 py-3 text-left text-xs font-bold text-muted-foreground uppercase tracking-wider">Brand</th>
                <th className="px-4 py-3 text-left text-xs font-bold text-muted-foreground uppercase tracking-wider">Model</th>
                <th className="px-4 py-3 text-left text-xs font-bold text-muted-foreground uppercase tracking-wider">Laboratory</th>
                <th className="px-4 py-3 text-left text-xs font-bold text-muted-foreground uppercase tracking-wider">Qty Available</th>
                <th className="px-4 py-3 text-left text-xs font-bold text-muted-foreground uppercase tracking-wider">In Use</th>
                <th className="px-4 py-3 text-left text-xs font-bold text-muted-foreground uppercase tracking-wider">Under Repair</th>
                <th className="px-4 py-3 text-left text-xs font-bold text-muted-foreground uppercase tracking-wider">Lost / Damaged</th>
                <th className="px-4 py-3 text-left text-xs font-bold text-muted-foreground uppercase tracking-wider">For Maintenance</th>
                <th className="px-4 py-3 text-left text-xs font-bold text-muted-foreground uppercase tracking-wider">Actions</th>
              </tr>
            </thead>
            <tbody>
              {loading ?
                <tr><td colSpan={11} className="text-center py-12 text-muted-foreground">Loading…</td></tr> :
                filtered.length ? paginatedEquipment.map((e) =>
                  <tr key={e.id} className="border-b border-muted hover:bg-muted/30">
                    <td className="px-4 py-3 text-xs font-mono text-muted-foreground">{e.serial_number || '—'}</td>
                    <td className="px-4 py-3">
                      <div className="font-semibold">{e.name}</div>
                      <div className="text-[11px] text-muted-foreground mt-0.5">{categoryOf(e)}</div>
                    </td>
                    <td className="px-4 py-3 text-muted-foreground">{e.brand || '—'}</td>
                    <td className="px-4 py-3 text-muted-foreground text-xs">{e.model || '—'}</td>
                    <td className="px-4 py-3">
                      <code className="text-xs bg-muted px-1.5 py-0.5 rounded">{e.laboratories?.lab_code || '—'}</code>
                      <div className="text-xs text-muted-foreground mt-0.5">{e.laboratories?.lab_name}</div>
                    </td>
                    <td className="px-4 py-3 text-sm">
                      <div className="font-semibold whitespace-nowrap">{availableNowOf(e, stock) ?? e.quantity} / {e.quantity}</div>
                      {stockLevelOf(e, stock) !== 'ok' && <div className="mt-1"><EquipmentStockBadge item={e} stock={stock} /></div>}
                    </td>
                    <td className="px-4 py-3">{inUseNowOf(e, stock) > 0 ? <span className="font-semibold text-warning">{inUseNowOf(e, stock)}</span> : <span className="text-muted-foreground">0</span>}</td>
                    <td className="px-4 py-3">{underRepairCountOf(e) > 0 ? <span className="font-semibold text-warning">{underRepairCountOf(e)}</span> : <span className="text-muted-foreground">0</span>}</td>
                    <td className="px-4 py-3">{damagedCountOf(e) > 0 ? <span className="font-semibold text-destructive">{damagedCountOf(e)}</span> : <span className="text-muted-foreground">0</span>}</td>
                    <td className="px-4 py-3">{maintenanceCountOf(e) > 0 ? <span className="font-semibold text-foreground">{maintenanceCountOf(e)}</span> : <span className="text-muted-foreground">0</span>}</td>
                    <td className="px-4 py-3">
                      <RowActions
                        items={[
                          { label: 'Edit', icon: Pencil, onClick: () => openEdit(e) },
                          {
                            label: 'Fri–Sun bookings',
                            icon: CalendarCheck,
                            value: e.allow_non_official_hours ? 'on' : 'off',
                            options: [{ value: 'on', label: 'ON' }, { value: 'off', label: 'OFF' }],
                            onChange: (v) => toggleNonOfficial(e, v === 'on'),
                          },
                          {
                            label: 'Change status',
                            icon: RefreshCw,
                            onClick: () => requestStatusChange(e),
                          },
                          { separator: true },
                          { label: 'Delete', icon: Trash2, destructive: true, onClick: () => setDeleteTarget(e) },
                        ]}
                      />
                    </td>
                  </tr>
                ) :
                <tr><td colSpan={11} className="text-center py-12 text-muted-foreground">No equipment found</td></tr>
              }
            </tbody>
          </table>
        </div>
        <CatalogPagination
          page={currentPage}
          pageCount={pageCount}
          itemCount={filtered.length}
          pageSize={EQUIPMENT_PER_PAGE}
          itemLabel="equipment items"
          onPageChange={setPage}
        />
      </div>

      {/* Add / Edit Modal */}
      {showModal && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <div className="bg-card rounded-xl shadow-lg w-full max-w-lg max-h-[90vh] overflow-y-auto">
            <div className="px-6 py-4 border-b border-border flex justify-between items-center">
              <h3 className="font-heading text-base font-bold">{editTarget ? 'Edit Equipment' : 'Add New Equipment'}</h3>
              <button onClick={() => { setShowModal(false); setEditTarget(null); }} className="bg-transparent border-none cursor-pointer text-muted-foreground hover:text-foreground"><X className="w-5 h-5" /></button>
            </div>
            <form onSubmit={handleSave} className="p-6 space-y-4">
              <div>
                <label className="block text-xs font-semibold text-foreground mb-1">Equipment Name <span className="text-destructive">*</span></label>
                <input name="name" value={form.name} onChange={handleChange} placeholder="e.g. Digital Microscope" className={inputCls} required />
              </div>
              <div>
                <label className="block text-xs font-semibold text-foreground mb-1">Category</label>
                <select name="category" value={form.category} onChange={handleChange} className={inputCls}>
                  <option value="">Automatic (based on the equipment name)</option>
                  {[...new Set([...(form.category && !EQUIPMENT_CATEGORIES.includes(form.category) ? [form.category] : []), ...EQUIPMENT_CATEGORIES])].map((c) => <option key={c} value={c}>{c}</option>)}
                </select>
                <p className="text-[11px] text-muted-foreground mt-1">Researchers use the category to find this equipment faster when reserving.</p>
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-semibold text-foreground mb-1">Brand</label>
                  <input name="brand" value={form.brand} onChange={handleChange} placeholder="e.g. Olympus" className={inputCls} />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-foreground mb-1">Model</label>
                  <input name="model" value={form.model} onChange={handleChange} placeholder="e.g. CX23" className={inputCls} />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-semibold text-foreground mb-1">Laboratory</label>
                  <select name="laboratory_id" value={form.laboratory_id} onChange={handleChange} className={inputCls}>
                    <option value="">None / Unassigned</option>
                    {labs.map((l) => <option key={l.id} value={l.id}>{l.lab_code} – {l.lab_name}</option>)}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-semibold text-foreground mb-1">{form.is_serialized ? 'Units & serial numbers' : 'Quantity'}</label>
                  {form.is_serialized ? (
                    <>
                      {!editTarget?.is_serialized && (
                        <input name="quantity" type="number" min="1" value={form.quantity} onChange={handleChange} placeholder="Number of units" className={inputCls + ' mb-2'} />
                      )}
                      <textarea name="serials" rows={4} value={form.serials} onChange={handleChange} placeholder={'Optional: isa bawat linya\nBlank = auto (hal. BIO 0113)'} className={inputCls} />
                      <p className="text-[0.7rem] text-muted-foreground mt-1">Walang nilagay na serial? Awtomatiko itong bibigyan ng serial base sa lab (hal. BIO 0113).</p>
                    </>
                  ) : (
                    <input name="quantity" type="number" min="1" value={form.quantity} onChange={handleChange} className={inputCls} />
                  )}
                </div>
                <div>
                  <label className="block text-xs font-semibold text-foreground mb-1">Minimum Quantity <span className="font-normal text-muted-foreground">(low-stock warning)</span></label>
                  <input name="min_quantity" type="number" min="0" value={form.min_quantity} onChange={handleChange} placeholder="Default: 1" className={inputCls} />
                  <p className="text-[0.7rem] text-muted-foreground mt-1">Admins and staff are notified when the units available drop to this number.</p>
                </div>
              </div>
              <div className="mt-3">
                <label className="flex items-start gap-2 text-xs font-semibold text-foreground cursor-pointer">
                  <input type="checkbox" checked={!!form.is_serialized} onChange={(ev) => setForm((f) => ({ ...f, is_serialized: ev.target.checked }))} className="mt-0.5" />
                  <span>
                    Machine: isa-isang unit (may sariling ID, hal. aircon)
                  </span>
                </label>
              </div>
              {duplicateMatch && (
                <div className="bg-primary/10 border border-primary/25 rounded-lg p-3 text-xs text-foreground">
                  <strong>{duplicateMatch.name}</strong> with the same brand and model already exists in this laboratory (Qty {duplicateMatch.quantity}).
                  {editTarget
                    ? <> Saving will merge this entry into it — the quantity will become <strong>{(Number(duplicateMatch.quantity) || 0) + enteredQty}</strong>.</>
                    : <> Saving will add {enteredQty} to it — the quantity will become <strong>{(Number(duplicateMatch.quantity) || 0) + enteredQty}</strong>.</>}
                </div>
              )}
              <div className="flex gap-3 justify-end pt-2">
                <button type="button" onClick={() => { setShowModal(false); setEditTarget(null); }} className="px-4 py-2 rounded-lg border border-border hover:bg-muted text-sm font-semibold cursor-pointer bg-transparent text-foreground">Cancel</button>
                <button type="submit" disabled={saving} className="gradient-primary text-primary-foreground px-5 py-2 rounded-lg text-sm font-semibold border-none cursor-pointer hover:-translate-y-0.5 transition-all disabled:opacity-50 disabled:cursor-not-allowed">
                  {saving ? (editTarget ? 'Saving…' : 'Adding…') : duplicateMatch ? (editTarget ? 'Merge & Save' : 'Add to Quantity') : (editTarget ? 'Save Changes' : 'Add Equipment')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {statusChange && (
        <EquipmentStatusDistributionDialog
          key={statusChange.item.id}
          item={statusChange.item}
          total={statusChange.total}
          initialCounts={statusChange.counts}
          busy={statusBusy}
          onClose={() => setStatusChange(null)}
          onConfirm={async (counts) => {
            const ok = await applyStatusDistribution(statusChange.item, statusChange.total, counts);
            if (ok) setStatusChange(null);
          }}
        />
      )}
      {/* Delete Confirmation Modal */}
      {deleteTarget && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <div className="bg-card rounded-xl shadow-lg w-full max-w-sm p-6">
            <h3 className="font-heading text-base font-bold mb-2">Delete Equipment</h3>
            <p className="text-sm text-muted-foreground mb-4">
              Are you sure you want to delete <strong className="text-foreground">{deleteTarget.name}</strong>? This action cannot be undone.
            </p>
            {affected.loading ? (
              <p className="text-xs text-muted-foreground mb-4">Checking for active reservations…</p>
            ) : affectedCount > 0 ? (
              <div className="bg-warning/10 border border-warning/25 text-warning-foreground rounded-lg p-3 mb-4 flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 flex-shrink-0 mt-0.5 text-warning" />
                <p className="text-xs text-foreground">
                  <strong>{affectedCount}</strong> user{affectedCount > 1 ? 's have' : ' has'} active reservation{affectedCount > 1 ? 's' : ''} using this equipment. They'll be notified once it's deleted.
                </p>
              </div>
            ) : null}
            <div className="flex gap-3 justify-end">
              <button onClick={() => setDeleteTarget(null)} className="px-4 py-2 rounded-lg border border-border hover:bg-muted text-sm font-semibold cursor-pointer bg-transparent text-foreground">Cancel</button>
              <button onClick={handleDelete} disabled={deleting || affected.loading} className="px-4 py-2 rounded-lg bg-destructive text-destructive-foreground text-sm font-semibold border-none cursor-pointer hover:opacity-90 transition-opacity disabled:opacity-50">
                {deleting ? 'Deleting…' : 'Delete'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default AdminEquipment;