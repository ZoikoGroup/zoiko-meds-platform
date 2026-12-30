import { Module } from '@nestjs/common';
import { PrivacyRequestController } from './privacy-request.controller';
import { PrivacyRequestService } from './privacy-request.service';

@Module({
  controllers: [PrivacyRequestController],
  providers: [PrivacyRequestService],
})
export class PrivacyRequestModule {}
