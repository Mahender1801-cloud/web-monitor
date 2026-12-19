-- One row per human session: behaviour features + outcomes. Only date ranges where funnel beacons exist
-- (27 Jul-14 Sep 2026 and 14 Dec 2026 onward), otherwise "no add-to-cart" would just mean "not recorded".
with r as (
  select session_id,
    min(created_at) t0,
    count(*) pv,
    (array_agg(path order by created_at))[1] landing,
    (array_agg(device order by created_at))[1] device,
    (array_agg(os order by created_at))[1] os,
    (array_agg(browser order by created_at))[1] browser,
    (array_agg(connection order by created_at))[1] conn,
    (array_agg(coalesce(nullif(utm_source,''), case when referrer is null or referrer='' then 'direct' else regexp_replace(referrer,'^https?://(www\.)?([^/]+).*','\2') end) order by created_at))[1] src,
    (array_agg(lcp order by created_at))[1] lcp_first,
    max(lcp) lcp_max, max(inp) inp_max, max(cls) cls_max, max(ttfb) ttfb_max,
    coalesce(sum(time_on_page),0) top_total,
    bool_or(is_bounce) bounced,
    (array_agg(viewport order by created_at))[1] viewport
  from rum_events_all
  where is_bot is not true and ((created_at>='2026-07-28' and created_at<'2026-09-14') or created_at>='2026-12-14 18:30+00')
  group by session_id),
f as (
  select session_id,
    bool_or(event_type='add_to_cart') atc,
    bool_or(event_type in ('checkout_click','buy_now')) ck
  from funnel_events group by session_id),
h as (
  select session_id,
    count(*) filter (where kind='js_error') js_err,
    count(*) filter (where kind='js_error' and detail ilike '%snapmint%') snapmint_fail,
    count(*) filter (where kind='js_error' and detail ilike '%wigzo%') wigzo_fail,
    count(*) filter (where kind='js_error' and detail ilike '%notifyvisitors%') notify_fail,
    count(*) filter (where kind='rage_click') rage,
    count(*) filter (where kind='dead_click') dead,
    count(*) filter (where kind='dead_click' and detail ilike '%swatch%') dead_swatch,
    count(*) filter (where kind='rapid_back') rapid_back
  from health_events group by session_id),
o as (select distinct rum_session session_id, 1 ordered from shop_orders where rum_session is not null)
select r.session_id, to_char(r.t0 at time zone 'Asia/Kolkata','YYYY-MM-DD') d, extract(hour from r.t0 at time zone 'Asia/Kolkata')::int hr,
  r.pv, r.landing, r.device, r.os, r.browser, r.conn, r.src, r.lcp_first, r.lcp_max, r.inp_max, r.cls_max, r.ttfb_max, r.top_total,
  r.bounced::int bounced, r.viewport,
  coalesce(h.js_err,0) js_err, coalesce(h.snapmint_fail,0) snapmint_fail, coalesce(h.wigzo_fail,0) wigzo_fail, coalesce(h.notify_fail,0) notify_fail,
  coalesce(h.rage,0) rage, coalesce(h.dead,0) dead, coalesce(h.dead_swatch,0) dead_swatch, coalesce(h.rapid_back,0) rapid_back,
  coalesce(f.atc,false)::int atc, coalesce(f.ck,false)::int ck, coalesce(o.ordered,0) ordered
from r left join f using(session_id) left join h using(session_id) left join o using(session_id)
