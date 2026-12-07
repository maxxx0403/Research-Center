import { useEffect, useMemo, useState } from 'react';
import { supabase } from '@/integrations/supabase/client';
import { downloadExcelReport, excelFileName, printReport } from '@/lib/exportReservations';
import { equipmentStatusLabel } from '@/lib/equipmentAvailability';
import { ExportPrintButtons } from '@/components/MonthFilter';

// Equipment that needs buying, replacing or restocking, as of right now.
// Rules (current status only, the date filter does not apply):
//   Lost or Damaged      -> high priority, replace
//   Under Repair         -> medium priority, repair or replace
//   For Maintenance      -> low priority, check
//   Available, but ran out of stock at least once -> medium priority, add stock
const PRIORITY_ORDER = { high: 0, medium: 1, low: 2 };
const PRIORITY_TEXT = { high: 'High', medium: 'Medium', low: 'Low' };
const PRIORITY_CLS = {
  high: 'bg-destructive/10 text-destructive',
  medium: 'bg-warning/10 text-warning',
  low: 'bg-muted text-muted-foreground',
};
const STATUS_RULE = {
  damaged: { priority: 'high', action: 'Replace', reason: 'Lost or damaged' },
  under_repair: { priority: 'medium', action: 'Repair or replace', reason: 'Under repair' },
  maintenance: { priority: 'low', action: 'Check', reason: 'For maintenance' },
};
const labOf = (e) => [e?.laboratories?.lab_code, e?.laboratories?.lab_name].filter(Boolean).join(' - ');
const idOf = (e) => e.serial_number || e.equipment_number || '—';

