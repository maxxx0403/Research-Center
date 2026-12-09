import { useState } from 'react';

const STATUS_FIELDS = [
  { key: 'in_use', label: 'Borrowed / In Use' },
  { key: 'under_repair', label: 'Under Repair' },
  { key: 'damaged', label: 'Lost / Damaged' },
  { key: 'maintenance', label: 'For Maintenance' },
];

export default function EquipmentStatusDistributionDialog({
  item,
  total,
  initialCounts,
  onConfirm,
  onClose,
  busy,
}) {
  const [counts, setCounts] = useState(() => Object.fromEntries(
    STATUS_FIELDS.map(({ key }) => [key, Number(initialCounts[key]) || 0])
  ));
  const assigned = STATUS_FIELDS.reduce((sum, { key }) => sum + counts[key], 0);
  const available = Math.max(0, total - assigned);
  const valid = assigned <= total;

  const setCount = (key, value) => {
    const parsed = value === '' ? 0 : Math.max(0, Math.floor(Number(value) || 0));
    setCounts((current) => ({ ...current, [key]: parsed }));
  };

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
      <div className="bg-card rounded-xl shadow-lg w-full max-w-md p-6">
        <h3 className="font-heading text-base font-bold mb-2">Change Equipment Status</h3>
        <p className="text-sm text-muted-foreground mb-4">
          Set how many units have each status for <strong className="text-foreground">{item.name}</strong>.
          Total quantity is {total}; Available is calculated from the remaining units.
        </p>

        <div className="space-y-3">
          {STATUS_FIELDS.map(({ key, label }) => (
            <label key={key} className="flex items-center justify-between gap-4 text-sm">
              <span className="font-semibold">{label}</span>
              <input
                type="number"
                min={0}
                max={total}
                step={1}
                value={counts[key]}
                onChange={(event) => setCount(key, event.target.value)}
                className="w-24 h-10 px-3 rounded-lg border border-border bg-background text-sm"
              />
            </label>
          ))}
          <div className="flex items-center justify-between gap-4 border-t border-border pt-3 text-sm">
            <span className="font-semibold">Available</span>
            <strong>{available} / {total}</strong>
          </div>
        </div>

        {!valid && (
          <p className="text-xs text-destructive mt-3">
            Status quantities cannot exceed the total quantity of {total}.
          </p>
        )}

        <div className="rounded-lg border border-border bg-muted/40 p-3 mt-4 text-xs text-muted-foreground">
          Non-available units: <strong className="text-foreground">{assigned} / {total}</strong>
        </div>

        <div className="flex gap-3 justify-end mt-5">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 rounded-lg border border-border hover:bg-muted text-sm font-semibold cursor-pointer bg-transparent text-foreground"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => valid && onConfirm(counts)}
            disabled={!valid || busy}
            className="px-4 py-2 rounded-lg bg-primary text-primary-foreground text-sm font-semibold border-none cursor-pointer hover:opacity-90 transition-opacity disabled:opacity-50"
          >
            {busy ? 'Saving…' : 'Save Changes'}
          </button>
        </div>
      </div>
    </div>
  );
}
