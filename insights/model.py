"""
Shopper-behaviour insight model (Hashtag Eyewear Site Monitor).

Trains on YOUR OWN session history (Docker archive: RUM + funnel + health events) and answers:
  "what is stopping shoppers on this site, how many carts does each problem cost per day,
   and what should we do first?"

Two models, one honest method:
  * Logistic regression WITH CONTROLS (device, OS, browser, connection, traffic source, landing
    page, product, hour, engagement). An issue's effect is the coefficient on its flag *after*
    those controls - that is what stops "people who click a lot also buy more" from reading as
    "dead clicks help sales". Coefficients come with standard errors, so weak effects are not
    reported as findings.
  * Gradient boosting, validated OUT OF TIME (trained Jul-Sep, tested on Dec) so we know whether
    the model generalises before anyone trusts the report.
Outcomes are add-to-cart and checkout-click (recorded for every session). Paid orders are NOT a
training label: only ~40% of orders carry a session id, so "no order" would be wrong most of the time.

  python insights/model.py                 # report for yesterday (IST)
  python insights/model.py 2026-12-18      # report for a given IST day
Outputs insights/out/report_<day>.json and .md
"""
import sys, os, json, math, subprocess, datetime as dt
import numpy as np, pandas as pd
from sklearn.linear_model import LogisticRegression
from sklearn.ensemble import HistGradientBoostingClassifier
from sklearn.metrics import roc_auc_score

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, 'out'); os.makedirs(OUT, exist_ok=True)
CSV = os.path.join(HERE, 'sessions.csv')

def ncdf(z): return 0.5 * (1 + math.erf(z / math.sqrt(2)))

def extract(force=False):
    if not force and os.path.exists(CSV) and (dt.datetime.now().timestamp() - os.path.getmtime(CSV)) < 6 * 3600: return
    q = ' '.join(l for l in open(os.path.join(HERE, 'sessions.sql'), encoding='utf8').read().splitlines() if not l.strip().startswith('--'))
    with open(CSV, 'wb') as f:
        r = subprocess.run(['docker', 'exec', '-i', 'wm-archive-db', 'psql', '-U', 'monitor', '-d', 'monitor', '-c', f'copy ({q}) to stdout with csv header'],
                           stdout=f, stderr=subprocess.PIPE)
    if r.returncode: raise SystemExit('extract failed: ' + r.stderr.decode()[:300])

