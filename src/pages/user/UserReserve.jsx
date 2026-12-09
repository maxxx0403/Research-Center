import { useState, useEffect } from 'react';
import { useSearchParams, Link } from 'react-router-dom';
import { FlaskConical, Info, CheckCircle2, Package, X, Plus, Trash2, Clock, Users, AlertCircle, Hash } from 'lucide-react';
import { supabase } from '@/integrations/supabase/client';
import { sendReservationEmail } from '@/lib/reservationEmail';
import { useAuth } from '@/contexts/AuthContext';
import BookingDateTimeInput from '@/components/BookingDateTimeInput';
import FormSelect, { SectionListInput } from '@/components/FormSelect';
import { getStakeholderConfig, isCvsuEmail, accountUnitCollege } from '@/lib/stakeholder';
import { CVSU_COLLEGES } from '@/lib/cvsuColleges';
import { isOutOfService, equipmentUnavailableLabel } from '@/lib/equipmentAvailability';
import {
  getLabSlotStatus,
  suggestLabSchedules,
  groupFits,
  checkEquipmentAvailability,
} from '@/lib/reservationUtils';
import { validateReservationFields, sanitizeText, parseClassList, sectionMemberEntries } from '@/lib/validation';
import { earliestBookableInput, earliestBookableLabel, manilaInputToISO, validateBookingDateTime, spansNonOfficialDay, MIN_ADVANCE_DAYS } from '@/lib/timezone';
import PendingReservationDateNotice from '@/components/PendingReservationDateNotice';
import DailySchedule from '@/components/DailySchedule';
import { emptySchedule, buildSlots, validateSlots, describeSlots, isRangeTooLong, isNonOfficialDate, labelDate, MAX_BOOKING_DAYS } from '@/lib/dailySchedule';
import {
  fetchPendingReservationCounts,
  getFullPendingReservationDate,
  getPendingReservationLimitMessage,
  PENDING_RESERVATION_LIMIT_ERROR,
} from '@/lib/pendingReservationLimit';

// `min` for datetime-local inputs: today + 7 days (Philippine Time).
const getMinDatetimeLocal = () => earliestBookableInput();

const validateDateTime = (start, end, allowNonOfficial = false) => validateBookingDateTime(start, end, { allowNonOfficial });

const inputClass =
  'w-full px-4 py-3 border-2 border-border rounded-xl text-base bg-card text-foreground focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10';

// "LAB 302 - Biological Laboratory": lab code first, then the full name.
const labDisplay = (lab) => {
  if (!lab?.lab_name && !lab?.lab_code) return '';
  return [lab.lab_code, lab.lab_name].filter(Boolean).join(' - ');
};

