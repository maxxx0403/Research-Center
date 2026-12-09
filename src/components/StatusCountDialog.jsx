import { useEffect, useState } from 'react';
import { canSplitStatus, equipmentStatusLabel } from '@/lib/equipmentAvailability';

// Asks how many units of an equipment row get the new status.
// onConfirm(count) is called with the chosen number of units.
export default function StatusCountDialog({ item, newStatus, onConfirm, onClose, busy }) {
  const total = Number(item.quantity) || 0;
  const marked = Number(item.in_use_quantity) || 0;
  const free = Number(item.available_quantity ?? total) || 0;
  const inUse = newStatus === 'in_use';
  const returning = newStatus === 'available';
  const canChooseCount = canSplitStatus(item, newStatus) || (returning && !item.is_serialized && item.status === 'available' && marked > 0);
  // In Use units stay on the row: marking takes from the rest, returning takes from the In Use units.
  const max = Math.max(1, canChooseCount ? (returning ? marked : total - marked) : total);
  const fixedCount = returning ? marked : total;
  const initialCount = canChooseCount ? max : fixedCount;
  const [count, setCount] = useState(initialCount);
  useEffect(() => setCount(initialCount), [initialCount, item.id, newStatus]);
  const valid = count >= 1 && count <= max && (canChooseCount || count === fixedCount);
  const label = equipmentStatusLabel(newStatus);
  const oldLabel = equipmentStatusLabel(item.status);
  const shown = valid ? count : 0;
  const freeAfter = returning ? free + shown : Math.max(0, free - shown);

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
      <div className="bg-card rounded-xl shadow-lg w-full max-w-sm p-6">
        <h3 className="font-heading text-base font-bold mb-2">Change status to {label}</h3>
        <p className="text-sm text-muted-foreground mb-4">
          <strong className="text-foreground">{item.name}</strong> has {total} unit(s), {free} of them available.
          {returning
            ? <>How many In Use units go back to Available? The total quantity stays {total}.</>
            : inUse
              ? <>How many units are {label.toLowerCase()}? The total quantity stays {total}, and the available count goes down.</>
              : canChooseCount
                ? <>How many units are {label.toLowerCase()}? The rest stay as they are, and the total quantity is adjusted.</>
                : <>This status applies to all {total} units in this row.</>}
        </p>
        <label className="block text-sm font-semibold mb-1">Units</label>
        <div className="flex gap-2 mb-2">
          <input
            type="number"
            min={canChooseCount ? 1 : fixedCount}
            max={max}
            value={count}
            readOnly={!canChooseCount}
            onChange={(ev) => setCount(Math.floor(Number(ev.target.value) || 0))}
            className="w-28 h-10 px-3 rounded-lg border border-border bg-background text-sm"
          />
          {canChooseCount && (
            <button
              type="button"
              onClick={() => setCount(max)}
              className="px-3 h-10 rounded-lg border border-border hover:bg-muted text-xs font-semibold cursor-pointer bg-transparent text-foreground"
            >
              All units ({max})
            </button>
          )}
        </div>
        {!valid && <p className="text-xs text-destructive mb-3">Enter a number from 1 to {max}.</p>}
        <div className="rounded-lg border border-border bg-muted/40 p-3 mb-2 text-sm space-y-1">
          <div className="flex justify-between"><span>Papalitan ng {label}</span><strong>{shown} unit(s)</strong></div>
          {inUse || returning
            ? <div className="flex justify-between"><span>Total quantity</span><strong>{total} unit(s), walang bagong row</strong></div>
            : canChooseCount
              ? <div className="flex justify-between"><span>Mananatiling {oldLabel}</span><strong>{total - shown} unit(s)</strong></div>
              : <div className="flex justify-between"><span>Buong row</span><strong>{total} unit(s)</strong></div>}
          {returning && <div className="flex justify-between"><span>Mananatiling In Use</span><strong>{marked - shown} unit(s)</strong></div>}
          <div className="flex justify-between"><span>Available pagkatapos</span><strong>{freeAfter} unit(s)</strong></div>
        </div>
        <div className="flex gap-3 justify-end mt-4">
          <button onClick={onClose} className="px-4 py-2 rounded-lg border border-border hover:bg-muted text-sm font-semibold cursor-pointer bg-transparent text-foreground">Cancel</button>
          <button
            onClick={() => valid && onConfirm(count)}
            disabled={!valid || busy}
            className="px-4 py-2 rounded-lg bg-primary text-primary-foreground text-sm font-semibold border-none cursor-pointer hover:opacity-90 transition-opacity disabled:opacity-50"
          >
            {busy ? 'Saving…' : 'Save'}
          </button>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Clickable count in the equipment table (In Use, Under Repair, Lost/Damaged, For Maintenance).
// Clicking it opens the count dialog for that status. Only Available rows can be changed this way.
const TONE = { warning: 'text-warning', destructive: 'text-destructive', foreground: 'text-foreground' };
const TONE_OF = { in_use: 'warning', under_repair: 'warning', damaged: 'destructive', maintenance: 'foreground' };
const LABEL_OF = { in_use: 'In Use', under_repair: 'Under Repair', damaged: 'Lost / Damaged', maintenance: 'For Maintenance' };

// Status the cell changes to when clicked (null = not clickable).
// In Use with units already In Use gives them back to Available.
export const countCellTarget = (item, column) => {
  if (item?.is_serialized || item?.status !== 'available') return null;
  if (column === 'in_use') return (Number(item.in_use_quantity) || 0) > 0 ? 'available' : 'in_use';
  return column;
};

export function StatusCountCell({ item, column, count, onChange }) {
  const target = countCellTarget(item, column);
  const cls = count > 0 ? `font-semibold ${TONE[TONE_OF[column]]}` : 'text-muted-foreground';
  if (!target) return <span className={cls}>{count}</span>;
  const title = target === 'available'
    ? 'Click to give back In Use units to Available'
    : `Click to set ${LABEL_OF[column]} units`;
  return (
    <button
      type="button"
      title={title}
      onClick={() => onChange(target)}
      className={`${cls} cursor-pointer bg-transparent border-none p-0 underline decoration-dotted underline-offset-4 hover:opacity-80`}
    >
      {count}
    </button>
  );
}