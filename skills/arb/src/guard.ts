export class ArbGuardError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly exitCode = 1,
  ) {
    super(code + ": " + message);
    this.name = "ArbGuardError";
  }
}
