export class RepositoryError extends Error {
  constructor(code, message, status = 422) {
    super(message);
    this.code = code;
    this.publicMessage = message;
    this.status = status;
  }
}
