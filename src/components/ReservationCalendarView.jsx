import { useState, useEffect } from 'react';
import { ChevronLeft, ChevronRight, UserX, Hourglass } from 'lucide-react';
import { supabase } from '@/integrations/supabase/client';
import StatusBadge from '@/components/StatusBadge';
import {
  fetchPendingReservationCounts,
  fetchPendingReservationDetails,
  MAX_PENDING_RESERVATIONS_PER_DATE,
} from '@/lib/pendingReservationLimit';

// Friday (5), Saturday (6) and Sunday (0) are non-official days: closed unless a
// laboratory has "allow non-official hours" switched ON.
const DEFAULT_CLOSED_DAYS = [0, 5, 6];
const LEGACY_CLOSED_DAYS = [0]; // used if the column does not exist yet

const isClosedWeekday = (closedDays, year, month, day) =>
  closedDays.includes(new Date(year, month, day).getDay());

const openDaysLabel = (closedDays) => {
  if (closedDays.length === 0) return 'Monday – Sunday';
  if (closedDays.length === 1) return 'Monday – Saturday';
  return 'Monday – Thursday';
};

const closedLabel = (closedDays) => (closedDays.length === 1 ? 'Closed (Sun)' : 'Closed (Fri–Sun)');

const toDateKey = (year, month, day) => {
  const mm = String(month + 1).padStart(2, '0');
  const dd = String(day).padStart(2, '0');
  return `${year}-${mm}-${dd}`;
};

const timeLabel = (iso) =>
  new Date(iso).toLocaleTimeString('en-US', { timeZone: 'Asia/Manila', hour: 'numeric', minute: '2-digit' });

// "Lab name (CODE)" for a pending item; equipment shows its own name plus the lab it belongs to.
const labText = (it) => (it.labName ? `${it.labName}${it.labCode ? ` (${it.labCode})` : ''}` : '');
const itemTitle = (it) =>
  it.kind === 'equipment'
    ? `Equipment: ${it.itemName || 'Equipment'}${it.quantity > 1 ? ` ×${it.quantity}` : ''}${labText(it) ? ` — ${labText(it)}` : ''}`
    : labText(it) || 'Laboratory';
// Short tag used inside the small calendar cell.
const itemShort = (it) => it.labCode || (it.kind === 'equipment' ? it.itemName || 'Equipment' : 'Lab');

