import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { InvoicesController } from './invoices.controller';
import { InvoicesService } from './invoices.service';
import { PurchaseOrder } from 'src/entities/purchase-order.entity';
import { Customer } from 'src/entities/customer.entity';
import { PurchaseOrderInvoice } from 'src/entities/purchase-order-invoice.entity';
import { POCustomColumn } from 'src/entities/po-custom-column.entity';
import { ExportJob } from 'src/entities/export-job.entity';
import { UsersModule } from '../users/users.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      PurchaseOrder,
      Customer,
      PurchaseOrderInvoice,
      POCustomColumn,
      ExportJob,
    ]),
    UsersModule,
  ],
  controllers: [InvoicesController],
  providers: [InvoicesService],
  exports: [InvoicesService],
})
export class InvoicesModule {}