const UserReserve = () => {
  const { user } = useAuth();
  const [searchParams] = useSearchParams();
  const preLabId = Number(searchParams.get('lab_id') || 0);
  // ?date=YYYY-MM-DD&start=HH:mm&end=HH:mm (e.g. from an alternative schedule)
  const preDate = /^\d{4}-\d{2}-\d{2}$/.test(searchParams.get('date') || '') ? searchParams.get('date') : '';
  const preStart = /^\d{2}:\d{2}$/.test(searchParams.get('start') || '') ? searchParams.get('start') : '';
  const preEnd = /^\d{2}:\d{2}$/.test(searchParams.get('end') || '') ? searchParams.get('end') : '';

  const [labs, setLabs] = useState([]);
  const [equipment, setEquipment] = useState([]);

  const [tempId] = useState(() => `RC-TMP-${Math.floor(100000 + Math.random() * 900000)}`);

  const [selectedLabs, setSelectedLabs] = useState([
    preDate
      ? { labId: preLabId || 0, ...emptySchedule(), startDate: preDate, endDate: preDate, dayTimes: { [preDate]: { start: preStart, end: preEnd } } }
      : { labId: preLabId || 0, ...emptySchedule() },
  ]);
  // Other groups that requested the same lab and time (shown after submitting)
  const [competingNote, setCompetingNote] = useState('');
  const [submittedCount, setSubmittedCount] = useState(0);
  const [selectedEquipments, setSelectedEquipments] = useState([]);
  const [success, setSuccess] = useState(false);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [reservationId, setReservationId] = useState(0);
  const [stakeholderChoice, setStakeholderChoice] = useState('');
  const { options: stakeholderOptions, autoValue: autoStakeholder } = getStakeholderConfig(user?.email, user?.user_metadata?.stakeholder_type);
  // Non-CvSU emails (e.g. gmail.com) are auto-set; CvSU emails choose Student / Faculty.
  const stakeholderType = autoStakeholder || stakeholderChoice;
  // Instructors list the sections that come with them instead of an adviser.
  const isInstructor = stakeholderType === 'faculty_staff';
  // CvSU stakeholders (Student / Faculty-Staff) pick their college from a list;
  // outsiders type their own agency.
  const isCvsuStakeholder = stakeholderType ? stakeholderType !== 'non_cvsu' : isCvsuEmail(user?.email);
  const [unitCollege, setUnitCollege] = useState('');
  // College / school saved on the account at registration: filled in and locked.
  const lockedUnitCollege = accountUnitCollege(user, isCvsuStakeholder, CVSU_COLLEGES);
  useEffect(() => {
    if (lockedUnitCollege) setUnitCollege(lockedUnitCollege);
  }, [lockedUnitCollege]);
  const [members, setMembers] = useState([{ name: '', studentNumber: '' }]);
  // Whole sections submitted as a class list instead of one member at a time: [{ name, text }]
  const [sections, setSections] = useState([]);
  // Who is coming (CvSU only): 'group' = members added one by one, 'section' = whole section(s) as a class list
  const [memberMode, setMemberMode] = useState('group');
  const isSection = isCvsuStakeholder && memberMode === 'section';
  const chooseMemberMode = (mode) => {
    setMemberMode(mode);
    if (mode === 'section' && !sections.length) setSections([{ name: '', text: '' }]);
  };

  useEffect(() => {
    Promise.all([
      supabase.from('laboratories').select('*').in('status', ['available', 'occupied', 'maintenance']).order('id'),
      supabase
        .from('equipment')
        .select('*, laboratories(lab_name, lab_code)')
        .in('status', ['available', 'under_repair', 'maintenance'])
        .order('name'),
    ]).then(([labRes, eqRes]) => {
      setLabs(labRes.data || []);
      setEquipment(eqRes.data || []);
    });
  }, []);

  const triggerError = (msg) => {
    setError(msg);
    setLoading(false);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const addLab = () => {
    setSelectedLabs([...selectedLabs, { labId: 0, ...emptySchedule() }]);
  };

  const removeLab = (idx) => {
    const remaining = selectedLabs.filter((_, i) => i !== idx);
    setSelectedLabs(remaining);
    // Equipment that pointed at a row that no longer exists falls back to the first one.
    const validCount = remaining.filter((l) => l.labId > 0).length;
    setSelectedEquipments((prev) => prev.map((e) => (e.labIdx >= validCount ? { ...e, labIdx: 0 } : e)));
  };

  const updateLabField = (idx, field, value) => {
    const updated = [...selectedLabs];
    updated[idx] = { ...updated[idx], [field]: value };
    setSelectedLabs(updated);
  };

  // Start / end DATE of a lab entry (the time is set per date below).
  const updateLabDate = (idx, field, value) => {
    const updated = [...selectedLabs];
    const next = { ...updated[idx], [field]: value };
    if (next.startDate && next.endDate && next.endDate < next.startDate) next.endDate = '';
    updated[idx] = next;
    setSelectedLabs(updated);
  };

  const updateLabDayTimes = (idx, { dayTimes, skipped }) => {
    const updated = [...selectedLabs];
    updated[idx] = { ...updated[idx], dayTimes, skipped };
    setSelectedLabs(updated);
  };

  const labAllowsNonOfficial = (labId) => !!labs.find((l) => l.id === labId)?.allow_non_official_hours;
  // The dates that will really be booked for a lab entry (one slot per date, each with its own times).
  const slotsFor = (entry) => buildSlots(entry, { allowNonOfficial: labAllowsNonOfficial(entry.labId) });

  const addEquipment = (eqId) => {
    if (!selectedEquipments.find((e) => e.equipmentId === eqId)) {
      const eqData = equipment.find((e) => e.id === eqId);
      const labsNow = selectedLabs.filter((l) => l.labId > 0);
      // If this equipment belongs to a specific lab that's already part of
      // the reservation, auto-align it to that lab instead of defaulting to
      // the first row.
      const matchIdx = eqData?.laboratory_id
        ? labsNow.findIndex((l) => l.labId === eqData.laboratory_id)
        : -1;
      setSelectedEquipments([
        ...selectedEquipments,
        { equipmentId: eqId, quantity: 1, labIdx: matchIdx !== -1 ? matchIdx : 0 },
      ]);
    }
  };

  const removeEquipment = (eqId) => {
    setSelectedEquipments(selectedEquipments.filter((e) => e.equipmentId !== eqId));
  };

  const updateEquipmentQuantity = (eqId, quantity) => {
    setSelectedEquipments(
      selectedEquipments.map((e) =>
        e.equipmentId === eqId ? { ...e, quantity: Math.max(1, quantity) } : e
      )
    );
  };

  const updateEquipmentLabIdx = (eqId, labIdx) => {
    setSelectedEquipments(
      selectedEquipments.map((e) =>
        e.equipmentId === eqId ? { ...e, labIdx } : e
      )
    );
  };

  const digitsOnly = (v) => (v || '').replace(/\D/g, '');

  const addMember = () => setMembers([...members, { name: '', studentNumber: '' }]);
  const removeMember = (idx) => setMembers(members.filter((_, i) => i !== idx));
  const updateMember = (idx, field, value) => {
    const updated = [...members];
    if (field === 'studentNumber') value = digitsOnly(value);
    updated[idx] = { ...updated[idx], [field]: value };
    setMembers(updated);
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setLoading(true);
    setError('');

    const form = new FormData(e.currentTarget);
    const adviserName = isInstructor ? String(form.get('section_list') || '').trim() : form.get('adviser_name');
    const studentId = user?.user_metadata?.student_id || form.get('student_id');

    if (!studentId || !studentId.toString().trim()) {
      triggerError('Please fill in the Student Number / ID Number field.');
      return;
    }

    if (!/^\d+$/.test(studentId.toString().trim())) {
      triggerError('Student Number / ID Number must contain numbers only.');
      return;
    }

    if (!isInstructor && (!adviserName || !adviserName.toString().trim())) {
      triggerError('Please fill in the Adviser / Supervisor / Project Leader field.');
      return;
    }

    if (!stakeholderType) {
      triggerError('Please select a Stakeholder Type.');
      return;
    }

    if (isCvsuStakeholder && !unitCollege) {
      triggerError('Please select your College / Unit.');
      return;
    }

    if (isSection && !sections.length) {
      triggerError('Please add your section list, or choose the Group tab.');
      return;
    }

    for (let i = 0; i < (isSection ? 0 : members.length); i++) {
      const m = members[i];
      const hasName = m.name && m.name.trim();
      const hasSN = m.studentNumber && m.studentNumber.trim();
      if (hasName && !hasSN) {
        triggerError(`Please provide the Student Number for "${m.name.trim()}" in the members list.`);
        return;
      }
      if (hasSN && !hasName) {
        triggerError(`Please provide the full name for the member with Student Number "${m.studentNumber.trim()}".`);
        return;
      }
    }

    for (const section of isSection ? sections : []) {
      if (!section.name.trim()) {
        triggerError('Please enter the Section name of the class list (e.g. BSIT 3-1).');
        return;
      }
      if (!parseClassList(section.text).length) {
        triggerError(`Please paste or upload the class list of Section ${section.name.trim()}.`);
        return;
      }
    }

    if (!selectedLabs[0]?.labId || selectedLabs[0].labId === 0) {
      triggerError('Please select at least one laboratory/facility.');
      return;
    }

    for (const entry of selectedLabs) {
      if (!entry.labId || entry.labId === 0) continue;
      const lab = labs.find((l) => l.id === entry.labId);
      if (lab?.status === 'maintenance') {
        triggerError(`"${labDisplay(lab)}" is currently under maintenance and cannot be reserved.`);
        return;
      }
    }

    for (const eq of selectedEquipments) {
      const eqData = equipment.find((e) => e.id === eq.equipmentId);
      if (isOutOfService(eqData)) {
        triggerError(`"${eqData.name}" is currently ${equipmentUnavailableLabel(eqData).toLowerCase()} and cannot be reserved.`);
        return;
      }
    }

    for (let i = 0; i < selectedLabs.length; i++) {
      const entry = selectedLabs[i];
      if (!entry.labId || entry.labId === 0) continue;
      const entryLab = labs.find((l) => l.id === entry.labId);
      const labName = labDisplay(entryLab) || `Lab #${i + 1}`;
      if (isRangeTooLong(entry)) {
        triggerError(`${labName}: you can book at most ${MAX_BOOKING_DAYS} dates in one reservation.`);
        return;
      }
      const dtError = validateSlots(slotsFor(entry));
      if (dtError) {
        triggerError(`${labName}: ${dtError}`);
        return;
      }
    }

    // One slot per booked date, each with its own start and end time.
    const validLabs = selectedLabs
      .filter((e) => e.labId > 0)
      .map((e) => ({ ...e, slots: slotsFor(e) }));

    // The same lab chosen in several rows: the same date must not overlap itself.
    for (let a = 0; a < validLabs.length; a++) {
      for (let b = a + 1; b < validLabs.length; b++) {
        const x = validLabs[a];
        const y = validLabs[b];
        if (x.labId !== y.labId) continue;
        for (const sx of x.slots) {
          for (const sy of y.slots) {
            if (sx.date === sy.date && sx.startDatetime < sy.endDatetime && sy.startDatetime < sx.endDatetime) {
              const labName = labDisplay(labs.find((l) => l.id === x.labId)) || 'Laboratory';
              triggerError(`${labName}: ${labelDate(sx.date)} is booked twice with overlapping times. Please fix the time.`);
              return;
            }
          }
        }
      }
    }

    // Conflicts: groups can share a lab while the people fit in its capacity.
    // Approved groups + this group over the capacity blocks the time (alternatives are suggested).
    // Other PENDING requests do not block: the admin reviews them.
    const people = 1 + (isSection
      ? sectionMemberEntries(sections).length
      : members.filter((m) => m.name && m.name.trim()).length);
    let competing = 0;
    for (const entry of validLabs) {
      for (const slot of entry.slots) {
        const labName = labDisplay(labs.find((l) => l.id === entry.labId)) || `Lab #${entry.labId}`;
        let status;
        try {
          status = await getLabSlotStatus(entry.labId, slot.startDatetime, slot.endDatetime);
        } catch (slotError) {
          console.error('Error checking the laboratory schedule:', slotError);
          triggerError('Could not check the laboratory schedule. Please try again.');
          return;
        }
        if (!groupFits(status, people)) {
          const alternatives = await suggestLabSchedules(entry.labId, slot.startDatetime, slot.endDatetime, 3, people).catch(() => []);
          const seats = status.capacity
            ? ` Only ${Math.max(0, status.capacity - status.approvedPeople)} of ${status.capacity} seats are left and your group has ${people}.`
            : ' Another group is already approved at that time.';
          triggerError(
            `${labName} is full on ${labelDate(slot.date)} at that time.${seats}`
            + (alternatives.length ? ` Available: ${alternatives.map((a) => a.text).join('; ')}.` : ' Please choose another date or time.')
          );
          return;
        }
        competing = Math.max(competing, status.pending);
      }
    }
    setCompetingNote(competing > 0
      ? `${competing} other request${competing === 1 ? '' : 's'} for the same laboratory and time ${competing === 1 ? 'is' : 'are'} also waiting for review. Groups can share the laboratory while everyone fits in its capacity; if it becomes full before yours is approved, you will be notified with other available schedules.`
      : '');

    for (const eq of selectedEquipments) {
      const eqData = equipment.find((e) => e.id === eq.equipmentId);
      const eqName = eqData?.name || `Equipment #${eq.equipmentId}`;
      const assignedLab = validLabs[eq.labIdx];
      if (!assignedLab) {
        triggerError(`Please select which lab will use "${eqName}".`);
        return;
      }
      // Equipment fixed to a lab is used on every entry of that lab; other equipment follows the row chosen.
      const targetEntries = eqData?.laboratory_id
        ? validLabs.filter((l) => l.labId === eqData.laboratory_id)
        : [assignedLab];
      const targets = targetEntries.length ? targetEntries : [assignedLab];
      if (!eqData?.allow_non_official_hours && targets.some((t) => t.slots.some((slot) => isNonOfficialDate(slot.date)))) {
        triggerError(`"${eqName}" is not available on Fridays to Sundays (non-official hours). Please choose another equipment or a Monday to Thursday schedule.`);
        return;
      }
      for (const target of targets) {
        for (const slot of target.slots) {
          const { hasConflict: eqConflict } = await checkEquipmentAvailability(
            [eq],
            slot.startDatetime,
            slot.endDatetime
          );
          if (eqConflict) {
            triggerError(`"${eqName}" is not available on ${labelDate(slot.date)} during the selected lab schedule. Please choose a different equipment or time.`);
            return;
          }
        }
      }
    }

    let pendingCounts;
    try {
      pendingCounts = await fetchPendingReservationCounts(
        [...new Set(validLabs.flatMap((entry) => entry.slots.map((slot) => slot.date)))]
      );
    } catch (countError) {
      console.error('Error checking pending reservation limit:', countError);
      triggerError('Could not verify pending bookings for the selected date. Please try again.');
      return;
    }

    const fullDate = getFullPendingReservationDate(pendingCounts);
    if (fullDate) {
      triggerError(getPendingReservationLimitMessage(fullDate));
      return;
    }

    const rawFields = {
      // Name always comes from the account (the field on screen is locked).
      researcher_name: user?.user_metadata?.full_name || user?.email?.split('@')[0] || '',
      email: form.get('email') || '',
      phone: user?.user_metadata?.phone || form.get('phone') || '',
      study_title: form.get('study_title') || '',
      research_purpose: form.get('purpose'),
    };
    const fieldErr = validateReservationFields(rawFields);
    if (fieldErr) {
      triggerError(fieldErr);
      return;
    }

    const commonFields = {
      user_id: user.id,
      researcher_name: sanitizeText(rawFields.researcher_name, { maxLength: 150 }),
      email: rawFields.email.trim(),
      phone: rawFields.phone ? Number(rawFields.phone.replace(/\D/g, '')) : null,
      stakeholder_type: stakeholderType,
      unit_college: sanitizeText(unitCollege, { maxLength: 150 }),
      adviser_name: sanitizeText(adviserName, { maxLength: isInstructor ? 200 : 150 }),
      study_title: sanitizeText(rawFields.study_title, { maxLength: 300 }),
      special_requirements: sanitizeText(form.get('special_requirements'), { maxLength: 500 }),
      research_purpose: sanitizeText(rawFields.research_purpose, { maxLength: 1000 }),
      members_list: (isSection ? [] : members)
        .filter((m) => m.name && m.name.trim())
        .map((m) => `${sanitizeText(m.name, { maxLength: 150 })} — Student No. ${sanitizeText(m.studentNumber, { maxLength: 50 })}`)
        .concat(isSection ? sectionMemberEntries(sections) : []),
      status: 'pending',
    };

    // When the request covers more than one laboratory OR more than one date, tag
    // every row with the same batch_id so the whole submission is treated as a
    // single reservation (one reference) across the admin, staff, and
    // "My Reservations" views. Each date is its own row with its own times.
    const totalRows = validLabs.reduce((n, entry) => n + entry.slots.length, 0);
    const batchId = totalRows > 1 && crypto?.randomUUID ? crypto.randomUUID() : null;

    const labRows = [];
    const rowLabIdx = []; // which lab entry each row belongs to (same order as labRows)
    validLabs.forEach((entry, labIdx) => {
      entry.slots.forEach((slot) => {
        labRows.push({
          ...commonFields,
          laboratory_id: entry.labId,
          start_datetime: manilaInputToISO(slot.startDatetime),
          end_datetime: manilaInputToISO(slot.endDatetime),
          batch_id: batchId,
        });
        rowLabIdx.push(labIdx);
      });
    });

    const { data: insertedLabs, error: labInsertErr } = await supabase
      .from('reservations')
      .insert(labRows)
      .select('id');

    if (labInsertErr) {
      if (labInsertErr.message.includes(PENDING_RESERVATION_LIMIT_ERROR)) {
        triggerError(getPendingReservationLimitMessage());
        return;
      }
      triggerError(labInsertErr.message);
      return;
    }

    // The batch's reference ID is its lowest row ID, matching the
    // convention already used for equipment batches.
    const lastId = Math.min(...insertedLabs.map((r) => r.id));

    for (const eq of selectedEquipments) {
      const eqData = equipment.find((e) => e.id === eq.equipmentId);
      // Equipment fixed to a lab is used on every entry (and date) of that lab; other
      // equipment follows the row the user chose, on each of that row's dates.
      const targetIdxs = eqData?.laboratory_id
        ? validLabs.map((l, i) => (l.labId === eqData.laboratory_id ? i : -1)).filter((i) => i !== -1)
        : [eq.labIdx ?? 0];
      const reservationIds = [];
      (targetIdxs.length ? targetIdxs : [0]).forEach((i) => {
        const entryIdx = validLabs[i] ? i : 0;
        rowLabIdx.forEach((labIdx, rowIdx) => {
          if (labIdx === entryIdx && insertedLabs[rowIdx]) reservationIds.push(insertedLabs[rowIdx].id);
        });
      });
      if (!reservationIds.length) continue;

      const { error: eqResErr } = await supabase.from('reservation_equipment').insert(
        reservationIds.map((rid) => ({
          reservation_id: rid,
          equipment_id: eq.equipmentId,
          quantity_reserved: eq.quantity,
        }))
      );

      if (eqResErr) {
        triggerError('Reservation saved but failed to link equipment: ' + eqResErr.message);
        return;
      }
    }

    sendReservationEmail({ event: 'new', reservationType: 'lab', ids: insertedLabs.map((r) => r.id) });

    setReservationId(lastId);
    setSubmittedCount(insertedLabs.length);
    setSuccess(true);
    setLoading(false);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const validLabs = selectedLabs.filter((e) => e.labId > 0);
  const validLabIds = validLabs.map((e) => e.labId);

  // Equipment is physically located in a specific lab, so only offer
  // equipment that belongs to one of the labs currently being reserved
  // (or equipment with no fixed lab, which anyone can request).
  const eligibleEquipment = equipment.filter(
    (eq) => !eq.laboratory_id || validLabIds.includes(eq.laboratory_id)
  );

  // If the set of selected labs changes (a lab is swapped or removed), drop
  // any already-selected equipment that's no longer aligned with a chosen
  // lab, and re-point equipment tied to a specific lab at that lab's row.
  useEffect(() => {
    setSelectedEquipments((prev) =>
      prev
        .filter((se) => {
          const eqData = equipment.find((e) => e.id === se.equipmentId);
          return !eqData?.laboratory_id || validLabIds.includes(eqData.laboratory_id);
        })
        .map((se) => {
          const eqData = equipment.find((e) => e.id === se.equipmentId);
          if (eqData?.laboratory_id) {
            const matchIdx = validLabs.findIndex((l) => l.labId === eqData.laboratory_id);
            if (matchIdx !== -1 && matchIdx !== se.labIdx) return { ...se, labIdx: matchIdx };
          }
          return se;
        })
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [JSON.stringify(validLabIds), equipment.length]);

  const resetForm = () => {
    setSuccess(false);
    setReservationId(0);
    setSelectedEquipments([]);
    setSelectedLabs([{ labId: 0, ...emptySchedule() }]);
    setSubmittedCount(0);
    setCompetingNote('');
    setStakeholderChoice('');
    setUnitCollege(lockedUnitCollege);
    setMembers([{ name: '' }]);
    setSections([]);
    setMemberMode('group');
    setError('');
  };

  if (success) {
    const labCount = submittedCount;
    return (
      <div className="max-w-[560px] mx-auto">
        <button
          onClick={() => window.history.back()}
          className="bg-transparent border-none text-muted-foreground hover:text-foreground cursor-pointer mb-4 inline-flex items-center gap-1 text-sm p-0"
        >
          ← Back
        </button>
        <div className="bg-card rounded-2xl shadow-lg p-6 sm:p-14 text-center animate-fade-up">
          <div className="w-20 h-20 rounded-2xl bg-success/15 flex items-center justify-center mx-auto mb-6">
            <CheckCircle2 className="w-10 h-10 text-success" />
          </div>
          <h2 className="font-heading text-2xl text-primary mb-3 font-bold">Request submitted!</h2>
          <p className="text-muted-foreground text-sm mb-1 max-w-[380px] mx-auto leading-relaxed">
            Thank you for inquiring, please wait while the administrators review your request.
          </p>
          <p className="text-xs text-muted-foreground mb-1">
            Reference: <strong>#RC{String(reservationId).padStart(5, '0')}</strong>
          </p>
          {competingNote && (
            <p className="text-xs text-warning font-semibold bg-warning/10 border border-warning/25 rounded-lg px-3 py-2 my-3 max-w-[420px] mx-auto">
              {competingNote}
            </p>
          )}
          {labCount > 1 && (
            <p className="text-xs text-muted-foreground mb-8">
              {labCount} reservation entries (one per lab and date) were submitted under this reference.
            </p>
          )}
          <div className={`flex gap-4 justify-center flex-wrap ${labCount > 1 ? '' : 'mt-8'}`}>
            <Link
              to="/user/dashboard"
              className="gradient-primary text-primary-foreground px-6 py-3 rounded-xl font-semibold no-underline hover:-translate-y-0.5 transition-all"
            >
              Go to Dashboard
            </Link>
            <button
              onClick={resetForm}
              className="bg-transparent text-muted-foreground border-2 border-border px-6 py-3 rounded-xl font-semibold cursor-pointer hover:border-primary hover:text-primary transition-colors"
            >
              New Reservation
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="max-w-[960px] mx-auto">
      <div className="text-center mb-8">
        <div className="flex flex-wrap items-center justify-center gap-2 mb-2">
          <span className="text-xs text-muted-foreground font-semibold tracking-widest uppercase">
            UREC-QF-32
          </span>
          <span className="inline-flex items-center gap-1 text-xs font-bold bg-primary/10 text-primary px-2.5 py-0.5 rounded-full border border-primary/20">
            <Hash className="w-3 h-3" /> Form Ref: {tempId}
          </span>
        </div>
        <h1 className="font-heading text-xl sm:text-2xl text-primary font-bold mb-1">
          Request to Use Facility/Equipment
        </h1>
        <p className="text-muted-foreground text-sm">
          Research Center — Technical Services Division
        </p>
      </div>

      <form onSubmit={handleSubmit} className="bg-card rounded-2xl shadow-lg p-4 sm:p-8 md:p-10 animate-fade-up space-y-8">
        {error && (
          <div className="bg-destructive/10 border-2 border-destructive/30 text-destructive rounded-xl p-4 text-sm font-semibold flex items-center gap-3">
            <AlertCircle className="w-5 h-5 flex-shrink-0" />
            <div>{error}</div>
          </div>
        )}

        {/* STAKEHOLDER INFORMATION */}
        <div>
          <h3 className="font-heading text-sm font-bold text-primary uppercase tracking-wider border-b-2 border-foreground/10 pb-2 mb-5">
            Stakeholder Information
          </h3>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            <div>
              <label className="block mb-1.5 font-semibold text-sm text-foreground">
                Full Name <span className="text-destructive">*</span>
              </label>
              <input
                name="researcher_name"
                required
                placeholder="e.g. Juan Dela Cruz"
                value={user?.user_metadata?.full_name || user?.email?.split('@')[0] || ''}
                readOnly
                tabIndex={-1}
                aria-readonly="true"
                title="Taken from your account. It cannot be changed here."
                className={`${inputClass} bg-muted/50 cursor-not-allowed select-none pointer-events-none`}
              />
            </div>
            <div>
              <label className="block mb-1.5 font-semibold text-sm text-foreground">
                Student Number / ID Number <span className="text-destructive">*</span>
              </label>
              <input
                name="student_id"
                key={`sid-${user?.id || ''}`}
                defaultValue={user?.user_metadata?.student_id || ''}
                readOnly={!!user?.user_metadata?.student_id}
                tabIndex={user?.user_metadata?.student_id ? -1 : undefined}
                title={user?.user_metadata?.student_id ? 'Taken from your account. It cannot be changed here.' : undefined}
                required
                inputMode="numeric"
                pattern="[0-9]*"
                onInput={(e) => { e.target.value = e.target.value.replace(/\D/g, ''); }}
                placeholder="e.g. 202302603"
                className={`${inputClass} ${user?.user_metadata?.student_id ? 'bg-muted/50 cursor-not-allowed select-none pointer-events-none' : ''}`}
              />
            </div>
            <div>
              <label className="block mb-1.5 font-semibold text-sm text-foreground">
                Contact Number <span className="text-destructive">*</span>
              </label>
              <input
                name="phone"
                key={`phone-${user?.id || ''}`}
                defaultValue={user?.user_metadata?.phone || ''}
                readOnly={!!user?.user_metadata?.phone}
                tabIndex={user?.user_metadata?.phone ? -1 : undefined}
                title={user?.user_metadata?.phone ? 'Taken from your account. It cannot be changed here.' : undefined}
                type="tel"
                inputMode="numeric"
                maxLength={11}
                pattern="[0-9]{1,11}"
                onInput={(e) => { e.target.value = e.target.value.replace(/\D/g, '').slice(0, 11); }}
                placeholder="e.g. 09171234567"
                required
                className={`${inputClass} ${user?.user_metadata?.phone ? 'bg-muted/50 cursor-not-allowed select-none pointer-events-none' : ''}`}
              />
            </div>
            <div>
              <label className="block mb-1.5 font-semibold text-sm text-foreground">
                Email Address <span className="text-destructive">*</span>
              </label>
              <input
                name="email"
                type="email"
                required
                placeholder="e.g. juandelacruz@cvsu.edu.ph"
                value={user?.email || ''}
                readOnly
                className={`${inputClass} bg-muted/50 cursor-not-allowed`}
              />
            </div>
            <div>
              <label className="block mb-1.5 font-semibold text-sm text-foreground">
                Stakeholder Type <span className="text-destructive">*</span>
              </label>
              <div className="flex flex-wrap gap-3 mt-2">
                {stakeholderOptions.map((opt) => (
                  <label
                    key={opt.value}
                    className={
                      'inline-flex items-center gap-2 px-4 py-2.5 rounded-xl border-2 cursor-pointer text-sm font-medium transition-all ' +
                      (stakeholderType === opt.value
                        ? '!border-[color:var(--field-border)] bg-primary/10 text-primary'
                        : '!border-[color:var(--field-border)] bg-card text-muted-foreground')
                    }
                  >
                    <input
                      type="radio"
                      name="stakeholder_type_radio"
                      value={opt.value}
                      checked={stakeholderType === opt.value}
                      onChange={() => { setStakeholderChoice(opt.value); setUnitCollege(''); }}
                      className="sr-only"
                    />
                    <span
                      className={
                        'w-4 h-4 rounded-full border-2 flex items-center justify-center ' +
                        (stakeholderType === opt.value
                          ? 'border-primary'
                          : 'border-muted-foreground/40')
                      }
                    >
                      {stakeholderType === opt.value && (
                        <span className="w-2 h-2 rounded-full bg-primary" />
                      )}
                    </span>
                    {opt.label}
                  </label>
                ))}
              </div>
            </div>
            <div>
              <label className="block mb-1.5 font-semibold text-sm text-foreground">
                Unit / College / Agency <span className="text-destructive">*</span>
              </label>
              {lockedUnitCollege ? (
                <input
                  name="unit_college"
                  value={lockedUnitCollege}
                  readOnly
                  tabIndex={-1}
                  title="Taken from your account. It cannot be changed here."
                  className={`${inputClass} bg-muted/50 cursor-not-allowed select-none pointer-events-none`}
                />
              ) : isCvsuStakeholder ? (
                <FormSelect
                  value={unitCollege}
                  onChange={setUnitCollege}
                  placeholder="Select your college…"
                  className={inputClass}
                  options={CVSU_COLLEGES}
                />
              ) : (
                <input
                  name="unit_college"
                  required
                  value={unitCollege}
                  onChange={(e) => setUnitCollege(e.target.value)}
                  placeholder="e.g. Company, school, or agency name"
                  className={inputClass}
                />
              )}
            </div>
            {isInstructor ? (
              <div className="md:col-span-2">
                <label className="block mb-1.5 font-semibold text-sm text-foreground">
                  List of Section(s) <span className="text-xs font-normal text-muted-foreground ml-1">(optional)</span>
                </label>
                <input name="section_list" maxLength={200} placeholder="e.g. BSIT 3-1, BSIT 3-2" className={inputClass} />
                <p className="text-xs text-muted-foreground mt-1.5">
                  Sections who will come with you. Leave blank if none. If a whole section is coming, you don't need to list each student below.
                </p>
              </div>
            ) : (
              <div className="md:col-span-2">
                <label className="block mb-1.5 font-semibold text-sm text-foreground">
                  Adviser / Supervisor / Project Leader <span className="text-destructive">*</span>
                </label>
                <input name="adviser_name" required placeholder="e.g. Dr. Maria Santos" className={inputClass} />
              </div>
            )}
          </div>
        </div>

        {/* REQUEST DETAILS */}
        <div>
          <h3 className="font-heading text-sm font-bold text-primary uppercase tracking-wider border-b-2 border-foreground/10 pb-2 mb-5">
            Request Details
          </h3>

          <div className="mb-6">
            <label className="block mb-1.5 font-semibold text-sm text-foreground">
              Title of the Study <span className="text-destructive">*</span>
            </label>
            <input name="study_title" placeholder="e.g. Effect of Temperature on Microbial Growth in Soil Samples" className={inputClass} required />
          </div>

          <div className="mb-6">
            <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
              <label className="font-semibold text-sm text-foreground flex items-center gap-1.5">
                <Users className="w-4 h-4 text-primary" />
                List of Members / Users
                <span className="text-xs font-normal text-muted-foreground normal-case ml-1">(those who will use the laboratory{isInstructor ? '; optional if a whole section is coming' : ''})</span>
              </label>
              <div className="flex flex-wrap items-center gap-2">
                {!isSection && (
                <button
                  type="button"
                  onClick={addMember}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border-2 border-primary/30 text-primary text-xs font-semibold hover:border-primary hover:bg-primary/5 transition-all cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" /> Add Member
                </button>
                )}
                {isSection && (
                  <button
                    type="button"
                    onClick={() => setSections([...sections, { name: '', text: '' }])}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border-2 border-primary/30 text-primary text-xs font-semibold hover:border-primary hover:bg-primary/5 transition-all cursor-pointer"
                  >
                    <Users className="w-3.5 h-3.5" /> Add Another Section
                  </button>
                )}
              </div>
            </div>
            {isCvsuStakeholder && (
              <div role="tablist" aria-label="Who will use the laboratory" className="inline-flex p-1 mb-3 rounded-xl bg-muted/60 border border-border">
                {[
                  { value: 'group', label: 'Group', hint: 'Add members' },
                  { value: 'section', label: 'Section', hint: 'Class list' },
                ].map((tab) => (
                  <button
                    key={tab.value}
                    type="button"
                    role="tab"
                    aria-selected={memberMode === tab.value}
                    onClick={() => chooseMemberMode(tab.value)}
                    className={`px-4 py-1.5 rounded-lg text-sm font-semibold transition-all cursor-pointer ${
                      memberMode === tab.value
                        ? 'bg-primary text-primary-foreground shadow-sm'
                        : 'text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    {tab.label}
                    <span className={`ml-1.5 text-[11px] font-normal ${memberMode === tab.value ? 'text-primary-foreground/80' : 'text-muted-foreground'}`}>· {tab.hint}</span>
                  </button>
                ))}
              </div>
            )}
            {!isSection && (
            <>
            <div className="hidden md:block rounded-xl border-2 !border-[color:var(--field-border)] overflow-hidden overflow-x-auto">
              <table className="w-full text-sm min-w-[480px]">
                <thead>
                  <tr className="bg-muted/60 border-b-2 !border-[color:var(--field-border)]">
                    <th className="px-4 py-2.5 text-left text-xs font-bold text-muted-foreground uppercase w-12">#</th>
                    <th className="px-4 py-2.5 text-left text-xs font-bold text-muted-foreground uppercase">Full Name</th>
                    <th className="px-4 py-2.5 text-left text-xs font-bold text-muted-foreground uppercase">Student Number</th>
                    <th className="px-4 py-2.5 w-10"></th>
                  </tr>
                </thead>
                <tbody>
                  {members.map((member, idx) => (
                    <tr key={idx} className="border-b border-border last:border-0 hover:bg-muted/20 transition-colors">
                      <td className="px-4 py-2.5 text-xs font-bold text-muted-foreground">{idx + 1}</td>
                      <td className="px-4 py-2.5">
                        <input
                          type="text"
                          value={member.name}
                          onChange={(e) => updateMember(idx, 'name', e.target.value)}
                          placeholder="e.g. Maria Santos"
                          className="w-full px-3 py-2 border border-border rounded-lg text-sm bg-card text-foreground focus:outline-none focus:border-primary focus:ring-1 focus:ring-primary/10"
                        />
                      </td>
                      <td className="px-4 py-2.5">
                        <input
                          type="text"
                          value={member.studentNumber}
                          inputMode="numeric"
                          pattern="[0-9]*"
                          onChange={(e) => updateMember(idx, 'studentNumber', e.target.value)}
                          placeholder="e.g. 202302604"
                          className="w-full px-3 py-2 border border-border rounded-lg text-sm bg-card text-foreground focus:outline-none focus:border-primary focus:ring-1 focus:ring-primary/10"
                        />
                      </td>
                      <td className="px-3 py-2.5 text-center">
                        {members.length > 1 && (
                          <button
                            type="button"
                            onClick={() => removeMember(idx)}
                            className="p-1.5 hover:bg-destructive/10 text-destructive rounded-lg transition-colors cursor-pointer"
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="md:hidden space-y-3">
              {members.map((member, idx) => (
                <div key={idx} className="rounded-xl border-2 !border-[color:var(--field-border)] bg-card p-3 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-bold text-muted-foreground uppercase">Member #{idx + 1}</span>
                    {members.length > 1 && (
                      <button
                        type="button"
                        onClick={() => removeMember(idx)}
                        aria-label="Remove member"
                        className="p-1.5 hover:bg-destructive/10 text-destructive rounded-lg transition-colors cursor-pointer"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    )}
                  </div>
                  <input
                    type="text"
                    value={member.name}
                    onChange={(e) => updateMember(idx, 'name', e.target.value)}
                    placeholder="Full name, e.g. Maria Santos"
                    className="w-full px-3 py-2.5 border-2 border-border rounded-lg text-base bg-card text-foreground focus:outline-none focus:border-primary"
                  />
                  <input
                    type="text"
                    value={member.studentNumber}
                    inputMode="numeric"
                    pattern="[0-9]*"
                    onChange={(e) => updateMember(idx, 'studentNumber', e.target.value)}
                    placeholder="Student number, e.g. 202302604"
                    className="w-full px-3 py-2.5 border-2 border-border rounded-lg text-base bg-card text-foreground focus:outline-none focus:border-primary"
                  />
                </div>
              ))}
            </div>
            {isCvsuStakeholder && (
              <p className="text-[11px] text-muted-foreground mt-2">
                Coming as a whole section? Choose the <strong>Section</strong> tab to paste or upload your class list instead of adding each member.
              </p>
            )}
            </>
            )}
            {isSection && (
              <>
                <SectionListInput sections={sections} onChange={setSections} />
                {!sections.length && (
                  <p className="text-xs text-muted-foreground rounded-xl border-2 border-dashed !border-[color:var(--field-border)] px-4 py-3">
                    Click <strong className="text-foreground">Add Another Section</strong> to add your class list.
                  </p>
                )}
              </>
            )}
          </div>

          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="font-semibold text-sm text-foreground flex items-center gap-1.5">
                <FlaskConical className="w-4 h-4 text-primary" />
                Laboratory / Facility Requested
                <span className="text-destructive">*</span>
              </label>
              <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={addLab}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border-2 border-primary/30 text-primary text-xs font-semibold hover:border-primary hover:bg-primary/5 transition-all cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" /> Add Laboratory
              </button>
              </div>
            </div>

            {selectedLabs.map((entry, idx) => {
              const lab = labs.find((l) => l.id === entry.labId);
              const isFirst = idx === 0;
              const rowLabel = isFirst ? 'Primary' : `Lab #${idx + 1}`;
              return (
                <div
                  key={idx}
                  className={
                    'rounded-2xl border-2 p-3 sm:p-5 space-y-4 ' +
                    (isFirst ? '!border-[color:var(--field-border)] bg-white/30' : '!border-[color:var(--field-border)] bg-white/20')
                  }
                >
                  <div className="flex gap-2 items-center">
                    <span
                      className={
                        'text-xs font-bold px-2.5 py-1 rounded-full whitespace-nowrap ' +
                        (isFirst
                          ? 'text-primary bg-primary/15'
                          : 'text-muted-foreground bg-muted')
                      }
                    >
                      {rowLabel}
                    </span>
                    <FormSelect
                      searchable
                      value={entry.labId}
                      onChange={(v) => updateLabField(idx, 'labId', Number(v))}
                      placeholder="Select a laboratory…"
                      wrapperClassName="flex-1 min-w-0"
                      className={inputClass}
                      options={labs.map((l) => ({
                        value: l.id,
                        label: `${labDisplay(l)}${l.status === 'maintenance' ? ' — Under Maintenance' : !l.allow_non_official_hours ? ' — Mon–Thu only' : ''}`,
                        // The same lab can be picked again: each row is its own day/time.
                        disabled: l.status === 'maintenance',
                      }))}
                    />
                    {selectedLabs.length > 1 && (
                      <button
                        type="button"
                        onClick={() => removeLab(idx)}
                        title="Remove this laboratory"
                        className="p-2.5 hover:bg-destructive/10 text-destructive rounded-xl transition-colors border border-destructive/20 cursor-pointer flex-shrink-0"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    )}
                  </div>

                  {lab && (
                    <div className={`border rounded-xl p-4 text-sm flex items-start gap-3 ${lab.status === 'maintenance' ? 'bg-destructive/5 border-destructive/25' : 'bg-card !border-[color:var(--field-border)]'}`}>
                      <Info className={`w-5 h-5 flex-shrink-0 mt-0.5 ${lab.status === 'maintenance' ? 'text-destructive' : 'text-primary'}`} />
                      <div>
                        <p className={`font-semibold mb-1 ${lab.status === 'maintenance' ? 'text-destructive' : 'text-primary'}`}>
                          {labDisplay(lab)}
                          {lab.status === 'maintenance' && (
                            <span className="ml-2 text-xs font-bold bg-destructive/15 text-destructive px-2 py-0.5 rounded-full">Under Maintenance</span>
                          )}
                        </p>
                        {lab.status === 'maintenance' ? (
                          <p className="text-destructive/80 text-xs">This laboratory is currently under maintenance and cannot be reserved.</p>
                        ) : (
                          <>
                            <p className="text-muted-foreground mb-2">{lab.description}</p>
                            <p className="text-muted-foreground">
                              <strong>Equipment:</strong> {lab.equipment_list}
                            </p>
                            {!lab.allow_non_official_hours && (
                              <p className="mt-2 text-xs font-semibold text-destructive">
                                Not accepting Friday–Sunday (non-official hours) bookings. Please choose Monday to Thursday.
                              </p>
                            )}
                          </>
                        )}
                      </div>
                    </div>
                  )}

                  <div>
                    <p className="text-xs font-bold text-foreground uppercase tracking-wider flex items-center gap-1.5 mb-3">
                      <Clock className="w-3.5 h-3.5 text-primary" /> Schedule
                      <span className="text-destructive">*</span>
                    </p>
                    <div className="mb-3 flex items-start gap-2 rounded-xl border-2 !border-[color:var(--field-border)] bg-white/30 px-3 py-2.5 text-xs text-foreground">
                      <Info className="w-4 h-4 flex-shrink-0 mt-0.5 text-primary" />
                      <p>
                        <span className="font-bold">Note:</span> Reservations must be made at least{' '}
                        <span className="font-bold">1 week ({MIN_ADVANCE_DAYS} days) in advance</span>. You cannot reserve
                        for today, this week, or past dates. Earliest available date:{' '}
                        <span className="font-bold">{earliestBookableLabel()}</span>.
                      </p>
                    </div>
                    <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
                      <div>
                        <label className="block mb-1.5 font-semibold text-xs text-muted-foreground">
                          Start Date
                        </label>
                        <BookingDateTimeInput dateOnly value={entry.startDate ? `${entry.startDate}T00:00` : ''} onChange={(v) => updateLabDate(idx, 'startDate', v.slice(0, 10))} min={getMinDatetimeLocal()}
                          required
                          className={inputClass}
                        />
                      </div>
                      <div>
                        <label className="block mb-1.5 font-semibold text-xs text-muted-foreground">
                          End Date <span className="font-normal">(only if booking more than one day)</span>
                        </label>
                        <BookingDateTimeInput dateOnly value={entry.endDate ? `${entry.endDate}T00:00` : ''} onChange={(v) => updateLabDate(idx, 'endDate', v.slice(0, 10))} min={entry.startDate ? `${entry.startDate}T00:00` : getMinDatetimeLocal()}
                          className={inputClass}
                        />
                      </div>
                    </div>
                    <DailySchedule
                      startDate={entry.startDate}
                      endDate={entry.endDate}
                      dayTimes={entry.dayTimes}
                      skipped={entry.skipped}
                      allowNonOfficial={labAllowsNonOfficial(entry.labId)}
                      unavailableNote="Friday to Sunday are non-official hours; this laboratory is not accepting reservations on those days."
                      onChange={(v) => updateLabDayTimes(idx, v)}
                      selectClass={inputClass}
                    />
                  </div>
                </div>
              );
            })}
          </div>

          <div className="mt-6">
            <h4 className="font-heading text-sm font-bold text-primary uppercase tracking-wider mb-1 flex items-center gap-1.5">
              <Package className="w-4 h-4" />
              Additional Equipment
              <span className="text-xs font-normal text-muted-foreground normal-case">(optional)</span>
            </h4>
            <p className="text-xs text-muted-foreground mb-3">
              Optionally include specific equipment alongside your laboratory reservation.
            </p>

            {validLabs.length === 0 ? (
              <div className="flex items-start gap-2 rounded-xl border-2 !border-[color:var(--field-border)] bg-white/30 px-3 py-2.5 text-xs text-foreground">
                <Info className="w-4 h-4 flex-shrink-0 mt-0.5 text-primary" />
                <p>
                  Select at least one laboratory above first — only equipment available in your chosen lab(s) will be shown here.
                </p>
              </div>
            ) : (
              <FormSelect
                searchable
                value=""
                onChange={(v) => {
                  if (Number(v) > 0) addEquipment(Number(v));
                }}
                placeholder="Select equipment to add…"
                className={inputClass}
                options={eligibleEquipment
                  .filter((eq) => !selectedEquipments.find((se) => se.equipmentId === eq.id))
                  .map((eq) => ({
                    value: eq.id,
                    label: `${eq.name} — ${labDisplay(eq.laboratories) || 'Any lab'}${isOutOfService(eq) ? ` (${equipmentUnavailableLabel(eq)})` : ''}`,
                    disabled: isOutOfService(eq),
                  }))}
              />
            )}

            {selectedEquipments.length > 0 && (
              <div className="space-y-2 mt-3">
                <label className="text-xs font-semibold text-muted-foreground uppercase">
                  Selected Equipment
                </label>
                <div className="space-y-2">
                  {selectedEquipments.map((eq) => {
                    const eqData = equipment.find((e) => e.id === eq.equipmentId);
                    return (
                      <div
                        key={eq.equipmentId}
                        className="rounded-xl border-2 !border-[color:var(--field-border)] bg-white/30 p-3 sm:p-4 space-y-3"
                      >
                        <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3">
                          <div className="flex-1 min-w-0">
                            <p className="font-semibold text-sm text-foreground">{eqData?.name}</p>
                            <p className="text-xs text-muted-foreground">
                              {eqData?.brand} {eqData?.model} · {labDisplay(eqData?.laboratories)}
                            </p>
                          </div>
                          <div className="flex items-center justify-between sm:justify-end gap-2 sm:flex-shrink-0">
                            <div className="flex items-center gap-1">
                              <label className="text-xs text-muted-foreground font-medium">Qty</label>
                              <input
                                type="number"
                                min={1}
                                value={eq.quantity}
                                onChange={(e) =>
                                  updateEquipmentQuantity(eq.equipmentId, Number(e.target.value))
                                }
                                className="w-20 sm:w-16 px-2 py-1.5 sm:py-1 border border-border rounded text-base sm:text-sm text-center bg-card"
                              />
                            </div>
                            <button
                              type="button"
                              onClick={() => removeEquipment(eq.equipmentId)}
                              className="p-1.5 hover:bg-destructive/10 text-destructive rounded transition-colors"
                            >
                              <X className="w-4 h-4" />
                            </button>
                          </div>
                        </div>
                        <div>
                          <label className="text-xs font-bold text-foreground uppercase tracking-wider flex items-center gap-1.5 mb-2">
                            <FlaskConical className="w-3.5 h-3.5 text-primary" /> Used in which lab?
                            <span className="text-destructive">*</span>
                          </label>
                          {eqData?.laboratory_id ? (
                            <div className="w-full px-3 py-2 border-2 border-[color:var(--field-border)] rounded-xl text-sm bg-white/55 text-foreground">
                              {labDisplay(eqData.laboratories) || `Lab #${eqData.laboratory_id}`}
                              <span className="text-xs text-muted-foreground"> (fixed — this equipment belongs to this lab{validLabs.filter((l) => l.labId === eqData.laboratory_id).length > 1 ? ' and is included on every day of it' : ''})</span>
                            </div>
                          ) : (
                            <FormSelect
                              searchable
                              value={validLabs.length === 0 ? '' : String(eq.labIdx)}
                              onChange={(v) => updateEquipmentLabIdx(eq.equipmentId, Number(v))}
                              placeholder="Select a lab first…"
                              className="w-full px-3 py-2 border-2 border-border rounded-xl text-sm bg-card text-foreground focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10"
                              options={validLabs.map((entry, idx) => {
                                const lab = labs.find((l) => l.id === entry.labId);
                                const desc = describeSlots(slotsFor(entry));
                                const when = desc ? ` — ${desc}` : '';
                                return { value: idx, label: `${labDisplay(lab) || `Lab #${idx + 1}`}${when}` };
                              })}
                            />
                          )}
                          {(() => {
                            const assignedLab = validLabs[eq.labIdx];
                            if (!assignedLab) return null;
                            return (
                              <p className="text-xs text-muted-foreground mt-1.5 flex items-center gap-1">
                                <Clock className="w-3 h-3" />
                                Schedule will follow: {describeSlots(slotsFor(assignedLab)) || 'set the lab schedule above'}
                              </p>
                            );
                          })()}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </div>

        {/* PURPOSE & SPECIAL REQUIREMENTS */}
        <div>
          <h3 className="font-heading text-sm font-bold text-primary uppercase tracking-wider border-b-2 border-foreground/10 pb-2 mb-5">
            Purpose & Requirements
          </h3>
          <div className="space-y-6">
            <div>
              <label className="block mb-1.5 font-semibold text-sm text-foreground">
                Purpose <span className="text-destructive">*</span>
              </label>
              <textarea name="purpose" required rows={3} placeholder="e.g. To conduct experiments for our thesis on water quality testing." className={inputClass + ' resize-y'} />
            </div>
            <div>
              <label className="block mb-1.5 font-semibold text-sm text-foreground">
                Special Requirements
              </label>
              <textarea
                name="special_requirements"
                rows={2}
                placeholder="e.g. Need extension cords and a fume hood (leave blank if none)"
                className={inputClass + ' resize-y'}
              />
            </div>
          </div>
        </div>

        {/* Submit */}
        <div className="flex sm:justify-end pt-6 border-t border-border">
          <button
            type="submit"
            disabled={loading}
            className="w-full sm:w-auto gradient-primary text-primary-foreground px-8 py-3 rounded-xl font-bold text-base border-none cursor-pointer hover:-translate-y-0.5 hover:shadow-lg transition-all disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {loading ? 'Submitting…' : 'Submit Request'}
          </button>
        </div>
      </form>
    </div>
  );
};

export default UserReserve;