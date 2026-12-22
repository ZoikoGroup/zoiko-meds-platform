import { Injectable } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';

/**
 * Attaches the user when the Bearer JWT is valid and lets the request through
 * when it is not. For sign-out only: a device whose access token has expired
 * must still be able to end its session with the refresh token it holds. The
 * handler is responsible for refusing a caller that presented neither.
 */
@Injectable()
export class OptionalJwtAuthGuard extends AuthGuard('jwt') {
  handleRequest<TUser>(_err: unknown, user: TUser | false): TUser | undefined {
    return user || undefined;
  }
}
