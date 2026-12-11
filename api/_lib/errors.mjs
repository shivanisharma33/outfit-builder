export class TryOnError extends Error {
  constructor(httpStatus, code, message) {
    super(message);
    this.status = httpStatus;
    this.code = code;
  }
}
