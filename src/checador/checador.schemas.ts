import { z } from 'zod';
import { parcial, pin } from '../gym/gym.schemas.js';

const pins = z
  .string()
  .trim()
  .max(200)
  .regex(/^[0-9, ]*$/, { error: 'Los PINs protegidos son números separados por coma.' })
  .transform((v) => v.split(',').map((p) => p.trim()).filter(Boolean).join(','));

const ip = z
  .string()
  .trim()
  .max(45)
  .transform((v) => v || null)
  .nullable()
  .optional();

export const checadorCrearSchema = z.object({
  sn: z.string().trim().min(5, { error: 'Escribe el número de serie del checador.' }).max(40).regex(/^[A-Za-z0-9]+$/, { error: 'El número de serie solo lleva letras y números.' }),
  sedeId: z.string().trim().min(1).max(40),
  nombre: z.string().trim().min(2, { error: 'Ponle nombre (ej. Entrada principal).' }).max(60),
  pinsProtegidos: pins.default(''),
  ipPermitida: ip,
});

export const checadorEditarSchema = parcial(checadorCrearSchema.omit({ sn: true, sedeId: true }).extend({ activo: z.boolean() }));

export const rostroSchema = z.object({ path: z.string().trim().min(5).max(200) });

export const abrirSchema = z.object({
  sn: z.string().trim().max(40).optional(),
  motivo: z.enum(['visita', 'socio', 'proveedor', 'personal', 'emergencia', 'otro'], { error: 'Elige el motivo.' }),
  detalle: z.string().trim().max(200).optional(),
  perfilId: z.string().trim().max(40).optional(),
  paseId: z.number().int().positive().optional(),
  /** PIN del recepcionista del turno: obligatorio en aperturas a mano (todo menos visita) */
  pin: pin.optional(),
});
