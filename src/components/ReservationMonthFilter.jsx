import { ReportDateFilter, AllDatesButton, toolbarSelectCls } from '@/components/MonthFilter';
import { currentMonthManila } from '@/lib/monthRange';
import { STAKEHOLDER_GROUPS } from '@/lib/stakeholder';

/**
 * Date filter for the Reservations lists: "All dates" + a dropdown (Monthly / Weekly / Custom date).
 * value: "" = all dates, otherwise "YYYY-MM" or "YYYY-MM-DD_YYYY-MM-DD". Uses the same picker as Reports.
 * Admin + staff also pass stakeholder / onStakeholderChange to show the CvSU / Non-CvSU dropdown.
 */
const ReservationMonthFilter = ({ value, onChange, stakeholder, onStakeholderChange }) => (
  <div className="flex flex-wrap items-center gap-2">
    {onStakeholderChange && (
      <select
        aria-label="Stakeholder filter"
        value={stakeholder}
        onChange={(e) => onStakeholderChange(e.target.value)}
        className={toolbarSelectCls}
      >
        {STAKEHOLDER_GROUPS.map((g) => <option key={g.value} value={g.value}>{g.label}</option>)}
      </select>
    )}
    {/* "All dates" + the date picker stay together on one line */}
    <div className="flex flex-wrap sm:flex-nowrap items-center gap-2">
      <AllDatesButton active={!value} onClick={() => onChange('')} />
      <div className={value ? '' : 'opacity-60 hover:opacity-100 focus-within:opacity-100 transition-opacity'}>
        <ReportDateFilter value={value || currentMonthManila()} onChange={onChange} showThisMonth={false} />
      </div>
    </div>
  </div>
);

export default ReservationMonthFilter;