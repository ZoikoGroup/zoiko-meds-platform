import {
  Body,
  Controller,
  Get,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { UserRole } from '@prisma/client';
import { Response } from 'express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { AuthenticatedUser } from '../auth/strategies/jwt.strategy';
import { ConfirmationRequestService } from './confirmation-request.service';
import {
  CreateConfirmationRequestDto,
  ListConfirmationRequestsQueryDto,
  RespondConfirmationRequestDto,
} from './dto/confirmation-request.dto';

/**
 * The four confirmation-request routes, at the paths the ZoikoMeds app calls.
 *
 * Mounted under `pharmacies` beside PharmacyController without touching it.
 * PharmacyController's parameterised routes are `GET :id` and `GET :id/logo`,
 * neither of which can match these paths.
 */
@ApiTags('confirmation-requests')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('pharmacies')
export class ConfirmationRequestController {
  constructor(private readonly requests: ConfirmationRequestService) {}

  @Get('confirmation-requests/mine')
  @Roles(UserRole.PUBLIC)
  @ApiOperation({
    summary: "The signed-in patient's confirmation requests, newest first",
    description: 'Optional ?status=PENDING|CONFIRMED|UNAVAILABLE (case-insensitive).',
  })
  listMine(@CurrentUser() user: AuthenticatedUser, @Query() query: ListConfirmationRequestsQueryDto) {
    return this.requests.listMine(user, query);
  }

  @Get('me/confirmation-requests')
  @Roles(UserRole.PHARMACY_ADMIN, UserRole.PHARMACY_STAFF)
  @ApiOperation({
    summary: "Confirmation requests sent to the signed-in user's pharmacy, newest first",
    description:
      'Optional ?status=PENDING|CONFIRMED|UNAVAILABLE (case-insensitive). The patient is identified by name only.',
  })
  listForPharmacy(
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: ListConfirmationRequestsQueryDto,
  ) {
    return this.requests.listForPharmacy(user, query);
  }

  @Patch('me/confirmation-requests/:id')
  @Roles(UserRole.PHARMACY_ADMIN, UserRole.PHARMACY_STAFF)
  @ApiOperation({
    summary: 'Answer a confirmation request: CONFIRMED or UNAVAILABLE, with an optional note',
    description:
      'Answers once. Sending the same answer again returns the request unchanged; a different answer ' +
      'afterwards is refused with 409 ALREADY_ANSWERED. The patient is notified. Does not change public ' +
      'availability or stock, and is not a reservation.',
  })
  respond(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: RespondConfirmationRequestDto,
  ) {
    return this.requests.respond(user, id, dto);
  }

  @Post(':id/confirmation-requests')
  @Roles(UserRole.PUBLIC)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({
    summary: 'Ask a pharmacy to confirm it has a medicine (patients only)',
    description:
      'Send medicineId (MediBase) or medicineName. 201 with the new request, or 200 with the request ' +
      'already open for the same pharmacy and medicine. 404 if the pharmacy is not listed for patients; ' +
      '409 PHARMACY_NOT_ACCEPTING_REQUESTS or TOO_MANY_OPEN_REQUESTS.',
  })
  async create(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') pharmacyId: string,
    @Body() dto: CreateConfirmationRequestDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { created, request } = await this.requests.create(user, pharmacyId, dto);
    res.status(created ? HttpStatus.CREATED : HttpStatus.OK);
    return request;
  }
}
