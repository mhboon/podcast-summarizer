/** An error whose message is meant for the person (or Claude) calling the tool: it says what to change. */
export class UserError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UserError';
  }
}
