import { HttpException } from "@nestjs/common";

export class InvitationError extends HttpException {
  constructor(status: number, message: string) {
    super({ error: message }, status);
  }
}
