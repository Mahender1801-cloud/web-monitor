-- Funnel fix (the live DB had reverted to the old version):
--  * "Purchased" counted only orders with an EXACT cart stamp (rum_session), so it showed 7 when 20 orders were placed.
--    It now counts net orders in the window (no R- returns / E- exchanges) = the Orders tile.
--  * "Clicked checkout" ignored the Buy Now button (event buy_now), which skips the cart and is ~1/3 of orders.
--    It now counts checkout_click OR buy_now sessions.
--  * `buyers` = distinct linked sessions (exact or inferred), `views` = page views, for the session-level view.
create or replace function public.funnel_stats(p_from timestamptz, p_to timestamptz)
returns json language plpgsql stable
set statement_timeout = '20s'
as $$
declare result json;
begin
  with r as materialized (
    select session_id, path from public.rum_events
    where created_at >= p_from and created_at <= p_to and session_id is not null
  ),
  f as materialized (
    select session_id, event_type from public.funnel_events
    where created_at >= p_from and created_at <= p_to
  ),
  o as (
    select rum_session, inferred_session from public.shop_orders
    where created_at >= p_from and created_at <= p_to
      and coalesce(order_number,'') not ilike 'R-%'
      and coalesce(order_number,'') not ilike 'E-%'
  )
  select json_build_object(
    'sessions',       (select count(distinct session_id) from r),
    'views',          (select count(*) from r),
    'viewed_product', (select count(distinct session_id) from r where path like '/products%'),
    'viewed_cart',    (select count(distinct session_id) from (
                          select session_id from r where path like '/cart%'
                          union all
                          select session_id from f where event_type = 'view_cart'
                        ) x),
    'added_to_cart',  (select count(distinct session_id) from f where event_type = 'add_to_cart'),
    'checkout_click', (select count(distinct session_id) from f where event_type in ('checkout_click','buy_now')),
    'purchased',      (select count(*) from o),
    'buyers',         (select count(distinct coalesce(rum_session, inferred_session))
                         from o where coalesce(rum_session, inferred_session) is not null)
  ) into result;
  return result;
end;
$$;
grant execute on function public.funnel_stats(timestamptz, timestamptz) to anon;
