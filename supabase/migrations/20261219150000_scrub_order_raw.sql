-- shop_orders.raw is publicly readable (anon key). CSV backfills stored the order's Note Attributes
-- verbatim, which include the buyer's IP address, user agent, cart token and payment txn ids.
-- Keep only campaign (utm_*), session-link (_rum_*) and landing-page lines.
update public.shop_orders so
set raw = jsonb_set(so.raw, '{note_attributes}',
      coalesce(to_jsonb(nullif((
        select string_agg(l, E'\n') from unnest(string_to_array(so.raw->>'note_attributes', E'\n')) l
        where l ~* '^(utm_[a-z_]+|_rum_sid|_rum_gid|landing_page_url):'), '')), 'null'::jsonb))
where so.raw ? 'note_attributes' and so.raw->>'note_attributes' is not null
  and so.raw->>'note_attributes' ~* '(ipv4_address|user_agent|shopifyCartToken|txn_id|additional_charge)';
