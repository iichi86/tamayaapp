/** Firebase Authentication's supported minimum; no character-class rules. */
export const MIN_PASSWORD_LENGTH = 6;
export const PASSWORD_REQUIREMENT_TEXT = 'パスワードは6文字以上で設定してください。';

/** Do not trim or transform passwords; spaces and non-ASCII text are valid input. */
export function meetsPasswordMinimum(password: string): boolean {
  return password.length >= MIN_PASSWORD_LENGTH;
}
