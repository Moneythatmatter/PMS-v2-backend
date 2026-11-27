-- Fix: after check-in, folio / guest list appear empty; ID upload fails.
-- Cause:
--   1) ensure_folio_for_booking inserts folios without tenant_id; API filters by tenant_id
--   2) reservation_guests rows often missing tenant_id (same filter)
--   3) public.guest_documents was never applied (PostgREST PGRST205)
-- Safe to re-run in Supabase SQL Editor.

-- ========== 1) Guest ID documents table ==========
create table if not exists public.guest_documents (
  id text primary key,
  property_id text references public.properties(id) on delete cascade,
  tenant_id text references public.tenants(id) on delete restrict,
  guest_id text not null references public.guests(id) on delete cascade,
  reservation_id text references public.reservations(id) on delete set null,
  document_type text,
  file_name text not null,
  mime_type text,
  file_size integer,
  data_url text not null,
  uploaded_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.guest_documents
  add column if not exists property_id text references public.properties(id) on delete cascade;
alter table public.guest_documents
  add column if not exists tenant_id text references public.tenants(id) on delete restrict;

create index if not exists idx_guest_documents_guest
  on public.guest_documents (guest_id, created_at desc);
create index if not exists idx_guest_documents_reservation
  on public.guest_documents (reservation_id);
create index if not exists idx_guest_documents_property
  on public.guest_documents (property_id);
create index if not exists idx_guest_documents_tenant
  on public.guest_documents (tenant_id);

alter table public.guest_documents enable row level security;

drop policy if exists "anon_all_guest_documents" on public.guest_documents;
create policy "anon_all_guest_documents" on public.guest_documents
  for all to anon using (true) with check (true);

grant select, insert, update, delete on public.guest_documents to anon, authenticated, service_role;

-- ========== 2) Backfill tenant_id on folios / reservation_guests ==========
update public.folios f
set tenant_id = coalesce(r.tenant_id, p.tenant_id)
from public.reservations r
left join public.properties p on p.id = coalesce(f.property_id, r.property_id)
where f.booking_id = r.id
  and f.tenant_id is null
  and coalesce(r.tenant_id, p.tenant_id) is not null;

update public.folios f
set tenant_id = p.tenant_id
from public.properties p
where f.property_id = p.id
  and f.tenant_id is null
  and p.tenant_id is not null;

update public.folios f
set property_id = r.property_id
from public.reservations r
where f.booking_id = r.id
  and f.property_id is null
  and r.property_id is not null;

update public.reservation_guests rg
set tenant_id = coalesce(r.tenant_id, p.tenant_id)
from public.reservations r
left join public.properties p on p.id = coalesce(rg.property_id, r.property_id)
where rg.reservation_id = r.id
  and rg.tenant_id is null
  and coalesce(r.tenant_id, p.tenant_id) is not null;

update public.reservation_guests rg
set tenant_id = p.tenant_id
from public.properties p
where rg.property_id = p.id
  and rg.tenant_id is null
  and p.tenant_id is not null;

-- ========== 3) ensure_folio_for_booking stamps property_id + tenant_id ==========
create or replace function public.ensure_folio_for_booking(
  p_booking_id text,
  p_guest_id text default null
)
returns text
language plpgsql
security definer
as $$
declare
  v_folio_id text;
  v_guest_id text;
  v_property_id text;
  v_tenant_id text;
  v_status public.folio_status;
  v_subtotal numeric(14, 2) := 0;
  v_res_status text;
  v_group_id text;
