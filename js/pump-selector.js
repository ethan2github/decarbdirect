(function (root) {
  "use strict";

  // Liquid temperature limit of each wetted material, C (indicative).
  var MATERIAL_TMAX = { ci: 120, ss304: 120, ss316l: 120, duplex: 120, pvdf: 100, pp: 70, pvc: 50 };

  // Price of each material relative to cast iron (indicative).
  var MATERIAL_COST = { ci: 1, pvc: 1, pp: 1.1, ss304: 1.4, pvdf: 1.5, ss316l: 1.6, duplex: 2.4 };
  var YEARS = 10;
  var ENGINEERING_WEIGHT = 0.6;

  function clamp01(x) { return Math.max(0, Math.min(1, x)); }
  function isPD(p) { return p.q_max !== undefined; }

  // Checks flow and head. Returns null if the pump cannot do the duty,
  // otherwise {score, why}. score is null unless both flow and head are given.
  function duty(p, q, h) {
    var why = [];
    if (isPD(p)) {
      if (q && (q < p.q_min || q > p.q_max)) return null;
      if (h && h > p.h_max) return null;
      if (!q || !h) return { score: null, why: why };
      var u = q / p.q_max, uh = h / p.h_max;
      var flowScore = clamp01(1 - Math.abs(u - 0.65) / 0.65);
      var headScore = uh <= 0.8 ? 1 : 1 - 0.5 * (uh - 0.8) / 0.2;
      why.push(["why_range", Math.round(u * 100)], ["why_pressure", Math.round(uh * 100)]);
      return { score: Math.round(100 * (0.6 * flowScore + 0.4 * headScore)), why: why };
    }
    // Curve approximated as a parabola through shutoff and BEP,
    // usable from 30% to 130% of BEP flow.
    var r = q ? q / p.q_bep : null;
    if (q && (r < 0.3 || r > 1.3)) return null;
    var available = q ? p.h_shutoff - (p.h_shutoff - p.h_bep) * r * r : p.h_shutoff;
    if (h && h > available) return null;
    if (!q || !h) return { score: null, why: why };
    var spare = (available - h) / h;
    why.push(["why_bep", Math.round(r * 100)], ["why_head", Math.round(spare * 100)]);
    return {
      score: Math.round(100 * (0.6 * clamp01(1 - Math.abs(r - 1) / 0.7) + 0.4 * clamp01(1 - spare))),
      why: why
    };
  }

  // Estimated purchase + energy + maintenance over YEARS, not discounted.
  function cost(p, materials, density, c) {
    function cheapest(list) { return Math.min.apply(null, list.map(function (m) { return MATERIAL_COST[m]; })); }
    var price = p.price * cheapest(materials) / cheapest(p.materials);
    var head = c.head, eta = p.eta;
    if (!isPD(p)) {
      var r = c.flow / p.q_bep;
      eta = p.eta * (1 - (1 - r) * (1 - r));
      // Without a VFD the surplus head is throttled away, so it is still paid for.
      if (p.features.indexOf("vfd") < 0) head = p.h_shutoff - (p.h_shutoff - p.h_bep) * r * r;
    }
    var kw = density * 9.81 * (c.flow / 3600) * head / eta / 1000;
    var energy = kw * c.hours * c.tariff;
    return { price: price, energy: energy, total: price + YEARS * (energy + p.maint) };
  }

  // Every condition is must-meet: a product is either excluded (with the first
  // reason it fails) or kept and scored.
  function select(pumps, fluids, c) {
    var fluid = fluids.filter(function (f) { return f.id === c.fluid; })[0];
    var results = [], excluded = {};
    pumps.forEach(function (p) {
      function drop(reason) { excluded[reason] = (excluded[reason] || 0) + 1; }
      if (c.brands.length && c.brands.indexOf(p.brand) < 0) return drop("brand");
      if (c.types.length && c.types.indexOf(p.type) < 0) return drop("type");
      if (fluid && fluid.types && fluid.types.indexOf(p.type) < 0) return drop("type");
      var materials = p.materials.filter(function (m) {
        return (!fluid || fluid.materials.indexOf(m) >= 0) &&
          (!c.materials.length || c.materials.indexOf(m) >= 0);
      });
      if (!materials.length) return drop("material");
      if (c.temp !== null) {
        if (c.temp > p.t_max) return drop("temp");
        materials = materials.filter(function (m) { return c.temp <= MATERIAL_TMAX[m]; });
        if (!materials.length) return drop("temp");
      }
      if (!c.features.every(function (f) { return p.features.indexOf(f) >= 0; })) return drop("feature");
      var d = duty(p, c.flow, c.head);
      if (!d) return drop("duty");
      results.push({ pump: p, materials: materials, score: d.score, why: d.why, cost: null, rank: null });
    });

    // Overall ranking needs the duty point. Engineering = duty fit and type
    // suitability; economics = lowest 10-year cost among matches / this cost.
    if (c.flow && c.head) {
      var service = fluid || fluids.filter(function (f) { return f.id === "water"; })[0];
      results.forEach(function (x) { x.cost = cost(x.pump, x.materials, service.density, c); });
      var lowest = Math.min.apply(null, results.map(function (x) { return x.cost.total; }));
      results.forEach(function (x) {
        x.engineering = Math.round(0.6 * x.score + 0.4 * service.suitability[x.pump.type]);
        x.economy = Math.round(100 * lowest / x.cost.total);
        x.rank = Math.round(ENGINEERING_WEIGHT * x.engineering + (1 - ENGINEERING_WEIGHT) * x.economy);
      });
    }

    function byName(a, b) {
      return a.pump.brand.localeCompare(b.pump.brand) || a.pump.model.localeCompare(b.pump.model);
    }
    function byFit(a, b) { return (b.score || 0) - (a.score || 0); }
    function byRec(a, b) { return (b.rank || 0) - (a.rank || 0); }
    function byCost(a, b) { return a.cost && b.cost ? a.cost.total - b.cost.total : 0; }
    results.sort(function (a, b) {
      if (c.sort === "brand") return byName(a, b);
      if (c.sort === "cost") return byCost(a, b) || byName(a, b);
      if (c.sort === "fit") return byFit(a, b) || byRec(a, b) || byName(a, b);
      return byRec(a, b) || byFit(a, b) || byName(a, b);
    });
    return { results: results, excluded: excluded };
  }

  if (typeof module !== "undefined") { module.exports = { select: select, duty: duty }; return; }

  var box = root.document.getElementById("pump-selector");
  if (!box) return;
  var data = JSON.parse(root.document.getElementById("pump-data").textContent);
  var t = data.text;
  var form = box.querySelector("form");
  var list = box.querySelector(".ps-results");

  function el(tag, cls, text) {
    var e = root.document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }
  function number(name) {
    var v = parseFloat(form.elements[name].value);
    return isNaN(v) || v < 0 ? null : v;
  }
  function checked(name) {
    return Array.prototype.map.call(form.querySelectorAll('input[name="' + name + '"]:checked'),
      function (i) { return i.value; });
  }
  function matName(m) {
    return t["mat_" + m] || { ss304: "SS304", ss316l: "SS316L", duplex: "Duplex", pvdf: "PVDF", pp: "PP", pvc: "PVC" }[m];
  }

  function money(v) { return "USD " + (v < 1000 ? Math.round(v) : Math.round(v / 100) * 100).toLocaleString("en-US"); }

  function card(r, best) {
    var p = r.pump, c = el("div", "ps-card");
    var score = el("div", "ps-score" + (r.rank === null ? " ps-score-empty" : ""));
    score.appendChild(el("strong", "", r.rank === null ? "–" : String(r.rank)));
    score.appendChild(el("span", "", t.overall));
    c.appendChild(score);

    var body = el("div", "ps-body");
    var title = el("h4", "", p.brand + " " + p.model);
    if (best) title.appendChild(el("span", "ps-badge", t.recommended));
    body.appendChild(title);
    body.appendChild(el("div", "ps-meta", t["type_" + p.type] + " · " + r.materials.map(matName).join(", ")));
    body.appendChild(el("div", "ps-meta", isPD(p)
      ? p.q_min + "–" + p.q_max + " m³/h · ≤ " + p.h_max + " m"
      : "BEP " + p.q_bep + " m³/h @ " + p.h_bep + " m"));
    if (r.cost) {
      body.appendChild(el("div", "ps-meta", t.engineering + " " + r.engineering + " · " + t.economy + " " + r.economy));
      body.appendChild(el("div", "ps-meta", t.price + " " + money(r.cost.price) + " · " +
        t.energy + " " + money(r.cost.energy) + " · " + t.total + " " + money(r.cost.total)));
    }
    if (p.features.length) {
      var tags = el("div");
      p.features.forEach(function (f) { tags.appendChild(el("span", "ps-tag", t["feature_" + f])); });
      body.appendChild(tags);
    }
    if (r.why.length) {
      body.appendChild(el("div", "ps-why", r.why.map(function (w) {
        return t[w[0]].replace("{p}", w[1]);
      }).join(" · ")));
    }
    c.appendChild(body);
    return c;
  }

  function render() {
    var out = select(data.pumps, data.fluids, {
      flow: number("flow"), head: number("head"), temp: number("temp"),
      fluid: form.elements.fluid.value,
      materials: checked("material"), types: checked("type"),
      features: checked("feature"), brands: checked("brand"),
      hours: Math.min(number("hours") === null ? 4000 : number("hours"), 8760),
      tariff: number("tariff") === null ? 0.08 : number("tariff"),
      sort: box.querySelector("select[name=sort]").value
    });
    box.querySelector(".ps-count").textContent = out.results.length + " " + t.matching;
    var reasons = Object.keys(out.excluded).map(function (k) { return out.excluded[k] + " " + t["reason_" + k]; });
    box.querySelector(".ps-hidden").textContent = reasons.length ? t.hidden + ": " + reasons.join(", ") : "";
    box.querySelector(".ps-need-duty").hidden = number("flow") !== null && number("head") !== null;
    list.textContent = "";
    if (!out.results.length) list.appendChild(el("p", "alert alert-warning", t.none));
    var top = Math.max.apply(null, out.results.map(function (r) { return r.rank || 0; }));
    out.results.forEach(function (r) { list.appendChild(card(r, top > 0 && r.rank === top)); });
  }

  form.addEventListener("input", render);
  form.addEventListener("change", render);
  form.addEventListener("submit", function (e) { e.preventDefault(); });
  form.addEventListener("reset", function () { root.setTimeout(render, 0); });
  box.querySelector("select[name=sort]").addEventListener("change", render);
  render();
})(typeof window !== "undefined" ? window : null);
