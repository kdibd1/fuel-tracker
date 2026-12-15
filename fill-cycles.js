/* Shared calculations for form previews, history, charts and dashboards. */
((root) => {
  'use strict';

  const value = (input, minimum, inclusive = false) => {
    if (input == null || input === '') return null;
    const n = Number(input);
    return Number.isFinite(n) && (inclusive ? n >= minimum : n > minimum) ? n : null;
  };
  const fillType = fill => fill.fillType === 'partial' || fill.fillType === 'full' ? fill.fillType : null;
  const purchaseCost = (litres, price) => Math.round((litres * price + Number.EPSILON) * 100) / 100;

  function newestFirst(entries) {
    return entries.slice().sort((a, b) =>
      String(b.date).localeCompare(String(a.date)) ||
      String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  }

  function buildCycles(entries) {
    const cycles = [];
    let hasOpeningFull = false;
    let pending = [];
    for (const fill of newestFirst(entries).reverse()) {
      const type = fillType(fill);
      if (type === 'partial') {
        pending.push(fill);
        continue;
      }

      // A first legacy fill preserves the old tracker’s assumption that the
      // recorded distance started at full. Explicit fills require a known
      // opening full; never infer a baseline after a leading partial.
      if (hasOpeningFull || (type === null && !pending.length && !cycles.length)) {
        const segments = [...pending, fill];
        const distances = segments.map(item => value(item.distance, 0, true));
        const litres = segments.map(item => value(item.litres, 0));
        const prices = segments.map(item => value(item.price, 0, true));
        const distance = distances.reduce((sum, n) => sum + n, 0);
        if (distance > 0 && distances.every(n => n !== null) && litres.every(n => n !== null)) {
          const volume = litres.reduce((sum, n) => sum + n, 0);
          const spend = prices.every(n => n !== null)
            ? prices.reduce((sum, price, i) => sum + purchaseCost(litres[i], price), 0)
            : null;
          cycles.push({ end: fill, distance, litres: volume, spend,
            use: volume / distance * 100, rate: spend === null ? null : spend / distance * 100 });
        }
      }
      hasOpeningFull = true;
      pending = [];
    }
    return { cycles, pending };
  }

  function totals(entries, cycles) {
    const result = { litres: 0, distance: 0, spend: 0, rateDistance: 0, rateSpend: 0, useDistance: 0, useLitres: 0, count: entries.length };
    for (const fill of entries) {
      const l = value(fill.litres, 0);
      const p = value(fill.price, 0, true);
      result.litres += l ?? 0;
      result.distance += value(fill.distance, 0, true) ?? 0;
      if (l !== null && p !== null) result.spend += purchaseCost(l, p);
    }
    for (const cycle of cycles) {
      result.useLitres += cycle.litres;
      result.useDistance += cycle.distance;
      if (cycle.spend !== null) {
        result.rateSpend += cycle.spend;
        result.rateDistance += cycle.distance;
      }
    }
    result.use = result.useDistance ? result.useLitres / result.useDistance * 100 : null;
    result.rate = result.rateDistance ? result.rateSpend / result.rateDistance * 100 : null;
    return result;
  }

  const api = { buildCycles, fillType, newestFirst, purchaseCost, totals };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.FuelFillCycles = api;
})(globalThis);
