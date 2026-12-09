alter table public.equipment
  add column if not exists in_use_quantity integer not null default 0,
  add column if not exists under_repair_quantity integer not null default 0,
  add column if not exists damaged_quantity integer not null default 0,
  add column if not exists maintenance_quantity integer not null default 0;

alter table public.equipment
  alter column in_use_quantity set default 0,
  alter column under_repair_quantity set default 0,
  alter column damaged_quantity set default 0,
  alter column maintenance_quantity set default 0;

update public.equipment
set
  in_use_quantity = coalesce(in_use_quantity, 0),
  under_repair_quantity = coalesce(under_repair_quantity, 0),
  damaged_quantity = coalesce(damaged_quantity, 0),
  maintenance_quantity = coalesce(maintenance_quantity, 0);

alter table public.equipment
  alter column in_use_quantity set not null,
  alter column under_repair_quantity set not null,
  alter column damaged_quantity set not null,
  alter column maintenance_quantity set not null;

with current_counts as (
  select
    id,
    greatest(coalesce(quantity, 0), 0) as total,
    status,
    greatest(
      coalesce(in_use_quantity, 0),
      case when status = 'in_use' then greatest(coalesce(quantity, 0), 0) else 0 end
    ) as in_use,
    greatest(
      coalesce(under_repair_quantity, 0),
      case when status = 'under_repair' then greatest(coalesce(quantity, 0), 0) else 0 end
    ) as under_repair,
    greatest(
      coalesce(damaged_quantity, 0),
      case when status = 'damaged' then greatest(coalesce(quantity, 0), 0) else 0 end
    ) as damaged,
    greatest(
      coalesce(maintenance_quantity, 0),
      case when status = 'maintenance' then greatest(coalesce(quantity, 0), 0) else 0 end
    ) as maintenance
  from public.equipment
), allocated as (
  select
    id,
    total,
    least(total, in_use) as in_use,
    least(greatest(total - least(total, in_use), 0), under_repair) as under_repair,
    least(
      greatest(total - least(total, in_use) - least(greatest(total - least(total, in_use), 0), under_repair), 0),
      damaged
    ) as damaged,
    least(
      greatest(
        total - least(total, in_use)
          - least(greatest(total - least(total, in_use), 0), under_repair)
          - least(
            greatest(total - least(total, in_use) - least(greatest(total - least(total, in_use), 0), under_repair), 0),
            damaged
          ),
        0
      ),
      maintenance
    ) as maintenance
  from current_counts
)
update public.equipment item
set
  in_use_quantity = allocated.in_use,
  under_repair_quantity = allocated.under_repair,
  damaged_quantity = allocated.damaged,
  maintenance_quantity = allocated.maintenance,
  available_quantity = greatest(
    allocated.total - allocated.in_use - allocated.under_repair - allocated.damaged - allocated.maintenance,
    0
  ),
  status = case
    when item.status in ('in_use', 'under_repair', 'damaged', 'maintenance') then 'available'
    else item.status
  end
from allocated
where item.id = allocated.id;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'equipment_status_quantities_within_total'
      and conrelid = 'public.equipment'::regclass
  ) then
    alter table public.equipment
      add constraint equipment_status_quantities_within_total
      check (
        in_use_quantity >= 0
        and under_repair_quantity >= 0
        and damaged_quantity >= 0
        and maintenance_quantity >= 0
        and in_use_quantity + under_repair_quantity + damaged_quantity + maintenance_quantity <= quantity
      ) not valid;
  end if;
end;
$$;

alter table public.equipment
  validate constraint equipment_status_quantities_within_total;

create or replace function public.get_equipment_availability(
  p_equipment_ids integer[],
  p_start_datetime timestamptz,
  p_end_datetime timestamptz
)
returns table (
  equipment_id integer,
  available_quantity integer,
  reserved_quantity integer
)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  with requested_equipment as (
    select
      item.id,
      item.quantity,
      item.in_use_quantity
        + item.under_repair_quantity
        + item.damaged_quantity
        + item.maintenance_quantity as unavailable_quantity
    from public.equipment item
    where item.id = any(coalesce(p_equipment_ids, '{}'::integer[]))
  ),
  overlapping_reservations as (
    select
      reservation.equipment_id,
      greatest(reservation.start_datetime, p_start_datetime) as overlap_start,
      least(reservation.end_datetime, p_end_datetime) as overlap_end,
      reservation.quantity_reserved
    from public.equipment_reservations reservation
    where reservation.equipment_id = any(coalesce(p_equipment_ids, '{}'::integer[]))
      and reservation.status in ('pending', 'reserved', 'in_use')
      and reservation.start_datetime < p_end_datetime
      and reservation.end_datetime > p_start_datetime

    union all

    select
      reservation_equipment.equipment_id,
      greatest(reservation.start_datetime, p_start_datetime) as overlap_start,
      least(reservation.end_datetime, p_end_datetime) as overlap_end,
      reservation_equipment.quantity_reserved
    from public.reservation_equipment reservation_equipment
    join public.reservations reservation
      on reservation.id = reservation_equipment.reservation_id
    where reservation_equipment.equipment_id = any(coalesce(p_equipment_ids, '{}'::integer[]))
      and reservation.status in ('pending', 'reserved', 'in_use')
      and reservation.start_datetime < p_end_datetime
      and reservation.end_datetime > p_start_datetime
  ),
  reservation_events as (
    select equipment_id, overlap_start as event_time, quantity_reserved as quantity_delta
    from overlapping_reservations
    union all
    select equipment_id, overlap_end as event_time, -quantity_reserved as quantity_delta
    from overlapping_reservations
  ),
  grouped_events as (
    select equipment_id, event_time, sum(quantity_delta) as quantity_delta
    from reservation_events
    group by equipment_id, event_time
  ),
  running_reserved as (
    select
      equipment_id,
      sum(quantity_delta) over (
        partition by equipment_id
        order by event_time
        rows between unbounded preceding and current row
      ) as quantity
    from grouped_events
  ),
  reserved_totals as (
    select equipment_id, greatest(max(quantity), 0)::integer as quantity
    from running_reserved
    group by equipment_id
  )
  select requested_equipment.id,
    greatest(
      requested_equipment.quantity
        - requested_equipment.unavailable_quantity
        - coalesce(reserved_totals.quantity, 0),
      0
    ),
    coalesce(reserved_totals.quantity, 0)
  from requested_equipment
  left join reserved_totals on reserved_totals.equipment_id = requested_equipment.id
  order by requested_equipment.id;
$$;

revoke all on function public.get_equipment_availability(integer[], timestamptz, timestamptz) from public, anon;
grant execute on function public.get_equipment_availability(integer[], timestamptz, timestamptz) to authenticated;

notify pgrst, 'reload schema';
