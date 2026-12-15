# Fuel Tracker

A mobile-friendly, multi-vehicle fuel tracker with shared Supabase storage and hourly Kuttabul Road House Diesel/U91 price tracking.

## One-time setup

1. In the Supabase SQL editor, run `supabase-schema.sql` once.
2. In GitHub repository settings, add an Actions secret named `FUEL_API_TOKEN` containing the Queensland Fuel Price Reporting API subscriber token.
3. Upload all files to the repository and enable GitHub Pages (deploy from the default branch/root).
4. Run the **Kuttabul Fuel Tracker** workflow manually once. It then runs hourly and updates `fuel_history.csv` and `fuel_prices.png`.

`config.js` contains only the Supabase project URL and browser-safe publishable key. Never put the private fuel API token in that file.

## Data behaviour

- Vehicles and fill-ups are stored in Supabase and shared across browsers using the configured workspace.
- A local cache keeps the app usable if Supabase is temporarily unavailable.
- Existing `fuelTracker.data.v2` data is uploaded on the first successful connection when the cloud tables are empty.
- Older `fuelTracker.entries.v1` fill-ups are moved into the first vehicle created, preserving the original migration behaviour.

## Files

- `index.html`, `styles.css`, `app.js`, `config.js`: GitHub Pages app
- `supabase-schema.sql`: database tables, indexes, permissions and row-level security policies
- `fuel_tracker.py`: fetches Kuttabul prices using the private Actions secret
- `make_graph.py`: generates the downloadable PNG graph
- `fuel_history.csv`: history used by the in-app graph
- `.github/workflows/fuel_tracker.yml`: hourly collection automation

## Full and partial fills

- Choose **Partial Fill** for a top-up that does not leave the tank full. Enter kilometres since the immediately preceding fill (even if it was partial), not since the last full tank.
- A partial fill still counts immediately towards spending, litres purchased and recorded distance. Its litres, kilometres and spend join the following full fill for the next completed full-to-full cycle.
- A newly recorded vehicle needs an opening full tank before it can measure its first cycle. Existing, unclassified history keeps the old full-fill assumption; edit any historical top-up to mark it partial. No records are automatically rewritten.
- Each period’s purchases are counted by purchase date. Rates use whole cycles ending in the selected month/year, even if a cycle began earlier. Open cycles are excluded from rates and the trend.
- Use **Edit** on a fill to correct its type or amount. After deleting a fill between other records, check that the following fill's distance is measured from the preceding record now in the list; the app does not silently alter another record.

### Existing cloud installations

After approval, apply only `supabase/migrations/20261215090957_classify_fuel_fills.sql` to the Fuel Tracker database **before** deploying the updated frontend. Do not rerun the baseline schema on an existing project. The migration adds one nullable, constrained column; it does not update, delete, or backfill any records or change permissions. Old clients may still write unclassified records until refreshed, so reload the app on each device after release.

### Local tests

- `node --test tests/fill-cycles.test.cjs` for calculations.
- Start `python -m http.server 8067 --bind 127.0.0.1`, then run `python tests/fill-cycles-browser.py` with Playwright (and Chromium) installed. The test intercepts the cloud API before the first app load; no production requests are sent.
- `node --test tests/fill-schema.test.cjs` with `@electric-sql/pglite` available to Node checks fresh and migrated schemas in memory; no connection to Supabase is made.
