-- Close leftover OPEN F&B orders/sessions whose bill is already PAID.
-- Fixes blank tables that still reopen old KOTs on click.
-- Safe to re-run.

update public.fb_orders o
set
  lifecycle_status = 'CLOSED',
  status = 'Settled',
  paid_at = coalesce(o.paid_at, to_char(now(), 'DD Mon YYYY, HH24:MI'))
from public.fb_bills b
where b.order_id = o.id
  and upper(coalesce(b.payment_status, '')) = 'PAID'
  and upper(coalesce(o.lifecycle_status, 'OPEN')) = 'OPEN';

update public.fb_table_sessions s
set
  status = 'CLOSED',
  closed_at = coalesce(s.closed_at, now())
where upper(coalesce(s.status, '')) = 'OPEN'
  and not exists (
    select 1
    from public.fb_orders o
    where o.session_id = s.id
      and upper(coalesce(o.lifecycle_status, 'OPEN')) = 'OPEN'
  );