// hideNames: when true (student/faculty views) booker names and study titles are
// never shown or even fetched; bookings just appear as "Booked".
export const ReservationCalendarView = ({ labId = null, hideNames = false }) => {
  const [currentDate, setCurrentDate] = useState(new Date());
  const [reservations, setReservations] = useState([]);
  const [staffUnavailability, setStaffUnavailability] = useState({});
  const [loading, setLoading] = useState(false);
  const [selectedDate, setSelectedDate] = useState(null);
  const [closedDays, setClosedDays] = useState(DEFAULT_CLOSED_DAYS);
  const [pendingCounts, setPendingCounts] = useState({});
  const [pendingCountError, setPendingCountError] = useState(false);
  const [pendingDetails, setPendingDetails] = useState({});

  useEffect(() => {
    fetchReservations();
    fetchStaffUnavailability();
    fetchOpenDays();
  }, [currentDate, labId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    fetchPendingCounts();
    const intervalId = window.setInterval(fetchPendingCounts, 30000);
    return () => window.clearInterval(intervalId);
  }, [currentDate]); // eslint-disable-line react-hooks/exhaustive-deps

  const fetchPendingCounts = async () => {
    setPendingCounts({});
    setPendingDetails({});
    setPendingCountError(false);
    const dates = Array.from(
      { length: getDaysInMonth(currentDate) },
      (_, index) => toDateKey(currentDate.getFullYear(), currentDate.getMonth(), index + 1)
    );

    try {
      const counts = await fetchPendingReservationCounts(dates);
      setPendingCounts(counts);
      setPendingCountError(false);
    } catch (error) {
      console.error('Error fetching pending reservation counts:', error);
      setPendingCountError(true);
    }

    // Which lab / equipment each pending booking is for. Optional: if the database
    // function is not installed yet, the calendar still works with counts only.
    try {
      setPendingDetails(await fetchPendingReservationDetails(dates));
    } catch (error) {
      console.warn('Pending booking details unavailable:', error);
      setPendingDetails({});
    }
  };

  const fetchReservations = async () => {
    setLoading(true);
    try {
      const monthStart = new Date(currentDate.getFullYear(), currentDate.getMonth(), 1);
      const monthEnd = new Date(currentDate.getFullYear(), currentDate.getMonth() + 1, 0, 23, 59, 59);

      let query = supabase
        .from('reservations')
        .select(hideNames
          ? 'id, laboratory_id, start_datetime, end_datetime, status, laboratories(lab_name, lab_code)'
          : '*, laboratories(lab_name, lab_code)')
        .gte('start_datetime', monthStart.toISOString())
        .lte('end_datetime', monthEnd.toISOString())
        .eq('status', 'reserved')
        .order('start_datetime', { ascending: true });

      if (labId) {
        query = query.eq('laboratory_id', labId);
      }

      const { data, error } = await query;
      if (error) throw error;
      setReservations(data || []);
    } catch (error) {
      console.error('Error fetching reservations:', error);
    }
    setLoading(false);
  };

  // Fri-Sun are open only if at least one (shown) laboratory allows non-official hours.
  const fetchOpenDays = async () => {
    try {
      let q = supabase.from('laboratories').select('id, allow_non_official_hours');
      if (labId) q = q.eq('id', labId);
      const { data, error } = await q;
      if (error) throw error;
      setClosedDays((data || []).some((l) => l.allow_non_official_hours) ? [] : DEFAULT_CLOSED_DAYS);
    } catch (error) {
      console.error('Error fetching non-official hours setting:', error);
      setClosedDays(LEGACY_CLOSED_DAYS);
    }
  };

  const fetchStaffUnavailability = async () => {
    try {
      const year = currentDate.getFullYear();
      const month = currentDate.getMonth();
      const monthStartKey = toDateKey(year, month, 1);
      const monthEndKey = toDateKey(year, month, new Date(year, month + 1, 0).getDate());

      let query = supabase
        .from('staff_unavailability')
        .select('*, laboratories(lab_name, lab_code)')
        .gte('unavailable_date', monthStartKey)
        .lte('unavailable_date', monthEndKey);

      // When viewing a specific room's calendar, only show unavailability
      // that applies to that room: rows with no room set (whole-day, all
      // rooms) plus rows explicitly scoped to this labId.
      if (labId) {
        query = query.or(`laboratory_id.is.null,laboratory_id.eq.${labId}`);
      }

      const { data: rows, error } = await query;
      if (error) throw error;

      const grouped = {};
      (rows || []).forEach((r) => {
        if (!grouped[r.unavailable_date]) grouped[r.unavailable_date] = [];
        grouped[r.unavailable_date].push({
          name: r.staff_name || 'A staff member',
          reason: r.reason,
          roomLabel: r.laboratories ? `${r.laboratories.lab_name} (${r.laboratories.lab_code})` : 'All rooms',
        });
      });
      setStaffUnavailability(grouped);
    } catch (error) {
      console.error('Error fetching staff unavailability:', error);
    }
  };

  const getUnavailableStaffForDate = (day) => {
    const key = toDateKey(currentDate.getFullYear(), currentDate.getMonth(), day);
    return staffUnavailability[key] || [];
  };

  const getPendingCountForDate = (day) => {
    const key = toDateKey(currentDate.getFullYear(), currentDate.getMonth(), day);
    return pendingCounts[key] || 0;
  };

  const getPendingBookingsForDate = (day) => {
    const key = toDateKey(currentDate.getFullYear(), currentDate.getMonth(), day);
    return pendingDetails[key] || [];
  };

  const getDaysInMonth = (date) =>
    new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate();

  const getFirstDayOfMonth = (date) =>
    new Date(date.getFullYear(), date.getMonth(), 1).getDay();

  const getReservationsForDate = (day) => {
    const targetDate = new Date(currentDate.getFullYear(), currentDate.getMonth(), day);
    return reservations.filter((res) => {
      const resStart = new Date(res.start_datetime);
      const resEnd = new Date(res.end_datetime);
      return (
        resStart.toDateString() === targetDate.toDateString() ||
        (resStart < targetDate && resEnd > targetDate)
      );
    });
  };

  const previousMonth = () => {
    setSelectedDate(null);
    setCurrentDate(new Date(currentDate.getFullYear(), currentDate.getMonth() - 1));
  };

  const nextMonth = () => {
    setSelectedDate(null);
    setCurrentDate(new Date(currentDate.getFullYear(), currentDate.getMonth() + 1));
  };

  const daysInMonth = getDaysInMonth(currentDate);
  const firstDay = getFirstDayOfMonth(currentDate);
  const days = Array(firstDay).fill(null).concat(
    Array.from({ length: daysInMonth }, (_, i) => i + 1)
  );

  const monthName = currentDate.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });

  // A closed weekday stays clickable if it already has reservations (e.g. made while ON).
  const isClosedDay = (day) =>
    isClosedWeekday(closedDays, currentDate.getFullYear(), currentDate.getMonth(), day) && getReservationsForDate(day).length === 0;

  return (
    <div className="w-full">
      <div className="flex flex-wrap justify-between items-center gap-3 mb-4">
        <div>
          <h2 className="font-heading text-xl sm:text-2xl font-bold text-primary">{monthName}</h2>
          <p className="text-xs text-muted-foreground mt-0.5">
            Bookings available <span className="font-semibold text-foreground">{openDaysLabel(closedDays)}</span> only · 7:00 AM – 6:00 PM
          </p>
        </div>
        <div className="flex gap-2">
          <button onClick={previousMonth} className="p-2 rounded-lg bg-white/40 backdrop-blur-xl border border-white/70 text-primary hover:bg-white/60 transition-colors">
            <ChevronLeft className="w-5 h-5" />
          </button>
          <button onClick={nextMonth} className="p-2 rounded-lg bg-white/40 backdrop-blur-xl border border-white/70 text-primary hover:bg-white/60 transition-colors">
            <ChevronRight className="w-5 h-5" />
          </button>
        </div>
      </div>

      <div className="flex gap-4 mb-4 flex-wrap">
        <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <div className="w-3 h-3 rounded bg-white/40 backdrop-blur-xl border border-white/70" />
          Available
        </div>
        {closedDays.length > 0 && (
          <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <div className="w-3 h-3 rounded bg-destructive/10 border border-destructive/30" />
            {closedLabel(closedDays)}
          </div>
        )}
        <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <div className="w-3 h-3 rounded bg-muted/30 border border-border/60 opacity-60" />
          Past date
        </div>
        <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <UserX className="w-3.5 h-3.5 text-amber-600" />
          Room unavailable
        </div>
        <div className="flex items-center gap-1.5 text-xs text-amber-700">
          <div className="h-3 w-3 rounded bg-amber-100 border border-amber-300" />
          Pending bookings (max {MAX_PENDING_RESERVATIONS_PER_DATE}/date) — click a date to see which lab
        </div>
      </div>
      {pendingCountError && (
        <p role="status" className="mb-3 text-xs text-amber-700">
          Pending booking counts could not be loaded. Refresh the page to try again.
        </p>
      )}

      <div className="grid grid-cols-7 gap-1 sm:gap-2 mb-2">
        {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((d, i) => (
          <div key={d} className={`text-center font-bold text-[11px] sm:text-sm p-1 sm:p-2 ${closedDays.includes(i) ? 'text-destructive/60' : 'text-muted-foreground'}`}>
            {d}
            {closedDays.includes(i) && (
              <span className="block text-[9px] font-normal leading-none mt-0.5 text-destructive/50">closed</span>
            )}
          </div>
        ))}
      </div>

      <div className="grid grid-cols-7 gap-1 sm:gap-2 mb-6">
        {days.map((day, idx) => {
          const closed = day ? isClosedDay(day) : false;
          const dayReservations = day ? getReservationsForDate(day) : [];
          const pendingCount = day ? getPendingCountForDate(day) : 0;
          const pendingBookings = day ? getPendingBookingsForDate(day) : [];
          const pendingTags = [...new Set(pendingBookings.flatMap((b) => b.items.map(itemShort)))];
          const unavailableStaff = day ? getUnavailableStaffForDate(day) : [];
          const isToday = day && new Date().toDateString() === new Date(currentDate.getFullYear(), currentDate.getMonth(), day).toDateString();
          const todayStart = new Date(); todayStart.setHours(0, 0, 0, 0);
          const isPast = day ? new Date(currentDate.getFullYear(), currentDate.getMonth(), day) < todayStart : false;
          const isSelected = selectedDate === day && !closed && !isPast;

          return (
            <div
              key={idx}
              onClick={() => { if (!day || closed || isPast) return; setSelectedDate(selectedDate === day ? null : day); }}
              title={unavailableStaff.length > 0 ? `Unavailable: ${unavailableStaff.map((s) => `${s.name} (${s.roomLabel})`).join(', ')}` : undefined}
              className={`min-h-[56px] sm:min-h-[80px] md:min-h-[100px] p-1 sm:p-2 rounded-lg border-2 backdrop-blur-xl transition-colors
                ${!day ? 'bg-white/5 border-transparent' : ''}
                ${closed ? 'bg-destructive/10 border-destructive/20 cursor-not-allowed' : isPast ? 'bg-white/10 border-white/40 opacity-60 cursor-not-allowed' : isToday ? 'border-primary bg-primary/10 cursor-pointer' : isSelected ? 'bg-primary/15 border-primary cursor-pointer' : day ? 'bg-white/40 border-white/70 hover:border-primary/50 hover:bg-primary/10 cursor-pointer' : ''}
              `}
            >
              {day && (
                <>
                  <div className="flex items-center justify-between gap-1 mb-1">
                    <div className={`font-semibold text-xs sm:text-sm ${closed ? 'text-destructive/40' : isToday ? 'text-primary' : 'text-foreground'}`}>
                      {day}
                    </div>
                    {!closed && unavailableStaff.length > 0 && (
                      <UserX className="w-3.5 h-3.5 text-amber-600 flex-shrink-0" />
                    )}
                  </div>
                  {closed ? (
                    <div className="text-[8px] sm:text-[10px] text-destructive/50 font-medium mt-1 leading-tight">No booking</div>
                  ) : (
                    <div className="space-y-1">
                      {dayReservations.slice(0, 2).map((res, i) => (
                        <div key={i} className="text-[9px] sm:text-xs px-0.5 sm:px-1 py-0.5 rounded bg-secondary/50 text-secondary-foreground truncate" title={hideNames ? `Booked - ${res.laboratories?.lab_code || 'Lab'}` : `${res.researcher_name} - ${res.laboratories?.lab_code || 'Lab'}`}>
                          {hideNames ? 'Booked' : res.researcher_name.split(' ')[0]}
                        </div>
                      ))}
                      {dayReservations.length > 2 && (
                        <div className="text-[9px] sm:text-xs text-muted-foreground px-0.5 sm:px-1">+{dayReservations.length - 2}<span className="hidden sm:inline"> more</span></div>
                      )}
                      {pendingCount > 0 && (
                        <div
                          className={`text-[9px] sm:text-xs px-0.5 sm:px-1 py-0.5 rounded font-semibold truncate ${
                            pendingCount >= MAX_PENDING_RESERVATIONS_PER_DATE
                              ? 'bg-destructive/10 text-destructive'
                              : 'bg-amber-100 text-amber-800'
                          }`}
                          title={pendingBookings.length > 0
                            ? `${pendingCount}/${MAX_PENDING_RESERVATIONS_PER_DATE} pending: ${pendingBookings.map((b) => b.items.map(itemTitle).join(' + ')).join(' | ')}`
                            : `${pendingCount}/${MAX_PENDING_RESERVATIONS_PER_DATE} pending bookings across all labs and equipment`}
                        >
                          {pendingCount}/{MAX_PENDING_RESERVATIONS_PER_DATE} pending
                        </div>
                      )}
                      {pendingTags.length > 0 && (
                        <div className="hidden sm:flex flex-wrap gap-0.5">
                          {pendingTags.slice(0, 3).map((tag) => (
                            <span key={tag} className="text-[10px] leading-tight px-1 py-0.5 rounded bg-amber-50 border border-amber-200 text-amber-800 truncate max-w-full" title={`Pending: ${tag}`}>
                              {tag}
                            </span>
                          ))}
                          {pendingTags.length > 3 && <span className="text-[10px] text-amber-700 px-0.5">+{pendingTags.length - 3}</span>}
                        </div>
                      )}
                      {unavailableStaff.length > 0 && (
                        <div className="hidden sm:block text-[10px] text-amber-700 px-1 truncate">
                          {unavailableStaff.length === 1
                            ? `${unavailableStaff[0].roomLabel} unavailable`
                            : `${unavailableStaff.length} rooms unavailable`}
                        </div>
                      )}
                    </div>
                  )}
                </>
              )}
            </div>
          );
        })}
      </div>

      {selectedDate && !isClosedDay(selectedDate) && (
        <div className="isolate bg-white/30 dark:bg-white/10 backdrop-blur-2xl backdrop-saturate-[1.8] border border-white/70 rounded-xl p-4 sm:p-6
            shadow-[0_8px_32px_rgba(20,60,40,0.12),inset_0_1px_1px_rgba(255,255,255,0.9),inset_0_0_24px_rgba(255,255,255,0.3)]
            relative overflow-hidden">
          <span aria-hidden className="pointer-events-none absolute inset-0 -z-10 bg-gradient-to-b from-white/50 via-white/5 to-transparent" />
          <h3 className="font-heading text-lg font-bold text-primary mb-4">
            Reservations for {new Date(currentDate.getFullYear(), currentDate.getMonth(), selectedDate).toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' })}
          </h3>
          {getPendingCountForDate(selectedDate) > 0 && (
            <p className={`mb-4 rounded-lg border p-3 text-sm ${
              getPendingCountForDate(selectedDate) >= MAX_PENDING_RESERVATIONS_PER_DATE
                ? 'border-destructive/30 bg-destructive/10 text-destructive'
                : 'border-amber-300 bg-amber-50 text-amber-800'
            }`}>
              {getPendingCountForDate(selectedDate)}/{MAX_PENDING_RESERVATIONS_PER_DATE} pending bookings across all labs and equipment.
              {getPendingCountForDate(selectedDate) >= MAX_PENDING_RESERVATIONS_PER_DATE && ' No more bookings can be submitted for this date.'}
            </p>
          )}

          {getPendingBookingsForDate(selectedDate).length > 0 && (
            <div className="mb-4 rounded-lg border border-amber-300 bg-amber-50 p-3">
              <p className="text-xs font-bold text-amber-800 uppercase tracking-wide mb-2 flex items-center gap-1.5">
                <Hourglass className="w-3.5 h-3.5" /> Pending bookings on this date (waiting for approval)
              </p>
              <ul className="space-y-1.5">
                {getPendingBookingsForDate(selectedDate).map((b, i) => (
                  <li key={b.key} className="rounded-md bg-white/70 border border-amber-200 px-3 py-2 text-sm text-amber-900">
                    <span className="text-xs font-bold text-amber-700 mr-2">Booking {i + 1}</span>
                    {b.items.map((it, j) => (
                      <div key={j} className="flex flex-wrap items-center gap-x-2">
                        <span className="font-semibold">{itemTitle(it)}</span>
                        <span className="text-amber-700">{timeLabel(it.start)} – {timeLabel(it.end)}</span>
                        {labId && it.labId === labId && (
                          <span className="text-[10px] font-bold uppercase tracking-wide bg-amber-200 text-amber-900 px-1.5 py-0.5 rounded">This room</span>
                        )}
                      </div>
                    ))}
                  </li>
                ))}
              </ul>
              <p className="mt-2 text-xs text-amber-700">
                Pending bookings are not confirmed yet. The {MAX_PENDING_RESERVATIONS_PER_DATE}-pending limit counts all labs and equipment together.
              </p>
            </div>
          )}

          {getUnavailableStaffForDate(selectedDate).length > 0 && (
            <div className="mb-4 rounded-lg border border-amber-300 bg-amber-50 p-3">
              <p className="text-xs font-bold text-amber-800 uppercase tracking-wide mb-1.5 flex items-center gap-1.5">
                <UserX className="w-3.5 h-3.5" /> Room unavailable this day
              </p>
              <ul className="space-y-0.5">
                {getUnavailableStaffForDate(selectedDate).map((s, i) => (
                  <li key={i} className="text-sm text-amber-900">
                    {s.name} <span className="text-amber-700 font-medium">· {s.roomLabel}</span>
                    {s.reason && <span className="text-amber-700"> — {s.reason}</span>}
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div className="space-y-4">
            {getReservationsForDate(selectedDate).length > 0 ? (
              getReservationsForDate(selectedDate).map((res, idx) => (
                <div key={idx} className="border border-white/70 bg-white/30 backdrop-blur-xl rounded-lg p-4 hover:bg-white/50 transition-colors">
                  <div className="flex justify-between items-start mb-2">
                    <div>
                      <p className="font-semibold text-foreground">{hideNames ? 'Already booked' : res.researcher_name}</p>
                      <p className="text-sm text-muted-foreground">{res.laboratories?.lab_name || 'Lab'} ({res.laboratories?.lab_code})</p>
                    </div>
                    <StatusBadge status={res.status} />
                  </div>
                  <p className="text-sm text-muted-foreground mb-2">
                    {new Date(res.start_datetime).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })} - {new Date(res.end_datetime).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })}
                  </p>
                  {!hideNames && res.study_title && <p className="text-sm text-foreground">{res.study_title}</p>}
                </div>
              ))
            ) : (
              <p className="text-muted-foreground">No reservations for this date.</p>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

export default ReservationCalendarView;