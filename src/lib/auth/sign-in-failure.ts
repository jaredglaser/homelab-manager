export const SIGN_IN_FAILURE_REASONS = [
  'provider_unreachable',
  'certificate_untrusted',
  'client_refused',
  'sign_in_expired',
  'unexpected',
] as const;
export type SignInFailureReason = (typeof SIGN_IN_FAILURE_REASONS)[number];

/** A failed sign-in whose cause is known. The reason picks the text on the sign-in page, the message only reaches the log. */
export class SignInFailure extends Error {
  constructor(
    readonly reason: SignInFailureReason,
    message: string,
  ) {
    super(message);
    this.name = 'SignInFailure';
  }
}
