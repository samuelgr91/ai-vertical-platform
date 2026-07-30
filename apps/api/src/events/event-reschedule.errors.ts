import { HttpException, HttpStatus } from '@nestjs/common';

export class EventVersionConflictError extends HttpException {
  constructor(expectedVersion: number, currentVersion: number) {
    super(
      {
        code: 'EVENT_VERSION_CONFLICT',
        stage: 'reschedule_mutation',
        message: 'A consulta mudou desde que o reagendamento foi preparado.',
        expectedVersion,
        currentVersion,
      },
      HttpStatus.CONFLICT,
    );
  }
}

export class RescheduleConflictError extends HttpException {
  constructor(code: string, message: string) {
    super(
      {
        code,
        stage: 'reschedule_mutation',
        message,
      },
      HttpStatus.CONFLICT,
    );
  }
}
