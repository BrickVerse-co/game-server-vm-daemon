import pino from 'pino';

const logLevel = process.env.LOG_LEVEL || 'info';

/**
 * Create and configure Pino logger with pretty-printing
 */
export const logger = pino(
  {
    level: logLevel,
    transport: {
      target: 'pino-pretty',
      options: {
        colorize: true,
        singleLine: false,
        translateTime: 'SYS:standard',
        ignore: 'pid,hostname'
      }
    }
  }
);

export default logger;