begin
  if p_booking_id is null or trim(p_booking_id) = '' then
    raise exception 'booking_id is required' using errcode = 'P0001';
  end if;

  select id into v_folio_id
  from public.folios
  where booking_id = p_booking_id
    and group_id is null
    and status = 'OPEN'::public.folio_status
  order by opened_at desc
  limit 1;

  select
    coalesce(nullif(trim(p_guest_id), ''), r.guest_id),
    r.status,
    coalesce(r.total_amount, 0),
    r.group_id,
    r.property_id,
    coalesce(r.tenant_id, p.tenant_id)
  into v_guest_id, v_res_status, v_subtotal, v_group_id, v_property_id, v_tenant_id
  from public.reservations r
  left join public.properties p on p.id = r.property_id
  where r.id = p_booking_id;

  if not found then
    raise exception 'Reservation not found' using errcode = 'P0002';
  end if;

  if v_folio_id is not null then
    update public.folios
    set
      property_id = coalesce(property_id, v_property_id),
      tenant_id = coalesce(tenant_id, v_tenant_id)
    where id = v_folio_id
      and (
        (property_id is null and v_property_id is not null)
        or (tenant_id is null and v_tenant_id is not null)
      );

    if v_group_id is not null and trim(v_group_id) <> '' then
      return v_folio_id;
    end if;
    if exists (
      select 1 from public.folio_charges c where c.folio_id = v_folio_id
    ) then
      return v_folio_id;
    end if;
    perform public.sync_folio_from_booking(p_booking_id, v_folio_id);
    return v_folio_id;
  end if;

  if v_group_id is not null and trim(v_group_id) <> '' then
    v_subtotal := 0;
  end if;

  v_status := case
    when coalesce(v_res_status, '') in ('Checked Out', 'Cancelled', 'No Show')
      then 'CLOSED'::public.folio_status
    else 'OPEN'::public.folio_status
  end;

  insert into public.folios (
    property_id,
    tenant_id,
    booking_id,
    group_id,
    guest_id,
    status,
    currency,
    subtotal,
    tax_total,
    discount_total,
    total_amount,
    paid_amount,
    balance_amount
  )
  values (
    v_property_id,
    v_tenant_id,
    p_booking_id,
    null,
    v_guest_id,
    v_status,
    'INR',
    v_subtotal,
    0,
    0,
    v_subtotal,
    0,
    v_subtotal
  )
  returning id into v_folio_id;

  return v_folio_id;
end;
$$;

-- ========== 4) ensure_folio_for_group stamps tenant_id too ==========
create or replace function public.ensure_folio_for_group(p_group_id text)
returns text
language plpgsql
security definer
as $$
declare
  v_folio_id text;
  v_guest_id text;
  v_property_id text;
  v_tenant_id text;
  v_status public.folio_status;
  v_grp_status text;
begin
  if p_group_id is null or trim(p_group_id) = '' then
    raise exception 'group_id is required' using errcode = 'P0001';
  end if;

  select id into v_folio_id
  from public.folios
  where group_id = p_group_id
    and booking_id is null
    and status = 'OPEN'::public.folio_status
  order by opened_at desc
  limit 1;

  select
    g.contact_guest_id,
    g.status::text,
    g.property_id,
    coalesce(g.tenant_id, p.tenant_id)
  into v_guest_id, v_grp_status, v_property_id, v_tenant_id
  from public.fo_groups g
  left join public.properties p on p.id = g.property_id
  where g.id = p_group_id;

  if not found then
    raise exception 'Group not found' using errcode = 'P0002';
  end if;

  if v_folio_id is not null then
    update public.folios
    set
      property_id = coalesce(property_id, v_property_id),
      tenant_id = coalesce(tenant_id, v_tenant_id)
    where id = v_folio_id
      and (
        (property_id is null and v_property_id is not null)
        or (tenant_id is null and v_tenant_id is not null)
      );
    return v_folio_id;
  end if;

  v_status := case
    when coalesce(v_grp_status, '') in ('Checked Out', 'Cancelled')
      then 'CLOSED'::public.folio_status
    else 'OPEN'::public.folio_status
  end;

  insert into public.folios (
    property_id,
    tenant_id,
    booking_id,
    group_id,
    guest_id,
    status,
    currency,
    subtotal,
    tax_total,
    discount_total,
    total_amount,
    paid_amount,
    balance_amount
  )
  values (
    v_property_id,
    v_tenant_id,
    null,
    p_group_id,
    v_guest_id,
    v_status,
    'INR',
    0, 0, 0, 0, 0, 0
  )
  returning id into v_folio_id;

  return v_folio_id;
end;
$$;

grant execute on function public.ensure_folio_for_booking(text, text) to anon, authenticated;
grant execute on function public.ensure_folio_for_group(text) to anon, authenticated;

-- ========== 5) Reload PostgREST schema cache ==========
notify pgrst, 'reload schema';
