export class HostlessError extends Error {
  constructor(
    readonly code: 'seat-busy' | 'no-path' | 'host-mismatch' | 'protocol-mismatch',
    message: string,
  ) {
    super(message);
    this.name = 'HostlessError';
  }
}
