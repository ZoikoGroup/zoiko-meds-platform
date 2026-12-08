import { Module } from '@nestjs/common';
import { AdminModule } from '../admin/admin.module';
import { CommercialModule } from '../commercial/commercial.module';
import { SignalModule } from '../signal/signal.module';
import { ConfirmationRequestController } from './confirmation-request.controller';
import { ConfirmationRequestService } from './confirmation-request.service';

/**
 * Patient → pharmacy confirmation requests. Reuses AuditWriter (AdminModule),
 * EntitlementService (CommercialModule) and SignalIngestService (SignalModule);
 * PrismaService is global.
 */
@Module({
  imports: [AdminModule, CommercialModule, SignalModule],
  controllers: [ConfirmationRequestController],
  providers: [ConfirmationRequestService],
})
export class ConfirmationRequestModule {}
