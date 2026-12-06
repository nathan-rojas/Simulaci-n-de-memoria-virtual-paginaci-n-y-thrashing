"""Implementación independiente en SimPy del simulador de memoria virtual (N = 30 réplicas)."""
import csv, math, random, statistics
from collections import deque
import simpy

BASE = dict(M=64, Nmax=4, politica="LRU", control=False, lam=4.0, disco=2.0, cv_disco=0.3,
            T=60000.0, t_ref=0.2, quantum=10.0, t_fallo=0.05, refs_media=800, refs_cv=0.4,
            v=(24, 48), loc=(8, 16), fase=400.0, p_fuera=0.005, p_escr=0.2, delta=200, sla=1000.0)

ESCENARIOS = [
    ("1. Base (LRU)", {}),
    ("2. Reemplazo FIFO", dict(politica="FIFO")),
    ("3. Reemplazo Reloj", dict(politica="CLOCK")),
    ("4. Poca RAM (32 marcos)", dict(M=32)),
    ("5. Doble RAM (128 marcos)", dict(M=128)),
    ("6. Hora pico (λ = 5.5)", dict(lam=5.5)),
    ("7. Pico + N máx = 12", dict(lam=5.5, Nmax=12)),
    ("8. Pico + N máx = 12 + WS", dict(lam=5.5, Nmax=12, control=True)),
]

def lognormal(rng, media, cv):
    s2 = math.log(1 + cv * cv)
    return rng.lognormvariate(math.log(media) - s2 / 2, math.sqrt(s2))

class Proceso:
    def __init__(self, env, ident, semilla, p):
        self.rng = random.Random(semilla * 65537 + ident * 31)
        self.llegada, self.inicio, self.fin = env.now, None, None
        self.V = self.rng.randint(*p["v"])
        self.L = self.rng.randint(*p["loc"])
        self.restantes = max(50, round(lognormal(self.rng, p["refs_media"], p["refs_cv"])))
        self.vt, self.fin_fase, self.loc = 0, 0, []
        self.residentes, self.ultimo, self.pendiente = {}, {}, None
        self.ws = self.L
        self.activar = env.event()

    def siguiente(self, p):
        if self.vt >= self.fin_fase:
            self.loc = self.rng.sample(range(self.V), self.L)
            self.fin_fase = self.vt + 1 + int(self.rng.expovariate(1 / p["fase"]))
        fuera = self.rng.random() < p["p_fuera"]
        u, escribe = self.rng.random(), self.rng.random() < p["p_escr"]
        pagina = int(u * self.V) if fuera else self.loc[int(self.L * u * u)]
        return pagina, escribe

class Memoria:
    """Marcos físicos con reemplazo global."""
    def __init__(self, M, politica):
        self.politica, self.mano, self.sello = politica, 0, 0
        self.m = [dict(proc=None, pag=None, carga=0, uso=0, bit=0, sucio=False, ocupado=False) for _ in range(M)]

    def tic(self):
        self.sello += 1
        return self.sello

    def victima(self):
        for i, f in enumerate(self.m):
            if f["proc"] is None:
                return i
        if self.politica == "CLOCK":
            while True:
                i, self.mano = self.mano, (self.mano + 1) % len(self.m)
                f = self.m[i]
                if f["ocupado"]:
                    continue
                if f["bit"]:
                    f["bit"] = 0
                    continue
                return i
        clave = "carga" if self.politica == "FIFO" else "uso"
        return min((i for i, f in enumerate(self.m) if not f["ocupado"]), key=lambda i: self.m[i][clave])

    def liberar(self, proc):
        sucios = 0
        for i in proc.residentes.values():
            f = self.m[i]
            sucios += f["sucio"]
            f.update(proc=None, sucio=False, bit=0)
        proc.residentes.clear()
        return sucios

