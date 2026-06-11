import { Module } from '@nestjs/common';
import { PlansModule } from '../plans/plans.module';
import { TenantsController } from './tenants.controller';
import { TenantsService } from './tenants.service';

@Module({
  imports: [PlansModule],
  controllers: [TenantsController],
  providers: [TenantsService],
})
export class TenantsModule {}