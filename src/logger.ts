import pino from 'pino';
import pretty from 'pino-pretty';

import { type IPermitConfig } from '#src/config';
import { diagnosticText } from '#src/utils/diagnostics';

export class LoggerFactory {
  static createLogger(config: IPermitConfig): pino.Logger {
    const options = {
      level: config.log.level,
      base: { label: diagnosticText(config.log.label, [config.token]) },
      timestamp: pino.stdTimeFunctions.isoTime,
    };
    return config.log.json
      ? pino(options)
      : pino(options, pretty({ levelFirst: true, sync: true }));
  }
}
