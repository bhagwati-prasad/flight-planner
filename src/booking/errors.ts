// Errors with an HTTP status, turned into JSON by the REST API.

export interface AppErrorOptions {
  provider?: string;
  details?: unknown;
}

export class AppError extends Error {
  readonly status: number;
  readonly code: string;
  readonly provider?: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, options: AppErrorOptions = {}) {
    super(message);
    this.name = new.target.name;
    this.status = status;
    this.code = code;
    this.provider = options.provider;
    this.details = options.details;
  }
}

/** The request sent to this app is invalid (400). */
export class ValidationError extends AppError {
  constructor(message: string, details?: unknown) {
    super(400, 'INVALID_REQUEST', message, { details });
  }
}

/** Something the client asked for does not exist (404). */
export class NotFoundError extends AppError {
  constructor(code: string, message: string) {
    super(404, code, message);
  }
}

/** A provider is selected but its credentials are not set (400). */
export class NotConfiguredError extends AppError {
  constructor(provider: string, label: string, missing: string[]) {
    super(400, 'PROVIDER_NOT_CONFIGURED', `${label} is not configured. Set ${missing.join(', ')} in .env`, {
      provider,
      details: { missing },
    });
  }
}

/** The provider does not offer this step (501). */
export class NotSupportedError extends AppError {
  constructor(provider: string, step: string) {
    super(501, 'NOT_SUPPORTED', `${provider} does not support ${step}`, { provider });
  }
}

/** The provider rejected the request or could not be reached (502). `code` is the provider's own code. */
export class ProviderError extends AppError {
  constructor(provider: string, code: string, message: string, details?: unknown) {
    super(502, code, message, { provider, details });
  }
}
