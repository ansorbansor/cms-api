import {
  Controller,
  Get,
  Post,
  Delete,
  Param,
  Query,
  Body,
  UseGuards,
  HttpStatus,
  Req,
  Res,
} from '@nestjs/common';
import { Response } from 'express';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { InvoicesService } from './invoices.service';
import { successResponse } from 'src/utils/responses';

@ApiTags('Invoices')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'))
@Controller({ path: 'invoices', version: '1' })
export class InvoicesController {
  constructor(private readonly invoicesService: InvoicesService) {}

  @Get('anchor-columns')
  async getAnchorColumns() {
    const data = await this.invoicesService.getAnchorColumns();
    return successResponse(data, 'Daftar kolom sumber anchor penagihan berhasil dimuat');
  }

  @Get('gr-columns')
  async getGrColumns() {
    const data = await this.invoicesService.getAnchorColumns();
    return successResponse(data, 'Daftar kolom sumber anchor penagihan berhasil dimuat');
  }

  @Get('eligible-pos')
  async getEligiblePOs(
    @Query('search') search?: string,
    @Query('gr_column') grColumn?: string,
    @Query('anchor_column') anchorColumn?: string,
  ) {
    const col = anchorColumn || grColumn;
    const data = await this.invoicesService.getEligiblePOs(search, col);
    return successResponse(data, 'Daftar PO yang siap di-invoice berhasil dimuat');
  }

  @Get('history')
  async getInvoiceHistory(
    @Query('po_number') poNumber?: string,
    @Query('search') search?: string,
    @Query('start_date') startDate?: string,
    @Query('end_date') endDate?: string,
  ) {
    const data = await this.invoicesService.getInvoiceHistory(poNumber, search, startDate, endDate);
    return successResponse(data, 'Riwayat invoice berhasil dimuat');
  }

  @Get('export')
  async exportInvoicesExcel(
    @Req() req: any,
    @Query('status') status?: string,
    @Query('search') search?: string,
    @Query('start_date') startDate?: string,
    @Query('end_date') endDate?: string,
  ) {
    const job = await this.invoicesService.queueExportInvoices(req.user, {
      status,
      search,
      start_date: startDate,
      end_date: endDate,
    });
    return successResponse(job, 'Export job queued successfully');
  }

  @Get('check-number')
  async checkInvoiceNumber(
    @Query('invoice_number') invoiceNumber: string,
    @Query('po_number') poNumber?: string,
  ) {
    const data = await this.invoicesService.checkInvoiceNumber(invoiceNumber, poNumber);
    return successResponse(data, 'Pemeriksaan nomor invoice resmi berhasil');
  }

  @Get('preview/:po_number')
  async getInvoicePreview(
    @Param('po_number') poNumber: string,
    @Query('invoice_date') invoiceDate?: string,
    @Query('invoice_number') invoiceNumber?: string,
    @Query('milestone_pct') milestonePct?: number,
    @Query('term_label') termLabel?: string,
    @Query('gr_column') grColumn?: string,
    @Query('anchor_column') anchorColumn?: string,
  ) {
    const col = anchorColumn || grColumn;
    const data = await this.invoicesService.getInvoicePreview(poNumber, {
      invoice_date: invoiceDate,
      invoice_number: invoiceNumber,
      milestone_pct: milestonePct ? Number(milestonePct) : undefined,
      term_label: termLabel,
      anchor_column: col,
      gr_column: col,
    });
    return successResponse(data, 'Preview invoice berhasil di-generate');
  }

  @Post('save')
  async saveInvoice(@Body() body: any, @Req() req: any) {
    const userId = req.user?.id;
    const data = await this.invoicesService.saveInvoice({
      ...body,
      anchor_column: body.anchor_column || body.gr_column,
      gr_column: body.anchor_column || body.gr_column,
      user_id: userId,
    });
    return successResponse(data, data?.message || 'Invoice berhasil disimpan ke riwayat');
  }

  @Delete('draft')
  async deleteDraft(@Query('invoice_number') invoiceNumber: string) {
    const data = await this.invoicesService.deleteDraft(invoiceNumber);
    return successResponse(data, data?.message || 'Draft invoice berhasil dihapus');
  }

  @Delete('draft/:invoiceNumber')
  async deleteDraftParam(@Param('invoiceNumber') invoiceNumber: string) {
    const data = await this.invoicesService.deleteDraft(invoiceNumber);
    return successResponse(data, data?.message || 'Draft invoice berhasil dihapus');
  }

  @Delete('record')
  async deleteInvoice(@Query('invoice_number') invoiceNumber: string) {
    const data = await this.invoicesService.deleteInvoice(invoiceNumber);
    return successResponse(data, data?.message || 'Invoice berhasil dihapus');
  }
}
