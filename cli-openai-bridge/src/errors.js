// OpenAI-style HTTP errors.

export class HttpError extends Error {
  constructor(status, message, type, code) {
    super(message);
    this.status = status;
    this.type = type;
    this.code = code;
  }

  toJSON() {
    return { error: { message: this.message, type: this.type, code: this.code } };
  }
}

export const badRequest = (message, code = 'invalid_request') =>
  new HttpError(400, message, 'invalid_request_error', code);

export const notFound = (message, code = 'not_found') =>
  new HttpError(404, message, 'invalid_request_error', code);

export const rateLimited = (message, code = 'rate_limit_exceeded') =>
  new HttpError(429, message, 'rate_limit_error', code);

export const unavailable = (message, code = 'cli_error') =>
  new HttpError(503, message, 'server_error', code);
