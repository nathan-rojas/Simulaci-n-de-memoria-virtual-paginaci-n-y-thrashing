/* Motor DES: memoria virtual con paginación bajo demanda (navegador y Node). */
(function (root) {
  "use strict";
  const BASE = {
    M: 64, Nmax: 4, politica: "LRU", control: false, lambda: 4.0, disco: 2.0, cvDisco: 0.3,
    T: 60000, tRef: 0.2, quantum: 10, tFallo: 0.05, refsMedia: 800, refsCV: 0.4,
    vMin: 24, vMax: 48, locMin: 8, locMax: 16, fase: 400, pFuera: 0.005, pEscr: 0.2,
    delta: 200, sla: 1000
  };
  const ESCENARIOS = [
    ["1. Base (LRU)", {}],
    ["2. Reemplazo FIFO", { politica: "FIFO" }],
    ["3. Reemplazo Reloj", { politica: "CLOCK" }],
    ["4. Poca RAM (32 marcos)", { M: 32 }],
    ["5. Doble RAM (128 marcos)", { M: 128 }],
    ["6. Hora pico (λ = 5.5)", { lambda: 5.5 }],
    ["7. Pico + N máx = 12", { lambda: 5.5, Nmax: 12 }],
    ["8. Pico + N máx = 12 + WS", { lambda: 5.5, Nmax: 12, control: true }]
  ];
  function mulberry32(a) {
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function simular(cfg, semilla, traza) {
    const p = Object.assign({}, BASE, cfg);
    // Flujos separados: la carga de trabajo es la misma entre escenarios (números aleatorios comunes)
    const rLleg = mulberry32(semilla * 7919 + 1), rDisco = mulberry32(semilla * 104729 + 2);
    const exp = (r, m) => -m * Math.log(1 - r());
    const normal = r => Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());
    const logn = (r, m, cv) => { const s2 = Math.log(1 + cv * cv); return Math.exp(Math.log(m) - s2 / 2 + Math.sqrt(s2) * normal(r)); };
    const uni = (r, a, b) => a + Math.floor(r() * (b - a + 1));

    const marcos = Array.from({ length: p.M }, () => ({ proc: null, pag: -1, carga: 0, uso: 0, bit: 0, sucio: false, ocupado: false }));
    const cola = [], listos = [], activos = [], suspendidos = [], colaDisco = [];
    let t = 0, sello = 0, mano = 0, nid = 0;
    let cpu = null, finCPU = Infinity, disco = null, finDisco = Infinity;
    let sigLlegada = exp(rLleg, 1000 / p.lambda);
    const terminados = [], todos = [];
    let aUtil = 0, aSO = 0, aDisco = 0, aCola = 0, aSis = 0, aAct = 0, refs = 0, fallos = 0, escrituras = 0, suspensiones = 0;

    function nuevoProceso() {
      const r = mulberry32(semilla * 65537 + (++nid) * 31);
      const pr = {
        id: nid, r, llegada: t, inicio: -1, fin: -1, V: uni(r, p.vMin, p.vMax),
        L: uni(r, p.locMin, p.locMax), restantes: Math.max(50, Math.round(logn(r, p.refsMedia, p.refsCV))),
        vt: 0, finFase: 0, loc: [], marcoDe: new Map(), ultimo: new Map(), pendiente: null, ws: 0
      };
      pr.ws = pr.L;
      return pr;
    }
    function siguientePagina(pr) {
      if (pr.vt >= pr.finFase) {
        const bolsa = Array.from({ length: pr.V }, (_, i) => i);
        for (let i = 0; i < pr.L; i++) { const j = i + Math.floor(pr.r() * (pr.V - i)); const x = bolsa[i]; bolsa[i] = bolsa[j]; bolsa[j] = x; }
        pr.loc = bolsa.slice(0, pr.L);
        pr.finFase = pr.vt + 1 + Math.floor(exp(pr.r, p.fase));
      }
      const fuera = pr.r() < p.pFuera, u = pr.r(), escribe = pr.r() < p.pEscr;
      const pag = fuera ? Math.floor(u * pr.V) : pr.loc[Math.floor(pr.L * u * u)];
      return { pag, escribe };
    }
    function medirWS(pr) {
      if (pr.vt < p.delta) return;
      let n = 0;
      for (const v of pr.ultimo.values()) if (pr.vt - v <= p.delta) n++;
      pr.ws = n;
    }
    function elegirVictima() {
      for (let i = 0; i < p.M; i++) if (!marcos[i].proc) return i;
      if (p.politica === "CLOCK") {
        for (;;) {
          const i = mano; mano = (mano + 1) % p.M;
          const m = marcos[i];
          if (m.ocupado) continue;
          if (m.bit) { m.bit = 0; continue; }
          return i;
        }
      }
      let mejor = -1, val = Infinity;
      for (let i = 0; i < p.M; i++) {
        const m = marcos[i];
        if (m.ocupado) continue;
        const v = p.politica === "FIFO" ? m.carga : m.uso;
        if (v < val) { val = v; mejor = i; }
      }
      return mejor;
    }
    function servicioDisco() { return logn(rDisco, p.disco, p.cvDisco); }
    function arrancarDisco() {
      if (disco || !colaDisco.length) return;
      disco = colaDisco.shift();
      let d = 0;
      if (disco.escribir) { d += servicioDisco(); escrituras++; }
      if (disco.proc) d += servicioDisco();
      finDisco = t + d;
    }
    function pedirPagina(pr) {
      const i = elegirVictima(), m = marcos[i];
      const sucio = !!(m.proc && m.sucio);
      if (m.proc) m.proc.marcoDe.delete(m.pag);
      m.proc = pr; m.pag = pr.pendiente.pag; m.ocupado = true; m.sucio = false;
      colaDisco.push({ proc: pr, marco: i, escribir: sucio });
      arrancarDisco();
    }
    function liberar(pr) {
      let sucios = 0;
      for (const i of pr.marcoDe.values()) { const m = marcos[i]; if (m.sucio) sucios++; m.proc = null; m.sucio = false; m.bit = 0; }
      pr.marcoDe.clear();
      return sucios;
    }
    const demanda = () => activos.reduce((s, q) => s + q.ws, 0);
    function admitir() {
      for (;;) {
        if (activos.length >= p.Nmax) return;
        const fuente = suspendidos.length ? suspendidos : cola;
        if (!fuente.length) return;
        if (p.control && activos.length && demanda() + fuente[0].ws > p.M) return;
        const pr = fuente.shift();
        if (pr.inicio < 0) pr.inicio = t;
        activos.push(pr); listos.push(pr);
      }
    }
    function despachar() {
      if (cpu || !listos.length) return;
      const pr = listos.shift();
      let util = 0, motivo = "quantum";
      const maxRefs = Math.round(p.quantum / p.tRef);
      for (let k = 0; k < maxRefs; k++) {
        if (!pr.pendiente) pr.pendiente = siguientePagina(pr);
        const i = pr.marcoDe.get(pr.pendiente.pag);
        if (i === undefined) { motivo = "fallo"; break; }
        const m = marcos[i];
        m.uso = ++sello; m.bit = 1; if (pr.pendiente.escribe) m.sucio = true;
        pr.ultimo.set(pr.pendiente.pag, pr.vt);
        pr.vt++; pr.restantes--; refs++; util += p.tRef; pr.pendiente = null;
        if (pr.restantes <= 0) { motivo = "fin"; break; }
      }
      const so = motivo === "fallo" ? p.tFallo : 0;
      cpu = { pr, motivo, util, so, ini: t };
      finCPU = t + util + so;
    }
    function finRafaga() {
      const { pr, motivo, util, so, ini } = cpu;
      aUtil += util; aSO += so;
      if (traza) traza.cpu.push([ini, t, pr.id, motivo]);
      cpu = null; finCPU = Infinity;
      if (motivo === "fin") {
        liberar(pr); pr.fin = t; terminados.push(pr);
        activos.splice(activos.indexOf(pr), 1);
        return;
      }
      medirWS(pr);
      if (p.control && activos.length > 1 && demanda() > p.M) {
        // Suspensión (swapping): libera sus marcos y escribe las páginas modificadas
        const sucios = liberar(pr);
        for (let k = 0; k < sucios; k++) colaDisco.push({ proc: null, escribir: true });
        activos.splice(activos.indexOf(pr), 1); suspendidos.push(pr); suspensiones++;
        arrancarDisco();
        return;
      }
      if (motivo === "fallo") { fallos++; pedirPagina(pr); } else listos.push(pr);
    }
    function finES() {
      const d = disco; disco = null; finDisco = Infinity;
      if (d.proc) {
        const m = marcos[d.marco];
        m.ocupado = false; m.carga = ++sello; m.uso = sello; m.bit = 1;
        d.proc.marcoDe.set(m.pag, d.marco);
        listos.push(d.proc);
      }
      arrancarDisco();
    }
    for (;;) {
      const prox = Math.min(sigLlegada, finCPU, finDisco, p.T);
      const dt = prox - t;
      if (disco) aDisco += dt;
      aCola += cola.length * dt;
      aSis += (cola.length + activos.length + suspendidos.length) * dt;
      aAct += activos.length * dt;
      t = prox;
      if (traza) traza.estado.push([t, activos.length, cola.length, p.M - marcos.filter(m => !m.proc).length, fallos]);
      if (t >= p.T) break;
      if (t === finCPU) finRafaga();
      else if (t === finDisco) finES();
      else { const pr = nuevoProceso(); cola.push(pr); todos.push(pr); sigLlegada = t + exp(rLleg, 1000 / p.lambda); }
      admitir();
      despachar();
      if (traza && traza.foto) traza.foto.push({
        t, f: marcos.map(m => m.proc ? (m.ocupado ? -m.proc.id : m.proc.id) : 0),
        cpu: cpu ? cpu.pr.id : 0, es: disco && disco.proc ? disco.proc.id : 0, nes: colaDisco.length,
        listos: listos.map(q => q.id), cola: cola.map(q => q.id), susp: suspendidos.map(q => q.id),
        act: activos.length, fallos, term: terminados.length
      });
    }
    const W = terminados.map(q => q.fin - q.llegada).sort((a, b) => a - b);
    const Wq = terminados.map(q => q.inicio - q.llegada);
    const media = a => a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0;
    const elegibles = todos.filter(q => q.llegada <= p.T - p.sla);
    const dentro = elegibles.filter(q => q.fin >= 0 && q.fin - q.llegada <= p.sla).length;
    return {
      llegadas: todos.length, completados: terminados.length,
      X: terminados.length / (p.T / 1000),
      cpu: 100 * aUtil / p.T, so: 100 * aSO / p.T, uDisco: 100 * aDisco / p.T,
      tasaFallos: refs ? 100 * fallos / refs : 0, fallos, escrituras, suspensiones,
      W: media(W) / 1000, W95: W.length ? W[Math.min(W.length - 1, Math.floor(0.95 * W.length))] / 1000 : 0,
      Wq: media(Wq) / 1000, L: aSis / p.T, Lq: aCola / p.T, Nact: aAct / p.T,
      sla: elegibles.length ? 100 * dentro / elegibles.length : 0,
      _W: W.map(x => x / 1000)
    };
  }
  const CLAVES = ["X", "cpu", "uDisco", "tasaFallos", "W", "W95", "Wq", "L", "Lq", "Nact", "sla", "suspensiones", "escrituras", "completados", "llegadas"];
  function ic95(v) {
    const n = v.length, m = v.reduce((s, x) => s + x, 0) / n;
    const sd = Math.sqrt(v.reduce((s, x) => s + (x - m) ** 2, 0) / (n - 1));
    const h = 2.045 * sd / Math.sqrt(n); // t(0.975; 29), N = 30
    return { m, h };
  }
  function replicas(cfg, n = 30, base = 42) {
    const rs = []; for (let i = 0; i < n; i++) rs.push(simular(cfg, base + i));
    const out = {}; for (const k of CLAVES) out[k] = ic95(rs.map(r => r[k]));
    return out;
  }
  // Experimento clásico: una sola cadena de referencias, FIFO / LRU / Reloj / Óptimo
  function contarFallos(cadena, n, pol) {
    const f = []; let fallos = 0, mano = 0;
    cadena.forEach((pag, t) => {
      let e = f.find(x => x.p === pag);
      if (e) { e.uso = t; e.bit = 1; return; }
      fallos++;
      const nuevo = { p: pag, carga: t, uso: t, bit: 1 };
      if (f.length < n) { f.push(nuevo); return; }
      let v = 0;
      if (pol === "FIFO") f.forEach((x, i) => { if (x.carga < f[v].carga) v = i; });
      else if (pol === "LRU") f.forEach((x, i) => { if (x.uso < f[v].uso) v = i; });
      else if (pol === "CLOCK") { while (f[mano].bit) { f[mano].bit = 0; mano = (mano + 1) % n; } v = mano; mano = (mano + 1) % n; }
      else { let lejos = -1; f.forEach((x, i) => { let k = cadena.indexOf(x.p, t + 1); if (k < 0) k = Infinity; if (k > lejos) { lejos = k; v = i; } }); }
      f[v] = nuevo;
    });
    return fallos;
  }
  const API = { BASE, ESCENARIOS, simular, replicas, ic95, contarFallos, mulberry32 };
  if (typeof module !== "undefined") module.exports = API; else root.Sim = API;
})(this);
