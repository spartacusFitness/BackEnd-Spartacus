# Pruebas de punta a punta (contra Supabase real)

Requieren el backend corriendo (`npm run build && npm run start`) y `backend/.env` completo.

| Prueba | Qué cubre | ¿Toca datos reales? |
|---|---|---|
| `fase2.mjs` | productos, inventario, promociones (con imagen), ventas, corte, catálogo del socio, reportes, permisos | **No.** Crea una sede temporal `prueba-…` con su propia recepción y la borra completa al final. |
| `fase0.mjs` | cuentas, dispositivo firmado, perfil, sede, Storage, roles, logout | Crea y borra cuentas `@ejemplo.com`; el socio queda inscrito en San Luis/Dolores mientras corre. |
| `fase1.mjs` | sedes, planes, recepción con PIN, solicitudes, cobros, asistencia, corte | **Sí: usa la sede Dolores y RESTABLECE la contraseña de `dolores@recepcion`.** No correr en un proyecto con operación real; falta migrarla al esquema aislado de `fase2.mjs`. |

```bash
node test/e2e/fase2.mjs
```

## fase3.mjs — coaches (aislada)

`node test/e2e/fase3.mjs` con el backend corriendo. Crea una sede temporal `prueba-…`, un admin, dos coaches y una socia @ejemplo.com; prueba alta/baja de coaches, catálogo de máquinas y ejercicios, rutinas (historial, validaciones), rachas (semanal y consecutiva), peso, estatura, objetivo y la privacidad de los datos de salud. Al final borra la sede, sus datos y las cuentas. `CONSERVAR_SEDE=1` deja la sede para inspeccionarla.

## checador.mjs — checador facial y puerta (aislada)

`node test/e2e/checador.mjs` con el backend corriendo. No necesita el equipo: registra un checador FALSO (`PRUEBA…`) en una sede temporal y simula sus llamadas PUSH (`/iclock/*`). Cubre: caras repetidas en menos de 2 min (no cuentan), número de entrada del día, aviso para recepción, abrir la puerta (turno, motivo obligatorio, espera entre aperturas, sospechosas, emergencias aparte, respaldo `CONTROL DEVICE`), pases de visita de un solo uso al vender el servicio "visita", y socios borrados en la tablet (se respetan hasta "Volver a cargar"). Al final borra la sede y las cuentas.

## muro.mjs — rostro del socio, rutina del socio, muro y rankings (aislada)

`node test/e2e/muro.mjs` con el backend corriendo. Crea una sede temporal `prueba-…`, un admin, un coach, cuatro socios vigentes y uno sin membresía. Cubre: el socio registra su rostro desde la app (solo con membresía vigente, solo la primera vez, solo en su carpeta, queda en la bitácora); el socio genera y acepta su rutina con el mismo generador del coach; el muro (publicar texto y foto, compartir solo medallas obtenidas, ánimos, comentarios, borrar, reportes que ocultan a la 3.ª, moderación de admin) y los rankings por categoría. Al final borra la sede, las fotos subidas (muro y rostros) y las cuentas.