export const ProcurementPlanReport = ({ roomIds = [] }) => {
  const roomKey = roomIds.join(',');
  const [equipment, setEquipment] = useState([]);
  const [alerts, setAlerts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [exporting, setExporting] = useState(false);

  useEffect(() => {
    let active = true;
    (async () => {
      setLoading(true);
      const [eqRes, alertRes] = await Promise.all([
        supabase.from('equipment')
          .select('id, name, brand, model, quantity, status, serial_number, equipment_number, laboratory_id, laboratories(lab_code, lab_name)')
          .order('name'),
        supabase.from('equipment_stock_alerts').select('equipment_id, level'),
      ]);
      if (!active) return;
      const rooms = roomKey ? new Set(roomKey.split(',').map(Number)) : null;
      const scoped = (eqRes.data || []).filter((e) => !rooms || rooms.has(e.laboratory_id));
      const ids = new Set(scoped.map((e) => e.id));
      setEquipment(scoped);
      setAlerts((alertRes.data || []).filter((a) => a.level === 'out' && ids.has(a.equipment_id)));
      setLoading(false);
    })();
    return () => { active = false; };
  }, [roomKey]);

  // How many times each equipment ran out of stock (all dates).
  const outCount = useMemo(() => {
    const map = new Map();
    alerts.forEach((a) => map.set(a.equipment_id, (map.get(a.equipment_id) || 0) + 1));
    return map;
  }, [alerts]);

  const plan = useMemo(() => {
    const rows = [];
    equipment.forEach((e) => {
      const rule = STATUS_RULE[e.status];
      const outs = outCount.get(e.id) || 0;
      if (rule) {
        rows.push({ e, ...rule, units: Number(e.quantity) || 0, outs });
      } else if (e.status === 'available' && outs > 0) {
        rows.push({ e, priority: 'medium', action: 'Add stock', reason: `Ran out of stock ${outs} time(s)`, units: Number(e.quantity) || 0, outs });
      }
    });
    return rows.sort((a, b) =>
      PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority] || String(a.e.name).localeCompare(String(b.e.name)));
  }, [equipment, outCount]);

  const unitsWhere = (status) => plan.filter((r) => r.e.status === status).reduce((s, r) => s + r.units, 0);
  const cards = [
    { label: 'Units to replace', value: unitsWhere('damaged'), cls: 'text-destructive' },
    { label: 'Units under repair', value: unitsWhere('under_repair'), cls: 'text-warning' },
    { label: 'Units for maintenance', value: unitsWhere('maintenance'), cls: 'text-foreground' },
    { label: 'Items often out of stock', value: plan.filter((r) => r.e.status === 'available').length, cls: 'text-warning' },
  ];

  const buildSheets = () => [
    {
      name: 'Procurement Plan',
      title: 'Procurement Planning',
      info: [['As Of', 'Current status'], ...(roomIds.length ? [['Rooms', 'Your assigned rooms only']] : [])],
      summaryTitle: 'Summary',
      summary: cards.map((c) => ({ label: c.label, value: c.value })),
      columns: [
        { header: 'Priority', key: 'priority' }, { header: 'Serial No. / ID', key: 'id' },
        { header: 'Equipment', key: 'name' }, { header: 'Brand / Model', key: 'bm' },
        { header: 'Laboratory', key: 'lab' }, { header: 'Units', key: 'qty' },
        { header: 'Current Status', key: 'status' }, { header: 'Reason', key: 'reason' },
        { header: 'Suggested Action', key: 'action' },
      ],
      rows: plan.map((r) => ({
        priority: PRIORITY_TEXT[r.priority], id: idOf(r.e), name: r.e.name,
        bm: [r.e.brand, r.e.model].filter(Boolean).join(' · '), lab: labOf(r.e), qty: r.units,
        status: equipmentStatusLabel(r.e.status), reason: r.reason, action: r.action,
      })),
      emptyText: 'No equipment needs to be replaced, repaired, or restocked right now.',
    },
  ];

  const exportExcel = async () => {
    setExporting(true);
    try { await downloadExcelReport({ fileName: excelFileName('procurement-plan', ''), sheets: buildSheets() }); }
    catch (err) { console.error('Export failed:', err); alert('Could not export the report. Please try again.'); }
    finally { setExporting(false); }
  };

  const th = 'px-4 py-2.5 text-left text-xs font-bold text-muted-foreground uppercase tracking-wider';

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        {cards.map((c) => (
          <div key={c.label} className="bg-card rounded-xl shadow-card p-4">
            <div className={`font-heading text-2xl font-bold ${c.cls}`}>{loading ? '…' : c.value}</div>
            <div className="text-[11px] text-muted-foreground">{c.label}</div>
          </div>
        ))}
      </div>
      <div className="bg-card rounded-xl shadow-card overflow-hidden">
        <div className="px-6 py-4 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="font-heading text-sm font-bold">Procurement Planning <span className="bg-muted text-muted-foreground px-2 py-0.5 rounded-full text-xs ml-2">{plan.length}</span></h2>
            <p className="text-xs text-muted-foreground">Equipment that needs to be replaced, repaired, or restocked, based on current status.</p>
          </div>
          <div className="flex gap-2 ml-auto justify-end">
            <ExportPrintButtons
              onExport={exportExcel}
              onPrint={() => printReport({ title: 'Procurement Planning', sheets: buildSheets() })}
              exporting={exporting}
              disabled={loading || plan.length === 0}
            />
          </div>
        </div>
        <div className="overflow-x-auto border-t border-border">
          {loading ? (
            <div className="text-center py-12 text-muted-foreground text-sm">Loading…</div>
          ) : plan.length === 0 ? (
            <p className="px-6 py-10 text-center text-sm text-muted-foreground">No equipment needs to be replaced, repaired, or restocked right now.</p>
          ) : (
            <table className="w-full text-sm">
              <thead>
                <tr className="bg-muted/50">
                  <th className={th}>Priority</th>
                  <th className={th}>Serial No. / ID</th>
                  <th className={th}>Equipment</th>
                  <th className={th}>Laboratory</th>
                  <th className={th}>Units</th>
                  <th className={th}>Reason</th>
                  <th className={th}>Suggested Action</th>
                </tr>
              </thead>
              <tbody>
                {plan.map((r) => (
                  <tr key={r.e.id} className="border-b border-muted">
                    <td className="px-4 py-2.5"><span className={`text-xs font-semibold px-2 py-0.5 rounded-full ${PRIORITY_CLS[r.priority]}`}>{PRIORITY_TEXT[r.priority]}</span></td>
                    <td className="px-4 py-2.5 text-xs font-mono text-muted-foreground">{idOf(r.e)}</td>
                    <td className="px-4 py-2.5"><div className="font-semibold">{r.e.name}</div><div className="text-xs text-muted-foreground">{[r.e.brand, r.e.model].filter(Boolean).join(' · ')}</div></td>
                    <td className="px-4 py-2.5 text-xs">{labOf(r.e) || '—'}</td>
                    <td className="px-4 py-2.5 font-semibold">{r.units}</td>
                    <td className="px-4 py-2.5 text-xs">{r.reason}</td>
                    <td className="px-4 py-2.5 text-xs font-semibold">{r.action}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>
  );
};

export default ProcurementPlanReport;