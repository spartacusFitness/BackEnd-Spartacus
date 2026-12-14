import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { GymModule } from '../gym/gym.module.js';
import { ChecadorController, RecepcionChecadorController, RostroController, YoRostroController } from './checador.controller.js';
import { ChecadorService } from './checador.service.js';
import { IclockController } from './iclock.controller.js';

/** Checador facial ZKTeco (protocolo PUSH) y rostros de los socios. */
@Module({
  imports: [AuthModule, GymModule],
  controllers: [IclockController, ChecadorController, RostroController, RecepcionChecadorController, YoRostroController],
  providers: [ChecadorService],
})
export class ChecadorModule {}
