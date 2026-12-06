# Simulación de memoria virtual: paginación bajo demanda y thrashing

Curso: Modelos y Simulación (UNMSM, FISI).

Simulación de eventos discretos de procesos que compiten por CPU, marcos de RAM y disco de paginación.
Compara FIFO, LRU y Reloj, muestra el thrashing y el control de carga por conjunto de trabajo.

## Archivos
- `index.html`: simulador web (abrir en el navegador)
- `sim.js`: motor de simulación
- `validacion_simpy.py`: implementación independiente en Python (SimPy)
- `validacion_simpy_N30.csv`: resultados de la validación

## Ejecutar
Web: abrir `index.html`.

Python:

    pip install simpy
    python validacion_simpy.py
