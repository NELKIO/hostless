export class HostlessError extends Error {
  constructor(
    readonly code: 'seat-busy' | 'no-path',
    message: string,
  ) {
    super(message);
    this.name = 'HostlessError';
  }
}