def simular(cfg, semilla=42):
    p = {**BASE, **cfg}
    env = simpy.Environment()
    cpu, disco = simpy.Resource(env, 1), simpy.Resource(env, 1)
    mem = Memoria(p["M"], p["politica"])
    rng_lleg, rng_disco = random.Random(semilla * 7919 + 1), random.Random(semilla * 104729 + 2)
    cola, suspendidos, activos, todos = deque(), deque(), [], []
    st = dict(util=0.0, disco=0.0, refs=0, fallos=0, susp=0, a_sis=0.0, a_cola=0.0, t=0.0)

    def areas():
        dt = env.now - st["t"]
        st["a_cola"] += len(cola) * dt
        st["a_sis"] += (len(cola) + len(activos) + len(suspendidos)) * dt
        st["t"] = env.now

    def sumar_intervalo(clave, ini, dur):
        st[clave] += max(0.0, min(ini + dur, p["T"]) - ini)

    def admitir():
        areas()
        while len(activos) < p["Nmax"]:
            fuente = suspendidos if suspendidos else cola
            if not fuente:
                return
            if p["control"] and activos and sum(q.ws for q in activos) + fuente[0].ws > p["M"]:
                return
            q = fuente.popleft()
            if q.inicio is None:
                q.inicio = env.now
            activos.append(q)
            q.activar.succeed()

    def operacion_disco(leer, escribir):
        with disco.request() as turno:
            yield turno
            dur = 0.0
            if escribir:
                dur += lognormal(rng_disco, p["disco"], p["cv_disco"])
            if leer:
                dur += lognormal(rng_disco, p["disco"], p["cv_disco"])
            sumar_intervalo("disco", env.now, dur)
            yield env.timeout(dur)

    def vida(q):
        yield q.activar
        max_refs = round(p["quantum"] / p["t_ref"])
        while True:
            with cpu.request() as turno:
                yield turno
                util, motivo = 0.0, "quantum"
                for _ in range(max_refs):
                    if q.pendiente is None:
                        q.pendiente = q.siguiente(p)
                    pag, escribe = q.pendiente
                    i = q.residentes.get(pag)
                    if i is None:
                        motivo = "fallo"
                        break
                    f = mem.m[i]
                    f["uso"], f["bit"] = mem.tic(), 1
                    f["sucio"] = f["sucio"] or escribe
                    q.ultimo[pag] = q.vt
                    q.vt += 1
                    q.restantes -= 1
                    st["refs"] += 1
                    util += p["t_ref"]
                    q.pendiente = None
                    if q.restantes <= 0:
                        motivo = "fin"
                        break
                sumar_intervalo("util", env.now, util)
                yield env.timeout(util + (p["t_fallo"] if motivo == "fallo" else 0))

                areas()
                if motivo == "fin":
                    mem.liberar(q)
                    q.fin = env.now
                    activos.remove(q)
                    admitir()
                    return
                if q.vt >= p["delta"]:
                    q.ws = sum(1 for v in q.ultimo.values() if q.vt - v <= p["delta"])
                suspender = p["control"] and len(activos) > 1 and sum(a.ws for a in activos) > p["M"]
                if suspender:
                    for _ in range(mem.liberar(q)):
                        env.process(operacion_disco(False, True))
                    activos.remove(q)
                    q.activar = env.event()
                    suspendidos.append(q)
                    st["susp"] += 1
                elif motivo == "fallo":
                    st["fallos"] += 1
                    i = mem.victima()
                    f = mem.m[i]
                    escribir = f["proc"] is not None and f["sucio"]
                    if f["proc"] is not None:
                        del f["proc"].residentes[f["pag"]]
                    f.update(proc=q, pag=q.pendiente[0], ocupado=True, sucio=False)
                admitir()

            if suspender:
                yield q.activar
            elif motivo == "fallo":
                yield env.process(operacion_disco(True, escribir))
                f.update(ocupado=False, bit=1)
                f["carga"] = f["uso"] = mem.tic()
                q.residentes[f["pag"]] = i

    def llegadas():
        ident = 0
        while True:
            yield env.timeout(rng_lleg.expovariate(p["lam"] / 1000))
            areas()
            ident += 1
            q = Proceso(env, ident, semilla, p)
            todos.append(q)
            cola.append(q)
            env.process(vida(q))
            admitir()

    env.process(llegadas())
    env.run(until=p["T"])
    areas()
    hechos = [q for q in todos if q.fin is not None]
    eleg = [q for q in todos if q.llegada <= p["T"] - p["sla"]]
    dentro = sum(1 for q in eleg if q.fin is not None and q.fin - q.llegada <= p["sla"])
    return dict(
        X=len(hechos) / (p["T"] / 1000),
        cpu=100 * st["util"] / p["T"],
        uDisco=100 * st["disco"] / p["T"],
        tasaFallos=100 * st["fallos"] / st["refs"],
        W=statistics.mean(q.fin - q.llegada for q in hechos) / 1000,
        L=st["a_sis"] / p["T"],
        sla=100 * dentro / len(eleg),
    )

def ic95(v):
    return statistics.mean(v), 2.045 * statistics.stdev(v) / math.sqrt(len(v))

if __name__ == "__main__":
    filas = []
    for nombre, cfg in ESCENARIOS:
        reps = [simular(cfg, 42 + i) for i in range(30)]
        fila = {"escenario": nombre}
        for k in reps[0]:
            m, h = ic95([r[k] for r in reps])
            fila[k], fila[k + "_ic"] = round(m, 3), round(h, 3)
        filas.append(fila)
        print(f"{nombre:<28} " + "  ".join(f"{k}={fila[k]:.2f}±{fila[k+'_ic']:.2f}" for k in reps[0]), flush=True)
    with open("validacion_simpy_N30.csv", "w", newline="", encoding="utf-8") as fh:
        w = csv.DictWriter(fh, fieldnames=list(filas[0]))
        w.writeheader()
        w.writerows(filas)