def prep(d):
    d = d.copy()
    d = d[~d.os.isin(['Linux', 'Other'])]          # data-centre / headless traffic that slips past the bot flag
    d['lcp_first'] = d.lcp_first.fillna(d.lcp_first.median())
    d['f_slow_lcp'] = (d.lcp_first > 2500).astype(int)
    d['f_slow_inp'] = (d.inp_max.fillna(0) > 200).astype(int)
    d['f_layout_shift'] = (d.cls_max.fillna(0) > 0.1).astype(int)
    d['f_slow_ttfb'] = (d.ttfb_max.fillna(0) > 800).astype(int)
    d['f_js_error'] = (d.js_err > 0).astype(int)
    d['f_snapmint_fail'] = (d.snapmint_fail > 0).astype(int)
    d['f_wigzo_fail'] = (d.wigzo_fail > 0).astype(int)
    d['f_notify_fail'] = (d.notify_fail > 0).astype(int)
    d['f_rage_click'] = (d.rage > 0).astype(int)
    d['f_dead_click'] = (d.dead > 0).astype(int)
    d['f_dead_swatch'] = (d.dead_swatch > 0).astype(int)
    d['f_rapid_back'] = (d.rapid_back > 0).astype(int)
    d['f_slow_network'] = d.conn.isin(['2g', 'slow-2g', '3g']).astype(int)
    d['land'] = np.where(d.landing == '/', 'home', np.where(d.landing.fillna('').str.startswith('/products/'), 'product',
                 np.where(d.landing.fillna('').str.startswith('/collections'), 'collection', 'other')))
    d['prod'] = np.where(d.land == 'product', d.landing.fillna('').str.split('/').str[2].str[:34], 'none')
    d['hrb'] = (d.hr // 4).astype(str)
    d['era'] = np.where(d.d >= '2026-12-01', 'dec', 'earlier')
    d['lpv'] = np.log1p(d.pv); d['ltop'] = np.log1p(d.top_total.fillna(0) / 1000.0)
    return d

FLAGS = ['f_slow_lcp', 'f_slow_inp', 'f_layout_shift', 'f_slow_ttfb', 'f_js_error', 'f_snapmint_fail', 'f_wigzo_fail',
         'f_notify_fail', 'f_rage_click', 'f_dead_click', 'f_dead_swatch', 'f_rapid_back', 'f_slow_network']
CATS = ['device', 'os', 'browser', 'src', 'land', 'prod', 'hrb', 'era']

def design(d, cols=None, top=None):
    top = top or {c: d[c].value_counts().head(12).index.tolist() for c in ['src', 'prod', 'browser']}
    X = pd.DataFrame(index=d.index)
    for c in FLAGS: X[c] = d[c]
    X['lpv'] = d.lpv; X['ltop'] = d.ltop
    for c in CATS:
        v = d[c].astype(str)
        if c in top: v = v.where(v.isin(top[c]), 'other')
        X = X.join(pd.get_dummies(v, prefix=c, drop_first=False).astype(int))
    if cols is not None: X = X.reindex(columns=cols, fill_value=0)
    return X, top

def fit_logit(X, y):
    m = LogisticRegression(C=1e6, max_iter=500); Xv = X.values.astype(float)
    mu, sd = Xv.mean(0), Xv.std(0); sd[sd == 0] = 1
    # drop one dummy per category implicitly through tiny ridge; standard errors from the Fisher information
    m = LogisticRegression(C=2.0, max_iter=800).fit((Xv - mu) / sd, y)
    p = m.predict_proba((Xv - mu) / sd)[:, 1]
    Z = np.column_stack([np.ones(len(Xv)), Xv])           # unstandardised design for interpretable coefficients
    w = p * (1 - p); beta = np.concatenate([[m.intercept_[0] - (m.coef_[0] / sd * mu).sum()], m.coef_[0] / sd])
    H = Z.T @ (Z * w[:, None]) + np.eye(Z.shape[1]) * 1e-3
    se = np.sqrt(np.diag(np.linalg.inv(H)))
    return beta, se, mu, sd

def predict(beta, Xv):
    z = beta[0] + Xv.astype(float) @ beta[1:]
    return 1 / (1 + np.exp(-z))

ACTIONS = {
 'f_slow_lcp':      ('Slow first screen (LCP over 2.5 s)', 'Speed up the main product image: preload it, serve the right size/WebP, drop the slider on mobile. Check the hero image on the home page.'),
 'f_slow_inp':      ('Taps feel laggy (INP over 200 ms)', 'Cut heavy JavaScript on product pages: defer chat, review and popup apps; split long tasks.'),
 'f_layout_shift':  ('Page jumps while loading (CLS over 0.1)', 'Reserve space for images, banners and the sticky bar so nothing shifts under the thumb.'),
 'f_slow_ttfb':     ('Slow server response (over 0.8 s)', 'Check theme/app server time and caching; remove apps that call out before the page renders.'),
 'f_js_error':      ('JavaScript errors on the page', 'Fix the top error messages in the Health tab; they can silently break buttons.'),
 'f_snapmint_fail': ('Snapmint (EMI) script failed to load', 'Check the Snapmint embed and its domain allow-list; confirm EMI shows on mobile Safari and Chrome.'),
 'f_wigzo_fail':    ('Wigzo script failed to load', 'Remove or fix the Wigzo engage_360 script if you do not rely on it.'),
 'f_notify_fail':   ('NotifyVisitors script failed to load', 'Fix or remove the NotifyVisitors settings call.'),
 'f_rage_click':    ('Rage clicks (shopper hammering something)', 'Find the element in the Health tab; usually an image arrow or button that is slow or dead.'),
 'f_dead_click':    ('Dead clicks (tap did nothing)', 'Make every tappable thing respond: swatches, size guide, sticky bar, menu buttons.'),
 'f_dead_swatch':   ('Colour swatch taps do nothing', 'Fix the variant swatches so tapping a colour instantly changes image, price and stock.'),
 'f_rapid_back':    ('Left within seconds (rapid back)', 'Ad-to-page mismatch or slow load: align creative with landing product, and speed up first paint.'),
 'f_slow_network':  ('Slow connection (2G/3G)', 'Serve lighter images and defer non-essential scripts for slow connections.'),
}

def main():
    day = sys.argv[1] if len(sys.argv) > 1 else (dt.datetime.utcnow() + dt.timedelta(hours=5, minutes=30) - dt.timedelta(days=1)).strftime('%Y-%m-%d')
    extract()
    raw = pd.read_csv(CSV); d = prep(raw)
    rep = {'day': day, 'generated': dt.datetime.utcnow().isoformat() + 'Z', 'training_sessions': int(len(d))}
    train = d[d.d != day]; today = d[d.d == day]
    if len(today) < 200: raise SystemExit(f'only {len(today)} sessions for {day} in the archive - run db_sync first')

    # ---- 1. is the model any good? out-of-time check ----------------------------------------
    quality = {}
    old, new = d[d.era == 'earlier'], d[d.era == 'dec']
    for tgt in ['atc', 'ck']:
        Xo, top = design(old); Xn, _ = design(new, Xo.columns.tolist(), top)
        gb = HistGradientBoostingClassifier(max_iter=150, learning_rate=0.08, max_depth=4, random_state=1).fit(Xo, old[tgt])
        # honest score: drop pageviews / time-on-page, which are partly a RESULT of adding to cart (leakage)
        drop = ['lpv', 'ltop']
        gb2 = HistGradientBoostingClassifier(max_iter=150, learning_rate=0.08, max_depth=4, random_state=1).fit(Xo.drop(columns=drop), old[tgt])
        base = new[tgt].mean()
        quality[tgt] = {'auc_trained_jul_sep_tested_dec': round(float(roc_auc_score(new[tgt], gb.predict_proba(Xn)[:, 1])), 3),
                        'auc_without_engagement': round(float(roc_auc_score(new[tgt], gb2.predict_proba(Xn.drop(columns=drop))[:, 1])), 3),
                        'base_rate_dec': round(float(base), 4)}
    rep['model_quality'] = quality

    # ---- 2. issue effects with controls, then what-if on the report day --------------------
    Xall, top = design(train)
    issues = []
    for tgt, label in [('atc', 'add to cart'), ('ck', 'checkout click')]:
        beta, se, mu, sd = fit_logit(Xall, train[tgt]); cols = Xall.columns.tolist()
        Xt, _ = design(today, cols, top); Xv = Xt.values.astype(float)
        p_now = predict(beta, Xv)
        for f in FLAGS:
            j = cols.index(f); b, s = beta[1 + j], se[1 + j + 1 - 1] if False else se[1 + j]
            z = b / s if s > 0 else 0.0; pval = 2 * (1 - ncdf(abs(z)))
            aff = Xv[:, j] == 1; n_aff = int(aff.sum())
            lost = 0.0
            if n_aff and b < 0 and pval < 0.05 and math.exp(b) <= 0.90:
                Xcf = Xv.copy(); Xcf[:, j] = 0
                lost = float((predict(beta, Xcf)[aff] - p_now[aff]).sum())
            raw_with = float(today.loc[today[f] == 1, tgt].mean()) if n_aff else None
            raw_without = float(today.loc[today[f] == 0, tgt].mean())
            issues.append({'flag': f, 'target': tgt, 'target_label': label, 'sessions_affected': n_aff,
                           'share_of_sessions': round(n_aff / len(today), 3), 'odds_ratio': round(math.exp(b), 2),
                           'p_value': round(pval, 4), 'direction': 'hurts' if (b < 0 and pval < 0.05 and math.exp(b) <= 0.90) else ('too small to matter' if (b < 0 and pval < 0.05) else ('helps/neutral' if pval < 0.05 else 'no measurable effect')),
                           'est_lost_per_day': round(lost, 1), 'raw_rate_with': None if raw_with is None else round(raw_with, 4), 'raw_rate_without': round(raw_without, 4)})
    rep['issues'] = sorted(issues, key=lambda r: -r['est_lost_per_day'])

    # ---- 3. segments doing worse than the model expects ------------------------------------
    beta, se, mu, sd = fit_logit(Xall, train['atc']); cols = Xall.columns.tolist()
    Xt, _ = design(today, cols, top); today = today.assign(p=predict(beta, Xt.values.astype(float)))
    seg = []
    for col, name in [('src', 'traffic source'), ('prod', 'product page'), ('land', 'landing type'), ('browser', 'browser')]:
        for k, g in today.groupby(col):
            if len(g) < 120 or k in ('none',): continue
            obs, exp = g.atc.sum(), g.p.sum(); var = (g.p * (1 - g.p)).sum()
            z = (obs - exp) / math.sqrt(var) if var > 0 else 0
            seg.append({'kind': name, 'name': str(k), 'sessions': int(len(g)), 'add_to_cart_rate': round(float(g.atc.mean()), 4),
                        'expected_rate': round(float(g.p.mean()), 4), 'z': round(float(z), 2), 'carts_gap': round(float(obs - exp), 1)})
    rep['segments_under'] = sorted([s for s in seg if s['z'] < -1.64], key=lambda s: s['carts_gap'])[:8]
    rep['segments_over'] = sorted([s for s in seg if s['z'] > 1.64], key=lambda s: -s['carts_gap'])[:5]

    # ---- 4. why add-to-carters do not reach checkout ---------------------------------------
    atc_only = train[train.atc == 1]; tdy = today[today.atc == 1]
    rep['atc_to_checkout'] = {'sessions_with_atc': int(len(tdy)), 'reached_checkout': int(tdy.ck.sum()),
                              'rate': round(float(tdy.ck.mean()), 3) if len(tdy) else None}

    # ---- 5. headline numbers for the day ---------------------------------------------------
    rep['day_summary'] = {'sessions': int(len(today)), 'add_to_cart_sessions': int(today.atc.sum()), 'checkout_sessions': int(today.ck.sum()),
                          'mobile_share': round(float((today.device == 'mobile').mean()), 3), 'bounce_rate': round(float(today.bounced.mean()), 3),
                          'median_lcp_ms': int(today.lcp_first.median())}
    rep['caveats'] = ['Effects are associations after controls, not proof of cause: confirm a fix by watching the same metric afterwards.',
                      'Linux / unknown-OS traffic is excluded as probable automated visits.',
                      'Outcomes are add-to-cart and checkout click. Payment completion inside Shiprocket is not observable per session.']
    with open(os.path.join(OUT, f'report_{day}.json'), 'w', encoding='utf8') as f: json.dump(rep, f, indent=1)
    write_md(rep)
    publish(rep)
    if sys.stdout.isatty() or os.environ.get('INSIGHT_PRINT'): print(open(os.path.join(OUT, f'report_{day}.md'), encoding='utf8').read())

def write_md(rep):
    L = [f"# Shopper behaviour report - {rep['day']}", '',
         f"Trained on {rep['training_sessions']:,} sessions. Out-of-time check (train Jul-Sep, test Dec): "
         + ', '.join(f"{k}: {v['auc_without_engagement']} (honest) / {v['auc_trained_jul_sep_tested_dec']} (with page-views)" for k, v in rep['model_quality'].items()) + ' AUC; 0.5 = guess, 1 = perfect.', '']
    s = rep['day_summary']
    L += [f"**Day:** {s['sessions']:,} sessions, {s['add_to_cart_sessions']} added to cart, {s['checkout_sessions']} reached checkout, "
          f"{int(s['mobile_share']*100)}% mobile, median LCP {s['median_lcp_ms']} ms.", '', '## What is costing you carts (fix in this order)', '']
    seen = set(); rank = 0
    for i in rep['issues']:
        if i['target'] != 'atc' or i['est_lost_per_day'] <= 0 or i['flag'] in seen: continue
        seen.add(i['flag']); rank += 1; t, a = ACTIONS[i['flag']]
        L += [f"{rank}. **{t}** - {i['sessions_affected']:,} sessions ({int(i['share_of_sessions']*100)}%), about **{i['est_lost_per_day']:.0f} add-to-carts lost per day** (odds x{i['odds_ratio']}, p={i['p_value']}).", f"   - Do: {a}"]
        if rank >= 6: break
    if not seen: L.append('No issue shows a measurable negative effect today.')
    ck = [i for i in rep['issues'] if i['target'] == 'ck' and i['est_lost_per_day'] > 0][:3]
    if ck: L += ['', '## Costing checkout clicks', ''] + [f"- {ACTIONS[i['flag']][0]}: ~{i['est_lost_per_day']:.0f}/day (odds x{i['odds_ratio']})" for i in ck]
    if rep['segments_under']:
        L += ['', '## Doing worse than the model expects', '']
        L += [f"- {x['kind']} **{x['name'][:40]}**: {x['add_to_cart_rate']*100:.1f}% add-to-cart vs {x['expected_rate']*100:.1f}% expected ({x['sessions']} sessions, ~{abs(x['carts_gap']):.0f} carts short)" for x in rep['segments_under']]
    if rep['segments_over']:
        L += ['', '## Beating expectations (learn from these)', '']
        L += [f"- {x['kind']} **{x['name'][:40]}**: {x['add_to_cart_rate']*100:.1f}% vs {x['expected_rate']*100:.1f}% expected ({x['sessions']} sessions)" for x in rep['segments_over']]
    a = rep['atc_to_checkout']; L += ['', f"**Cart to checkout:** {a['reached_checkout']} of {a['sessions_with_atc']} add-to-cart sessions reached checkout ({int((a['rate'] or 0)*100)}%).", '', '## Read this first', ''] + [f'- {c}' for c in rep['caveats']]
    open(os.path.join(OUT, f"report_{rep['day']}.md"), 'w', encoding='utf8').write('\n'.join(L) + '\n')

def publish(rep):
    """Upsert the report into Supabase (table insight_reports) so the dashboard can show it. Silent if no key."""
    import urllib.request
    env = {}
    try:
        for l in open(os.path.join(HERE, '..', 'docker', '.env'), encoding='utf8'):
            if '=' in l and not l.startswith('#'):
                k, v = l.strip().split('=', 1); env[k] = v.strip().strip('"')
    except OSError: pass
    url, key = os.environ.get('SUPABASE_URL') or env.get('SUPABASE_URL'), os.environ.get('SUPABASE_SERVICE_KEY') or env.get('SUPABASE_SERVICE_KEY')
    if not (url and key): print('(not published: no Supabase key)'); return
    body = json.dumps([{'day': rep['day'], 'generated_at': rep['generated'], 'report': rep}]).encode()
    req = urllib.request.Request(url.rstrip('/') + '/rest/v1/insight_reports?on_conflict=day', data=body, method='POST',
        headers={'apikey': key, 'Authorization': 'Bearer ' + key, 'Content-Type': 'application/json', 'Prefer': 'resolution=merge-duplicates,return=minimal'})
    for a in range(4):
        try: urllib.request.urlopen(req, timeout=60); print('published to Supabase'); return
        except Exception as e: err = e
    print('publish failed:', err)

if __name__ == '__main__': main()
