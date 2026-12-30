import { Body, Controller, HttpCode, Post } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { CreatePrivacyRequestDto } from './dto/create-privacy-request.dto';
import { PrivacyRequestService } from './privacy-request.service';

@ApiTags('privacy')
@Controller('privacy-requests')
export class PrivacyRequestController {
  constructor(private readonly requests: PrivacyRequestService) {}

  // Public on purpose: Google Play needs deletion to be requestable without signing in.
  @Post()
  @HttpCode(202)
  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  @ApiOperation({ summary: 'Ask for account deletion or other data rights' })
  create(@Body() dto: CreatePrivacyRequestDto) {
    return this.requests.create(dto);
  }
}
